use super::*;
use std::sync::atomic::Ordering;

#[derive(Default)]
pub struct DataSafetyState(pub tokio::sync::Mutex<Option<String>>);

#[derive(Serialize, Deserialize)]
struct SafetyStore {
    #[serde(default = "review_mode")]
    mode: String,
    #[serde(default)]
    records: Vec<serde_json::Value>,
}
fn review_mode() -> String { "review".into() }
impl Default for SafetyStore {
    fn default() -> Self { Self { mode: review_mode(), records: Vec::new() } }
}
fn safety_path() -> PathBuf { backups_dir().join("data-safety.json") }
// ponytail: one JSON index, linear read/write; use a separate SQLite audit store if frequent writes make this measurable.
fn read_store() -> Result<SafetyStore, String> {
    if !safety_path().exists() { return Ok(SafetyStore::default()); }
    let store: SafetyStore = serde_json::from_slice(&fs::read(safety_path()).map_err(|e| e.to_string())?)
        .map_err(|e| format!("数据保护记录损坏，已禁止 AI 写入：{e}"))?;
    if !matches!(store.mode.as_str(), "review" | "read_only") { return Err("AI 写入策略无效".into()); }
    Ok(store)
}
fn save_store(store: &SafetyStore) -> Result<(), String> {
    fs::create_dir_all(backups_dir()).map_err(|e| e.to_string())?;
    let temp = backups_dir().join("data-safety.json.tmp");
    let mut file = fs::File::create(&temp).map_err(|e| e.to_string())?;
    use std::io::Write;
    file.write_all(&serde_json::to_vec(store).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(temp, safety_path()).map_err(|e| format!("数据保护记录保存失败：{e}"))
}
fn now() -> String { chrono::Local::now().to_rfc3339() }
fn file_hash(path: &Path) -> Result<String,String> {
    use std::io::Read;
    let mut file=fs::File::open(path).map_err(|e|e.to_string())?;
    let mut hash=Sha256::new();let mut buffer=[0_u8;65536];
    loop {let n=file.read(&mut buffer).map_err(|e|e.to_string())?;if n==0{break;}hash.update(&buffer[..n]);}
    Ok(format!("{:x}",hash.finalize()))
}
fn verify_hash(path:&Path,record:Option<&serde_json::Value>)->Result<(),String>{
    if let Some(expected)=record.and_then(|r|r["sha256"].as_str()){
        if file_hash(path)?!=expected{return Err("恢复点内容已改变，与创建时校验值不一致，禁止恢复".into());}
    }
    Ok(())
}
fn unknown(record: &serde_json::Value) -> bool {
    matches!(record["status"].as_str(), Some("attempted" | "unknown")) && record["reviewed"] != true
}
fn db_write_tool(id: &str) -> bool {
    matches!(id, "save_part" | "save_project" | "save_project_bom_item" | "save_project_target"
        | "save_project_measure" | "save_worklog" | "save_quote_review" | "save_competitor"
        | "save_supplier_profile" | "save_project_sku" | "create_todo" | "add_goal"
        | "save_selling_analysis" | "save_project_analysis" | "import_bom_to_project"
        | "import_supplier_quote" | "import_competitor_bom" | "import_voice_items" | "canonicalize_project"
        | "write_business_data" | "save_business_tool" | "write_excel")
}

pub async fn snapshot(pool: &SqlitePool, kind: &str) -> Result<serde_json::Value, String> {
    fs::create_dir_all(backups_dir()).map_err(|e| e.to_string())?;
    let name = format!("costhub-{kind}-{}.db", chrono::Local::now().format("%Y%m%d-%H%M%S-%f"));
    let dest = backups_dir().join(&name);
    if dest.exists() { return Err("恢复点文件已存在，请重试".into()); }
    let mut connection = pool.acquire().await.map_err(|e| e.to_string())?;
    if let Err(error) = sqlx::query("VACUUM INTO ?").bind(dest.to_string_lossy().as_ref()).execute(&mut *connection).await {
        let _ = fs::remove_file(&dest);
        return Err(format!("数据库一致性快照失败，未开始修改：{error}"));
    }
    Ok(serde_json::json!({"name":name,"path":dest.to_string_lossy(),"created_at":now(),"kind":kind,"status":"succeeded","sha256":file_hash(&dest)?}))
}

#[tauri::command]
pub async fn get_data_safety(state: State<'_, DataSafetyState>, pools: State<'_, FrontendSqlitePools>) -> Result<serde_json::Value, String> {
    let active = state.0.lock().await;
    let mut store = read_store()?;
    for record in &mut store.records {
        if record["status"] == "attempted" && active.as_deref() != record["action_id"].as_str() { record["status"] = "unknown".into(); }
        record["available"] = record["name"].as_str().map(|name| backups_dir().join(name).is_file()).unwrap_or(false).into();
    }
    let unresolved = store.records.iter().filter(|r| unknown(r)).count();
    // Details are fetched separately; do not load every BOM argument into the settings list.
    let records: Vec<_> = store.records.iter().rev().take(200).map(|record| {
        let mut row = record.clone();
        if let Some(fields) = row.as_object_mut() { for key in ["args_json", "preview_json", "result"] { fields.remove(key); } }
        row
    }).collect();
    Ok(serde_json::json!({"mode":store.mode,"records":records,"unresolved":unresolved,"active":active.is_some(),"total":store.records.len(),"requiresRestart":pools.1.load(Ordering::SeqCst)}))
}

#[tauri::command]
pub async fn set_ai_write_mode(mode: String, state: State<'_, DataSafetyState>) -> Result<(), String> {
    if !matches!(mode.as_str(), "review" | "read_only") { return Err("只允许逐次审核或只读，不能启用自动写库".into()); }
    let active = state.0.lock().await;
    if active.is_some() { return Err("正在执行数据操作，请等待结束后再切换".into()); }
    let mut store = read_store()?; store.mode = mode; save_store(&store)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiWriteRequest { tool_id: String, action_id: String, args_json: String, preview_json: String }

#[tauri::command]
pub async fn begin_ai_write(request: AiWriteRequest, state: State<'_, DataSafetyState>, pools: State<'_, FrontendSqlitePools>) -> Result<serde_json::Value, String> {
    if !db_write_tool(&request.tool_id) || request.action_id.trim().is_empty() || request.action_id.len() > 512
        || request.args_json.len() > 1_000_000 || request.preview_json.len() > 1_000_000 { return Err("AI 写入标识或载荷无效".into()); }
    serde_json::from_str::<serde_json::Value>(&request.args_json).map_err(|_| "写入参数不是有效 JSON")?;
    serde_json::from_str::<serde_json::Value>(&request.preview_json).map_err(|_| "写入预览不是有效 JSON")?;
    let mut active = state.0.lock().await;
    if active.is_some() { return Err("已有数据操作执行中，拒绝并发 AI 写入".into()); }
    let mut store = read_store()?;
    if store.mode == "read_only" { return Err("AI 数据保护已设为只读；可以分析、准备审核稿，不能写业务数据".into()); }
    if store.records.iter().any(unknown) { return Err("有结果未知的 AI 写入，请在设置的数据管理核对或回滚后再继续".into()); }
    if store.records.iter().any(|r| r["action_id"] == request.action_id) { return Err("该 AI 动作已有记录，禁止重复执行".into()); }
    let pool = frontend_sql_pool(&get_db_url(), &pools).await?;
    let mut record = snapshot(&pool, "ai-before").await?;
    record["kind"] = "ai_write".into(); record["tool_id"] = request.tool_id.into();
    record["action_id"] = request.action_id.clone().into(); record["args_json"] = request.args_json.into();
    record["preview_json"] = request.preview_json.into(); record["status"] = "attempted".into();
    store.records.push(record.clone());
    save_store(&store)?;
    *active = Some(request.action_id);
    Ok(record)
}

#[tauri::command]
pub async fn finish_ai_write(action_id: String, status: String, result: String, state: State<'_, DataSafetyState>) -> Result<(), String> {
    if !matches!(status.as_str(), "succeeded" | "unknown" | "cancelled" | "blocked") || result.len() > 1_000_000 { return Err("AI 写入结果无效".into()); }
    let mut active = state.0.lock().await;
    if active.as_deref() != Some(action_id.as_str()) { return Err("AI 写入动作不匹配".into()); }
    let outcome = (|| {
        let mut store = read_store()?;
        let record = store.records.iter_mut().find(|r| r["action_id"] == action_id).ok_or("找不到写入恢复点")?;
        record["status"] = status.into(); record["result"] = result.into(); record["finished_at"] = now().into();
        save_store(&store)
    })();
    *active = None; // If persistence fails, attempted stays unknown and blocks the next write.
    outcome
}

#[tauri::command]
pub async fn review_ai_write_record(backup_name: String, state: State<'_, DataSafetyState>) -> Result<(), String> {
    let active = state.0.lock().await;
    if active.is_some() { return Err("请等待当前写入结束".into()); }
    let mut store = read_store()?;
    let record = store.records.iter_mut().find(|r| r["name"] == backup_name).ok_or("未找到写入记录")?;
    record["reviewed"] = true.into(); record["reviewed_at"] = now().into(); save_store(&store)
}

fn backup_path(name: &str) -> Result<PathBuf, String> {
    if name.is_empty() || name.len() > 160 || !name.ends_with(".db") || name.contains("..")
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) { return Err("非法的备份文件名".into()); }
    let path = backups_dir().join(name);
    let meta = fs::symlink_metadata(&path).map_err(|_| "备份文件不存在")?;
    if !meta.is_file() || meta.file_type().is_symlink() || fs::canonicalize(&path).map_err(|e| e.to_string())?.parent()
        != Some(fs::canonicalize(backups_dir()).map_err(|e| e.to_string())?.as_path()) { return Err("备份路径不安全".into()); }
    Ok(path)
}
async fn inspect(path: &Path) -> Result<serde_json::Value, String> {
    let mut db = SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(path).read_only(true)).await.map_err(|e| format!("备份无法读取：{e}"))?;
    let result = async {
        let rows: Vec<(String,)> = sqlx::query_as("PRAGMA integrity_check").fetch_all(&mut db).await.map_err(|e| e.to_string())?;
        if rows.len() != 1 || rows[0].0 != "ok" { return Err("备份完整性检查失败，不能恢复".into()); }
        let version: (i64,) = sqlx::query_as("PRAGMA user_version").fetch_one(&mut db).await.map_err(|e| e.to_string())?;
        // Keep in sync with SCHEMA_VERSION in src/db/core.ts; newer formats remain blocked.
        if version.0 > 14 { return Err("备份由更新版本生成，请使用对应版本恢复".into()); }
        let mut counts = serde_json::Map::new();
        for table in ["parts", "projects", "project_boms", "project_skus", "supplier_quote_batches", "competitors", "material_price_series", "material_price_points", "material_price_imports", "historical_prices"] {
            let exists: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?").bind(table).fetch_one(&mut db).await.map_err(|e| e.to_string())?;
            if exists.0 == 0 {
                if matches!(table, "parts" | "projects" | "project_boms") { return Err("文件不是完整的 CostHub 业务备份".into()); }
                counts.insert(table.into(), 0.into()); continue;
            }
            let count: (i64,) = sqlx::query_as(&format!("SELECT COUNT(*) FROM {table}")).fetch_one(&mut db).await.map_err(|e| e.to_string())?;
            counts.insert(table.into(), count.0.into());
        }
        Ok(serde_json::json!({"schema":version.0,"counts":counts,"integrity":"ok"}))
    }.await;
    // Drop closes SQLite's worker asynchronously; explicitly release its Windows file handle before restoring/deleting a backup.
    db.close().await.map_err(|e| format!("备份连接关闭失败：{e}"))?;
    result
}

