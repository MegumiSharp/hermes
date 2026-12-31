//! Shared job queue (SPEC 4.2). Modules submit jobs made of steps; the scheduler runs them
//! with a concurrency limit, persists to hermes-data/queue.json and survives restarts.
//! Events: "queue" = full snapshot on any state change, "job" = {id, progress, detail} ticks.
use crate::{binaries, data_dir, eagle, now_ms, read_json, setting, write_json};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        LazyLock, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering::Relaxed},
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Queued,
    Running,
    Paused,
    WaitingEagle,
    Done,
    Failed,
}

/// How a step's console output is read.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Parser {
    /// yt-dlp with `--newline --progress-template "download:[hermes] %(progress.downloaded_bytes)s
    /// %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s"`
    /// and `--print "after_move:[file] %(filepath)s"`.
    YtDlp,
    /// ffmpeg with `-progress pipe:1 -nostats`; needs the step's `duration` (seconds).
    Ffmpeg,
    /// Any tool: last line becomes the detail; `[file] <path>` lines are outputs.
    Plain,
    /// gallery-dl: each printed absolute path is a downloaded file, "# <path>" a skipped one.
    /// The step's `duration` holds the expected file count for the progress bar.
    GalleryDl,
    /// Tools printing "42.50%" / "42,50%" lines (Real-ESRGAN).
    Percent,
    /// spotDL: counts finished songs ("Downloaded …" / "Skipping …"); `duration` = number of songs.
    SpotDl,
    /// twitch-dlp: "[download]  14.3% of ~ 28.72MB at 22.79MB/s ETA 00:00:01 (frag 1/7)" (a live keeps adding fragments).
    Twitch,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Step {
    /// Run a bundled tool (file name in hermes-data/bin). `outputs` are files it is known to create.
    /// `args`/`outputs` may use `{last}` / `{last_noext}` (previous output file). `replace`: on
    /// success this step's outputs supersede the earlier ones, which are deleted from disk.
    #[serde(rename_all = "camelCase")]
    Run {
        label: String,
        bin: String,
        args: Vec<String>,
        parser: Parser,
        #[serde(default)]
        outputs: Vec<String>,
        #[serde(default)]
        duration: f64,
        #[serde(default)]
        replace: bool,
    },
    /// Import every output so far into Eagle, then delete it from disk (unless `keep`: modules that
    /// show a before/after preview keep their result in hermes-data/results).
    Eagle {
        #[serde(default)]
        keep: bool,
    },
    /// Delete files/folders (temp frames of a video upscale). Placeholders allowed.
    Delete { paths: Vec<String> },
    /// Background removal with an ONNX model (src-tauri/src/rembg.rs).
    #[serde(rename_all = "camelCase")]
    Rembg {
        model: String,
        input: String,
        output: String,
        #[serde(default)]
        background: String, // "" = transparent, else "#rrggbb"
        #[serde(default)]
        crop: bool,
        #[serde(default)]
        gentle: bool, // CPU on 2 threads: slower, PC stays smooth
    },
    /// Official lyrics (subtitles yt-dlp saved next to the last output) into its ID3 tags (lyrics.rs).
    /// Never fails the job: no subtitles = no lyrics.
    Lyrics {
        #[serde(default)]
        prefer: Vec<String>,
    },
    /// MediaFire links in the posts gallery-dl saved to `posts` (JSON lines) into `<folder>\MediaFire` (mediafire.rs).
    /// Never fails the job: dead links are listed in the console and the note.
    Mediafire { posts: String, folder: String },
    /// Raster image to SVG in process (vector.rs). `mode` color|bw, `detail` high|balanced|simple.
    Vectorize {
        input: String,
        output: String,
        #[serde(default)]
        mode: String,
        #[serde(default)]
        detail: String,
    },
    /// Download one Audible book and convert it to M4B (src-tauri/src/audible.rs).
    Audible {
        asin: String,
        title: String,
        author: String,
        duration: f64,
        folder: String,
    },
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    id: String,
    module: String,
    title: String,
    #[serde(default)]
    pill: String,
    #[serde(default)]
    parent: Option<String>,
    #[serde(default)]
    group: bool,
    #[serde(default)]
    steps: Vec<Step>,
    #[serde(default)]
    step: usize,
    state: State,
    #[serde(default)]
    progress: f64,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    outputs: Vec<String>,
    #[serde(default)]
    eagle: eagle::Meta,
    #[serde(default)]
    in_eagle: bool,
    /// Original input file, for before/after previews (Background Removal, Upscale).
    #[serde(default)]
    source: String,
    /// Short extra info shown when done (e.g. the device a model ran on).
    #[serde(default)]
    note: String,
    /// Console output of the job's tools (what is downloading, warnings, server errors), like a terminal.
    /// Kept in memory only: never sent with queue snapshots or written to queue.json (it would make every
    /// state change ship megabytes); the UI asks for it with `queue_log` when a console opens.
    #[serde(default, skip_serializing)]
    log: Vec<String>,
}

