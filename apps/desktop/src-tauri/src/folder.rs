//! Reading a folder the person picked. The page gets a list of what is inside and may read exactly those
//! files, nothing else: there is no general file access for the page.

use ignore::WalkBuilder;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// Folders that hold dependencies, build output or version control. The same list as the page's reader.
pub const IGNORED_FOLDERS: &[&str] = &[
    "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target", ".kg", ".next", ".svelte-kit", ".venv", "venv", "__pycache__", "coverage", ".cache",
];
pub const MAX_FILES: usize = 5000;
/// The largest single file the page may read (the page's own limit for documents).
pub const MAX_READ_BYTES: u64 = 25 * 1024 * 1024;

/// Files that usually hold credentials. The same list as the page's reader (`src/core/secret-paths.ts`); the page
/// skips them with a reason, and this side refuses to hand them over even if asked.
pub fn is_secret_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    let parts: Vec<&str> = lower.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let Some((name, folders)) = parts.split_last() else { return false };
    folders.contains(&"secrets")
        || [".env", ".npmrc", ".netrc"].contains(name)
        || [".env.", "id_rsa", "id_ed25519", "credentials"].iter().any(|p| name.starts_with(p))
        || [".pem", ".key", ".p12", ".pfx"].iter().any(|e| name.ends_with(e))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Listed {
    /// `<folder name>/<path inside>`, with `/` separators, as a browser would give it.
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub root_name: String,
    pub files: Vec<Listed>,
    /// More files than the cap: the list stops at the cap.
    pub truncated: bool,
    pub ignored_folders: usize,
}

/// What the page may read after a pick: the listed paths and where they are on disk.
#[derive(Debug, Default)]
pub struct Grant {
    root: PathBuf,
    files: HashMap<String, PathBuf>,
}

/// Walk `root`, honouring `.gitignore` and the ignored folders, without following links.
pub fn list_folder(root: &Path, max_files: usize) -> Result<(Listing, Grant), String> {
    let root = root.canonicalize().map_err(|_| "The folder could not be opened.".to_string())?;
    if !root.is_dir() {
        return Err("That is not a folder.".to_string());
    }
    let root_name = root.file_name().and_then(|n| n.to_str()).unwrap_or("folder").to_string();
    let ignored = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&ignored);
    let walker = WalkBuilder::new(&root)
        .hidden(false)
        .parents(false)
        .git_global(false)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(move |entry| {
            let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
            let skip = is_dir && entry.depth() > 0 && entry.file_name().to_str().is_some_and(|n| IGNORED_FOLDERS.contains(&n));
            if skip {
                counter.fetch_add(1, Ordering::Relaxed);
            }
            !skip
        })
        .build();

    let mut files = Vec::new();
    let mut map = HashMap::new();
    let mut truncated = false;
    for entry in walker.flatten() {
        // Only regular files: links are never followed and folders are not listed.
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(&root) else { continue };
        // A name that is not valid text cannot be sent to the page faithfully, so it is left out.
        let Some(relative) = relative.to_str() else { continue };
        if files.len() >= max_files {
            truncated = true;
            break;
        }
        let path = format!("{}/{}", root_name, relative.replace('\\', "/"));
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        map.insert(path.clone(), entry.path().to_path_buf());
        files.push(Listed { path, size });
    }
    Ok((Listing { root_name, files, truncated, ignored_folders: ignored.load(Ordering::Relaxed) }, Grant { root, files: map }))
}

