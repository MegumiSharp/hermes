//! The whole app is one folder: copy or move it (also to another PC) and it keeps working.
//! - The WebView2 profile and every tool cache live in hermes-data, not in AppData.
//! - Paths into the Hermes folder saved in settings, queue and job files follow the folder.
use crate::{data_dir, read_json, write_json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

/// Where Hermes ran last time (hermes-data/home.json). A difference = the folder was moved or copied.
#[derive(Serialize, Deserialize, PartialEq)]
struct Home {
    dir: String,
    user: String,
}

/// First thing at startup: before the window, the settings and the queue are read.
pub fn prepare() {
    let data = data_dir();
    // SAFETY: called at the top of run(), before any other thread exists
    unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", data.join("webview")) };
    let cache = data.join("cache");
    fs::create_dir_all(cache.join("spotdl")).ok();
    // gallery-dl keeps site logins (e.g. Pixiv tokens) in its cache: bring along the one from before v0.20
    let gdl = cache.join("gallery-dl.sqlite3");
    if !gdl.exists() {
        if let Some(old) = std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join(r"gallery-dl\cache.sqlite3")) {
            fs::copy(old, &gdl).ok();
        }
    }

    let dir = data.parent().unwrap_or(&data).display().to_string();
    let now = Home { dir, user: std::env::var("USERPROFILE").unwrap_or_default() };
    let file = data.join("home.json");
    let last: Option<Home> = read_json(&file);
    if last.as_ref() == Some(&now) {
        return;
    }
    let settings_file = data.join("settings.json");
    let settings: Option<Value> = read_json(&settings_file);
    let old = last.map(|h| h.dir).or_else(|| settings.as_ref().and_then(find_home)).unwrap_or_else(|| now.dir.clone());
    if let Some(mut s) = settings {
        relocate(&mut s, &old, &now.dir);
        fix_folders(&mut s, &Path::new(&now.dir).join("Downloads"));
        if write_json(&settings_file, &s).is_err() {
            return; // try again next time
        }
    }
    let jobs = fs::read_dir(data.join("jobs")).into_iter().flatten().flatten().map(|e| e.path());
    for f in jobs.filter(|p| p.extension().is_some_and(|e| e == "json")).chain([data.join("queue.json")]) {
        if let Some(mut v) = read_json::<Value>(&f) {
            if relocate(&mut v, &old, &now.dir) {
                write_json(&f, &v).ok();
            }
        }
    }
    write_json(&file, &now).ok();
}

/// Settings from before home.json: the folder is whatever comes before "\hermes-data\" in a saved path.
fn find_home(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if s.as_bytes().get(1) == Some(&b':') => s.find(r"\hermes-data\").map(|i| s[..i].to_string()),
        Value::Array(a) => a.iter().find_map(find_home),
        Value::Object(o) => o.values().find_map(find_home),
        _ => None,
    }
}

/// Replaces the old Hermes folder in every string; true if something changed.
fn relocate(v: &mut Value, old: &str, new: &str) -> bool {
    if old.is_empty() || old == new {
        return false;
    }
    match v {
        Value::String(s) => match replace_dir(s, old, new) {
            Some(r) => {
                *s = r;
                true
            }
            None => false,
        },
        Value::Array(a) => a.iter_mut().fold(false, |c, x| relocate(x, old, new) | c),
        Value::Object(o) => o.values_mut().fold(false, |c, x| relocate(x, old, new) | c),
        _ => false,
    }
}

/// Case-insensitive, whole folder names only ("…\Hermes" never matches inside "…\Hermes 2"). None = not found.
fn replace_dir(s: &str, old: &str, new: &str) -> Option<String> {
    let (low, old) = (s.to_ascii_lowercase(), old.to_ascii_lowercase()); // same byte positions as `s`
    let (mut out, mut from, mut at) = (String::new(), 0, 0);
    while let Some(i) = low[at..].find(&old).map(|i| i + at) {
        at = i + old.len();
        if matches!(low.as_bytes().get(at), None | Some(b'\\') | Some(b'"')) {
            out += &s[from..i];
            out += new;
            from = at;
        }
    }
    (from > 0).then(|| out + &s[from..])
}

/// "Save to" folders that can't exist here (another PC's drive or user folder) become `fallback`.
fn fix_folders(settings: &mut Value, fallback: &Path) {
    for tool in settings.as_object_mut().into_iter().flat_map(|o| o.values_mut()) {
        if let Some(Value::String(f)) = tool.get_mut("folder") {
            if !f.is_empty() && !reachable(Path::new(f)) {
                *f = fallback.display().to_string();
            }
        }
    }
}

/// The folder itself may not exist yet; its drive, and the user folder it is in, must.
fn reachable(p: &Path) -> bool {
    let parts: Vec<Component> = p.components().collect();
    let user = parts.get(2).is_some_and(|c| c.as_os_str().eq_ignore_ascii_case("users"));
    parts.iter().take(if user { 4 } else { 2 }).collect::<PathBuf>().exists()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn paths_follow_the_folder() {
        let mut v = json!({
            "a": { "file": r"C:\Apps\Hermes\hermes-data\backdrops\x.png", "folder": r"C:\Apps\Hermes 2\out" },
            "args": [r"cache:c:\apps\hermes\hermes-data\y", "è C:\\Apps\\Hermes", 3],
        });
        let old = find_home(&v).unwrap();
        assert_eq!(old, r"C:\Apps\Hermes");
        assert!(relocate(&mut v, &old, r"E:\New\Hermes"));
        assert_eq!(v["a"]["file"], r"E:\New\Hermes\hermes-data\backdrops\x.png");
        assert_eq!(v["a"]["folder"], r"C:\Apps\Hermes 2\out");
        assert_eq!(v["args"][0], r"cache:E:\New\Hermes\hermes-data\y");
        assert_eq!(v["args"][1], "è E:\\New\\Hermes");
        assert!(!relocate(&mut v, &old, r"E:\New\Hermes"));
        // moving into a subfolder of the old place must not loop or double
        assert_eq!(replace_dir(r"C:\H\x", r"C:\H", r"C:\H\H").unwrap(), r"C:\H\H\x");
    }

    #[test]
    fn unreachable_folders_fall_back() {
        let home = std::env::var("USERPROFILE").unwrap();
        let mine = format!(r"{home}\Downloads\not yet there");
        let mut s = json!({ "a": { "folder": mine }, "b": { "folder": r"C:\Users\nobody-here-xyz\Downloads" }, "c": { "folder": "" }, "d": 1 });
        fix_folders(&mut s, Path::new(r"C:\H\Downloads"));
        assert_eq!(s["a"]["folder"], mine);
        assert_eq!(s["b"]["folder"], r"C:\H\Downloads");
        assert_eq!(s["c"]["folder"], "");
    }
}
