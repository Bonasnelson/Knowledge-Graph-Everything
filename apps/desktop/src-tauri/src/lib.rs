//! Graph Studio's native side. The page (the same one the web app serves) asks for a few things it cannot
//! or should not do itself: read a folder the person picked, save an export, keep the model key, and send
//! model requests. Everything else, including building the graph, happens in the page's worker.

pub mod export;
pub mod folder;
pub mod keys;
pub mod llm;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use keys::KeyStore;

/// Where the person chooses folders and files. Behind a trait so tests need no window.
pub trait Chooser: Send + Sync {
    fn pick_folder(&self, title: &str) -> Option<PathBuf>;
    fn pick_zip_path(&self, suggested_name: &str) -> Option<PathBuf>;
}

#[derive(Clone)]
pub struct AppState {
    grant: Arc<Mutex<folder::Grant>>,
    keys: Arc<dyn KeyStore>,
    chooser: Arc<dyn Chooser>,
    http: Option<reqwest::Client>,
}

impl AppState {
    pub fn new(keys: Arc<dyn KeyStore>, chooser: Arc<dyn Chooser>) -> Self {
        AppState { grant: Arc::new(Mutex::new(folder::Grant::default())), keys, chooser, http: llm::client().ok() }
    }

    /// Ask for a folder, list it and remember what the page may read. `None` when the person cancels.
    pub fn pick_folder(&self) -> Result<Option<folder::Listing>, String> {
        let Some(dir) = self.chooser.pick_folder("Choose a folder to turn into a graph") else { return Ok(None) };
        let (listing, grant) = folder::list_folder(&dir, folder::MAX_FILES)?;
        // A new pick replaces the old one: the page can no longer read the earlier folder.
        *self.grant.lock().map_err(|_| "Internal error.".to_string())? = grant;
        Ok(Some(listing))
    }

    pub fn read_file(&self, path: &str) -> Result<Vec<u8>, String> {
        self.grant.lock().map_err(|_| "Internal error.".to_string())?.read(path, folder::MAX_READ_BYTES)
    }

    /// Save an export: `mode` is `folder` (unpack into a new folder) or `zip` (the zip as it is). Returns where it went.
    pub fn save_export(&self, bytes: &[u8], name: &str, mode: &str) -> Result<Option<String>, String> {
        match mode {
            "folder" => {
                let Some(parent) = self.chooser.pick_folder("Choose where to put the export folder") else { return Ok(None) };
                Ok(Some(export::extract_zip(bytes, &parent, name)?.display().to_string()))
            }
            "zip" => {
                let file = if name.ends_with(".zip") { name.to_string() } else { format!("{name}.zip") };
                let Some(path) = self.chooser.pick_zip_path(&file) else { return Ok(None) };
                export::write_zip(bytes, &path)?;
                Ok(Some(path.display().to_string()))
            }
            _ => Err("Unknown way to save.".to_string()),
        }
    }

    pub fn key_status(&self) -> Result<bool, String> {
        Ok(self.keys.get()?.is_some())
    }
    pub fn key_save(&self, key: &str) -> Result<(), String> {
        self.keys.set(key)
    }
    pub fn key_clear(&self) -> Result<(), String> {
        self.keys.clear()
    }

    pub async fn llm_request(&self, request: llm::LlmRequest) -> Result<llm::LlmReply, String> {
        let key = self.keys.get()?.ok_or_else(|| "No model key is saved. Add one in the model dialog.".to_string())?;
        let prepared = llm::prepare(&request, &key)?;
        let http = self.http.as_ref().ok_or_else(|| "The network client is not available.".to_string())?;
        llm::send(http, &prepared).await
    }
}

/// A header value sent as `encodeURIComponent` text, back to plain text.
pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

mod commands {
    use super::*;
    use tauri::State;

