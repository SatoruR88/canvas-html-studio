//! Filesystem side of the editor: read a site folder, serve its files to the
//! canvas, and write edited files back with a backup taken first.
//! Plain `std` only.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const INTERNAL_DIR: &str = ".canvas-html-studio";
const SKIP_DIRS: [&str; 4] = [".git", "node_modules", "target", INTERNAL_DIR];
const MAX_FILES: usize = 10_000;
const MAX_TEXT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_TOTAL_TEXT: u64 = 100 * 1024 * 1024;
const MAX_BACKUPS: usize = 10;
pub const CONFLICT: &str = "CONFLICT";

#[derive(Serialize)]
pub struct TextFile {
    path: String,
    text: String,
    modified: u64,
}

#[derive(Serialize)]
pub struct Project {
    root: String,
    name: String,
    /// Every file in the folder (relative, `/`-separated). Binary files stay on disk.
    files: Vec<String>,
    /// HTML / CSS / Markdown contents (UTF-8 only).
    texts: Vec<TextFile>,
    /// Text files that could not be loaded (not UTF-8 or too large).
    skipped: Vec<String>,
}

#[derive(Deserialize)]
pub struct OutFile {
    path: String,
    text: String,
    expected: Option<u64>,
}

#[derive(Serialize)]
pub struct SaveResult {
    count: usize,
    backup: Option<String>,
    modified: HashMap<String, u64>,
}

#[derive(Serialize)]
pub struct Backup {
    id: String,
    changed: Vec<String>,
    added: Vec<String>,
}

struct Change {
    rel: PathBuf,
    data: Option<Vec<u8>>,
}

// ---------- paths ----------

/// Accepts only plain relative paths such as `css/site.css`.
pub fn safe_relative(path: &str) -> Result<PathBuf, String> {
    let bad = || format!("安全でないパスです: {path}");
    if path.is_empty() || path.contains(['\\', ':', '\0', '\n', '\r', '\t']) {
        return Err(bad());
    }
    let rel = PathBuf::from(path);
    if rel.is_absolute() || !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(bad());
    }
    if rel.components().next().is_some_and(|c| c.as_os_str() == INTERNAL_DIR) {
        return Err(format!("アプリ専用フォルダーは扱えません: {path}"));
    }
    Ok(rel)
}

fn to_slash(rel: &Path) -> String {
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// Removes the `\\?\` prefix that `canonicalize` adds on Windows.
pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn mtime(path: &Path) -> Option<u64> {
    let time = fs::metadata(path).ok()?.modified().ok()?;
    Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn is_text(path: &Path) -> bool {
    matches!(extension(path).as_str(), "html" | "htm" | "css" | "md" | "markdown")
}

pub fn mime(path: &Path) -> &'static str {
    match extension(path).as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = input.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

// ---------- open ----------

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("フォルダーを読めません: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("フォルダーを読めません: {e}"))?;
        // file_type() does not follow symlinks, so links are skipped.
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|n| SKIP_DIRS.iter().any(|skip| *skip == n)) {
                continue;
            }
            walk(root, &path, out)?;
        } else if kind.is_file() {
            if out.len() >= MAX_FILES {
                return Err(format!("ファイル数が上限の{MAX_FILES}件を超えています"));
            }
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(to_slash(rel));
            }
        }
    }
    Ok(())
}

pub fn load(root: &Path) -> Result<(PathBuf, Project), String> {
    let root = root
        .canonicalize()
        .map_err(|e| format!("フォルダーを開けません: {e}"))?;
    if !root.is_dir() {
        return Err("選択した場所はフォルダーではありません".into());
    }
    let mut files = Vec::new();
    walk(&root, &root, &mut files)?;
    files.sort();

    let mut texts = Vec::new();
    let mut skipped = Vec::new();
    let mut total = 0;
    for rel in &files {
        let full = root.join(rel);
        if !is_text(&full) {
            continue;
        }
        let size = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        if size > MAX_TEXT_BYTES {
            skipped.push(rel.clone());
            continue;
        }
        total += size;
        if total > MAX_TOTAL_TEXT {
            return Err("HTML・CSS・Markdownの合計が100MBを超えています".into());
        }
        let bytes = fs::read(&full).map_err(|e| format!("{rel} を読めません: {e}"))?;
        match String::from_utf8(bytes) {
            Ok(text) => texts.push(TextFile {
                path: rel.clone(),
                text: text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text),
                modified: mtime(&full).unwrap_or(0),
            }),
            Err(_) => skipped.push(rel.clone()),
        }
    }

    let project = Project {
        root: display_path(&root),
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| display_path(&root)),
        files,
        texts,
        skipped,
    };
    Ok((root, project))
}