const LOG_LINES: usize = 400;

/// Appends a console line (kept in memory, persisted with the next state change) and streams it to the UI.
fn log_line(id: &str, line: &str) {
    let mut q = lock();
    if let Some(j) = job_mut(&mut q, id) {
        if j.log.len() >= LOG_LINES {
            j.log.drain(..j.log.len() + 1 - LOG_LINES);
        }
        j.log.push(line.to_string());
    }
    drop(q);
    if let Some(app) = APP.get() {
        app.emit("job-log", serde_json::json!({ "id": id, "line": line })).ok();
    }
}

/// What a module submits. A job with `children` becomes an expandable group (it never runs itself).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewJob {
    module: String,
    title: String,
    #[serde(default)]
    pill: String,
    #[serde(default)]
    steps: Vec<Step>,
    #[serde(default)]
    eagle: eagle::Meta,
    #[serde(default)]
    children: Vec<NewJob>,
    /// Files that already exist (e.g. a kept compare result that only needs the Eagle step).
    #[serde(default)]
    outputs: Vec<String>,
    #[serde(default)]
    source: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    jobs: Vec<Job>,
    /// Absolute wall-clock ms; nothing starts before it (rate-limit cooldown, survives restarts).
    #[serde(default)]
    paused_until: i64,
    #[serde(default)]
    backoff_min: i64,
    #[serde(default)]
    paused_all: bool,
    /// Why the queue waits ("" = a site's rate limit); shown in the cooldown banner.
    #[serde(default)]
    pause_reason: String,
}

static Q: LazyLock<Mutex<Queue>> = LazyLock::new(|| {
    let mut q: Queue = read_json(&path()).unwrap_or_default();
    for j in q.jobs.iter_mut().filter(|j| j.state == State::Running) {
        j.state = State::Queued; // interrupted by app exit; tools resume partial files
    }
    Mutex::new(q)
});
static KICK: Notify = Notify::const_new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static PIDS: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default);
/// Earliest start per group, to space playlist items 2-5 s apart.
static NEXT_IN_GROUP: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Default::default);

fn path() -> PathBuf {
    data_dir().join("queue.json")
}

fn lock() -> std::sync::MutexGuard<'static, Queue> {
    Q.lock().unwrap_or_else(|e| e.into_inner())
}

/// Mutates the queue, then persists and broadcasts it.
fn with<R>(f: impl FnOnce(&mut Queue) -> R) -> R {
    let mut q = lock();
    let r = f(&mut q);
    if !CLOSING.load(Relaxed) {
        write_json(&path(), &*q).ok();
    }
    if let Some(app) = APP.get() {
        app.emit("queue", &*q).ok();
    }
    drop(q);
    KICK.notify_one();
    r
}

fn job_mut<'a>(q: &'a mut Queue, id: &str) -> Option<&'a mut Job> {
    q.jobs.iter_mut().find(|j| j.id == id)
}

fn kill(id: &str) {
    if let Some(pid) = PIDS.lock().unwrap().remove(id) {
        // /T: yt-dlp spawns ffmpeg, kill the whole tree
        let mut c = std::process::Command::new("taskkill");
        std::os::windows::process::CommandExt::creation_flags(&mut c, binaries::NO_WINDOW);
        c.args(["/PID", &pid.to_string(), "/T", "/F"]).status().ok();
    }
}

/// Set on exit: a tool killed by `shutdown` must not be saved as a failed job, nor the next one started.
static CLOSING: AtomicBool = AtomicBool::new(false);

/// Kills every running tool (app exit). States stay Running and become Queued on next launch.
pub fn shutdown() {
    CLOSING.store(true, Relaxed);
    let ids: Vec<String> = PIDS.lock().unwrap().keys().cloned().collect();
    ids.iter().for_each(|id| kill(id));
}

// ---------- scheduler ----------