#[tauri::command]
pub async fn inspect_database_backup(backup_name: String, state: State<'_, DataSafetyState>) -> Result<serde_json::Value, String> {
    let _guard = state.0.lock().await;
    let record=read_store()?.records.into_iter().find(|r|r["name"]==backup_name && r["kind"]!="restore");
    let result=async{let path=backup_path(&backup_name)?;verify_hash(&path,record.as_ref())?;inspect(&path).await}.await;
    let mut result=match result {Ok(value)=>value,Err(error) if record.is_some()=>serde_json::json!({"integrity":"invalid","error":error,"counts":{},"schema":null}),Err(error)=>return Err(error)};
    result["record"] = record.unwrap_or(serde_json::Value::Null);
    Ok(result)
}

// Audit and conversations are evidence, not business values to erase on rollback.
async fn retain_audit(stage: &Path, protection: &Path) -> Result<(), String> {
    let mut db = SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(stage)).await.map_err(|e| e.to_string())?;
    sqlx::query("ATTACH DATABASE ? AS retained").bind(protection.to_string_lossy().as_ref()).execute(&mut db).await.map_err(|e| e.to_string())?;
    for table in ["ai_egress_audit", "ai_request_logs", "ai_bridge_logs", "ai_think_logs", "local_ai_sessions", "local_ai_messages", "local_ai_logs", "local_ai_session_events", "local_ai_action_ledger", "write_audit_logs", "outbound_request_logs"] {
        let schema: Option<(String,)> = sqlx::query_as("SELECT sql FROM retained.sqlite_master WHERE type='table' AND name=?").bind(table).fetch_optional(&mut db).await.map_err(|e| e.to_string())?;
        if let Some((schema,)) = schema {
            sqlx::query(&format!("DROP TABLE IF EXISTS main.{table}")).execute(&mut db).await.map_err(|e| e.to_string())?;
            sqlx::query(&schema).execute(&mut db).await.map_err(|e| e.to_string())?;
            sqlx::query(&format!("INSERT INTO main.{table} SELECT * FROM retained.{table}")).execute(&mut db).await.map_err(|e| e.to_string())?;
        }
    }
    db.close().await.map_err(|e| e.to_string())
}

