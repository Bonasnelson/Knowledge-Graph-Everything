//! Saving an export. The page builds the zip (the same bytes the web app downloads); this turns it into files
//! in a folder the person chose. The zip comes from our own page, but the checks are the same as for any
//! zip: no path may leave the target folder, nothing is overwritten, and sizes are capped.

use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_ENTRIES: usize = 20_000;
pub const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

const RESERVED: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// A safe folder name made from the export's name: letters, digits, `-`, `_`, `.` and spaces.
pub fn safe_folder_name(raw: &str) -> String {
    let stem = raw.strip_suffix(".zip").unwrap_or(raw);
    let cleaned: String = stem.chars().map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | ' ') { c } else { '-' }).collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '-' || c == ' ').to_string();
    if cleaned.is_empty() || RESERVED.contains(&cleaned.to_lowercase().as_str()) {
        "graph-export".to_string()
    } else {
        cleaned
    }
}

/// The entry's path as clean segments, or why it is refused.
fn clean_entry(name: &str) -> Result<Vec<String>, String> {
    if name.is_empty() || name.contains('\\') || name.contains(':') || name.contains('\0') || name.starts_with('/') {
        return Err(format!("unsafe path in the export: {}", printable(name)));
    }
    let mut parts = Vec::new();
    for part in name.trim_end_matches('/').split('/') {
        let lower = part.to_lowercase();
        let stem = lower.split('.').next().unwrap_or("");
        if part.is_empty() || part == "." || part == ".." || part.ends_with('.') || part.ends_with(' ') || RESERVED.contains(&stem) {
            return Err(format!("unsafe path in the export: {}", printable(name)));
        }
        parts.push(part.to_string());
    }
    Ok(parts)
}

fn printable(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(80).collect()
}

/// Unpack `bytes` into a new folder inside `parent`. Returns the folder made. Nothing is written until every
/// entry has passed the checks; a failure while writing removes what this call created.
pub fn extract_zip(bytes: &[u8], parent: &Path, folder_name: &str) -> Result<PathBuf, String> {
    if !parent.is_dir() {
        return Err("The chosen place is not a folder.".to_string());
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "The export is not a valid zip.".to_string())?;
    if archive.len() > MAX_ENTRIES {
        return Err("The export has too many files.".to_string());
    }

    // 1. Check every entry first.
    let mut planned: Vec<(usize, Vec<String>, bool)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut declared: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| "The export is not a valid zip.".to_string())?;
        let name = entry.name().map_err(|_| "unsafe path in the export: (unreadable name)".to_string())?.into_owned();
        let parts = clean_entry(&name)?;
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                return Err(format!("a link in the export was refused: {}", printable(&name)));
            }
        }
        if !seen.insert(parts.join("/").to_lowercase()) {
            return Err(format!("the export names a path twice: {}", printable(&name)));
        }
        declared = declared.saturating_add(entry.size());
        planned.push((i, parts, entry.is_dir()));
    }
    if declared > MAX_TOTAL_BYTES {
        return Err("The export is too large to unpack.".to_string());
    }

    // 2. A new folder, never an existing one.
    let base = safe_folder_name(folder_name);
    let mut target = None;
    for n in 1..100 {
        let candidate = parent.join(if n == 1 { base.clone() } else { format!("{base}-{n}") });
        match fs::create_dir(&candidate) {
            Ok(()) => {
                target = Some(candidate);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("The folder could not be created.".to_string()),
        }
    }
    let target = target.ok_or_else(|| "Too many exports with this name already exist there.".to_string())?;

    // 3. Write. The size actually read is bounded too, because a zip can lie about its sizes.
    let result = (|| -> Result<(), String> {
        let mut written: u64 = 0;
        for (i, parts, is_dir) in &planned {
            let mut path = target.clone();
            for p in parts {
                path.push(p);
            }
            if *is_dir {
                fs::create_dir_all(&path).map_err(|_| "A folder could not be created.".to_string())?;
                continue;
            }
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir).map_err(|_| "A folder could not be created.".to_string())?;
            }
            let mut entry = archive.by_index(*i).map_err(|_| "The export is not a valid zip.".to_string())?;
            let mut out = OpenOptions::new().write(true).create_new(true).open(&path).map_err(|_| "A file could not be created.".to_string())?;
            let room = MAX_TOTAL_BYTES - written;
            let copied = std::io::copy(&mut (&mut entry).take(room + 1), &mut out).map_err(|_| "A file could not be written.".to_string())?;
            written += copied;
            if written > MAX_TOTAL_BYTES {
                return Err("The export is too large to unpack.".to_string());
            }
            out.flush().map_err(|_| "A file could not be written.".to_string())?;
        }
        Ok(())
    })();
    if let Err(message) = result {
        // Only the folder this call made is removed.
        let _ = fs::remove_dir_all(&target);
        return Err(message);
    }
    Ok(target)
}