/// Serves a file for the `canvas://` protocol. The first path segment is a
/// cache-busting token chosen by the frontend and is ignored here.
pub fn read_served(root: &Path, uri_path: &str) -> Option<(Vec<u8>, &'static str)> {
    let (_, rest) = uri_path.trim_start_matches('/').split_once('/')?;
    let rel = safe_relative(&percent_decode(rest)?).ok()?;
    let full = root.join(rel).canonicalize().ok()?;
    if !full.starts_with(root) || !full.is_file() {
        return None;
    }
    let bytes = fs::read(&full).ok()?;
    Some((bytes, mime(&full)))
}

// ---------- save / backup ----------

fn backups_dir(root: &Path) -> PathBuf {
    root.join(INTERNAL_DIR).join("backups")
}

fn write_one(root: &Path, change: &Change) -> io::Result<()> {
    let full = root.join(&change.rel);
    let Some(data) = &change.data else {
        return if full.is_file() { fs::remove_file(&full) } else { Ok(()) };
    };
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent)?;
    }
    // Write next to the target, then swap it in with a rename.
    let mut tmp_name = OsString::from(".");
    tmp_name.push(full.file_name().unwrap_or_default());
    tmp_name.push(".canvas-tmp");
    let tmp = full.with_file_name(tmp_name);
    fs::write(&tmp, data)?;
    if let Err(error) = fs::rename(&tmp, &full) {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(())
}

fn rollback(root: &Path, backup: &Path, done: &[Change]) {
    for change in done.iter().rev() {
        let full = root.join(&change.rel);
        let copy = backup.join("files").join(&change.rel);
        if copy.is_file() {
            let _ = fs::copy(&copy, &full);
        } else {
            let _ = fs::remove_file(&full);
        }
    }
}

fn prune_backups(root: &Path) {
    let Ok(entries) = fs::read_dir(backups_dir(root)) else { return };
    let mut ids: Vec<u64> = entries
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    for id in ids.into_iter().skip(MAX_BACKUPS) {
        let _ = fs::remove_dir_all(backups_dir(root).join(id.to_string()));
    }
}

/// Copies every file about to change into a new backup folder, then applies
/// the changes. If one write fails, the files already written are put back.
fn apply(root: &Path, changes: &[Change]) -> Result<Option<String>, String> {
    if changes.is_empty() {
        return Ok(None);
    }
    let mut id = now_millis();
    while backups_dir(root).join(id.to_string()).exists() {
        id += 1;
    }
    let id = id.to_string();
    let dir = backups_dir(root).join(&id);
    let fail = |message: String| -> Result<Option<String>, String> {
        let _ = fs::remove_dir_all(&dir);
        Err(message)
    };

    let mut manifest = String::new();
    for change in changes {
        let full = root.join(&change.rel);
        let rel = to_slash(&change.rel);
        if full.is_dir() {
            return fail(format!("同名のフォルダーがあります: {rel}"));
        }
        if full.is_file() {
            let copy = dir.join("files").join(&change.rel);
            let copied = copy
                .parent()
                .map_or(Ok(()), fs::create_dir_all)
                .and_then(|_| fs::copy(&full, &copy));
            if let Err(e) = copied {
                return fail(format!("バックアップを作成できません: {e}"));
            }
            manifest.push_str(&format!("changed\t{rel}\n"));
        } else {
            manifest.push_str(&format!("added\t{rel}\n"));
        }
    }
    if let Err(e) = fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join("manifest.txt"), manifest)) {
        return fail(format!("バックアップ情報を保存できません: {e}"));
    }

    for (index, change) in changes.iter().enumerate() {
        if let Err(e) = write_one(root, change) {
            rollback(root, &dir, &changes[..=index]);
            return fail(format!("保存できませんでした（変更前に戻しました）: {e}"));
        }
    }
    prune_backups(root);
    Ok(Some(id))
}