fn approved_backup<'a>(store: &'a SafetyStore, active: Option<&str>, action_id: &str) -> Result<&'a serde_json::Value, String> {
    if active != Some(action_id) { return Err("写入恢复点不属于当前已批准操作；未开始修改".into()); }
    store.records.iter().find(|r| r["action_id"] == action_id && r["kind"] == "ai_write"
        && r["status"] == "attempted" && r["tool_id"].as_str().is_some_and(db_write_tool))
        .ok_or_else(|| "找不到当前操作的有效恢复点；未开始修改".into())
}

pub async fn manual_backup(pools: State<'_, FrontendSqlitePools>, safety: State<'_, DataSafetyState>, description: Option<String>, ai_action_id: Option<String>) -> Result<serde_json::Value, String> {
    let active = safety.0.lock().await;
    if let Some(action_id) = ai_action_id {
        let store = read_store()?;
        let record = approved_backup(&store, active.as_deref(), &action_id)?;
        let path = backup_path(record["name"].as_str().ok_or("写入恢复点文件名缺失")?)?;
        verify_hash(&path, Some(record))?;
        return Ok(record.clone());
    }
    if active.is_some() { return Err("数据操作执行中，暂时不能创建手动备份".into()); }
    let pool = frontend_sql_pool(&get_db_url(), &pools).await?;
    let mut record = snapshot(&pool, "backup").await?;
    if let Some(text) = description { if text.len()>2000 { return Err("恢复点说明过长".into()); } record["description"] = text.into(); }
    let mut store = read_store()?; store.records.push(record.clone()); save_store(&store)?;
    Ok(record)
}

