//! Windows notification from a portable exe. Toasts need an app registered in the Start menu; the older tray
//! balloon doesn't, and Windows 10/11 draws it as a normal notification named after the exe.
use std::{ptr::null_mut, sync::Mutex, time::Duration};
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Shell::{NIF_ICON, NIF_INFO, NIF_TIP, NIIF_LARGE_ICON, NIIF_USER, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW, Shell_NotifyIconW},
        WindowsAndMessaging::LoadIconW,
    },
};

/// Copies `s` into a fixed UTF-16 field, cut to fit, always NUL-terminated, never half a surrogate pair.
fn put(dest: &mut [u16], s: &str) {
    let mut n = 0;
    for c in s.chars() {
        if n + c.len_utf16() >= dest.len() {
            break;
        }
        c.encode_utf16(&mut dest[n..]);
        n += c.len_utf16();
    }
    dest[n] = 0;
}

/// Shows the notification and flashes the taskbar button. False = Windows refused it.
#[tauri::command]
pub async fn notify(window: tauri::WebviewWindow, title: String, body: String) -> Result<bool, String> {
    static ONE: Mutex<()> = Mutex::new(());
    window.request_user_attention(Some(tauri::UserAttentionType::Informational)).ok();
    let hwnd = window.hwnd().map_err(crate::net::err)?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || {
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner()); // one tray icon: a second one waits its turn
        // SAFETY: plain Win32 calls; the struct is zeroed, sized and outlives every call
        unsafe {
            let mut d: NOTIFYICONDATAW = std::mem::zeroed();
            d.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
            d.hWnd = hwnd as _;
            d.uID = 1;
            d.uFlags = NIF_ICON | NIF_TIP;
            d.hIcon = LoadIconW(GetModuleHandleW(null_mut()), 32512 as _); // the exe's own icon
            put(&mut d.szTip, "Hermes");
            if Shell_NotifyIconW(NIM_ADD, &d) == 0 {
                return false;
            }
            d.uFlags = NIF_INFO;
            d.dwInfoFlags = NIIF_USER | NIIF_LARGE_ICON;
            put(&mut d.szInfoTitle, &title);
            put(&mut d.szInfo, &body);
            let shown = Shell_NotifyIconW(NIM_MODIFY, &d) != 0;
            std::thread::sleep(Duration::from_secs(8)); // removing the icon removes the notification too
            Shell_NotifyIconW(NIM_DELETE, &d);
            shown
        }
    })
    .await
    .map_err(crate::net::err)
}

#[cfg(test)]
mod tests {
    #[test]
    fn text_is_cut_to_fit() {
        let mut b = [9u16; 5];
        super::put(&mut b, "ab😀cd");
        assert_eq!(b, [97, 98, 0xD83D, 0xDE00, 0]);
        super::put(&mut b, "abc😀");
        assert_eq!(b[..4], [97, 98, 99, 0]);
    }
}