pub fn start(app: AppHandle) {
    APP.set(app).ok();
    tauri::async_runtime::spawn(async {
        let mut last_eagle_check = 0;
        loop {
            tokio::select! {
                _ = KICK.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
            let waiting = lock().jobs.iter().any(|j| j.state == State::WaitingEagle);
            if waiting && now_ms() - last_eagle_check > 10_000 {
                last_eagle_check = now_ms();
                if eagle::online().await {
                    with(|q| q.jobs.iter_mut().filter(|j| j.state == State::WaitingEagle).for_each(|j| j.state = State::Queued));
                }
            }
            for id in pick() {
                tauri::async_runtime::spawn(run(id));
            }
        }
    });
}

/// Marks the jobs that may start now as Running and returns their ids.
/// Only writes when something starts: `with` wakes the scheduler, so writing on every tick would spin.
fn pick() -> Vec<String> {
    let now = now_ms();
    let max = setting("maxConcurrent").as_i64().unwrap_or(6).clamp(1, 10) as usize;
    let mut next = NEXT_IN_GROUP.lock().unwrap();
    let ids: Vec<(String, Option<String>)> = {
        let q = lock();
        if q.paused_all || now < q.paused_until {
            return vec![];
        }
        let mut free = max.saturating_sub(q.jobs.iter().filter(|j| j.state == State::Running).count());
        let mut groups = std::collections::HashSet::new();
        let mut ids = vec![];
        for j in q.jobs.iter().filter(|j| j.state == State::Queued && !j.group) {
            if free == 0 {
                break;
            }
            if let Some(p) = &j.parent {
                // one start per group per spacing window
                if next.get(p).is_some_and(|t| now < *t) || !groups.insert(p) {
                    continue;
                }
            }
            ids.push((j.id.clone(), j.parent.clone()));
            free -= 1;
        }
        ids
    };
    if ids.is_empty() {
        return vec![];
    }
    with(|q| {
        for (id, parent) in &ids {
            if let Some(j) = job_mut(q, id) {
                j.state = State::Running;
                j.error.clear();
            }
            if let Some(p) = parent {
                next.insert(p.clone(), now + 2000 + now % 3000);
            }
        }
    });
    ids.into_iter().map(|(id, _)| id).collect()
}

pub(crate) enum Stop {
    Failed(String),
    /// The site said "slow down" (or e-hentai's quota ran out): requeue, pause, retry later. The text says why.
    RateLimited(String),
    EagleOffline,
    Cancelled, // user paused or removed it
}

async fn run(id: String) {
    loop {
        let Some(job) = lock().jobs.iter().find(|j| j.id == id).cloned() else { return };
        if job.state != State::Running {
            return;
        }
        let Some(step) = job.steps.get(job.step).cloned() else {
            with(|q| {
                if let Some(j) = job_mut(q, &id) {
                    j.state = State::Done;
                    j.progress = 1.0;
                    j.detail.clear();
                }
                q.backoff_min = 0;
            });
            return;
        };
        let mut replace_outputs = false;
        let result = match step {
            Step::Run { label, bin, args, parser, outputs, duration, replace } => {
                replace_outputs = replace;
                // one GPU upscale at a time (rembg serialises on its own session lock)
                static GPU: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
                // LibreOffice instances sharing one profile hand work to each other: one at a time too
                let _gpu = if bin.starts_with("realesrgan") || bin == "soffice.exe" { Some(GPU.lock().await) } else { None };
                let last = job.outputs.last().cloned().unwrap_or_default();
                let fill = |s: &String| fill_placeholders(s, &last);
                let args: Vec<String> = args.iter().map(fill).collect();
                let outputs: Vec<String> = outputs.iter().map(fill).collect();
                let mut ran = run_tool(&id, &label, &bin, &args, parser, duration).await;
                // YouTube Music refuses a song now and then: a second run gets only the missing ones
                if parser == Parser::SpotDl && matches!(ran, Err(Stop::Failed(_))) {
                    ran = run_tool(&id, &label, &bin, &args, parser, duration).await;
                }
                ran.map(|mut found| {
                    found.extend(outputs);
                    found
                })
            }
            Step::Eagle { keep } => eagle_step(&job, keep).await.map(|_| vec![]),
            Step::Delete { paths } => {
                let last = job.outputs.last().cloned().unwrap_or_default();
                for p in paths.iter().map(|p| PathBuf::from(fill_placeholders(p, &last))) {
                    if p.is_dir() { std::fs::remove_dir_all(&p).ok(); } else { std::fs::remove_file(&p).ok(); }
                }
                Ok(vec![])
            }
            Step::Lyrics { prefer } => {
                let last = job.outputs.last().cloned().unwrap_or_default();
                tick(&id, 0.0, "Adding lyrics".into());
                let note = match crate::lyrics::embed(&last, &prefer) {
                    Ok(Some(lang)) => format!("Lyrics: {lang}"),
                    Ok(None) => "No official lyrics".to_string(),
                    Err(e) => format!("Lyrics skipped: {e}"),
                };
                log_line(&id, &note);
                if let Some(j) = job_mut(&mut lock(), &id) {
                    j.note = note;
                }
                Ok(vec![])
            }
            Step::Mediafire { posts, folder } => {
                tick(&id, 0.0, "Looking for MediaFire links".into());
                let (saved, failed) = crate::mediafire::download_all(&posts, &folder, |p, d| tick(&id, p, d)).await;
                for f in &failed {
                    log_line(&id, &format!("MediaFire failed: {f}"));
                }
                if !saved.is_empty() || !failed.is_empty() {
                    let note = [(!saved.is_empty()).then(|| format!("{} from MediaFire", saved.len())), (!failed.is_empty()).then(|| format!("{} MediaFire failed", failed.len()))];
                    if let Some(j) = job_mut(&mut lock(), &id) {
                        j.note = [j.note.clone()].into_iter().filter(|n| !n.is_empty()).chain(note.into_iter().flatten()).collect::<Vec<_>>().join(" · ");
                    }
                }
                Ok(saved)
            }
            Step::Vectorize { input, output, mode, detail } => {
                let last = job.outputs.last().cloned().unwrap_or_default();
                let input = fill_placeholders(&input, &last);
                tick(&id, 0.0, "Tracing to SVG".into());
                log_line(&id, &format!("> Tracing to SVG ({mode}, {detail} detail): {input}"));
                let out = output.clone();
                match tokio::task::spawn_blocking(move || crate::vector::trace(&input, &out, &mode, &detail)).await {
                    Ok(Ok(())) => Ok(vec![output]),
                    Ok(Err(e)) => Err(Stop::Failed(e)),
                    Err(e) => Err(Stop::Failed(e.to_string())),
                }
            }
            Step::Audible { asin, title, author, duration, folder } => {
                crate::audible::download_book(&id, &asin, &title, &author, duration, &folder).await
            }
            Step::Rembg { model, input, output, background, crop, gentle } => {
                tick(&id, 0.0, "Removing background".into());
                log_line(&id, &format!("> Removing background: model {model}, {input}"));
                crate::rembg::remove(&model, &input, &output, &background, crop, gentle)
                    .await
                    .map(|device| {
                        if let Some(j) = job_mut(&mut lock(), &id) {
                            j.note = device.to_string();
                        }
                        log_line(&id, &format!("Done on {device}: {output}"));
                        vec![output]
                    })
                    .map_err(Stop::Failed)
            }
        };
        let ok = with(|q| {
            let rate_limited = match &result { Err(Stop::RateLimited(why)) => Some(why.clone()), _ => None };
            let Some(j) = job_mut(q, &id) else { return false };
            match result {
                Ok(found) => {
                    if replace_outputs {
                        // e.g. converted mp4 supersedes the downloaded mkv
                        j.outputs.iter().filter(|o| !found.contains(o)).for_each(|o| drop(std::fs::remove_file(o)));
                        j.outputs.clear();
                    }
                    j.outputs.extend(found);
                    j.in_eagle |= matches!(j.steps[j.step], Step::Eagle { .. });
                    j.step += 1;
                    j.progress = 0.0;
                    return true;
                }
                Err(Stop::Failed(e)) if j.state == State::Running => {
                    j.state = State::Failed;
                    j.error = e;
                }
                Err(Stop::RateLimited(_)) => j.state = State::Queued,
                Err(Stop::EagleOffline) => j.state = State::WaitingEagle,
                _ => {}
            }
            j.detail.clear();
            if let Some(why) = rate_limited {
                q.backoff_min = if q.backoff_min == 0 { 1 } else { (q.backoff_min * 2).min(15) }; // 1, 2, 4, 8, 15 min
                q.paused_until = now_ms() + q.backoff_min * 60_000;
                q.pause_reason = why;
            }
            false
        });
        if !ok {
            return;
        }
    }
}

/// Byte lines split on '\n' or '\r' (progress bars redraw with '\r'), decoded later with
/// lossy UTF-8 so one bad byte never ends the read loop. Empty lines are skipped.
struct Lines<R> {
    r: R,
    buf: Vec<u8>,
    eof: bool,
}

impl<R: tokio::io::AsyncRead + Unpin> Lines<R> {
    fn new(r: R) -> Self {
        Self { r, buf: vec![], eof: false }
    }

    async fn next(&mut self) -> Option<Vec<u8>> {
        use tokio::io::AsyncReadExt;
        loop {
            if let Some(i) = self.buf.iter().position(|&b| b == b'\n' || b == b'\r') {
                let mut line: Vec<u8> = self.buf.drain(..=i).collect();
                line.pop();
                if line.is_empty() {
                    continue;
                }
                return Some(line);
            }
            if self.eof {
                return (!self.buf.is_empty()).then(|| std::mem::take(&mut self.buf));
            }
            let mut chunk = [0u8; 8192];
            match self.r.read(&mut chunk).await {
                Ok(0) | Err(_) => self.eof = true,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }
}

/// Last "42.5%" / "42,5%" in a line (tqdm bars: " 42%|████  | 3/7 [...]").
fn percent(line: &str) -> Option<f64> {
    let end = line.rfind('%')?;
    let start = line[..end].rfind(|c: char| !(c.is_ascii_digit() || c == '.' || c == ',')).map_or(0, |i| i + 1);
    line[start..end].replace(',', ".").parse().ok()
}

/// `{last}` = previous step's last output file, `{last_noext}` = same without extension.
fn fill_placeholders(s: &str, last: &str) -> String {
    let noext = std::path::Path::new(last).with_extension("");
    s.replace("{last_noext}", &noext.to_string_lossy()).replace("{last}", last)
}

fn tick(id: &str, progress: f64, detail: String) {
    let mut q = lock();
    if let Some(j) = job_mut(&mut q, id) {
        j.progress = progress;
        j.detail = detail.clone();
    }
    drop(q);
    if let Some(app) = APP.get() {
        app.emit("job", serde_json::json!({ "id": id, "progress": progress, "detail": detail })).ok();
    }
}

fn human_bytes(b: f64) -> String {
    if b >= 1_073_741_824.0 { format!("{:.1} GB", b / 1_073_741_824.0) } else { format!("{:.1} MB", b / 1_048_576.0) }
}

fn clock(secs: f64) -> String {
    let s = secs as i64;
    if s >= 3600 { format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60) } else { format!("{}:{:02}", s / 60, s % 60) }
}

/// Runs one tool step; Ok(output files it reported).
/// spotDL --simple-tui prints "<song>: <stage>"; share of the song done at each stage.
const SPOTDL_STAGES: [(&str, f64); 6] =
    [("Searching for song", 0.1), ("Getting audio meta", 0.2), ("Downloading", 0.3), ("Embedding metadata", 0.9), ("Done", 1.0), ("Skipped", 1.0)];

pub(crate) async fn run_tool(id: &str, label: &str, bin: &str, args: &[String], parser: Parser, duration: f64) -> Result<Vec<String>, Stop> {
    if CLOSING.load(Relaxed) {
        return Err(Stop::Cancelled);
    }
    let mut child = binaries::command(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Stop::Failed(format!("Could not start {bin}: {e}")))?;
    if let Some(pid) = child.id() {
        PIDS.lock().unwrap().insert(id.into(), pid);
    }
    let mut out = Lines::new(child.stdout.take().unwrap());
    let mut err = Lines::new(child.stderr.take().unwrap());
    let (mut out_done, mut err_done) = (false, false);
    let mut files = vec![];
    let mut error_line = String::new(); // last "ERROR: ..." line
    let mut last_line = String::new(); // fallback for tools without an ERROR prefix (ffmpeg)
    let mut rate_limited: Option<String> = None;
    let mut last_tick = 0;
    let mut count = 0u32; // GalleryDl files seen
    let mut skipped = 0u32; // GalleryDl files already downloaded (archive or on disk)
    let mut pending = 0u32; // GalleryDl files the site lists but hasn't imported yet (kemono mirrors)
    // Percent: tools that print one bar per pass (Demucs: "a bag of 4 models" = 4 bars per track) move one bar 0-100%
    let (mut bars, mut pass, mut prev) = (1u32, 0u32, 0f64);
    // only tools that talk to sites can be rate-limited; local ones (Demucs, Whisper, Real-ESRGAN, FFmpeg) never are
    let networked = !matches!(parser, Parser::Percent | Parser::Ffmpeg);
    let mut stages: HashMap<String, f64> = HashMap::new(); // SpotDl: song -> share done
    let mut lost = 0u32; // SpotDl: songs it gave up on
    tick(id, 0.0, label.into());
    log_line(id, &format!("> {label}: {bin} {}", args.join(" ")));

    while !(out_done && err_done) {
        let line = tokio::select! {
            l = out.next(), if !out_done => l.or_else(|| { out_done = true; None }),
            l = err.next(), if !err_done => l.or_else(|| { err_done = true; None }),
        };
        let Some(line) = line else { continue };
        let line = String::from_utf8_lossy(&line);
        let line = line.trim();
        if parser == Parser::GalleryDl && line.contains("Incomplete/Missing file import") {
            pending += 1;
        }
        if parser == Parser::SpotDl && spotdl_lost(line) {
            lost += 1;
        }
        if let Some(f) = line.strip_prefix("[file] ") {
            files.push(f.to_string());
            continue;
        }
        let lower = line.to_lowercase();
        if networked && rate_limited.is_none() {
            // e-hentai: the image quota or the GP for originals ran out; both come back with time
            rate_limited = if lower.contains("image limit exceeded") || lower.contains("image limit reached") {
                Some("E-Hentai image limit reached: it refills over time".into())
            } else if lower.contains("not enough gp") {
                Some("Not enough E-Hentai GP for original images: they come back over time".into())
            } else if ["http error 429", "429 too many requests", "sign in to confirm you", "rate-limit", "rate limit"].iter().any(|s| lower.contains(s)) {
                Some(String::new())
            } else {
                None
            };
        }
        // console log: everything except progress-bar noise (template ticks, ffmpeg key=value, bare %)
        let noise = line.is_empty()
            || line.starts_with("[hermes]")
            || (parser == Parser::Twitch && line.starts_with("[download]"))
            || (matches!(parser, Parser::Ffmpeg | Parser::YtDlp) && ffmpeg_progress(line))
            || (parser == Parser::Percent && percent(line).is_some() && (line.contains("ETA ") || line.len() < 120 && !line.contains(':')));
        if !noise {
            log_line(id, line);
        }
        if let Some(e) = line.strip_prefix("ERROR: ") {
            // FFmpeg's exit code for HTTP 403, all yt-dlp says when a clip's link is refused
            error_line = if e.contains("code 3436169992") { "The site refused the download (HTTP 403). Retry, and check that yt-dlp is up to date in Binaries.".into() } else { e.to_string() };
        } else if let Some((_, e)) = line.split_once("][error] ") {
            error_line = e.to_string(); // gallery-dl: "[download][error] Failed to download ..."
            if parser == Parser::GalleryDl && e.starts_with("Failed to download ") {
                count += 1;
            }
        } else if !line.is_empty() && !line.starts_with("[hermes]") && !line.contains('=') {
            // ffmpeg ends with "Error opening input files: …": the line before it names the file
            if !(line.starts_with("Error opening input files") && last_line.starts_with("Error opening input file ")) {
                last_line = line.to_string();
            }
        }
        let update = match parser {
            // a clip (From / To): FFmpeg does the download, `duration` = its length (0 = unknown)
            Parser::YtDlp if line.starts_with("out_time_us=") => {
                let done = line["out_time_us=".len()..].parse::<f64>().unwrap_or(0.0).max(0.0) / 1e6;
                let pct = if duration > 0.0 { (done / duration).min(1.0) } else { 0.0 };
                Some((pct, if duration > 0.0 { format!("{label} clip {:.0}%", pct * 100.0) } else { format!("{label} clip · {}", clock(done)) }))
            }
            Parser::YtDlp => line.strip_prefix("[hermes] ").and_then(|p| {
                let v: Vec<f64> = p.split(' ').map(|x| x.parse().unwrap_or(f64::NAN)).collect();
                let (done, total, est, speed, eta) = (v[0], v[1], v[2], v[3], v[4]);
                let total = if total.is_nan() { est } else { total };
                let pct = if total > 0.0 { done / total } else { 0.0 };
                let mut d = format!("{label} {:.0}%", pct * 100.0);
                if speed.is_finite() { d += &format!(" · {}/s", human_bytes(speed)) }
                if eta.is_finite() { d += &format!(" · {}", clock(eta)) }
                Some((pct, d))
            }),
            Parser::Ffmpeg => line.strip_prefix("out_time_us=").and_then(|us| {
                let pct = (us.parse::<f64>().ok()? / 1e6 / duration.max(0.001)).clamp(0.0, 1.0);
                Some((pct, format!("{label} {:.0}%", pct * 100.0)))
            }),
            Parser::Plain => (!line.is_empty()).then(|| (0.0, format!("{label} · {line}"))),
            Parser::GalleryDl => {
                let was_skipped = line.strip_prefix("# ");
                let path = was_skipped.unwrap_or(line);
                let b = path.as_bytes();
                let is_path = b.len() > 3 && b[1] == b':' && b[2] == b'\\';
                // A skipped file still on disk came from an earlier interrupted run and still needs
                // its Eagle import; skipped files already imported were deleted, so they don't count.
                if is_path && (was_skipped.is_none() || std::path::Path::new(path).exists()) {
                    files.push(path.to_string());
                }
                is_path.then(|| {
                    let name = std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    count += 1;
                    if was_skipped.is_some() {
                        skipped += 1;
                    }
                    let new = count - skipped;
                    // "12 new · 30 already downloaded": re-running a gallery shows what it skips, not a stall
                    let had = if skipped > 0 { format!(" · {skipped} already downloaded") } else { String::new() };
                    if duration < 0.0 {
                        // total unknown (no preview read): at most |duration| files
                        return (count as f64 / (-duration).max(count as f64), format!("{label} · {new} new{had} · {name}"));
                    }
                    let total = duration.max(count as f64);
                    (count as f64 / total, format!("{label} {count} / {total:.0}{had} · {name}"))
                })
            }
            Parser::Percent => {
                if let Some(n) = lower.split("bag of ").nth(1).and_then(|r| r.split(' ').next()).and_then(|n| n.parse::<u32>().ok()) {
                    bars = n.max(1);
                }
                percent(line).map(|p| {
                    if p + 20.0 < prev {
                        pass += 1; // a new bar started
                        bars = bars.max(pass + 1);
                    }
                    prev = p;
                    let total = ((pass as f64 + p / 100.0) / bars as f64 * 100.0).min(100.0);
                    let of = if bars > 1 { format!(" · pass {} of {bars}", pass + 1) } else { String::new() };
                    (total / 100.0, format!("{label} {total:.0}%{of}"))
                })
            }
            Parser::Twitch => line.strip_prefix("[download]").and_then(|rest| {
                let pct = percent(rest.split(" of ").next()?)?;
                let frag = rest.split("(frag ").nth(1).and_then(|f| f.split(')').next()).map(|f| format!(" · part {f}")).unwrap_or_default();
                let speed = rest.split(" at ").nth(1).and_then(|s| s.split_whitespace().next()).filter(|s| !s.starts_with("0.00")).map(|s| format!(" · {s}")).unwrap_or_default();
                Some((pct / 100.0, format!("{label} {pct:.0}%{frag}{speed}")))
            }),
            Parser::SpotDl => {
                // songs run in parallel and each takes ~20 s: their stages move the bar, not only finished songs
                let finished = line.starts_with("Downloaded ") || line.starts_with("Skipping ");
                let song = if finished { line.split('"').nth(1).unwrap_or_default() } else { line.rsplit_once(": ").map_or("", |(s, _)| s) };
                let weight = if finished {
                    Some(1.0)
                } else {
                    SPOTDL_STAGES.iter().find(|(stage, _)| line.ends_with(stage)).map(|&(_, w)| w)
                };
                weight.filter(|_| !song.is_empty()).map(|w| {
                    let e = stages.entry(song.to_string()).or_insert(0.0);
                    *e = f64::max(*e, w);
                    let done = stages.values().filter(|&&v| v >= 1.0).count();
                    let total = duration.max(stages.len() as f64);
                    (stages.values().sum::<f64>() / total, format!("{label} {done} / {total:.0} · {song}"))
                })
            }
        };
        if let Some((pct, detail)) = update {
            if now_ms() - last_tick > 200 {
                last_tick = now_ms();
                tick(id, pct, detail);
            }
        }
    }
    let status = child.wait().await;
    PIDS.lock().unwrap().remove(id);
    let still_running = lock().jobs.iter().any(|j| j.id == id && j.state == State::Running);
    if !still_running {
        return Err(Stop::Cancelled);
    }
    // a warning about rate limits in a run that worked (e.g. Hugging Face's "higher rate limits" hint) is not one
    if let Some(why) = rate_limited.filter(|_| !matches!(status, Ok(ref s) if s.success())) {
        return Err(Stop::RateLimited(why));
    }
    if parser == Parser::GalleryDl && (skipped > 0 || pending > 0) {
        // kemono mirrors (pawchive…): "Incomplete/Missing file import" = the site hasn't copied that file yet
        let note = [(skipped > 0).then(|| format!("{skipped} already downloaded")), (pending > 0).then(|| format!("{pending} not on the site yet (try again later)"))];
        let note = note.into_iter().flatten().collect::<Vec<_>>().join(" · ");
        with(|q| if let Some(j) = job_mut(q, id) { j.note = note });
    }
    // spotDL exits with 0 even when songs are missing
    if lost > 0 && matches!(status, Ok(ref s) if s.success()) {
        let mut names: Vec<&str> = stages.iter().filter(|(_, v)| **v < 1.0).map(|(s, _)| s.as_str()).collect();
        names.sort();
        // long names wrap in spotDL's output and can't be read back: then only the number
        let which = if names.len() == lost as usize { format!(": {}{}", names[..names.len().min(3)].join(", "), if names.len() > 3 { "…" } else { "" }) } else { String::new() };
        return Err(Stop::Failed(format!("{lost} of {:.0} songs not downloaded{which}. Retry gets only the missing ones.", duration.max(lost as f64))));
    }
    match status {
        Ok(s) if s.success() => Ok(files),
        Ok(s) => Err(Stop::Failed(
            [error_line, last_line].into_iter().find(|l| !l.is_empty()).unwrap_or(format!("{bin} exited with {s}")),
        )),
        Err(e) => Err(Stop::Failed(e.to_string())),
    }
}

/// spotDL's --print-errors summary, one per song: "https://open.spotify.com/track/<id> - AudioProviderError: …".
fn spotdl_lost(line: &str) -> bool {
    line.strip_prefix("https://open.spotify.com/track/").and_then(|r| r.split_once(' ')).is_some_and(|(_, why)| why.starts_with('-'))
}

#[cfg(test)]
mod tests {
    #[test]
    fn spotdl_reports_lost_songs() {
        assert!(super::spotdl_lost("https://open.spotify.com/track/2DAZakhs7RRCoM6pvLpUEz - AudioProviderError:"));
        assert!(super::spotdl_lost("https://open.spotify.com/track/2DAZakhs7RRCoM6pvLpUEz -"));
        assert!(!super::spotdl_lost("https://open.spotify.com/track/2DAZakhs7RRCoM6pvLpUEz"));
        assert!(!super::spotdl_lost("https://music.youtube.com/watch?v=dBLzh47wdrU"));
    }
}

/// "frame=12", "speed= 1.5x"…: the key=value lines of FFmpeg's `-progress`.
fn ffmpeg_progress(line: &str) -> bool {
    line.split_once('=').is_some_and(|(k, _)| !k.is_empty() && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
}

async fn eagle_step(job: &Job, keep: bool) -> Result<(), Stop> {
    if !eagle::online().await {
        return Err(Stop::EagleOffline);
    }
    let files: Vec<PathBuf> = job.outputs.iter().map(PathBuf::from).filter(|p| p.exists()).collect();
    if files.is_empty() {
        return Err(Stop::Failed("No output file to send to Eagle".into()));
    }
    for (i, f) in files.iter().enumerate() {
        tick(&job.id, i as f64 / files.len() as f64, "Importing to Eagle".into());
        log_line(&job.id, &format!("Eagle: importing {}", f.display()));
        eagle::add(f, &job.eagle).await.map_err(Stop::Failed)?;
        if !keep {
            std::fs::remove_file(f).ok();
        }
    }
    Ok(())
}

// ---------- commands ----------

#[tauri::command]
pub fn queue_get() -> Queue {
    lock().clone()
}

#[tauri::command]
pub fn queue_add(jobs: Vec<NewJob>) -> Vec<String> {
    fn make(n: NewJob, parent: Option<String>, out: &mut Vec<Job>) -> String {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = format!("{}-{}", now_ms(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let group = !n.children.is_empty();
        out.push(Job {
            id: id.clone(),
            module: n.module,
            title: n.title,
            pill: n.pill,
            parent,
            group,
            steps: n.steps,
            step: 0,
            state: State::Queued,
            progress: 0.0,
            detail: String::new(),
            error: String::new(),
            outputs: n.outputs,
            eagle: n.eagle,
            in_eagle: false,
            source: n.source,
            note: String::new(),
            log: vec![],
        });
        for c in n.children {
            make(c, Some(id.clone()), out);
        }
        id
    }
    let mut new = vec![];
    let ids = jobs.into_iter().map(|n| make(n, None, &mut new)).collect();
    with(|q| q.jobs.extend(new));
    ids
}

/// pause | resume | retry | remove | keep ("Keep in folder": skip the Eagle import).
/// On a group it applies to all its children.
#[tauri::command]
pub fn queue_action(id: String, action: String) -> Result<(), String> {
    let ids: Vec<String> = {
        let q = lock();
        q.jobs.iter().filter(|j| j.id == id || j.parent.as_deref() == Some(&id)).map(|j| j.id.clone()).collect()
    };
    with(|q| {
        for j in q.jobs.iter_mut().filter(|j| ids.contains(&j.id)) {
            use State::*;
            j.state = match (action.as_str(), j.state) {
                ("pause", Queued | Running | WaitingEagle) => Paused,
                ("resume", Paused) | ("retry", Failed | WaitingEagle) => Queued,
                ("keep", WaitingEagle) => Done,
                _ => j.state,
            };
            if j.state != Running {
                j.detail.clear();
            }
        }
        if action == "remove" {
            q.jobs.retain(|j| !ids.contains(&j.id));
        }
    });
    if matches!(action.as_str(), "pause" | "remove") {
        ids.iter().for_each(|i| kill(i));
    }
    Ok(())
}

#[tauri::command]
pub fn queue_pause_all(paused: bool) {
    let running: Vec<String> = with(|q| {
        q.paused_all = paused;
        let mut running = vec![];
        for j in q.jobs.iter_mut() {
            match (paused, j.state) {
                (true, State::Running) => {
                    running.push(j.id.clone());
                    j.state = State::Paused;
                }
                (true, State::Queued) => j.state = State::Paused,
                (false, State::Paused) => j.state = State::Queued,
                _ => {}
            }
        }
        running
    });
    running.iter().for_each(|i| kill(i));
}

#[tauri::command]
pub fn queue_clear_finished() {
    with(|q| {
        q.jobs.retain(|j| j.state != State::Done || j.group);
        let parents: Vec<String> = q.jobs.iter().filter_map(|j| j.parent.clone()).collect();
        q.jobs.retain(|j| !j.group || parents.contains(&j.id));
    });
}

/// Console lines of one job (opened console in the UI).
#[tauri::command]
pub fn queue_log(id: String) -> Vec<String> {
    lock().jobs.iter().find(|j| j.id == id).map(|j| j.log.clone()).unwrap_or_default()
}

/// The tool's "Clear" button: removes all of a module's jobs that aren't running right now.
#[tauri::command]
pub fn queue_clear_module(module: String) {
    with(|q| {
        let gone: Vec<String> = q.jobs.iter().filter(|j| j.module == module && j.state != State::Running).map(|j| j.id.clone()).collect();
        // a group stays while one of its children is still running
        let busy: Vec<String> = q.jobs.iter().filter(|j| j.state == State::Running).filter_map(|j| j.parent.clone()).collect();
        q.jobs.retain(|j| !gone.contains(&j.id) || busy.contains(&j.id));
    });
}

/// Ends a rate-limit cooldown early.
#[tauri::command]
pub fn queue_resume_now() {
    with(|q| q.paused_until = 0);
}