pub async fn restore(name: String, pools: State<'_, FrontendSqlitePools>, safety: State<'_, DataSafetyState>) -> Result<String, String> {
    let mut active = safety.0.lock().await;
    if active.is_some() { return Err("有 AI 写入执行中，请等待结束后再回滚".into()); }
    let mut store = read_store()?;
    let src = backup_path(&name)?;
    verify_hash(&src,store.records.iter().find(|r|r["name"]==name && r["kind"]!="restore"))?;
    inspect(&src).await?;
    let pool = frontend_sql_pool(&get_db_url(), &pools).await?;
    // Quiesce renderer mutations before taking the recovery snapshot, not after it.
    pools.1.store(true, Ordering::SeqCst);
    let protection = match snapshot(&pool, "before-restore").await { Ok(value)=>value,Err(error)=>{pools.1.store(false,Ordering::SeqCst);return Err(error);} };
    store.records.push(protection.clone());
    if let Err(error)=save_store(&store){pools.1.store(false,Ordering::SeqCst);return Err(error);}
    let stage = backups_dir().join(format!("restore-stage-{}.db", chrono::Local::now().format("%Y%m%d-%H%M%S-%f")));
    let outcome = async {
        let mut source = SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&src).read_only(true)).await.map_err(|e| e.to_string())?;
        sqlx::query("VACUUM INTO ?").bind(stage.to_string_lossy().as_ref()).execute(&mut source).await.map_err(|e| e.to_string())?;
        source.close().await.map_err(|e| e.to_string())?;
        retain_audit(&stage, Path::new(protection["path"].as_str().ok_or("恢复前备份路径无效")?)).await?;
        inspect(&stage).await?;
        // Block all renderer SQL while closing connections and swapping the validated file.
        let mut live = pools.0.write().await;
        for (_, connection) in live.drain() { connection.close().await; }
        let db_path = db_dir().join("costhub.db");
        // Never let WAL from the replaced database be replayed onto the restored file.
        for suffix in ["-wal", "-shm"] {
            let path=db_dir().join(format!("costhub.db{suffix}"));
            if path.exists(){fs::remove_file(path).map_err(|e|format!("数据库日志仍被占用，未替换主库：{e}；请重新启动"))?;}
        }
        let old = backups_dir().join(format!("restore-old-{}.db", chrono::Local::now().format("%Y%m%d-%H%M%S-%f")));
        fs::rename(&db_path, &old).map_err(|e| format!("数据库仍被占用，未覆盖当前库：{e}"))?;
        if let Err(error) = fs::rename(&stage, &db_path) {
            fs::rename(&old, &db_path).map_err(|rollback| format!("恢复交换失败：{error}；回换失败：{rollback}。请保留 backups 目录"))?;
            return Err(format!("恢复交换失败，已保留原库：{error}"));
        }
        let _ = fs::remove_file(old);
        // Closing SQLite normally checkpoints WAL; refuse stale connections until process restart.
        for record in &mut store.records { if unknown(record) { record["reviewed"] = true.into(); } }
        store.records.push(serde_json::json!({"kind":"restore","name":name,"created_at":now(),"status":"succeeded","protection":protection["name"]}));
        if let Err(error) = save_store(&store) { return Err(format!("数据已恢复，恢复日志收尾失败：{error}。必须重新启动并核对")); }
        Ok(format!("已恢复 {name}；恢复前数据已另存 {}。请重新启动 CostHub", protection["name"].as_str().unwrap_or_default()))
    }.await;
    *active = None;
    let _ = fs::remove_file(stage);
    outcome
}

