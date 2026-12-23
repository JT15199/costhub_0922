use serde::Serialize;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

static STORAGE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    key: String,
    bytes: Option<u64>,
    kind: String,
    can_delete: bool,
    reason: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    root: String,
    entries: Vec<CacheEntry>,
    current_bytes: u64,
    reclaimable_bytes: u64,
    temporary_bytes: u64,
    protected_bytes: u64,
    blocked_reason: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    deleted_bytes: u64,
    deleted: Vec<String>,
    errors: Vec<String>,
    info: StorageInfo,
}

fn linked(path: &Path) -> Result<bool, String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Ok(true);
        }
    }
    Ok(metadata.file_type().is_symlink())
}
fn tree_size(path: &Path, depth: usize, count: &mut usize) -> Result<u64, String> {
    *count += 1;
    if depth > 64 || *count > 60_000 {
        return Err("目录内容超过运行缓存范围，已保留".into());
    }
    if linked(path)? {
        return Err("目录含链接或重解析点，已保留".into());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.is_file() {
        return Ok(meta.len());
    }
    if !meta.is_dir() {
        return Err("目录含特殊文件，已保留".into());
    }
    let mut bytes = 0_u64;
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        bytes = bytes
            .checked_add(tree_size(&entry.path(), depth + 1, count)?)
            .ok_or("目录大小无效")?;
    }
    Ok(bytes)
}
fn has_protected_files(path: &Path, cache_root: &Path) -> Result<bool, String> {
    if linked(path)? {
        return Ok(true);
    }
    if path.is_dir() {
        for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if [
                "backups",
                "audit",
                "sessions",
                "uploads",
                "attachments",
                ".costhub-results",
                ".costhub-output",
            ]
            .contains(&name.as_str())
                || name.starts_with("attachments-")
            {
                return Ok(true);
            }
            if has_protected_files(&entry.path(), cache_root)? {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    let protected = matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase()
            .as_str(),
        "db" | "db-wal"
            | "db-shm"
            | "sqlite"
            | "sqlite3"
            | "xlsx"
            | "xls"
            | "xlsm"
            | "csv"
            | "tsv"
            | "doc"
            | "docx"
            | "ppt"
            | "pptx"
            | "pptm"
            | "pdf"
            | "log"
    );
    if !protected {
        return Ok(false);
    }
    // Only byte-identical public package templates/test data are cache assets.
    // Any edited template or user document remains protected.
    use sha2::{Digest, Sha256};
    static ASSETS: std::sync::OnceLock<std::collections::HashMap<String, String>> =
        std::sync::OnceLock::new();
    let assets = ASSETS.get_or_init(|| {
        serde_json::from_str(include_str!("runtime_packaged_assets.json"))
            .expect("compiled public package fingerprints")
    });
    let relative = path
        .strip_prefix(cache_root)
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .replace('\\', "/");
    let Some(expected) = assets.get(&relative) else {
        return Ok(true);
    };
    if fs::metadata(path).map_err(|e| e.to_string())?.len() > 1024 * 1024 {
        return Ok(true);
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(bytes)) != *expected)
}
fn hash_key(key: &str) -> bool {
    key.len() == 16 && key.bytes().all(|b| b.is_ascii_hexdigit())
}
fn process_cache_key(root: &Path, path: &Path) -> Option<String> {
    let normalize = |path: &Path| {
        path.to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches("//?/")
            .trim_end_matches('/')
            .to_lowercase()
    };
    let base = format!("{}/", normalize(root));
    let path = normalize(path);
    path.strip_prefix(&base)
        .and_then(|relative| relative.split('/').next())
        .map(str::to_owned)
}
fn known_layout(path: &Path) -> bool {
    fs::read_dir(path).ok().is_some_and(|entries| {
        entries.flatten().all(|entry| {
            matches!(
                entry.file_name().to_str(),
                Some("node.exe" | "node_modules" | "python" | "complete.sha256")
            )
        })
    })
}
fn old_temporary(key: &str, active_pids: &HashSet<u32>) -> bool {
    let Some(parts) = key.strip_prefix(".extract-") else {
        return false;
    };
    let Some((pid, stamp)) = parts.split_once('-') else {
        return false;
    };
    let (Ok(pid), Ok(stamp)) = (pid.parse::<u32>(), stamp.parse::<u128>()) else {
        return false;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    !active_pids.contains(&pid)
        && now
            .checked_sub(stamp)
            .is_some_and(|age| age > 86_400_000_000_000)
}
fn check_root(root: &Path) -> Result<(), String> {
    if !root.is_absolute() || root.file_name().and_then(|s| s.to_str()) != Some("embedded-runtime")
    {
        return Err("缓存目录无效，未清理".into());
    }
    if let Some(parent) = root.parent() {
        if parent.exists() && linked(parent)? {
            return Err("运行缓存父目录是链接，未清理".into());
        }
    }
    if root.exists() && linked(root)? {
        return Err("运行缓存目录是链接，未清理".into());
    }
    Ok(())
}

#[cfg(windows)]
fn active_cache_processes(root: &Path) -> Result<(HashSet<String>, HashSet<u32>), String> {
    use windows::{
        core::{HRESULT, PWSTR},
        Win32::{
            Foundation::{CloseHandle, ERROR_NO_MORE_FILES},
            System::{
                Diagnostics::ToolHelp::{
                    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                    TH32CS_SNAPPROCESS,
                },
                Threading::{
                    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                    PROCESS_QUERY_LIMITED_INFORMATION,
                },
            },
        },
    };
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
        .map_err(|e| format!("无法核对正在运行的环境，暂不清理：{e}"))?;
    let result = (|| {
        let mut active = HashSet::new();
        let mut pids = HashSet::new();
        let mut row = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        unsafe { Process32FirstW(snapshot, &mut row) }.map_err(|e| e.to_string())?;
        loop {
            pids.insert(row.th32ProcessID);
            let length = row
                .szExeFile
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(row.szExeFile.len());
            let name = String::from_utf16_lossy(&row.szExeFile[..length]).to_lowercase();
            if ["node.exe", "python.exe", "libreoffice-kit.exe"].contains(&name.as_str()) {
                let process = unsafe {
                    OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, row.th32ProcessID)
                }
                .map_err(|_| "部分运行进程无法核对，暂不清理旧缓存".to_string())?;
                let mut buffer = vec![0_u16; 32768];
                let mut size = buffer.len() as u32;
                let read = unsafe {
                    QueryFullProcessImageNameW(
                        process,
                        PROCESS_NAME_WIN32,
                        PWSTR(buffer.as_mut_ptr()),
                        &mut size,
                    )
                };
                unsafe {
                    let _ = CloseHandle(process);
                }
                read.map_err(|_| "运行路径无法核对，暂不清理旧缓存".to_string())?;
                let path = PathBuf::from(String::from_utf16_lossy(&buffer[..size as usize]));
                if let Some(key) = process_cache_key(root, &path) {
                    active.insert(key);
                }
            }
            match unsafe { Process32NextW(snapshot, &mut row) } {
                Ok(()) => {}
                Err(error) if error.code() == HRESULT::from_win32(ERROR_NO_MORE_FILES.0) => break,
                Err(error) => return Err(format!("进程枚举未完成，暂不清理：{error}")),
            }
        }
        Ok((active, pids))
    })();
    unsafe {
        let _ = CloseHandle(snapshot);
    }
    result
}
#[cfg(not(windows))]
fn active_cache_processes(_root: &Path) -> Result<(HashSet<String>, HashSet<u32>), String> {
    Err("当前平台不支持运行缓存清理".into())
}