    // The dialogs block until the person answers, so they run off the async threads.
    #[tauri::command]
    pub async fn pick_folder(state: State<'_, AppState>) -> Result<Option<folder::Listing>, String> {
        let state = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || state.pick_folder()).await.map_err(|_| "Internal error.".to_string())?
    }

    #[tauri::command]
    pub fn read_file(path: String, state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
        state.read_file(&path).map(tauri::ipc::Response::new)
    }

    /// The zip arrives as the raw request body; `x-name` and `x-mode` are headers (the name percent-encoded).
    #[tauri::command]
    pub async fn save_export(request: tauri::ipc::Request<'_>, state: State<'_, AppState>) -> Result<Option<String>, String> {
        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("The export was not sent as bytes.".to_string()) };
        let bytes = bytes.clone();
        let header = |n: &str| request.headers().get(n).and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_default();
        let (name, mode) = (header("x-name"), header("x-mode"));
        let state = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || state.save_export(&bytes, &name, &mode)).await.map_err(|_| "Internal error.".to_string())?
    }

    #[tauri::command]
    pub fn key_status(state: State<'_, AppState>) -> Result<bool, String> {
        state.key_status()
    }
    #[tauri::command]
    pub fn key_save(key: String, state: State<'_, AppState>) -> Result<(), String> {
        state.key_save(&key)
    }
    #[tauri::command]
    pub fn key_clear(state: State<'_, AppState>) -> Result<(), String> {
        state.key_clear()
    }

    #[tauri::command]
    pub async fn llm_request(request: llm::LlmRequest, state: State<'_, AppState>) -> Result<llm::LlmReply, String> {
        let state = state.inner().clone();
        state.llm_request(request).await
    }
}

/// The real dialogs.
struct NativeChooser(tauri::AppHandle);

impl Chooser for NativeChooser {
    fn pick_folder(&self, title: &str) -> Option<PathBuf> {
        use tauri_plugin_dialog::DialogExt;
        self.0.dialog().file().set_title(title).blocking_pick_folder().and_then(|p| p.into_path().ok())
    }
    fn pick_zip_path(&self, suggested_name: &str) -> Option<PathBuf> {
        use tauri_plugin_dialog::DialogExt;
        self.0.dialog().file().set_title("Save the export").set_file_name(suggested_name).add_filter("Zip file", &["zip"]).blocking_save_file().and_then(|p| p.into_path().ok())
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            use tauri::Manager;
            let state = AppState::new(Arc::new(keys::SystemKeys), Arc::new(NativeChooser(app.handle().clone())));
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::pick_folder,
            commands::read_file,
            commands::save_export,
            commands::key_status,
            commands::key_save,
            commands::key_clear,
            commands::llm_request
        ])
        .run(tauri::generate_context!())
        .expect("error while running Graph Studio");
}

#[cfg(test)]
mod tests {
    use super::*;
    use keys::fake::MemoryKeys;
    use std::fs;
    use std::io::Write;
    use tempfile::tempdir;

    struct Fake {
        folder: Mutex<Option<PathBuf>>,
        zip: Mutex<Option<PathBuf>>,
    }
    impl Chooser for Fake {
        fn pick_folder(&self, _: &str) -> Option<PathBuf> {
            self.folder.lock().unwrap().clone()
        }
        fn pick_zip_path(&self, _: &str) -> Option<PathBuf> {
            self.zip.lock().unwrap().clone()
        }
    }
    fn state(folder: Option<PathBuf>, zip: Option<PathBuf>) -> (AppState, Arc<MemoryKeys>, Arc<Fake>) {
        let keys = Arc::new(MemoryKeys::default());
        let fake = Arc::new(Fake { folder: Mutex::new(folder), zip: Mutex::new(zip) });
        (AppState::new(keys.clone(), fake.clone()), keys, fake)
    }
    fn zip_bytes() -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        w.start_file("graph.json", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(b"{}").unwrap();
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn cancelling_the_dialog_does_nothing_and_keeps_the_earlier_pick() {
        let d = tempdir().unwrap();
        let root = d.path().join("a");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("x.txt"), "x").unwrap();
        let (s, _, fake) = state(Some(root), None);
        assert!(s.pick_folder().unwrap().is_some());
        *fake.folder.lock().unwrap() = None;
        assert!(s.pick_folder().unwrap().is_none());
        assert_eq!(s.read_file("a/x.txt").unwrap(), b"x");
    }