pub async fn delete(name: String, safety: State<'_, DataSafetyState>) -> Result<(), String> {
    let active = safety.0.lock().await;
    if active.is_some() { return Err("数据操作执行中不能删除恢复点".into()); }
    let path = backup_path(&name)?;
    let mut store = read_store()?;
    if store.records.iter().any(|r| r["name"] == name && unknown(r)) { return Err("请先核对结果未知的写入，不能直接删除它的恢复点".into()); }
    fs::remove_file(path).map_err(|e| e.to_string())?;
    let wal = backups_dir().join(format!("{name}-wal")); if wal.exists() { fs::remove_file(wal).map_err(|e| e.to_string())?; }
    for record in &mut store.records { if record["name"] == name { record["deleted_at"] = now().into(); } }
    save_store(&store)
}

#[tauri::command]
pub fn restart_after_database_restore(app: tauri::AppHandle, pools: State<'_, FrontendSqlitePools>) -> Result<(), String> {
    if !pools.1.load(Ordering::SeqCst) { return Err("尚未执行数据库恢复".into()); }
    std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(300)); app.restart(); });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_domain_backup_reuses_only_its_active_approved_action() {
        let mut store = SafetyStore::default();
        store.records.push(serde_json::json!({"action_id":"approved-1","kind":"ai_write","status":"attempted","tool_id":"write_business_data","name":"original.db"}));
        assert_eq!(approved_backup(&store, Some("approved-1"), "approved-1").unwrap()["name"], "original.db");
        for (active, requested) in [(None, "approved-1"), (Some("other"), "approved-1"), (Some("approved-1"), "other")] {
            assert!(approved_backup(&store, active, requested).is_err());
        }
        for (field, value) in [("status", "succeeded"), ("status", "unknown"), ("kind", "backup"), ("tool_id", "sql_execute")] {
            let mut invalid = SafetyStore { records: store.records.clone(), ..SafetyStore::default() };
            invalid.records[0][field] = value.into();
            assert!(approved_backup(&invalid, Some("approved-1"), "approved-1").is_err());
        }
        store.records.clear();
        assert!(approved_backup(&store, Some("approved-1"), "approved-1").is_err());
    }

    #[test]
    fn business_templates_use_existing_gate_without_allowing_arbitrary_commands() {
        assert!(db_write_tool("write_business_data"));
        assert!(db_write_tool("save_business_tool"));
        for tool in ["sql_execute", "exec", "set_ai_write_mode", "settings", "write_arbitrary_table"] {
            assert!(!db_write_tool(tool));
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn backup_schema_matches_frontend_and_blocks_future_version() {
        let current: i64 = include_str!("../../src/db/core.ts").split("const SCHEMA_VERSION = ").nth(1).unwrap().split(';').next().unwrap().trim().parse().unwrap();
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("costhub-backup-schema-{}-{nonce}.db", std::process::id()));
        for version in [9, current, current + 1] {
            let mut db = SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&path).create_if_missing(true)).await.unwrap();
            for table in ["parts", "projects", "project_boms"] {
                sqlx::query(&format!("CREATE TABLE IF NOT EXISTS {table}(id INTEGER PRIMARY KEY)")).execute(&mut db).await.unwrap();
            }
            sqlx::query(&format!("PRAGMA user_version = {version}")).execute(&mut db).await.unwrap();
            db.close().await.unwrap();
            let result = inspect(&path).await;
            if version <= current { assert_eq!(result.unwrap()["schema"], version); }
            else { assert!(result.unwrap_err().contains("更新版本")); }
        }
        fs::remove_file(path).unwrap();
    }
}