fn inspect(
    root: &Path,
    current: Option<&str>,
    active: &HashSet<String>,
    pids: &HashSet<u32>,
    blocked: &str,
) -> Result<StorageInfo, String> {
    check_root(root)?;
    let mut info = StorageInfo {
        root: root.display().to_string(),
        entries: vec![],
        current_bytes: 0,
        reclaimable_bytes: 0,
        temporary_bytes: 0,
        protected_bytes: 0,
        blocked_reason: blocked.into(),
    };
    if !root.exists() {
        return Ok(info);
    }
    for item in fs::read_dir(root).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let path = item.path();
        let key = item.file_name().to_string_lossy().into_owned();
        let (mut kind, mut reason) = ("protected", "无法确认是可重建缓存，已保留".to_string());
        let bytes = tree_size(&path, 0, &mut 0).ok();
        if current.is_some_and(|value| value.eq_ignore_ascii_case(&key)) {
            kind = "current";
            reason = "当前环境，保留".into();
        } else if active.contains(&key.to_ascii_lowercase()) {
            reason = "仍有进程使用，保留".into();
        } else if bytes.is_some()
            && path.is_dir()
            && known_layout(&path)
            && !has_protected_files(&path, &path)?
        {
            if hash_key(&key) {
                let marker = fs::read_to_string(path.join("complete.sha256")).unwrap_or_default();
                if marker.len() == 64
                    && marker.bytes().all(|b| b.is_ascii_hexdigit())
                    && marker[..16].eq_ignore_ascii_case(&key)
                    && path.join("node.exe").is_file()
                    && path
                        .join("node_modules/@deepseek-ai/dsh/lib/bin.js")
                        .is_file()
                {
                    kind = "old";
                    reason = "已完成的旧运行环境，可重新生成".into();
                }
            } else if old_temporary(&key, pids) {
                kind = "temporary";
                reason = "超过一天且进程已结束的解包暂存".into();
            }
        }
        let can_delete =
            matches!(kind, "old" | "temporary") && current.is_some() && blocked.is_empty();
        let size = bytes.unwrap_or(0);
        if kind == "current" {
            info.current_bytes += size;
        } else if can_delete {
            info.reclaimable_bytes += size;
            if kind == "temporary" {
                info.temporary_bytes += size;
            }
        } else {
            info.protected_bytes += size;
        }
        info.entries.push(CacheEntry {
            key,
            bytes,
            kind: kind.into(),
            can_delete,
            reason,
        });
    }
    info.entries.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(info)
}
fn scan() -> Result<StorageInfo, String> {
    let (root, checksum) = super::dsh_runtime::embedded_runtime_cache()?;
    let current = checksum.as_ref().map(|s| &s[..16]);
    let (active, pids, blocked) = match active_cache_processes(&root) {
        Ok((a, p)) => (a, p, String::new()),
        Err(e) => (HashSet::new(), HashSet::new(), e),
    };
    inspect(
        &root,
        current,
        &active,
        &pids,
        if current.is_none() {
            "开发构建仅显示占用，不执行清理"
        } else {
            &blocked
        },
    )
}
#[tauri::command]
pub async fn runtime_storage_info() -> Result<StorageInfo, String> {
    tokio::task::spawn_blocking(|| {
        let _lock = STORAGE_LOCK.lock().map_err(|e| e.to_string())?;
        scan()
    })
    .await
    .map_err(|e| e.to_string())?
}
fn remove_selected(
    root: &Path,
    info: &StorageInfo,
    keys: &[String],
) -> Result<(u64, Vec<String>, Vec<String>), String> {
    check_root(root)?;
    if keys.is_empty() || keys.len() > 50 || keys.iter().collect::<HashSet<_>>().len() != keys.len()
    {
        return Err("清理列表无效，请重新读取占用".into());
    }
    for key in keys {
        if !info
            .entries
            .iter()
            .any(|entry| &entry.key == key && entry.can_delete)
        {
            return Err(format!("缓存「{key}」已变化或仍需保留，请重新读取；未清理"));
        }
    }
    let canonical = root.canonicalize().map_err(|e| e.to_string())?;
    let mut deleted = vec![];
    let mut errors = vec![];
    let mut bytes = 0;
    let mut targets = vec![];
    for key in keys {
        let path = root.join(key);
        let resolved = path.canonicalize().map_err(|e| e.to_string())?;
        let size = tree_size(&path, 0, &mut 0)?;
        if resolved.parent() != Some(canonical.as_path())
            || linked(&path)?
            || has_protected_files(&path, &path)?
        {
            return Err("缓存路径或内容已变化，停止清理".into());
        }
        targets.push((key, path, size));
    }
    for (key, path, size) in targets {
        match active_cache_processes(root) {
            Ok((active, _)) if !active.contains(&key.to_ascii_lowercase()) => {}
            Ok(_) => {
                errors.push(format!("{key}：环境正在使用，已保留"));
                continue;
            }
            Err(error) => {
                errors.push(error);
                break;
            }
        }
        match fs::remove_dir_all(&path) {
            Ok(()) => {
                bytes += size;
                deleted.push(key.clone());
            }
            Err(e) => errors.push(format!("{key}：{e}")),
        }
    }
    Ok((bytes, deleted, errors))
}
#[tauri::command]
pub async fn runtime_storage_cleanup(expected_keys: Vec<String>) -> Result<CleanupResult, String> {
    tokio::task::spawn_blocking(move || {
        let _lock = STORAGE_LOCK.lock().map_err(|e| e.to_string())?;
        let info = scan()?;
        let (bytes, deleted, errors) =
            remove_selected(Path::new(&info.root), &info, &expected_keys)?;
        log::info!(
            "Runtime cache cleanup: {} bytes, {} directories, {} failures",
            bytes,
            deleted.len(),
            errors.len()
        );
        Ok(CleanupResult {
            deleted_bytes: bytes,
            deleted,
            errors,
            info: scan()?,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> PathBuf {
        let root = std::env::temp_dir()
            .join(format!(
                "costhub-storage-test-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .join("embedded-runtime");
        fs::create_dir_all(&root).unwrap();
        root
    }
    fn cache(root: &Path, key: &str) {
        let path = root.join(key);
        fs::create_dir_all(path.join("node_modules/@deepseek-ai/dsh/lib")).unwrap();
        fs::write(path.join("node.exe"), b"fixture executable").unwrap();
        fs::write(
            path.join("node_modules/@deepseek-ai/dsh/lib/bin.js"),
            b"fixture SDK",
        )
        .unwrap();
        fs::write(
            path.join("complete.sha256"),
            format!("{key}{}", "0".repeat(48)),
        )
        .unwrap();
    }
    #[test]
    fn cache_cleanup_preserves_current_active_unknown_and_original_data() {
        let root = fixture();
        let current = "ABCDEF1111111111";
        let old = "2222222222222222";
        let active = "ABCDEF3333333333";
        let source = "4444444444444444";
        for key in [current, old, active, source] {
            cache(&root, key);
        }
        fs::write(
            root.join(source).join("node_modules/original.xlsx"),
            b"source untouched",
        )
        .unwrap();
        fs::create_dir(root.join("backups")).unwrap();
        fs::write(root.join("backups/costhub.db"), b"database untouched").unwrap();
        let info = inspect(
            &root,
            Some(&current.to_ascii_lowercase()),
            &HashSet::from([active.to_ascii_lowercase()]),
            &HashSet::new(),
            "",
        )
        .unwrap();
        assert_eq!(
            info.entries
                .iter()
                .filter(|e| e.can_delete)
                .map(|e| e.key.as_str())
                .collect::<Vec<_>>(),
            vec![old]
        );
        for key in [current, active, source, "../backups"] {
            assert!(remove_selected(&root, &info, &[key.into()]).is_err());
        }
        let (bytes, deleted, errors) = remove_selected(&root, &info, &[old.into()]).unwrap();
        assert!(bytes > 0);
        assert_eq!(deleted, vec![old]);
        assert!(errors.is_empty());
        assert!(!root.join(old).exists());
        assert!(root.join(current).exists() && root.join(active).exists());
        assert_eq!(
            fs::read(root.join(source).join("node_modules/original.xlsx")).unwrap(),
            b"source untouched"
        );
        assert_eq!(
            fs::read(root.join("backups/costhub.db")).unwrap(),
            b"database untouched"
        );
    }
    #[test]
    fn temporary_cleanup_requires_expiry_and_ended_process_and_rechecks_contents() {
        let root = fixture();
        let old_stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            - 172_800_000_000_000;
        let old = format!(".extract-909090-{old_stamp}");
        let running = format!(".extract-909091-{old_stamp}");
        let fresh = format!(
            ".extract-909092-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        for key in [&old, &running, &fresh] {
            fs::create_dir(root.join(key)).unwrap();
        }
        let info = inspect(
            &root,
            Some("1111111111111111"),
            &HashSet::new(),
            &HashSet::from([909091]),
            "",
        )
        .unwrap();
        assert!(
            info.entries
                .iter()
                .find(|e| e.key == old)
                .unwrap()
                .can_delete
        );
        assert!(
            !info
                .entries
                .iter()
                .find(|e| e.key == running)
                .unwrap()
                .can_delete
        );
        assert!(
            !info
                .entries
                .iter()
                .find(|e| e.key == fresh)
                .unwrap()
                .can_delete
        );
        fs::write(root.join(&old).join("original.xlsx"), b"keep").unwrap();
        assert!(remove_selected(&root, &info, &[old.clone()]).is_err());
        assert!(root.join(old).exists());
        assert!(
            inspect(&root, None, &HashSet::new(), &HashSet::new(), "development")
                .unwrap()
                .entries
                .iter()
                .all(|e| !e.can_delete)
        );
    }
    #[test]
    fn process_cache_paths_use_directory_boundaries_and_windows_case() {
        let root = Path::new(r"C:\Users\Example\embedded-runtime");
        assert_eq!(
            process_cache_key(
                root,
                Path::new(r"\\?\c:\users\example\embedded-runtime\abcdef1234567890\node.exe")
            ),
            Some("abcdef1234567890".into())
        );
        assert_eq!(
            process_cache_key(
                root,
                Path::new(r"c:\users\example\embedded-runtime-other\abcdef1234567890\node.exe")
            ),
            None
        );
    }
    #[cfg(windows)]
    #[test]
    fn cache_cleanup_does_not_follow_directory_junctions() {
        use std::os::windows::process::CommandExt;
        let root = fixture();
        let outside = root.parent().unwrap().join("originals");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("costhub.db"), b"untouched").unwrap();
        let key = "5555555555555555";
        let link = root.join(key);
        let status = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            status.status.success(),
            "{}",
            String::from_utf8_lossy(&status.stderr)
        );
        let info = inspect(
            &root,
            Some("1111111111111111"),
            &HashSet::new(),
            &HashSet::new(),
            "",
        )
        .unwrap();
        assert!(!info.entries[0].can_delete);
        assert!(remove_selected(&root, &info, &[key.into()]).is_err());
        assert_eq!(fs::read(outside.join("costhub.db")).unwrap(), b"untouched");
    }
}
