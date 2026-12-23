use super::*;
use std::io::Write;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveRequest {
    file_name: String,
    base64_data: String,
    target_dir: Option<String>,
    project_id: Option<i64>,
    project_code: Option<String>,
    kind: String,
    session_id: Option<i64>,
    run_id: Option<String>,
    stage: String,
}

fn component(value: &str) -> String {
    value.chars().map(|c| if c.is_control() || "\\/:*?\"<>|.&^%!".contains(c) { '_' } else { c })
        .take(48).collect::<String>().trim().to_string()
}

// Every created component stays under the chosen root, including pre-existing junctions.
fn checked_path(root: &Path, path: &Path) -> Result<(), String> {
    if path.exists() {
        if fs::symlink_metadata(path).map_err(|e| e.to_string())?.file_type().is_symlink() { return Err("归档路径不能使用符号链接".into()); }
        let actual = fs::canonicalize(path).map_err(|e| e.to_string())?;
        if !path_is_within(&actual, root) { return Err("归档路径越过工作文件夹边界".into()); }
    }
    Ok(())
}

fn archive(root: &Path, request: ArchiveRequest) -> Result<serde_json::Value, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|e| e.to_string())?; // ponytail: local archives serialized; use per-file locks if batch throughput matters.
    let extension = Path::new(&request.file_name).extension().and_then(|v| v.to_str()).unwrap_or("").to_lowercase();
    if request.file_name.contains(['/', '\\']) || request.file_name.contains("..") || !["xlsx", "xls", "csv", "tsv", "xlsm"].contains(&extension.as_str()) {
        return Err("只归档有效文件名的 Excel/CSV 原附件".into());
    }
    if request.base64_data.len() > 28 * 1024 * 1024 { return Err("归档附件超过 20MB".into()); }
    let bytes = base64::engine::general_purpose::STANDARD.decode(&request.base64_data).map_err(|e| format!("原附件解码失败：{e}"))?;
    if bytes.is_empty() || bytes.len() > 20 * 1024 * 1024 { return Err("原附件为空或超过 20MB".into()); }
    if request.project_id.is_some_and(|id| id <= 0) || request.session_id.is_some_and(|id| id <= 0) || request.stage.len() > 80 || request.run_id.as_ref().is_some_and(|id| id.len() > 120) {
        return Err("归档关联信息无效".into());
    }
    let kind = match request.kind.as_str() {
        "quote" => "报价原稿", "research" => "研发模块清单", "bom" => "BOM原稿",
        "supplier" => "供应商资料", "competitor" => "竞品资料", "voice" => "用户原声", "other" => "其他表格",
        _ => return Err("未知归档用途".into()),
    };
    let project = match request.project_id {
        Some(id) => format!("项目_{}_{id}", component(request.project_code.as_deref().unwrap_or(""))),
        None => format!("未关联项目_会话{}", request.session_id.map(|id| id.to_string()).unwrap_or_else(|| "未指定".into())),
    };
    let mut dir = root.to_path_buf();
    for segment in ["资料归档", &project, kind, &chrono::Local::now().format("%Y-%m-%d").to_string()] {
        dir.push(segment);
        checked_path(root, &dir)?;
        fs::create_dir_all(&dir).map_err(|e| format!("创建归档文件夹失败：{e}"))?;
        checked_path(root, &dir)?;
    }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let stem = component(Path::new(&request.file_name).file_stem().and_then(|v| v.to_str()).unwrap_or("附件"));
    let name = format!("附件_{stem}_{}.{extension}", &hash[..16]);
    let path = dir.join(&name);
    checked_path(root, &path)?;
    match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut file) => { file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|e| format!("归档写入失败：{e}"))?; }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if fs::read(&path).map_err(|e| e.to_string())? != bytes { return Err("归档文件内容不符，未覆盖现有文件".into()); }
        }
        Err(e) => return Err(format!("保存归档失败：{e}")),
    }
    let record_path = dir.join(format!("{name}.归档记录.jsonl"));
    checked_path(root, &record_path)?;
    if record_path.exists() && fs::read_to_string(&record_path).map_err(|e| e.to_string())?.lines().any(|line| serde_json::from_str::<serde_json::Value>(line).ok().map_or(true, |v| v["sha256"] != hash)) {
        return Err("归档记录无效，未追加或覆盖现有文件".into());
    }
    let record = serde_json::json!({"originalName":request.file_name,"sha256":hash,"bytes":bytes.len(),"projectId":request.project_id,"projectCode":request.project_code,"kind":request.kind,"sessionId":request.session_id,"runId":request.run_id,"stage":request.stage,"recordedAt":chrono::Local::now().to_rfc3339()});
    let mut log = fs::OpenOptions::new().append(true).create(true).open(&record_path).map_err(|e| e.to_string())?;
    writeln!(log, "{record}").and_then(|_| log.sync_all()).map_err(|e| format!("归档记录保存失败：{e}"))?;
    Ok(serde_json::json!({"name":name,"type":extension,"dir":dir.to_string_lossy(),"path":path.to_string_lossy(),"sha256":hash}))
}

#[tauri::command]
pub fn archive_excel_attachment(request: ArchiveRequest) -> Result<serde_json::Value, String> {
    let root = configured_export_dir(request.target_dir.clone())?;
    archive(&root, request)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_preserves_bytes_versions_and_links_without_overwrite() {
        let root = env::temp_dir().join(format!("costhub-archive-{}-{}", std::process::id(), chrono::Local::now().timestamp_nanos_opt().unwrap()));
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let request = |bytes: &[u8]| ArchiveRequest { file_name:"报价.xlsx".into(),base64_data:base64::engine::general_purpose::STANDARD.encode(bytes),target_dir:None,project_id:Some(7),project_code:Some("../CON:项目".into()),kind:"quote".into(),session_id:Some(2),run_id:Some("run1".into()),stage:"待人工审核".into() };
        let first = archive(&root, request(b"original bytes")).unwrap();
        assert_eq!(archive(&root, request(b"original bytes")).unwrap()["path"], first["path"]);
        let second = archive(&root, request(b"changed bytes")).unwrap();
        assert_ne!(first["path"], second["path"]);
        let path = PathBuf::from(first["path"].as_str().unwrap());
        assert_eq!(fs::read(&path).unwrap(), b"original bytes");
        let log = fs::read_to_string(format!("{}.归档记录.jsonl", path.display())).unwrap();
        assert_eq!(log.lines().count(), 2);
        assert_eq!(serde_json::from_str::<serde_json::Value>(log.lines().next().unwrap()).unwrap()["projectId"], 7);
        let mut invalid = request(b"bytes"); invalid.file_name = "../costhub.db".into();
        assert!(archive(&root, invalid).is_err());
        let log_path = format!("{}.归档记录.jsonl", path.display());
        fs::write(&log_path, b"foreign data").unwrap();
        assert!(archive(&root, request(b"original bytes")).is_err());
        assert_eq!(fs::read(&log_path).unwrap(), b"foreign data");
        fs::write(&path, b"tampered").unwrap();
        assert!(archive(&root, request(b"original bytes")).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