/// Save the zip itself where the person chose.
pub fn write_zip(bytes: &[u8], path: &Path) -> Result<(), String> {
    if !bytes.starts_with(b"PK") {
        return Err("The export is not a valid zip.".to_string());
    }
    fs::write(path, bytes).map_err(|_| "The file could not be saved.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, body) in entries {
            w.start_file(*name, SimpleFileOptions::default()).unwrap();
            w.write_all(body).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn unpacks_files_byte_for_byte_into_a_new_folder() {
        let d = tempdir().unwrap();
        let bytes = zip_of(&[("graph.json", b"{\"a\":1}"), ("notes/a.md", "# A\n\u{e9}".as_bytes())]);
        let out = extract_zip(&bytes, d.path(), "papers-json.zip").unwrap();
        assert_eq!(out, d.path().join("papers-json"));
        assert_eq!(fs::read(out.join("graph.json")).unwrap(), b"{\"a\":1}");
        assert_eq!(fs::read(out.join("notes/a.md")).unwrap(), "# A\n\u{e9}".as_bytes());
    }

    #[test]
    fn refuses_paths_that_leave_the_folder_and_writes_nothing() {
        for bad in ["../evil.txt", "a/../../evil.txt", "/abs.txt", "C:/x.txt", "C:x.txt", "a\\b.txt", "nul.txt", "a/./b.txt", "a//b.txt", "trailing.", ".."] {
            let d = tempdir().unwrap();
            let bytes = zip_of(&[("ok.txt", b"fine"), (bad, b"x")]);
            let err = extract_zip(&bytes, d.path(), "out").unwrap_err();
            assert!(err.starts_with("unsafe path"), "{bad}: {err}");
            assert_eq!(fs::read_dir(d.path()).unwrap().count(), 0, "{bad}: nothing should be created");
        }
    }

    #[test]
    fn refuses_the_same_path_twice_even_with_another_case() {
        let d = tempdir().unwrap();
        let bytes = zip_of(&[("a.txt", b"1"), ("A.TXT", b"2")]);
        assert!(extract_zip(&bytes, d.path(), "out").unwrap_err().contains("twice"));
    }

    #[test]
    fn never_overwrites_an_existing_folder() {
        let d = tempdir().unwrap();
        fs::create_dir(d.path().join("out")).unwrap();
        fs::write(d.path().join("out/keep.txt"), "mine").unwrap();
        let bytes = zip_of(&[("keep.txt", b"theirs")]);
        let out = extract_zip(&bytes, d.path(), "out").unwrap();
        assert_eq!(out, d.path().join("out-2"));
        assert_eq!(fs::read(d.path().join("out/keep.txt")).unwrap(), b"mine");
        assert_eq!(fs::read(out.join("keep.txt")).unwrap(), b"theirs");
    }

    #[test]
    fn a_bad_zip_or_a_missing_parent_is_refused() {
        let d = tempdir().unwrap();
        assert_eq!(extract_zip(b"not a zip", d.path(), "out").unwrap_err(), "The export is not a valid zip.");
        assert!(extract_zip(&zip_of(&[("a", b"1")]), &d.path().join("nope"), "out").is_err());
    }

    #[test]
    fn folder_names_are_made_safe() {
        assert_eq!(safe_folder_name("papers-graphml.zip"), "papers-graphml");
        assert_eq!(safe_folder_name("../../x"), "x");
        assert_eq!(safe_folder_name("a/b\\c:d"), "a-b-c-d");
        assert_eq!(safe_folder_name(""), "graph-export");
        assert_eq!(safe_folder_name("..."), "graph-export");
        assert_eq!(safe_folder_name("NUL"), "graph-export");
    }

    #[test]
    fn saves_a_zip_only_when_it_is_one() {
        let d = tempdir().unwrap();
        let p = d.path().join("x.zip");
        assert!(write_zip(b"hello", &p).is_err());
        assert!(!p.exists());
        write_zip(&zip_of(&[("a", b"1")]), &p).unwrap();
        assert!(p.exists());
    }
}