pub fn save(root: &Path, files: Vec<OutFile>, force: bool) -> Result<SaveResult, String> {
    let mut seen = HashSet::new();
    let mut conflicts = Vec::new();
    let mut changes = Vec::with_capacity(files.len());
    let mut paths = Vec::with_capacity(files.len());
    for file in files {
        let rel = safe_relative(&file.path)?;
        if !seen.insert(file.path.to_lowercase()) {
            return Err(format!("同じファイルが複数含まれています: {}", file.path));
        }
        // Changed on disk since it was loaded (or created meanwhile)?
        if !force && mtime(&root.join(&rel)) != file.expected {
            conflicts.push(file.path.clone());
        }
        changes.push(Change { rel, data: Some(file.text.into_bytes()) });
        paths.push(file.path);
    }
    if !conflicts.is_empty() {
        return Err(format!("{CONFLICT}\n{}", conflicts.join("\n")));
    }
    let backup = apply(root, &changes)?;
    let modified = paths
        .into_iter()
        .zip(&changes)
        .map(|(path, change)| (path, mtime(&root.join(&change.rel)).unwrap_or(0)))
        .collect();
    Ok(SaveResult { count: changes.len(), backup, modified })
}

fn valid_backup_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("バックアップIDが正しくありません".into());
    }
    Ok(())
}

fn read_manifest(dir: &Path) -> Option<(Vec<String>, Vec<String>)> {
    let text = fs::read_to_string(dir.join("manifest.txt")).ok()?;
    let (mut changed, mut added) = (Vec::new(), Vec::new());
    for line in text.lines() {
        match line.split_once('\t') {
            Some(("changed", path)) => changed.push(path.to_string()),
            Some(("added", path)) => added.push(path.to_string()),
            _ => {}
        }
    }
    Some((changed, added))
}

pub fn list_backups(root: &Path) -> Vec<Backup> {
    let Ok(entries) = fs::read_dir(backups_dir(root)) else { return Vec::new() };
    let mut list: Vec<Backup> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let id = entry.file_name().to_str()?.to_string();
            valid_backup_id(&id).ok()?;
            let (changed, added) = read_manifest(&entry.path())?;
            Some(Backup { id, changed, added })
        })
        .collect();
    list.sort_by(|a, b| b.id.len().cmp(&a.id.len()).then_with(|| b.id.cmp(&a.id)));
    list
}

/// Puts the folder back to the state before backup `id`. The current state is
/// itself backed up first, so a restore can be undone the same way.
pub fn restore(root: &Path, id: &str) -> Result<usize, String> {
    valid_backup_id(id)?;
    let dir = backups_dir(root).join(id);
    let (changed, added) =
        read_manifest(&dir).ok_or_else(|| "バックアップを読めません".to_string())?;
    let mut changes = Vec::new();
    for path in changed {
        let rel = safe_relative(&path)?;
        let data = fs::read(dir.join("files").join(&rel))
            .map_err(|e| format!("{path} のバックアップを読めません: {e}"))?;
        changes.push(Change { rel, data: Some(data) });
    }
    for path in added {
        changes.push(Change { rel: safe_relative(&path)?, data: None });
    }
    apply(root, &changes)?;
    Ok(changes.len())
}

/// Copies picked files into `<root>/assets/` without overwriting anything.
pub fn import_assets(root: &Path, picked: Vec<PathBuf>) -> Result<Vec<String>, String> {
    let dir = root.join("assets");
    fs::create_dir_all(&dir).map_err(|e| format!("assets フォルダーを作成できません: {e}"))?;
    let mut added = Vec::new();
    for source in picked {
        let Some(name) = source.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            continue;
        };
        let (stem, ext) = match name.rfind('.') {
            Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
            _ => (name.as_str(), ""),
        };
        let mut target = dir.join(&name);
        let mut counter = 2;
        while target.exists() {
            target = dir.join(format!("{stem}-{counter}{ext}"));
            counter += 1;
        }
        fs::copy(&source, &target).map_err(|e| format!("{name} をコピーできません: {e}"))?;
        if let Some(file) = target.file_name() {
            added.push(format!("assets/{}", file.to_string_lossy()));
        }
    }
    Ok(added)
}