impl Grant {
    /// The bytes of a file that the last pick listed. Anything else, a path with `..`, a file that has become a link
    /// or one that now lies outside the folder is refused.
    pub fn read(&self, path: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
        let Some(on_disk) = self.files.get(path) else {
            return Err("That file is not part of the folder you picked.".to_string());
        };
        if is_secret_path(path) {
            return Err("That file looks like a secret, so it is not handed over.".to_string());
        }
        let meta = std::fs::symlink_metadata(on_disk).map_err(|_| "The file could not be read.".to_string())?;
        if !meta.is_file() {
            return Err("The file could not be read.".to_string());
        }
        // The folder may have changed since the pick: check where the file really is now.
        let real = on_disk.canonicalize().map_err(|_| "The file could not be read.".to_string())?;
        if !real.starts_with(&self.root) {
            return Err("That file is not part of the folder you picked.".to_string());
        }
        if meta.len() > max_bytes {
            return Err("The file is too large.".to_string());
        }
        std::fs::read(&real).map_err(|_| "The file could not be read.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn put(root: &Path, rel: &str, body: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }
    fn paths(l: &Listing) -> Vec<&str> {
        l.files.iter().map(|f| f.path.as_str()).collect()
    }

    #[test]
    fn secret_looking_files_are_listed_but_never_handed_over() {
        let d = tempdir().unwrap();
        let root = d.path().join("proj");
        put(&root, ".env", "TOKEN=1");
        put(&root, "keys/server.PEM", "k");
        put(&root, "secrets/a.txt", "s");
        put(&root, "notes.txt", "n");
        let (list, grant) = list_folder(&root, 100).unwrap();
        assert_eq!(list.files.len(), 4);
        for p in ["proj/.env", "proj/keys/server.PEM", "proj/secrets/a.txt"] {
            assert!(grant.read(p, 1000).unwrap_err().contains("secret"), "{p}");
        }
        assert_eq!(grant.read("proj/notes.txt", 1000).unwrap(), b"n");
    }

    #[test]
    fn the_secret_list_matches_the_page() {
        for p in [".env", "a/.env.local", ".ENV", "a/b.pem", "x.key", "c.p12", "c.pfx", "id_rsa", "a/id_rsa.pub", "id_ed25519", "secrets/a", "a\\Secrets\\b", ".npmrc", ".netrc", "credentials", "aws/credentials.json", "notes/credentials-guide.md"] {
            assert!(is_secret_path(p), "{p}");
        }
        for p in ["", "environment.md", "keys.txt", "secrets.md", "mysecrets/a.txt", "my_id_rsa", "README.md", "a/src.rs"] {
            assert!(!is_secret_path(p), "{p}");
        }
    }

    #[test]
    fn lists_files_with_the_folder_name_first_and_skips_ignored_folders() {
        let d = tempdir().unwrap();
        let root = d.path().join("papers");
        put(&root, "notes.txt", "hello");
        put(&root, "sub/a.ts", "export {}");
        put(&root, "node_modules/x/index.js", "x");
        put(&root, ".git/config", "x");
        put(&root, "sub/dist/out.js", "x");
        let (list, _) = list_folder(&root, 100).unwrap();
        assert_eq!(list.root_name, "papers");
        assert_eq!(paths(&list), vec!["papers/notes.txt", "papers/sub/a.ts"]);
        assert_eq!(list.files[0].size, 5);
        assert_eq!(list.ignored_folders, 3);
        assert!(!list.truncated);
    }

    #[test]
    fn honours_gitignore_even_without_a_repository() {
        let d = tempdir().unwrap();
        let root = d.path().join("proj");
        put(&root, ".gitignore", "*.log\nsecret/\n");
        put(&root, "keep.md", "k");
        put(&root, "run.log", "l");
        put(&root, "secret/key.txt", "s");
        let (list, _) = list_folder(&root, 100).unwrap();
        assert_eq!(paths(&list), vec!["proj/.gitignore", "proj/keep.md"]);
    }

    #[test]
    fn a_parent_gitignore_does_not_hide_the_picked_folder() {
        // The picked folder sits inside a folder whose .gitignore would match everything in it.
        let d = tempdir().unwrap();
        put(d.path(), ".gitignore", "*\n");
        let root = d.path().join("inner");
        put(&root, "a.md", "a");
        let (list, _) = list_folder(&root, 100).unwrap();
        assert_eq!(paths(&list), vec!["inner/a.md"]);
    }

    #[test]
    fn stops_at_the_cap_and_says_so() {
        let d = tempdir().unwrap();
        let root = d.path().join("many");
        for i in 0..7 {
            put(&root, &format!("f{i}.txt"), "x");
        }
        let (list, _) = list_folder(&root, 5).unwrap();
        assert_eq!(list.files.len(), 5);
        assert!(list.truncated);
        let (exact, _) = list_folder(&root, 7).unwrap();
        assert_eq!(exact.files.len(), 7);
        assert!(!exact.truncated);
    }

    #[test]
    fn a_missing_folder_or_a_file_is_refused() {
        let d = tempdir().unwrap();
        assert!(list_folder(&d.path().join("nope"), 10).is_err());
        put(d.path(), "file.txt", "x");
        assert_eq!(list_folder(&d.path().join("file.txt"), 10).unwrap_err(), "That is not a folder.");
    }

    #[test]
    fn reads_listed_files_only() {
        let d = tempdir().unwrap();
        let root = d.path().join("papers");
        put(&root, "notes.txt", "hello");
        put(d.path(), "outside.txt", "secret");
        let (_, grant) = list_folder(&root, 100).unwrap();
        assert_eq!(grant.read("papers/notes.txt", 100).unwrap(), b"hello");
        for bad in ["papers/../outside.txt", "outside.txt", "../outside.txt", "C:/Windows/win.ini", "papers/missing.txt", ""] {
            assert!(grant.read(bad, 100).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn refuses_a_file_over_the_size_limit_and_one_that_was_removed() {
        let d = tempdir().unwrap();
        let root = d.path().join("papers");
        put(&root, "big.txt", "0123456789");
        put(&root, "gone.txt", "x");
        let (_, grant) = list_folder(&root, 100).unwrap();
        assert_eq!(grant.read("papers/big.txt", 9).unwrap_err(), "The file is too large.");
        assert_eq!(grant.read("papers/big.txt", 10).unwrap().len(), 10);
        fs::remove_file(root.join("gone.txt")).unwrap();
        assert!(grant.read("papers/gone.txt", 100).is_err());
    }

    #[test]
    fn a_file_swapped_for_a_link_out_of_the_folder_is_refused() {
        let d = tempdir().unwrap();
        let root = d.path().join("papers");
        put(&root, "notes.txt", "hello");
        put(d.path(), "outside.txt", "secret");
        let (_, grant) = list_folder(&root, 100).unwrap();
        fs::remove_file(root.join("notes.txt")).unwrap();
        // Creating links may need a privilege on Windows; without it there is nothing to test here.
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(d.path().join("outside.txt"), root.join("notes.txt")).is_ok();
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(d.path().join("outside.txt"), root.join("notes.txt")).is_ok();
        if made {
            assert!(grant.read("papers/notes.txt", 100).is_err());
        }
    }

    /// A folder inside the picked one replaced by a link to somewhere else: the file's own entry is a plain file,
    /// so only the check of where it really lives catches it. Junctions need no privilege on Windows.
    #[test]
    fn a_folder_swapped_for_a_link_out_of_the_folder_is_refused() {
        let d = tempdir().unwrap();
        let root = d.path().join("papers");
        put(&root, "sub/a.txt", "inside");
        put(d.path(), "elsewhere/a.txt", "secret");
        let (_, grant) = list_folder(&root, 100).unwrap();
        assert_eq!(grant.read("papers/sub/a.txt", 100).unwrap(), b"inside");
        fs::remove_dir_all(root.join("sub")).unwrap();
        #[cfg(windows)]
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(root.join("sub")).arg(d.path().join("elsewhere")).output().map(|o| o.status.success()).unwrap_or(false);
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(d.path().join("elsewhere"), root.join("sub")).is_ok();
        assert!(made, "could not create the link this test needs");
        assert_eq!(grant.read("papers/sub/a.txt", 100).unwrap_err(), "That file is not part of the folder you picked.");
    }
}