    #[test]
    fn a_new_pick_replaces_the_old_grant() {
        let d = tempdir().unwrap();
        for n in ["a", "b"] {
            fs::create_dir(d.path().join(n)).unwrap();
            fs::write(d.path().join(n).join("f.txt"), n).unwrap();
        }
        let (s, _, fake) = state(Some(d.path().join("a")), None);
        s.pick_folder().unwrap();
        assert!(s.read_file("a/f.txt").is_ok());
        *fake.folder.lock().unwrap() = Some(d.path().join("b"));
        s.pick_folder().unwrap();
        assert!(s.read_file("a/f.txt").is_err(), "the earlier folder is no longer readable");
        assert_eq!(s.read_file("b/f.txt").unwrap(), b"b");
    }

    #[test]
    fn nothing_is_readable_before_a_pick() {
        let (s, _, _) = state(None, None);
        assert!(s.read_file("a/f.txt").is_err());
    }

    #[test]
    fn saves_an_export_as_a_folder_or_a_zip_and_cancel_writes_nothing() {
        let d = tempdir().unwrap();
        let (s, _, _) = state(Some(d.path().to_path_buf()), Some(d.path().join("x.zip")));
        let out = s.save_export(&zip_bytes(), "papers-json.zip", "folder").unwrap().unwrap();
        assert!(PathBuf::from(&out).join("graph.json").is_file());
        assert!(s.save_export(&zip_bytes(), "papers-json", "zip").unwrap().is_some());
        assert!(d.path().join("x.zip").is_file());
        assert!(s.save_export(&zip_bytes(), "x", "elsewhere").is_err());
        let (cancelled, _, _) = state(None, None);
        assert_eq!(cancelled.save_export(&zip_bytes(), "x", "folder").unwrap(), None);
        assert_eq!(cancelled.save_export(&zip_bytes(), "x", "zip").unwrap(), None);
    }

    #[test]
    fn the_key_can_be_saved_checked_and_removed_but_never_read_back() {
        let (s, keys, _) = state(None, None);
        assert!(!s.key_status().unwrap());
        assert!(s.key_save("not a key").is_err());
        s.key_save("  sk-test-value  ").unwrap();
        assert!(s.key_status().unwrap());
        assert_eq!(keys.get().unwrap().unwrap(), "sk-test-value");
        s.key_clear().unwrap();
        assert!(!s.key_status().unwrap());
    }

    #[test]
    fn a_model_request_without_a_key_says_so_before_anything_is_sent() {
        let (s, _, _) = state(None, None);
        let req = llm::LlmRequest { path: "/v1/messages".to_string(), headers: vec![], body: "{}".to_string() };
        assert_eq!(tauri::async_runtime::block_on(s.llm_request(req)).unwrap_err(), "No model key is saved. Add one in the model dialog.");
    }

    #[test]
    fn a_model_request_to_another_path_is_refused_even_with_a_key() {
        let (s, _, _) = state(None, None);
        s.key_save("sk-test-value").unwrap();
        let req = llm::LlmRequest { path: "/v1/files".to_string(), headers: vec![], body: "{}".to_string() };
        let err = tauri::async_runtime::block_on(s.llm_request(req)).unwrap_err();
        assert_eq!(err, "That request is not allowed.");
        assert!(!err.contains("sk-test-value"));
    }

    #[test]
    fn header_text_is_decoded() {
        assert_eq!(percent_decode("r%C3%A9sum%C3%A9%20notes"), "résumé notes");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("a%2"), "a%2");
    }
}
