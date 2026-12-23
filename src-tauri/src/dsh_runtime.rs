use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::watch;

const PROFILE_ID: &str = "costhub-runtime";
const PROFILE_PREFIX: &str = "costhub-runtime-";
const PROFILE_PATCH: &str = include_str!("../../tools/dsh-runtime/task6/cordis.patch.yml");
const TOOL_INVENTORY_GUARD: &str = include_str!("../../tools/dsh-runtime/tool-inventory-guard.mjs");
const SESSION_RESUME_PLUGIN: &str = include_str!("../../tools/dsh-runtime/session-resume.mjs");
const LIVE_STREAM_PLUGIN: &str = include_str!("../../tools/dsh-runtime/live-stream.mjs");
const SDK_CONTROL_PLUGIN: &str = include_str!("../../tools/dsh-runtime/sdk-control.mjs");
const DSH_VERSION: &str = "0.2.2-rc.5";
const DSH_SESSION_PREFIX: &str = "costhub-session-";
const DATABASE_ID_SETTING: &str = "_costhub_dsh_database_identity";
const MAX_PROMPT_CHARS: usize = 32_000;
const MAX_OUTPUT_CHARS: usize = 2_000_000;
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const CHILD_READ_TOOLS: &[&str] = &[
    "query_business_data", "query_projects", "query_project_bom", "query_project_cost", "query_project_skus",
    "query_project_followups", "query_quote_versions", "query_cost_snapshots", "query_tender_analysis",
    "query_parts", "query_part_suppliers", "query_supplier_profile", "query_modules", "query_target_status",
    "query_competitors", "query_competitor_bom", "query_competitor_review_draft", "compare_project_competitor",
    "query_quote_review_draft", "query_sku_merge_candidates", "query_material_insight", "query_material_price_history",
    "query_worklog", "now", "calc", "read", "search_files", "analyze_spreadsheet", "result_read",
];
const DSH_AGENT_TOOLS: &[&str] = &["subagent", "subagent_fork", "send_message", "interrupt_agent", "list_agents", "wait_agent", "todo_write", "skill"];
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const ACTIVE_PLUGIN_IDS: &[&str] = &[
    "session-checkpoint-policy",
    "tool-executor-native",
    "sdk-app-startup",
    "costhub-sdk-control",
    "session-projection",
    "filesystem",
    "working-directory",
    "timer",
    "llm",
    "session",
    "session-title",
    "system-prompt",
    "tools",
    "agent",
    "llm-retry",
    "agent-loop",
    "sessions",
    "llm-pi-ai",
    "attachment-local",
    "dsh-token-meter",
    "dsh-compaction-tool-result-pruner",
    "dsh-compaction-basic",
    "costhub-readonly-project-mcp",
    "costhub-tool-inventory-guard",
    "costhub-skill-registry",
    "costhub-office-skills",
    "costhub-skill-tool",
    "image-offload",
    "costhub-session-resume",
    "costhub-live-stream",
    "session-query",
    "subagents",
    "costhub-subagent-spawn",
    "costhub-subagent-fork",
    "costhub-subagent-tool",
    "costhub-subagent-fork-tool",
    "costhub-subagent-control",
    "costhub-task-todo",
];
const TASK2_PLUGIN_IDS: &[&str] = &[
    "session-checkpoint-policy",
    "tool-executor-native",
    "sdk-app-startup",
    "sdk-jsonrpc-server",
    "timer",
    "llm",
    "session",
    "session-title",
    "session-projection",
    "filesystem",
    "working-directory",
    "system-prompt",
    "tools",
    "agent",
    "llm-retry",
    "agent-loop",
    "sessions",
    "llm-pi-ai",
    "costhub-tool-inventory-guard",
];
const MAX_TOOL_CALLS_PER_TURN: usize = 64;
const MAX_TOOL_PAGE_SIZE: i64 = 50;
const MAX_TOOL_OFFSET: i64 = 1_000_000;
const MAX_MCP_BODY_BYTES: usize = 64 * 1024;
const MAX_TOOL_RESULT_BYTES: usize = 48 * 1024;
const MAX_COMPARE_QUOTE_LINES: i64 = 2_500;
const MCP_PROTOCOL_VERSION: &str = "2025-11-25";
// DSH 物料公开检索会在 UI 工具回执内等待人工审批；JS 最多等待 9 分钟。
const UI_TOOL_APPROVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Default)]
pub struct DshRuntimeState {
    cancel: Arc<Mutex<CancelState>>,
    proposals: ToolProposalRegistry,
    residents: ResidentPool,
}

#[derive(Clone, Default)]
struct ResidentPool(Arc<Mutex<ResidentPoolState>>);

#[derive(Default)]
struct ResidentPoolState {
    idle: HashMap<String, ResidentRuntime>,
    busy: HashSet<String>,
    preparing: Option<(String, watch::Receiver<()>)>,
}

struct ResidentRuntime {
    child: Child,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<tokio::process::ChildStdout>,
    mcp_server: ProjectMcpServer,
    _profile_guard: RuntimeProfileGuard,
    profile_id: String,
    session_identity: String,
    next_rpc_id: u64,
    last_used: std::time::Instant,
    #[cfg(test)]
    stderr_task: Option<tokio::task::JoinHandle<String>>,
}

struct ResidentLease {
    pool: ResidentPool,
    key: String,
    session_identity: String,
    active: bool,
}

impl ResidentPool {
    fn acquire(
        &self,
        key: String,
        session_identity: String,
        standby: &str,
    ) -> Result<(ResidentLease, Option<ResidentRuntime>, Vec<ResidentRuntime>), String> {
        let mut state = self.0.lock().map_err(|_| "DSH 会话池不可用")?;
        if !state.busy.insert(session_identity.clone()) {
            return Err("此 DSH 会话正在运行另一轮，请等待完成".into());
        }
        // Only a runtime that has never accepted a turn may change sessions.
        let mut resident = state.idle.remove(&key).or_else(|| state.idle.remove(standby));
        if resident.as_mut().is_some_and(|r| !matches!(r.child.try_wait(), Ok(None))) {
            resident = None;
        }
        let stale_keys = state
            .idle
            .iter()
            .filter(|(_, runtime)| runtime.session_identity == session_identity)
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        let stale = stale_keys
            .into_iter()
            .filter_map(|key| state.idle.remove(&key))
            .collect();
        Ok((
            ResidentLease {
                pool: self.clone(),
                key,
                session_identity,
                active: true,
            },
            resident,
            stale,
        ))
    }
}

impl ResidentLease {
    fn store(mut self, mut runtime: ResidentRuntime) -> Option<ResidentRuntime> {
        runtime.last_used = std::time::Instant::now();
        let mut state = self.pool.0.lock().ok()?;
        let evicted = if state.idle.len() >= 2 {
            let key = state
                .idle
                .iter()
                .min_by_key(|(_, runtime)| runtime.last_used)
                .map(|(key, _)| key.clone());
            key.and_then(|key| state.idle.remove(&key))
        } else {
            None
        };
        state.idle.insert(self.key.clone(), runtime);
        state.busy.remove(&self.session_identity);
        self.active = false;
        evicted
    }
}

impl Drop for ResidentLease {
    fn drop(&mut self) {
        if self.active {
            if let Ok(mut state) = self.pool.0.lock() {
                state.busy.remove(&self.session_identity);
            }
        }
    }
}

#[derive(Clone, Default)]
struct ToolProposalRegistry(
    Arc<Mutex<HashMap<String, Sender<Value>>>>,
    Arc<Mutex<HashMap<String, tokio::sync::mpsc::Sender<SteeringRequest>>>>,
);

struct SteeringRequest {
    text: String,
    mode: String,
    message_id: Option<String>,
    reply: tokio::sync::oneshot::Sender<Result<String, String>>,
}

struct SteeringGuard(ToolProposalRegistry, String);
impl Drop for SteeringGuard {
    fn drop(&mut self) {
        if let Ok(mut controls) = self.0 .1.lock() {
            controls.remove(&self.1);
        }
    }
}

impl ToolProposalRegistry {
    fn register(&self, action_id: &str) -> Result<Receiver<Value>, String> {
        let (sender, receiver) = mpsc::channel();
        let mut pending = self.0.lock().map_err(|_| "DSH 写入审批队列不可用")?;
        if pending.len() >= 32 || pending.contains_key(action_id) {
            return Err("该写入提议已在等待确认或审批队列已满".into());
        }
        pending.insert(action_id.to_owned(), sender);
        Ok(receiver)
    }

    fn resolve(&self, action_id: &str, result: Value) -> Result<bool, String> {
        let Some(sender) = self
            .0
            .lock()
            .map_err(|_| "DSH 写入审批队列不可用")?
            .remove(action_id)
        else {
            return Ok(false);
        };
        Ok(sender.send(result).is_ok())
    }

    fn remove(&self, action_id: &str) {
        if let Ok(mut pending) = self.0.lock() {
            pending.remove(action_id);
        }
    }
}

#[derive(Clone)]
struct WorklogApprovalContext {
    run_id: String,
    session_id: i64,
    events: Channel<DshRuntimeEvent>,
    proposals: ToolProposalRegistry,
    cancel_rx: watch::Receiver<bool>,
    active: Arc<AtomicBool>,
}

struct RuntimeDirs {
    home: PathBuf,
    workspace: PathBuf,
    db_url: String,
    session_scope: String,
    tool_calls: Option<Arc<std::sync::atomic::AtomicUsize>>,
}

struct DshModelMetadata {
    api_base_url: String,
    model_id: String,
    context_window: u32,
    vision: bool,
}

struct RuntimeBinaries {
    node: PathBuf,
    install: PathBuf,
}

#[derive(Default)]
struct CancelState {
    active: HashMap<String, watch::Sender<bool>>,
    before_start: HashSet<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshPromptRequest {
    #[serde(default)]
    tool_catalog: Vec<Value>,
    #[serde(default)]
    initial_tools: Vec<String>,
    #[serde(default)]
    local_api: Option<DshLocalApiConfig>,
    run_id: String,
    session_id: i64,
    text: String,
    model: String,
    base_url: Option<String>,
    #[serde(default)]
    max_tokens: Option<u32>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    project_id: Option<i64>,
    #[serde(default)]
    images: Vec<DshImage>,
    #[serde(default)]
    resident: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DshLocalApiConfig {
    context_window: Option<u32>,
    vision: Option<bool>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DshImage {
    data: String,
    mime_type: String,
}

struct ProjectMcpServer {
    endpoint: String,
    token: String,
    stopping: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    approval: Arc<Mutex<Option<WorklogApprovalContext>>>,
    call_counter: Arc<std::sync::atomic::AtomicUsize>,
}

impl ProjectMcpServer {
    fn start(
        project_id: Option<i64>,
        db_url: String,
        tool_calls: Option<Arc<std::sync::atomic::AtomicUsize>>,
        approval: Option<WorklogApprovalContext>,
    ) -> Result<Self, String> {
        let listener =
            TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "无法启动本地 CostHub Tool 通道")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "无法配置本地 CostHub Tool 通道")?;
        let port = listener
            .local_addr()
            .map_err(|_| "无法读取本地 Tool 端口")?
            .port();
        let token = ephemeral_token();
        let stopping = Arc::new(AtomicBool::new(false));
        let thread_stopping = stopping.clone();
        let thread_token = token.clone();
        let tool_used = Arc::new(AtomicBool::new(false));
        let thread_tool_used = tool_used.clone();
        let call_counter =
            tool_calls.unwrap_or_else(|| Arc::new(std::sync::atomic::AtomicUsize::new(0)));
        let thread_call_counter = call_counter.clone();
        let bridge_only = approval.is_some();
        let approval = Arc::new(Mutex::new(approval));
        let thread_approval = approval.clone();
        let worker = thread::Builder::new()
            .name("costhub-project-mcp".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .ok();
                while !thread_stopping.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            if let Some(runtime) = runtime.as_ref() {
                                // The listener is nonblocking so its accept loop can observe shutdown.
                                // Accepted sockets must be switched back before reading the HTTP request;
                                // otherwise Windows can return WouldBlock on the first header byte.
                                if stream.set_nonblocking(false).is_ok() {
                                    serve_mcp_connection(
                                        stream,
                                        &thread_token,
                                        project_id,
                                        &db_url,
                                        &thread_tool_used,
                                        &thread_call_counter,
                                        runtime,
                                        &thread_approval,
                                        bridge_only,
                                    )
                                }
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10))
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|_| "无法启动本地 CostHub Tool 服务线程")?;
        Ok(Self {
            endpoint: format!("http://127.0.0.1:{port}/mcp"),
            token,
            stopping,
            thread: Some(worker),
            approval,
            call_counter,
        })
    }

    fn set_approval(&self, approval: Option<WorklogApprovalContext>) {
        if let Ok(mut current) = self.approval.lock() {
            if let Some(previous) = current.as_ref() {
                previous.active.store(false, Ordering::Release);
            }
            *current = approval;
        }
    }

    fn reset_turn(&self) {
        self.call_counter.store(0, Ordering::Release);
    }
}

fn ephemeral_token() -> String {
    let state = std::collections::hash_map::RandomState::new();
    let nonce = format!(
        "{}:{}:{}",
        std::process::id(),
        now_ms(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    (0..4)
        .map(|i| {
            let mut hasher = state.build_hasher();
            hasher.write(nonce.as_bytes());
            hasher.write_u64(i);
            format!("{:016x}", hasher.finish())
        })
        .collect::<Vec<_>>()
        .join("")
}

fn serve_mcp_connection(
    mut stream: TcpStream,
    token: &str,
    project_id: Option<i64>,
    db_url: &str,
    tool_used: &AtomicBool,
    call_counter: &std::sync::atomic::AtomicUsize,
    runtime: &tokio::runtime::Runtime,
    approval_state: &Arc<Mutex<Option<WorklogApprovalContext>>>,
    bridge_only: bool,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut request = Vec::with_capacity(4096);
    let mut byte = [0u8; 1];
    while request.len() <= 16 * 1024 {
        match stream.read(&mut byte) {
            Ok(0) => return,
            Err(_) => return,
            Ok(_) => request.push(byte[0]),
        }
        if request.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    if request.len() > 16 * 1024 {
        write_http(&mut stream, 413, "application/json", b"{}");
        return;
    }
    let headers_text = String::from_utf8_lossy(&request);
    let mut lines = headers_text.lines();
    let first = lines.next().unwrap_or_default();
    let mut first_parts = first.split_whitespace();
    let method = first_parts.next().unwrap_or_default();
    let path = first_parts.next().unwrap_or_default();
    let mut content_len = 0usize;
    let mut authorization = String::new();
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                content_len = value.trim().parse().unwrap_or(usize::MAX);
            }
            if key.eq_ignore_ascii_case("authorization") {
                authorization = value.trim().to_string();
            }
        }
    }
    if !constant_time_equal(
        authorization.as_bytes(),
        format!("Bearer {token}").as_bytes(),
    ) {
        write_http(&mut stream, 401, "application/json", b"{}");
        return;
    }
    if path != "/mcp" {
        write_http(&mut stream, 404, "application/json", b"{}");
        return;
    }
    // The MCP client probes GET after initialize. A stateless server may decline SSE with 405.
    if method != "POST" {
        write_http(&mut stream, 405, "application/json", b"");
        return;
    }
    if content_len > MAX_MCP_BODY_BYTES {
        write_http(&mut stream, 413, "application/json", b"{}");
        return;
    }
    let mut body = vec![0; content_len];
    if stream.read_exact(&mut body).is_err() {
        write_http(&mut stream, 400, "application/json", b"{}");
        return;
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            write_http(&mut stream, 400, "application/json", b"{}");
            return;
        }
    };
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        write_http(&mut stream, 400, "application/json", b"{}");
        return;
    }
    let id = request.get("id").cloned();
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if method == "notifications/initialized" && id.is_none() {
        write_http(&mut stream, 202, "application/json", b"");
        return;
    }
    let Some(id) = id else {
        write_http(&mut stream, 400, "application/json", b"{}");
        return;
    };
    let approval = approval_state.lock().ok().and_then(|value| value.clone());
    let result = match method {
        "initialize" => json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "costhub-readonly", "version": "1.0" }
        }),
        "tools/list" => {
            json!({ "tools": if bridge_only { costhub_bridge_tool_schemas() } else { costhub_tool_schemas_with_worklog(false) } })
        }
        "tools/call" => {
            let params = request.get("params").cloned().unwrap_or(Value::Null);
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let allowed = if bridge_only {
                approval
                    .as_ref()
                    .is_some_and(|current| current.active.load(Ordering::Acquire))
                    && is_costhub_bridge_tool(name)
            } else {
                is_costhub_tool(name) || is_costhub_bridge_tool(name)
            };
            let mut output = if !allowed {
                json!({ "ok": false, "status": "rejected", "code": "UNKNOWN_TOOL", "message": "未知 Tool 已拒绝", "project": null, "evidence": [] })
            } else if validate_tool_args(name, &args).is_err() {
                let (code, message) = validate_tool_args(name, &args).unwrap_err();
                json!({ "ok": false, "status": "rejected", "code": code, "message": message, "project": null, "evidence": [] })
            } else if is_costhub_bridge_tool(name) {
                if call_counter.fetch_add(1, Ordering::AcqRel) >= MAX_TOOL_CALLS_PER_TURN {
                    json!({ "ok": false, "status": "rejected", "code": "TOOL_CALL_LIMIT", "message": "本轮 CostHub 工具调用已达上限", "project": null, "evidence": [] })
                } else if let Some(approval) = approval.as_ref() {
                    request_ui_tool(name, args, &id, approval)
                } else {
                    json!({ "ok": false, "status": "rejected", "code": "UI_BRIDGE_UNAVAILABLE", "message": "CostHub UI 工具桥未连接；未执行工具", "project": null, "evidence": [] })
                }
            } else if name == "get_current_project" && tool_used.swap(true, Ordering::AcqRel) {
                json!({ "ok": false, "status": "rejected", "code": "DUPLICATE_CALL", "message": "本轮只允许调用一次 get_current_project", "project": null, "evidence": [] })
            } else if name == "write_worklog" {
                if call_counter.fetch_add(1, Ordering::AcqRel) >= MAX_TOOL_CALLS_PER_TURN {
                    json!({ "ok": false, "status": "rejected", "code": "TOOL_CALL_LIMIT", "message": "本轮 CostHub 工具调用已达上限", "project": null, "evidence": [] })
                } else if let Some(approval) = approval.as_ref() {
                    propose_worklog(args, approval)
                } else {
                    json!({ "ok": false, "status": "rejected", "code": "WRITE_DISABLED", "message": "当前 CostHub MCP 服务未启用写入审批", "project": null, "evidence": [] })
                }
            } else if call_counter.load(Ordering::Acquire) >= MAX_TOOL_CALLS_PER_TURN {
                json!({ "ok": false, "status": "rejected", "code": "TOOL_CALL_LIMIT", "message": "本轮 CostHub 工具调用已达上限", "project": null, "evidence": [] })
            } else {
                call_counter.fetch_add(1, Ordering::AcqRel);
                match runtime.block_on(async {
                    tokio::time::timeout(
                        Duration::from_secs(3),
                        costhub_tool_result(name, args, project_id, db_url.to_string()),
                    )
                    .await
                }) {
                    Ok(Ok(value)) => value,
                    Ok(Err(_)) => {
                        json!({ "ok": false, "status": "error", "code": "LOOKUP_FAILED", "message": "CostHub 只读查询失败", "project": null, "evidence": [] })
                    }
                    Err(_) => {
                        json!({ "ok": false, "status": "error", "code": "TIMEOUT", "message": "CostHub 只读查询超时", "project": null, "evidence": [] })
                    }
                }
            };
            if is_costhub_bridge_tool(name) {
                if output.get("text").is_none() {
                    output["text"] = output["message"].clone();
                }
                if output.get("result").is_none() {
                    output["result"] = Value::Null;
                }
            }
            let mut text_output = output;
            let images = text_output.as_object_mut().and_then(|object| object.remove("images")).unwrap_or(json!([]));
            let mut content = vec![json!({"type":"text", "text":text_output.to_string()})];
            if text_output["ok"] == true {
                for image in images.as_array().into_iter().flatten() {
                    content.push(json!({"type":"image","mimeType":image["mimeType"],"data":image["data"]}));
                }
            }
            json!({ "content": content, "structuredContent": text_output })
        }
        _ => {
            let response = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } }).to_string();
            write_http(&mut stream, 200, "application/json", response.as_bytes());
            return;
        }
    };
    let response = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
    write_http(&mut stream, 200, "application/json", response.as_bytes());
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

fn write_http(stream: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "Error",
    };
    let allow = if status == 405 { "Allow: POST\r\n" } else { "" };
    let headers = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n{allow}MCP-Protocol-Version: {MCP_PROTOCOL_VERSION}\r\n\r\n", body.len());
    let _ = stream.write_all(headers.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

async fn current_project_result(
    project_id: Option<i64>,
    db_url: String,
) -> Result<Value, sqlx::Error> {
    let Some(project_id) = project_id else {
        return Ok(
            json!({ "ok": true, "status": "empty", "message": "当前页面未选中项目", "project": null, "evidence": [] }),
        );
    };
    if project_id <= 0 {
        return Ok(
            json!({ "ok": false, "status": "rejected", "code": "INVALID_PROJECT_ID", "message": "项目 ID 必须为正整数", "project": null, "evidence": [] }),
        );
    }
    let pool = super::open_frontend_sql_pool(&db_url).await?;
    let row = sqlx::query(
        "SELECT id, code, name FROM projects WHERE id = ? AND COALESCE(is_deleted, 0) = 0",
    )
    .bind(project_id)
    .fetch_optional(&pool)
    .await?;
    let result = if let Some(row) = row {
        let id: i64 = sqlx::Row::try_get(&row, "id")?;
        let code: String = sqlx::Row::try_get(&row, "code")?;
        let name: String = sqlx::Row::try_get(&row, "name")?;
        json!({ "ok": true, "status": "found", "project": { "id": id, "code": code, "name": name }, "evidence": [{ "source": "projects", "projectId": id }] })
    } else {
        json!({ "ok": false, "status": "not_found", "code": "PROJECT_NOT_FOUND", "message": "当前项目不存在或已删除", "project": null, "evidence": [{ "source": "projects", "projectId": project_id }] })
    };
    pool.close().await;
    if serde_json::to_vec(&result)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
        > MAX_TOOL_RESULT_BYTES
    {
        return Ok(
            json!({ "ok": false, "status": "rejected", "code": "RESULT_TOO_LARGE", "message": "项目结果超过允许大小", "project": null, "evidence": [] }),
        );
    }
    Ok(result)
}

fn costhub_tool_schemas() -> Vec<Value> {
    let page = json!({"type":"object","properties":{
        "offset":{"type":"integer","minimum":0,"maximum":MAX_TOOL_OFFSET},"limit":{"type":"integer","minimum":1,"maximum":MAX_TOOL_PAGE_SIZE}
    },"additionalProperties":false});
    let mut history = page.clone();
    history["properties"]["partId"] = json!({"type":"integer","minimum":1});
    history["properties"]["supplierName"] = json!({"type":"string","maxLength":120});
    history["required"] = json!(["partId"]);
    let empty = json!({"type":"object","properties":{},"additionalProperties":false});
    [
        ("get_current_project", "读取当前 CostHub 项目的 ID、代号和名称。", empty.clone()),
        ("get_project_context", "读取当前项目的基本规格、类别和状态；不读取成本。", empty.clone()),
        ("get_bom", "读取当前项目的当前 BOM 明细与已确认金额；缺价或缺数量返回 null。支持分页。", page.clone()),
        ("get_supplier_quote", "读取当前项目最新报价轮次中每家供应商最新批次的原始报价行；不推断可比关系。支持分页。", page.clone()),
        ("query_history_price", "读取当前项目 BOM 内器件的本地供应商价格历史。", history),
        ("compare_supplier_quote", "按 CostHub 报价关系比较当前最新轮次与供应商最新批次；仅同币种、同税口径且价格完整的可比报价参与计算。支持分页。", page.clone()),
        ("calculate_cost_gap", "按当前有效 BOM 和未作废目标计算领域成本差额；缺价或缺数量返回 null。", empty.clone()),
        ("get_cost_baseline", "读取当前项目最新已冻结目标成本基线；不存在时返回 empty，不以 0 代替。", empty),
    ].into_iter().map(|(name, description, input_schema)| {
        let output_schema = if name == "get_current_project" {
            json!({"type":"object","properties":{"ok":{"type":"boolean"},"status":{"type":"string"},"project":{"type":["object","null"]},"evidence":{"type":"array"}},"required":["ok","status","project","evidence"]})
        } else {
            json!({"type":"object","properties":{"ok":{"type":"boolean"},"status":{"type":"string"},"data":{},"evidence":{"type":"array"}},"required":["ok","status","data","evidence"]})
        };
        json!({"name":name,"description":description,"inputSchema":input_schema,"outputSchema":output_schema})
    }).collect()
}

fn costhub_tool_schemas_with_worklog(include_worklog: bool) -> Vec<Value> {
    let mut tools = costhub_tool_schemas();
    if include_worklog {
        tools.push(json!({
            "name": "write_worklog",
            "description": "提出新增或更新一条 CostHub 工作手账的请求；CostHub 会显示变更预览并等待用户批准，未批准前不会写入。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type":"string","enum":["create","update"]},
                    "project_code": {"type":"string","maxLength":80},
                    "worklog_id": {"type":"integer","minimum":1},
                    "log_date": {"type":"string","maxLength":40},
                    "title": {"type":"string","maxLength":200},
                    "content": {"type":"string","maxLength":4000},
                    "category": {"type":"string","maxLength":80},
                    "tags": {"type":"string","maxLength":300},
                    "stage": {"type":"string","maxLength":120},
                    "record_type": {"type":"string","maxLength":40},
                    "impact": {"type":"string","maxLength":1000},
                    "next_action": {"type":"string","maxLength":1000},
                    "importance": {"type":"string","maxLength":40},
                    "due_at": {"type":"string","maxLength":40},
                    "is_todo": {"type":"boolean"},
                    "done": {"type":"boolean"}
                },
                "required": ["action","project_code","title","content"],
                "additionalProperties": false
            },
            "outputSchema": {
                "type":"object",
                "properties":{"ok":{"type":"boolean"},"status":{"type":"string"},"text":{"type":"string"},"data":{},"evidence":{"type":"array"}},
                "required":["ok","status","text","data","evidence"]
            }
        }));
    }
    tools.push(json!({
        "name": "discover_costhub_tools",
        "description": "按 CostHub 任务关键词或领域发现有 Manifest 的业务工具，并返回参数 schema、数据范围和隐私级别。先发现，再用 execute_costhub_tool 调用；工具注册不替代后端权限校验。",
        "inputSchema": {
            "type":"object",
            "properties": { "query":{"type":"string","maxLength":300}, "domains":{"type":"string","maxLength":160} },
            "required":["query"], "additionalProperties":false
        },
        "outputSchema":{"type":"object","properties":{"ok":{"type":"boolean"},"text":{"type":"string"}},"required":["ok","text"]}
    }));
    tools.push(json!({
        "name": "execute_costhub_tool",
        "description": "调用一次由 CostHub UI 验证和执行的已登记业务工具。把发现结果中的 Pi 工具 ID 放在 toolId，其业务参数原样放在 args。写入先预览并等待用户确认；DSH 不接触数据库连接或通用 SQL。",
        "inputSchema": {
            "type":"object",
            "properties": { "toolId":{"type":"string","minLength":1,"maxLength":128}, "args":{"type":"object","additionalProperties":true} },
            "required":["toolId","args"], "additionalProperties":false
        },
        "outputSchema":{"type":"object","properties":{"ok":{"type":"boolean"},"status":{"type":"string"},"text":{"type":"string"},"result":{}},"required":["ok","status","text","result"]}
    }));
    for (original, name) in [("discover_costhub_tools", "discover_costhub_readonly_tools"), ("execute_costhub_tool", "execute_costhub_readonly_tool")] {
        let mut read_tool = tools.iter().find(|tool| tool["name"] == original).unwrap().clone();
        read_tool["name"] = json!(name);
        read_tool["description"] = json!(if original == "discover_costhub_tools" { "发现 CostHub 子 agent 的只读数据及隔离文件核算工具；不提供写入、云端或审核稿准备能力。" } else { "只执行已开放的 CostHub 原始数据读取及隔离文件核算。写库、外发、修改原文件、脚本或递归分派全部拒绝；未知不得猜测。" });
        tools.push(read_tool);
    }
    tools
}

fn costhub_bridge_tool_schemas() -> Vec<Value> {
    costhub_tool_schemas_with_worklog(false)
        .into_iter()
        .filter(|tool| {
            tool["name"].as_str().is_some_and(is_costhub_bridge_tool)
        })
        .collect()
}

fn is_costhub_bridge_tool(name: &str) -> bool {
    matches!(name, "discover_costhub_tools" | "execute_costhub_tool" | "discover_costhub_readonly_tools" | "execute_costhub_readonly_tool")
}

fn is_costhub_tool(name: &str) -> bool {
    matches!(
        name,
        "get_current_project"
            | "get_project_context"
            | "get_bom"
            | "get_supplier_quote"
            | "query_history_price"
            | "compare_supplier_quote"
            | "calculate_cost_gap"
            | "get_cost_baseline"
            | "write_worklog"
    )
}

fn validate_costhub_bridge_args(
    name: &str,
    args: &Value,
) -> Result<(), (&'static str, &'static str)> {
    let Some(object) = args.as_object() else {
        return Err(("INVALID_ARGUMENTS", "CostHub 工具参数必须是 JSON 对象"));
    };
    match name {
        "discover_costhub_tools" | "discover_costhub_readonly_tools" => {
            if object
                .keys()
                .any(|key| !["query", "domains"].contains(&key.as_str()))
                || object.get("query").is_some_and(|value| {
                    value
                        .as_str()
                        .map_or(true, |text| text.chars().count() > 300)
                })
                || object.get("domains").is_some_and(|value| {
                    value
                        .as_str()
                        .map_or(true, |text| text.chars().count() > 160)
                })
            {
                return Err(("INVALID_ARGUMENTS", "工具发现参数无效或超过长度限制"));
            }
            Ok(())
        }
        "execute_costhub_tool" | "execute_costhub_readonly_tool" => {
            if object.len() != 2
                || object
                    .get("toolId")
                    .and_then(Value::as_str)
                    .is_none_or(|id| {
                        id.is_empty() || id.len() > 128 || id.chars().any(char::is_control)
                    })
                || !object.get("args").is_some_and(Value::is_object)
                || serde_json::to_vec(&object["args"]).map_or(true, |bytes| bytes.len() > 32_768)
            {
                return Err(("INVALID_ARGUMENTS", "业务工具 ID 或参数对象无效或超过 32KB"));
            }
            if name == "execute_costhub_readonly_tool" && !CHILD_READ_TOOLS.contains(&object["toolId"].as_str().unwrap_or_default()) {
                return Err(("READ_ONLY_SCOPE", "子 agent 没有此工具权限；未执行任何写入、外发或文件修改"));
            }
            Ok(())
        }
        _ => Err(("UNKNOWN_TOOL", "未知 CostHub 工具已拒绝")),
    }
}

fn tool_request_id(run_id: &str, rpc_id: &Value) -> Option<String> {
    let rpc_id = match rpc_id {
        Value::String(value) if value.len() <= 128 => value.as_bytes().to_vec(),
        Value::Number(value) => value.to_string().into_bytes(),
        _ => return None,
    };
    let digest = Sha256::digest(rpc_id);
    let suffix = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Some(format!("dsh:{run_id}:bridge:{suffix}"))
}

fn request_ui_tool(
    name: &str,
    args: Value,
    rpc_id: &Value,
    bridge: &WorklogApprovalContext,
) -> Value {
    if !bridge.active.load(Ordering::Acquire) || *bridge.cancel_rx.borrow() {
        return tool_error("CANCELLED", "本轮已结束；工具未执行", None);
    }
    let Some(request_id) = tool_request_id(&bridge.run_id, rpc_id) else {
        return tool_error(
            "INVALID_REQUEST_ID",
            "CostHub 工具请求 ID 无效；未执行",
            None,
        );
    };
    let receiver = match bridge.proposals.register(&request_id) {
        Ok(receiver) => receiver,
        Err(_) => {
            return tool_error(
                "DUPLICATE_REQUEST",
                "该 CostHub 工具请求已在处理或队列已满",
                None,
            )
        }
    };
    if bridge
        .events
        .send(DshRuntimeEvent::ToolRequest {
            run_id: bridge.run_id.clone(),
            session_id: bridge.session_id,
            seq: 0,
            at: now_ms(),
            request_id: request_id.clone(),
            tool_id: name.to_owned(),
            args,
        })
        .is_err()
    {
        bridge.proposals.remove(&request_id);
        return tool_error(
            "UI_DISCONNECTED",
            "CostHub UI 工具桥已断开；未执行工具",
            None,
        );
    }
    let deadline = Instant::now() + UI_TOOL_APPROVAL_TIMEOUT;
    loop {
        if !bridge.active.load(Ordering::Acquire) || *bridge.cancel_rx.borrow() {
            bridge.proposals.remove(&request_id);
            return tool_error("CANCELLED", "本轮已取消；工具未完成", None);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            bridge.proposals.remove(&request_id);
            return tool_error("UI_TIMEOUT", "等待 CostHub UI 工具响应超时", None);
        }
        match receiver.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Ok(result) => {
                return if bridge.active.load(Ordering::Acquire) {
                    normalize_ui_tool_receipt(result)
                } else {
                    tool_error("CANCELLED", "本轮已结束；工具结果未知", None)
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                bridge.proposals.remove(&request_id);
                return tool_error("UI_UNAVAILABLE", "CostHub UI 工具响应不可用", None);
            }
        }
    }
}

fn normalize_ui_tool_receipt(mut result: Value) -> Value {
    let Some(status) = result
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return tool_error(
            "INVALID_UI_RESULT",
            "CostHub UI 工具回执缺少状态；未按成功处理",
            None,
        );
    };
    let Some(ok) = result.get("ok").and_then(Value::as_bool) else {
        return tool_error(
            "INVALID_UI_RESULT",
            "CostHub UI 工具回执缺少结果标记；未按成功处理",
            None,
        );
    };
    if ok != (status == "succeeded") {
        result["ok"] = Value::Bool(false);
        result["status"] = Value::String(if status == "succeeded" {
            "failed".into()
        } else {
            status.into()
        });
        result["text"] = Value::String("CostHub UI 工具回执状态不一致；未按成功处理。".into());
    }
    result
}

// ponytail: identical payloads in one CostHub session share one action ID; add an explicit user nonce if duplicate identical entries become necessary.
fn worklog_action_id(session_id: i64, args: &Value) -> String {
    let digest = Sha256::digest(serde_json::to_vec(args).unwrap_or_default());
    let suffix = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("dsh:{session_id}:save_worklog:{suffix}")
}

fn validate_worklog_args(args: &Value) -> Result<(), (&'static str, &'static str)> {
    let Some(object) = args.as_object() else {
        return Err(("INVALID_ARGUMENTS", "手账参数必须是 JSON 对象"));
    };
    let string_limits = [
        ("project_code", 80usize),
        ("log_date", 40),
        ("title", 200),
        ("content", 4000),
        ("category", 80),
        ("tags", 300),
        ("stage", 120),
        ("record_type", 40),
        ("impact", 1000),
        ("next_action", 1000),
        ("importance", 40),
        ("due_at", 40),
    ];
    let allowed = string_limits
        .iter()
        .map(|(name, _)| *name)
        .chain(["action", "worklog_id", "is_todo", "done"])
        .collect::<HashSet<_>>();
    if object.keys().any(|key| !allowed.contains(key.as_str())) {
        return Err(("INVALID_ARGUMENTS", "手账参数包含未支持字段"));
    }
    if object
        .get("action")
        .and_then(Value::as_str)
        .map_or(true, |action| !["create", "update"].contains(&action))
    {
        return Err(("INVALID_ARGUMENTS", "action 必须为 create 或 update"));
    }
    for key in ["project_code", "title", "content"] {
        if object
            .get(key)
            .and_then(Value::as_str)
            .map_or(true, str::is_empty)
        {
            return Err((
                "INVALID_ARGUMENTS",
                "project_code、title 和 content 必须是非空文本",
            ));
        }
    }
    for (key, max) in string_limits {
        if object.get(key).is_some_and(|value| {
            value
                .as_str()
                .map_or(true, |text| text.chars().count() > max)
        }) {
            return Err(("INVALID_ARGUMENTS", "手账文本字段类型错误或超过长度限制"));
        }
    }
    let action = object["action"].as_str().unwrap_or_default();
    if action == "create" && object.contains_key("worklog_id") {
        return Err(("INVALID_ARGUMENTS", "新建手账不能传 worklog_id"));
    }
    if action == "update"
        && !object
            .get("worklog_id")
            .and_then(Value::as_i64)
            .is_some_and(|id| id > 0)
    {
        return Err(("INVALID_ARGUMENTS", "更新手账必须提供正整数 worklog_id"));
    }
    for key in ["is_todo", "done"] {
        if object.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err(("INVALID_ARGUMENTS", "is_todo 和 done 必须为布尔值"));
        }
    }
    Ok(())
}

fn propose_worklog(args: Value, approval: &WorklogApprovalContext) -> Value {
    if !approval.active.load(Ordering::Acquire) || *approval.cancel_rx.borrow() {
        return tool_error("CANCELLED", "本轮已结束；手账未执行", None);
    }
    let action_id = worklog_action_id(approval.session_id, &args);
    let receiver = match approval.proposals.register(&action_id) {
        Ok(receiver) => receiver,
        Err(_) => {
            return tool_error(
                "DUPLICATE_PROPOSAL",
                "该手账提议已在处理或无法进入审批队列",
                None,
            )
        }
    };
    if approval
        .events
        .send(DshRuntimeEvent::ToolProposal {
            run_id: approval.run_id.clone(),
            session_id: approval.session_id,
            seq: 0,
            at: now_ms(),
            action_id: action_id.clone(),
            tool_id: "save_worklog",
            args,
        })
        .is_err()
    {
        approval.proposals.remove(&action_id);
        return tool_error(
            "UI_DISCONNECTED",
            "CostHub 审批界面已断开；未执行写入",
            None,
        );
    }
    let deadline = Instant::now() + UI_TOOL_APPROVAL_TIMEOUT;
    loop {
        if !approval.active.load(Ordering::Acquire) || *approval.cancel_rx.borrow() {
            approval.proposals.remove(&action_id);
            return tool_error("CANCELLED", "本轮已取消；手账未执行", None);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            approval.proposals.remove(&action_id);
            return tool_error("APPROVAL_TIMEOUT", "等待用户确认超时；手账未执行", None);
        }
        match receiver.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Ok(result) => {
                return if approval.active.load(Ordering::Acquire) {
                    result
                } else {
                    tool_error("CANCELLED", "本轮已结束；手账结果未知", None)
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                approval.proposals.remove(&action_id);
                return tool_error("APPROVAL_UNAVAILABLE", "审批结果不可用；手账未执行", None);
            }
        }
    }
}

fn validate_tool_args(name: &str, args: &Value) -> Result<(), (&'static str, &'static str)> {
    let Some(object) = args.as_object() else {
        return Err(("INVALID_ARGUMENTS", "工具参数必须是 JSON 对象"));
    };
    if is_costhub_bridge_tool(name) {
        return validate_costhub_bridge_args(name, args);
    }
    if name == "write_worklog" {
        return validate_worklog_args(args);
    }
    let allowed: &[&str] = match name {
        "get_current_project"
        | "get_project_context"
        | "calculate_cost_gap"
        | "get_cost_baseline" => &[],
        "get_bom" | "get_supplier_quote" | "compare_supplier_quote" => &["offset", "limit"],
        "query_history_price" => &["partId", "supplierName", "offset", "limit"],
        _ => return Err(("UNKNOWN_TOOL", "未知 CostHub Tool 已拒绝")),
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(("INVALID_ARGUMENTS", "参数包含未支持字段"));
    }
    for key in ["offset", "limit"] {
        if let Some(value) = object.get(key) {
            let Some(number) = value.as_i64() else {
                return Err(("INVALID_ARGUMENTS", "分页参数必须是整数"));
            };
            if (key == "offset" && number < 0)
                || (key == "offset" && number > MAX_TOOL_OFFSET)
                || (key == "limit" && !(1..=MAX_TOOL_PAGE_SIZE).contains(&number))
            {
                return Err(("INVALID_ARGUMENTS", "分页参数超出范围"));
            }
        }
    }
    if name == "query_history_price" {
        if !object
            .get("partId")
            .and_then(Value::as_i64)
            .is_some_and(|id| id > 0)
        {
            return Err(("INVALID_ARGUMENTS", "partId 必须是正整数"));
        }
        if object.get("supplierName").is_some_and(|value| {
            value
                .as_str()
                .map_or(true, |text| text.chars().count() > 120)
        }) {
            return Err(("INVALID_ARGUMENTS", "supplierName 必须是 120 字以内的文本"));
        }
    }
    Ok(())
}

fn tool_error(code: &str, message: &str, project_id: Option<i64>) -> Value {
    json!({"ok":false,"status":"error","code":code,"message":message,"project":project_id.map(|id| json!({"id":id})),"data":null,"evidence":[]})
}

fn page_args(args: &Value) -> (i64, i64) {
    (
        args.get("offset").and_then(Value::as_i64).unwrap_or(0),
        args.get("limit")
            .and_then(Value::as_i64)
            .unwrap_or(MAX_TOOL_PAGE_SIZE),
    )
}

fn as_text(row: &sqlx::sqlite::SqliteRow, column: &str) -> String {
    row.try_get::<Option<String>, _>(column)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn as_number(row: &sqlx::sqlite::SqliteRow, column: &str) -> Option<f64> {
    row.try_get::<Option<f64>, _>(column)
        .ok()
        .flatten()
        .filter(|value| value.is_finite())
}

fn normalize_tender_part(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|ch| {
            !ch.is_whitespace()
                && !matches!(
                    ch,
                    '-' | '_'
                        | '/'
                        | '\\'
                        | '.'
                        | ','
                        | '，'
                        | '。'
                        | ':'
                        | '：'
                        | '('
                        | ')'
                        | '（'
                        | '）'
                        | '['
                        | ']'
                        | '【'
                        | '】'
                )
        })
        .collect()
}

struct QuoteComparisonOffer {
    quote_line_id: i64,
    batch_id: i64,
    supplier: String,
    unit_price: Option<f64>,
    line_total: Option<f64>,
    quantity: Option<f64>,
    relation: String,
    confidence: Option<f64>,
    currency: String,
    tax_mode: String,
    quoted_at: String,
    source_quote_line_ids: Vec<i64>,
    currency_consistent: bool,
}

#[derive(Default)]
struct QuoteComparisonGroup {
    key: String,
    module: String,
    material: String,
    model: String,
    specs: String,
    quantity: Option<f64>,
    offers: BTreeMap<String, QuoteComparisonOffer>,
}

fn quote_group_key(row: &sqlx::sqlite::SqliteRow) -> String {
    let canonical = as_text(row, "canonical_key");
    let canonical = if canonical.trim().is_empty() {
        format!(
            "{}|{}|{}|{}",
            normalize_tender_part(&as_text(row, "raw_name")),
            normalize_tender_part(&as_text(row, "raw_specs")),
            normalize_tender_part(&as_text(row, "raw_model")),
            normalize_tender_part(&as_text(row, "module_name")),
        )
    } else {
        canonical.trim().to_owned()
    };
    format!(
        "{canonical}|{}|{}",
        normalize_tender_part(&as_text(row, "raw_model")),
        normalize_tender_part(&as_text(row, "module_name")),
    )
}

fn quote_comparison_data(
    rows: &[sqlx::sqlite::SqliteRow],
    project_id: i64,
    offset: i64,
    limit: i64,
) -> Value {
    let mut groups = BTreeMap::<String, QuoteComparisonGroup>::new();
    for row in rows {
        let key = quote_group_key(row);
        let group = groups.entry(key.clone()).or_default();
        group.key = key;
        if group.module.is_empty() {
            group.module = as_text(row, "module_name");
        }
        if group.material.is_empty() {
            group.material = as_text(row, "raw_name");
        }
        if group.model.is_empty() {
            group.model = as_text(row, "raw_model");
        }
        if group.specs.is_empty() {
            group.specs = as_text(row, "raw_specs");
        }
        if group.quantity.is_none() {
            group.quantity = as_number(row, "quantity");
        }

        let supplier = as_text(row, "supplier_name");
        let quote_line_id = row.try_get::<i64, _>("line_id").unwrap_or_default();
        let relation = as_text(row, "relation_type").trim().to_owned();
        let currency = as_text(row, "currency").trim().to_owned();
        let tax_mode = as_text(row, "tax_mode").trim().to_owned();
        let observed_at = if as_text(row, "quoted_at").is_empty() {
            as_text(row, "created_at")
        } else {
            as_text(row, "quoted_at")
        };
        let unit_price = as_number(row, "unit_price").filter(|value| *value > 0.0);
        let line_total = as_number(row, "line_total").filter(|value| *value > 0.0);
        let quantity = as_number(row, "quantity").filter(|value| *value >= 0.0);

        if let Some(offer) = group.offers.get_mut(&supplier) {
            offer.source_quote_line_ids.push(quote_line_id);
            offer.line_total = offer
                .line_total
                .zip(line_total)
                .map(|(left, right)| left + right);
            offer.quantity = offer
                .quantity
                .zip(quantity)
                .map(|(left, right)| left + right);
            offer.unit_price = match (offer.line_total, offer.quantity) {
                (Some(total), Some(qty)) if qty > 0.0 => Some(total / qty),
                _ => None,
            };
            offer.relation = if (offer.relation == "exact" || offer.relation == "equivalent")
                && (relation == "exact" || relation == "equivalent")
            {
                if offer.relation == "exact" && relation == "exact" {
                    "exact"
                } else {
                    "equivalent"
                }
                .to_owned()
            } else if offer.relation == relation {
                relation.clone()
            } else {
                "incomparable".to_owned()
            };
            if offer.currency != currency || offer.tax_mode != tax_mode {
                offer.currency_consistent = false;
            }
        } else {
            group.offers.insert(
                supplier.clone(),
                QuoteComparisonOffer {
                    quote_line_id,
                    batch_id: row.try_get::<i64, _>("batch_id").unwrap_or_default(),
                    supplier,
                    unit_price,
                    line_total,
                    quantity,
                    relation,
                    confidence: as_number(row, "match_confidence"),
                    currency,
                    tax_mode,
                    quoted_at: observed_at,
                    source_quote_line_ids: vec![quote_line_id],
                    currency_consistent: true,
                },
            );
        }
    }

    let all_rows = groups.into_values().collect::<Vec<_>>();
    let total_rows = all_rows.len();
    let page = all_rows.into_iter().skip(offset as usize).take(limit as usize).map(|group| {
        let offers = group.offers.into_values().collect::<Vec<_>>();
        let priced = offers.iter().filter(|offer| {
            (offer.relation == "exact" || offer.relation == "equivalent")
                && offer.unit_price.is_some()
                && offer.line_total.is_some()
        }).collect::<Vec<_>>();
        let has_priced = !priced.is_empty();
        let has_currency_and_tax = priced.iter().all(|offer| !offer.currency.trim().is_empty() && !offer.tax_mode.trim().is_empty());
        let has_quantity = priced.iter().all(|offer| offer.quantity.is_some());
        let same_money_basis = priced.first().is_some_and(|first| priced.iter().all(|offer| offer.currency_consistent && offer.currency.eq_ignore_ascii_case(&first.currency) && offer.tax_mode == first.tax_mode));
        let same_quantity = priced.first().is_some_and(|first| priced.iter().all(|offer| offer.quantity == first.quantity));
        let same_basis = has_currency_and_tax && has_quantity && same_money_basis && same_quantity;
        let comparable = if same_basis { priced } else { Vec::new() };
        let low = comparable.iter().min_by(|left, right| left.line_total.unwrap_or_default().total_cmp(&right.line_total.unwrap_or_default()));
        let high = comparable.iter().max_by(|left, right| left.line_total.unwrap_or_default().total_cmp(&right.line_total.unwrap_or_default()));
        let comparable_currency = comparable.first().map(|offer| offer.currency.as_str());
        let comparable_tax = comparable.first().map(|offer| offer.tax_mode.as_str());
        let comparison_quantity = comparable.first().and_then(|offer| offer.quantity);
        let opportunity = (comparable.len() >= 2).then(|| high.unwrap().line_total.unwrap() - low.unwrap().line_total.unwrap());
        let comparison_status = if !has_priced { "insufficient_priced_offers" } else if !has_currency_and_tax { "missing_currency_or_tax" } else if !has_quantity { "missing_quantity" } else if !same_money_basis { "currency_or_tax_mismatch" } else if !same_quantity { "quantity_mismatch" } else if comparable.len() < 2 { "insufficient_supplier_coverage" } else { "comparable" };
        let evidence = offers.iter().flat_map(|offer| offer.source_quote_line_ids.iter().map(move |id| json!({"source":"supplier_quote_lines","quoteLineId":id,"batchId":offer.batch_id,"supplier":offer.supplier,"projectId":project_id,"observedAt":offer.quoted_at}))).collect::<Vec<_>>();
        let offer_values = offers.iter().map(|offer| json!({"supplier":offer.supplier,"quoteLineIds":offer.source_quote_line_ids,"batchId":offer.batch_id,"unitPrice":offer.unit_price,"lineTotal":offer.line_total,"quantity":offer.quantity,"relation":offer.relation,"confidence":offer.confidence,"currency":offer.currency,"taxMode":offer.tax_mode,"quotedAt":offer.quoted_at})).collect::<Vec<_>>();
        let low_value = low.map(|offer| json!({"supplier":offer.supplier,"quoteLineId":offer.quote_line_id,"unitPrice":offer.unit_price,"lineTotal":offer.line_total,"currency":offer.currency,"taxMode":offer.tax_mode}));
        (json!({"key":group.key,"module":group.module,"material":group.material,"model":group.model,"specs":group.specs,"quantity":group.quantity,"offers":offer_values,"comparableLow":low_value,"opportunity":opportunity,"comparisonCurrency":comparable_currency,"comparisonTaxMode":comparable_tax,"comparisonQuantity":comparison_quantity,"comparisonStatus":comparison_status}), evidence)
    }).collect::<Vec<_>>();
    let rows = page.iter().map(|(row, _)| row.clone()).collect::<Vec<_>>();
    let evidence = page
        .into_iter()
        .flat_map(|(_, evidence)| evidence)
        .collect::<Vec<_>>();
    let next = (offset + limit < total_rows as i64).then_some(offset + limit);
    json!({"ok":true,"status":if total_rows == 0 {"empty"} else {"found"},"project":{"id":project_id},"data":{"version":"latest_round_latest_supplier_batches","currencyConversion":"none","rows":rows,"pagination":{"totalRows":total_rows,"offset":offset,"returnedRows":rows.len(),"nextOffset":next}},"evidence":evidence,"freshness":chrono::Local::now().to_rfc3339()})
}

fn valid_price_state(value: Option<f64>, saved_state: &str) -> &'static str {
    let Some(value) = value else {
        return "unknown";
    };
    if value < 0.0 {
        return "invalid";
    }
    match saved_state {
        "confirmed" => "confirmed",
        "unknown" => "unknown",
        "invalid" => "invalid",
        _ if value > 0.0 => "confirmed",
        _ => "unknown",
    }
}

async fn costhub_tool_result(
    name: &str,
    args: Value,
    project_id: Option<i64>,
    db_url: String,
) -> Result<Value, sqlx::Error> {
    if name == "get_current_project" {
        return current_project_result(project_id, db_url).await;
    }
    let Some(project_id) = project_id else {
        return Ok(
            json!({"ok":true,"status":"empty","message":"当前会话未绑定项目","project":null,"data":null,"evidence":[]}),
        );
    };
    if project_id <= 0 {
        return Ok(tool_error(
            "INVALID_PROJECT_ID",
            "项目 ID 必须为正整数",
            Some(project_id),
        ));
    }
    let pool = super::open_frontend_sql_pool(&db_url).await?;
    let result = match name {
        "get_project_context" => {
            let row = sqlx::query("SELECT id, code, name, project_type, tier, status, category, screen_size, resolution, refresh_rate, panel_type, specs, created_at FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0")
                .bind(project_id).fetch_optional(&pool).await?;
            match row {
                None => {
                    json!({"ok":false,"status":"not_found","code":"PROJECT_NOT_FOUND","message":"当前项目不存在或已删除","project":null,"data":null,"evidence":[]})
                }
                Some(row) => {
                    let observed_at = as_text(&row, "created_at");
                    let data = json!({"id":project_id,"code":as_text(&row,"code"),"name":as_text(&row,"name"),"projectType":as_text(&row,"project_type"),"tier":as_text(&row,"tier"),"status":as_text(&row,"status"),"category":as_text(&row,"category"),"specs":{"screenSize":as_text(&row,"screen_size"),"resolution":as_text(&row,"resolution"),"refreshRate":as_text(&row,"refresh_rate"),"panelType":as_text(&row,"panel_type"),"notes":as_text(&row,"specs")},"version":"current_project_record","createdAt":observed_at});
                    json!({"ok":true,"status":"found","project":{"id":project_id,"code":data["code"],"name":data["name"]},"data":data,"evidence":[{"source":"projects","projectId":project_id,"observedAt":observed_at}]})
                }
            }
        }
        "get_bom" => {
            let (offset, limit) = page_args(&args);
            let rows = sqlx::query("SELECT pb.id, pb.part_id, pb.module_name, pb.quantity, pb.cost, pb.part_cost, pb.price_state, COALESCE(NULLIF(pb.part_name,''),p.name) AS part_name, COALESCE(NULLIF(pb.part_model,''),p.model) AS part_model, COALESCE(NULLIF(pb.main_category,''),p.main_category) AS main_category FROM project_boms pb LEFT JOIN parts p ON pb.part_id=p.id WHERE pb.project_id=? AND COALESCE(pb.is_deleted,0)=0 ORDER BY pb.module_name, main_category, part_name LIMIT ? OFFSET ?")
                .bind(project_id).bind(limit).bind(offset).fetch_all(&pool).await?;
            let all = sqlx::query("SELECT pb.id, pb.quantity, pb.cost, pb.part_cost, pb.price_state FROM project_boms pb WHERE pb.project_id=? AND COALESCE(pb.is_deleted,0)=0")
                .bind(project_id).fetch_all(&pool).await?;
            let mut missing = Vec::new();
            let mut known_subtotal = 0.0;
            for row in &all {
                let unit = as_number(row, "part_cost").or_else(|| as_number(row, "cost"));
                let price_ok = valid_price_state(unit, &as_text(row, "price_state")) == "confirmed";
                let quantity = as_number(row, "quantity");
                if price_ok && quantity.is_some_and(|qty| qty >= 0.0) {
                    known_subtotal += unit.unwrap_or_default() * quantity.unwrap_or_default();
                } else {
                    missing.push(row.try_get::<i64, _>("id").unwrap_or_default());
                }
            }
            let items = rows.iter().map(|row| {
                let unit = as_number(row, "part_cost").or_else(|| as_number(row, "cost"));
                let price_state = valid_price_state(unit, &as_text(row, "price_state"));
                let quantity = as_number(row, "quantity").filter(|value| *value >= 0.0);
                let unit_cost = (price_state == "confirmed").then_some(unit).flatten();
                let extended = match (unit_cost, quantity) { (Some(cost), Some(qty)) => Some(cost * qty), _ => None };
                json!({"bomId":row.try_get::<i64,_>("id").unwrap_or_default(),"partId":row.try_get::<i64,_>("part_id").ok(),"module":as_text(row,"module_name"),"name":as_text(row,"part_name"),"model":as_text(row,"part_model"),"category":as_text(row,"main_category"),"quantity":quantity,"unitCost":unit_cost,"extendedCost":extended,"priceState":price_state})
            }).collect::<Vec<_>>();
            let total = (missing.is_empty()).then_some(known_subtotal);
            let total_rows = all.len();
            let next = (offset + limit < total_rows as i64).then_some(offset + limit);
            let data = json!({"version":"current_live_bom","total":total,"knownSubtotal":known_subtotal,"complete":missing.is_empty(),"missingLineIds":missing,"rows":items,"pagination":{"totalRows":total_rows,"offset":offset,"returnedRows":rows.len(),"nextOffset":next}});
            let evidence = rows.iter().map(|row| json!({"source":"project_boms","bomId":row.try_get::<i64,_>("id").unwrap_or_default(),"projectId":project_id,"field":"part_cost","value":as_number(row,"part_cost").or_else(||as_number(row,"cost"))})).collect::<Vec<_>>();
            json!({"ok":true,"status":if total_rows == 0 {"empty"} else {"found"},"project":{"id":project_id},"data":data,"evidence":evidence,"freshness":chrono::Local::now().to_rfc3339()})
        }
        "get_supplier_quote" => {
            let (offset, limit) = page_args(&args);
            let base = "FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id JOIN tender_rounds r ON r.id=b.tender_round_id WHERE b.project_id=? AND b.tender_round_id=(SELECT tender_round_id FROM supplier_quote_batches WHERE project_id=? ORDER BY id DESC LIMIT 1) AND b.id IN (SELECT MAX(id) FROM supplier_quote_batches WHERE project_id=? AND tender_round_id=b.tender_round_id GROUP BY supplier_name)";
            let total_sql = format!("SELECT COUNT(*) {base}");
            let total_rows: i64 = sqlx::query_scalar(&total_sql)
                .bind(project_id)
                .bind(project_id)
                .bind(project_id)
                .fetch_one(&pool)
                .await?;
            let rows_sql = format!("SELECT l.id AS line_id,l.batch_id,l.raw_name,l.raw_model,l.raw_specs,l.module_name,l.quantity,l.unit_price,l.line_total,l.relation_type,l.match_confidence,b.supplier_name,b.batch_no,b.quoted_at,b.created_at,b.currency,b.tax_mode,b.total_amount AS batch_total,r.id AS round_id,r.round_no,r.name AS round_name {base} ORDER BY l.module_name,l.id LIMIT ? OFFSET ?");
            let rows = sqlx::query(&rows_sql)
                .bind(project_id)
                .bind(project_id)
                .bind(project_id)
                .bind(limit)
                .bind(offset)
                .fetch_all(&pool)
                .await?;
            let items = rows.iter().map(|row| {
                let unit = as_number(row,"unit_price").filter(|value| *value > 0.0);
                let line_total = as_number(row,"line_total").filter(|value| *value > 0.0);
                json!({"quoteLineId":row.try_get::<i64,_>("line_id").unwrap_or_default(),"batchId":row.try_get::<i64,_>("batch_id").unwrap_or_default(),"roundId":row.try_get::<i64,_>("round_id").unwrap_or_default(),"roundNo":row.try_get::<i64,_>("round_no").ok(),"roundName":as_text(row,"round_name"),"supplier":as_text(row,"supplier_name"),"batchNo":row.try_get::<i64,_>("batch_no").ok(),"batchTotal":as_number(row,"batch_total").filter(|value| *value > 0.0),"material":as_text(row,"raw_name"),"model":as_text(row,"raw_model"),"specs":as_text(row,"raw_specs"),"module":as_text(row,"module_name"),"quantity":as_number(row,"quantity"),"unitPrice":unit,"lineTotal":line_total,"relation":as_text(row,"relation_type"),"confidence":as_number(row,"match_confidence"),"currency":as_text(row,"currency"),"taxMode":as_text(row,"tax_mode"),"quotedAt":if as_text(row,"quoted_at").is_empty(){as_text(row,"created_at")}else{as_text(row,"quoted_at")}})
            }).collect::<Vec<_>>();
            let next = (offset + limit < total_rows).then_some(offset + limit);
            let data = json!({"version":"latest_round_latest_supplier_batches","rows":items,"pagination":{"totalRows":total_rows,"offset":offset,"returnedRows":rows.len(),"nextOffset":next}});
            let evidence = rows.iter().map(|row| json!({"source":"supplier_quote_lines","quoteLineId":row.try_get::<i64,_>("line_id").unwrap_or_default(),"batchId":row.try_get::<i64,_>("batch_id").unwrap_or_default(),"projectId":project_id,"observedAt":if as_text(row,"quoted_at").is_empty(){as_text(row,"created_at")}else{as_text(row,"quoted_at")}})).collect::<Vec<_>>();
            json!({"ok":true,"status":if total_rows == 0 {"empty"} else {"found"},"project":{"id":project_id},"data":data,"evidence":evidence,"freshness":chrono::Local::now().to_rfc3339()})
        }
        "compare_supplier_quote" => {
            let (offset, limit) = page_args(&args);
            let base = "FROM supplier_quote_lines l JOIN supplier_quote_batches b ON b.id=l.batch_id JOIN tender_rounds r ON r.id=b.tender_round_id WHERE b.project_id=? AND b.tender_round_id=(SELECT tender_round_id FROM supplier_quote_batches WHERE project_id=? ORDER BY id DESC LIMIT 1) AND b.id IN (SELECT MAX(id) FROM supplier_quote_batches WHERE project_id=? AND tender_round_id=b.tender_round_id GROUP BY supplier_name)";
            let rows_sql = format!("SELECT l.id AS line_id,l.batch_id,l.canonical_key,l.raw_name,l.raw_model,l.raw_specs,l.module_name,l.quantity,l.unit_price,l.line_total,l.relation_type,l.match_confidence,b.supplier_name,b.quoted_at,b.created_at,b.currency,b.tax_mode {base} ORDER BY l.module_name,l.id LIMIT ?");
            let rows = sqlx::query(&rows_sql)
                .bind(project_id)
                .bind(project_id)
                .bind(project_id)
                .bind(MAX_COMPARE_QUOTE_LINES + 1)
                .fetch_all(&pool)
                .await?;
            if rows.len() as i64 > MAX_COMPARE_QUOTE_LINES {
                tool_error(
                    "COMPARISON_TOO_LARGE",
                    "当前轮报价行超过 2500 条，未执行不完整比较",
                    Some(project_id),
                )
            } else {
                quote_comparison_data(&rows, project_id, offset, limit)
            }
        }
        "calculate_cost_gap" => {
            let targets = sqlx::query("SELECT id,domain,target_cost,updated_at,created_at FROM project_targets WHERE project_id=? AND COALESCE(status,'draft')<>'superseded' ORDER BY domain,id")
                .bind(project_id).fetch_all(&pool).await?;
            if targets.is_empty() {
                json!({"ok":true,"status":"empty","project":{"id":project_id},"data":{"version":"current_live_bom","rows":[],"message":"当前项目没有有效目标成本"},"evidence":[]})
            } else {
                let boms = sqlx::query("SELECT pb.id,pb.quantity,pb.part_cost,pb.cost,pb.price_state,COALESCE(NULLIF(pb.main_category,''),p.main_category,'其他') AS domain FROM project_boms pb LEFT JOIN parts p ON p.id=pb.part_id WHERE pb.project_id=? AND COALESCE(pb.is_deleted,0)=0 ORDER BY pb.id")
                    .bind(project_id).fetch_all(&pool).await?;
                let mut sums = BTreeMap::<String, f64>::new();
                let mut unknown = HashSet::<String>::new();
                let mut evidence = Vec::new();
                for row in &boms {
                    let domain = as_text(row, "domain");
                    let unit = as_number(row, "part_cost").or_else(|| as_number(row, "cost"));
                    let quantity = as_number(row, "quantity").filter(|value| *value >= 0.0);
                    if valid_price_state(unit, &as_text(row, "price_state")) == "confirmed"
                        && quantity.is_some()
                    {
                        *sums.entry(domain.clone()).or_default() +=
                            unit.unwrap_or_default() * quantity.unwrap_or_default();
                    } else {
                        unknown.insert(domain.clone());
                    }
                    evidence.push(json!({"source":"project_boms","bomId":row.try_get::<i64,_>("id").unwrap_or_default(),"projectId":project_id,"domain":domain,"observedAt":Value::Null}));
                }
                let rows = targets.iter().map(|target| {
                    let domain = as_text(target, "domain");
                    let actual = (!unknown.contains(&domain)).then(|| *sums.get(&domain).unwrap_or(&0.0));
                    let target_cost = as_number(target, "target_cost");
                    let gap = actual.zip(target_cost).map(|(actual, target)| actual - target);
                    let rate = actual.zip(target_cost).map(|(actual, target)| if target == 0.0 { 0.0 } else { ((2.0 - actual / target) * 100.0).round() });
                    evidence.push(json!({"source":"project_targets","targetId":target.try_get::<i64,_>("id").unwrap_or_default(),"projectId":project_id,"domain":domain,"observedAt":if as_text(target,"updated_at").is_empty(){as_text(target,"created_at")}else{as_text(target,"updated_at")} }));
                    json!({"targetId":target.try_get::<i64,_>("id").unwrap_or_default(),"domain":domain,"actual":actual,"target":target_cost,"gap":gap,"achievementRate":rate,"missed":actual.zip(target_cost).is_some_and(|(actual,target)| target>0.0 && actual>target),"unknown":actual.is_none() || target_cost.is_none()})
                }).collect::<Vec<_>>();
                let missing = rows
                    .iter()
                    .filter(|row| row["unknown"] == true)
                    .map(|row| row["domain"].clone())
                    .collect::<Vec<_>>();
                json!({"ok":true,"status":"found","project":{"id":project_id},"data":{"version":"current_live_bom_and_active_targets","rows":rows,"missingEvidenceDomains":missing},"evidence":evidence,"freshness":chrono::Local::now().to_rfc3339()})
            }
        }
        "get_cost_baseline" => {
            let version = sqlx::query("SELECT id,version_no,target_cost,baseline_cost,challenge_gap,source_version_ids,frozen_at,created_at FROM project_target_versions WHERE project_id=? AND status='frozen' ORDER BY version_no DESC,id DESC LIMIT 1")
                .bind(project_id).fetch_optional(&pool).await?;
            if let Some(version) = version {
                let version_id = version.try_get::<i64, _>("id").unwrap_or_default();
                let rows = sqlx::query("SELECT id,domain,target_cost,baseline_cost,opportunity_amount,allocated_challenge,status FROM project_targets WHERE project_id=? AND version_id=? ORDER BY domain,id")
                    .bind(project_id).bind(version_id).fetch_all(&pool).await?;
                let evidence = std::iter::once(json!({"source":"project_target_versions","versionId":version_id,"projectId":project_id,"versionNo":version.try_get::<i64,_>("version_no").ok(),"observedAt":if as_text(&version,"frozen_at").is_empty(){as_text(&version,"created_at")}else{as_text(&version,"frozen_at")} }))
                    .chain(rows.iter().map(|row| json!({"source":"project_targets","targetId":row.try_get::<i64,_>("id").unwrap_or_default(),"versionId":version_id,"projectId":project_id,"domain":as_text(row,"domain")})))
                    .collect::<Vec<_>>();
                let items = rows.iter().map(|row| json!({"targetId":row.try_get::<i64,_>("id").unwrap_or_default(),"domain":as_text(row,"domain"),"targetCost":as_number(row,"target_cost"),"baselineCost":as_number(row,"baseline_cost"),"opportunityAmount":as_number(row,"opportunity_amount"),"allocatedChallenge":as_number(row,"allocated_challenge"),"status":as_text(row,"status")})).collect::<Vec<_>>();
                json!({"ok":true,"status":if rows.is_empty(){"incomplete"}else{"found"},"project":{"id":project_id},"data":{"versionNo":version.try_get::<i64,_>("version_no").ok(),"status":"frozen","targetCost":as_number(&version,"target_cost"),"baselineCost":as_number(&version,"baseline_cost"),"challengeGap":as_number(&version,"challenge_gap"),"sourceVersionIds":as_text(&version,"source_version_ids"),"frozenAt":as_text(&version,"frozen_at"),"rows":items},"evidence":evidence})
            } else {
                json!({"ok":true,"status":"empty","project":{"id":project_id},"data":null,"evidence":[],"message":"当前项目没有已冻结目标成本基线"})
            }
        }
        "query_history_price" => {
            let part_id = args["partId"].as_i64().unwrap_or_default();
            let supplier = args
                .get("supplierName")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_owned();
            let belongs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM project_boms WHERE project_id=? AND part_id=? AND COALESCE(is_deleted,0)=0")
                .bind(project_id).bind(part_id).fetch_one(&pool).await?;
            let part = sqlx::query("SELECT id,name,model FROM parts WHERE id=?")
                .bind(part_id)
                .fetch_optional(&pool)
                .await?;
            if belongs == 0 || part.is_none() {
                json!({"ok":false,"status":"not_found","code":"PART_NOT_IN_CURRENT_PROJECT","message":"器件不属于当前项目的有效 BOM","project":{"id":project_id},"data":null,"evidence":[]})
            } else {
                let part = part.unwrap();
                let (offset, limit) = page_args(&args);
                let (total_rows, rows) = if supplier.is_empty() {
                    let total: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM part_supplier_price_history WHERE part_id=?",
                    )
                    .bind(part_id)
                    .fetch_one(&pool)
                    .await?;
                    let rows = sqlx::query("SELECT id,supplier_name,old_price,new_price,change_reason,changed_at FROM part_supplier_price_history WHERE part_id=? ORDER BY changed_at DESC,id DESC LIMIT ? OFFSET ?").bind(part_id).bind(limit).bind(offset).fetch_all(&pool).await?;
                    (total, rows)
                } else {
                    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM part_supplier_price_history WHERE part_id=? AND supplier_name=?").bind(part_id).bind(&supplier).fetch_one(&pool).await?;
                    let rows = sqlx::query("SELECT id,supplier_name,old_price,new_price,change_reason,changed_at FROM part_supplier_price_history WHERE part_id=? AND supplier_name=? ORDER BY changed_at DESC,id DESC LIMIT ? OFFSET ?").bind(part_id).bind(&supplier).bind(limit).bind(offset).fetch_all(&pool).await?;
                    (total, rows)
                };
                let items = rows.iter().map(|row| json!({"historyId":row.try_get::<i64,_>("id").unwrap_or_default(),"supplier":as_text(row,"supplier_name"),"oldPrice":as_number(row,"old_price"),"newPrice":as_number(row,"new_price"),"reason":as_text(row,"change_reason"),"changedAt":as_text(row,"changed_at")})).collect::<Vec<_>>();
                let next = (offset + limit < total_rows).then_some(offset + limit);
                let data = json!({"part":{"id":part_id,"name":as_text(&part,"name"),"model":as_text(&part,"model")},"rows":items,"pagination":{"totalRows":total_rows,"offset":offset,"returnedRows":rows.len(),"nextOffset":next}});
                let evidence = rows.iter().map(|row| json!({"source":"part_supplier_price_history","historyId":row.try_get::<i64,_>("id").unwrap_or_default(),"partId":part_id,"observedAt":as_text(row,"changed_at")})).collect::<Vec<_>>();
                json!({"ok":true,"status":if total_rows == 0 {"empty"} else {"found"},"project":{"id":project_id},"data":data,"evidence":evidence,"freshness":chrono::Local::now().to_rfc3339()})
            }
        }
        _ => {
            json!({"ok":false,"status":"rejected","code":"UNKNOWN_TOOL","message":"未知 CostHub Tool 已拒绝","project":{"id":project_id},"data":null,"evidence":[]})
        }
    };
    pool.close().await;
    let result = if serde_json::to_vec(&result)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
        > MAX_TOOL_RESULT_BYTES
    {
        tool_error(
            "RESULT_TOO_LARGE",
            "查询结果超过 16 KiB，请缩小 limit 或继续分页",
            Some(project_id),
        )
    } else {
        result
    };
    Ok(result)
}

impl Drop for ProjectMcpServer {
    fn drop(&mut self) {
        self.set_approval(None);
        self.stopping.store(true, Ordering::Release);
        let _ = TcpStream::connect(
            self.endpoint
                .trim_start_matches("http://")
                .split('/')
                .next()
                .unwrap_or_default(),
        );
        if let Some(worker) = self.thread.take() {
            let _ = worker.join();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DshPromptResult {
    outcome: &'static str,
    text: String,
    elapsed_ms: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum DshRuntimeEvent {
    Status {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        status: &'static str,
        detail: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        partial_text: Option<String>,
    },
    Token {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        text: String,
    },
    Thought {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        text: String,
    },
    Subagent {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        agent_id: String,
        event_type: String,
        payload: Value,
    },
    DshContext {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        payload: Value,
    },
    Final {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        text: String,
        rounds: u32,
    },
    Error {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        message: String,
        fatal: bool,
    },
    Cancelled {
        run_id: String,
        session_id: i64,
        seq: u64,
        at: u128,
        cancellation: &'static str,
        partial_text: String,
    },
    ToolProposal {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "sessionId")]
        session_id: i64,
        seq: u64,
        at: u128,
        #[serde(rename = "actionId")]
        action_id: String,
        #[serde(rename = "toolId")]
        tool_id: &'static str,
        args: Value,
    },
    ToolRequest {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "sessionId")]
        session_id: i64,
        seq: u64,
        at: u128,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "toolId")]
        tool_id: String,
        args: Value,
    },
    ToolStart {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "sessionId")]
        session_id: i64,
        seq: u64,
        at: u128,
        #[serde(rename = "toolId")]
        tool_id: String,
        args: Value,
        #[serde(rename = "callId")]
        call_id: String,
    },
    ToolResult {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "sessionId")]
        session_id: i64,
        seq: u64,
        at: u128,
        #[serde(rename = "toolId")]
        tool_id: String,
        args: Value,
        ok: bool,
        text: String,
        #[serde(rename = "callId")]
        call_id: String,
        result: Option<Value>,
    },
}

fn event_base(run_id: &str, session_id: i64, seq: u64) -> (String, i64, u64, u128) {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    (run_id.to_string(), session_id, seq, at)
}

fn send_event(channel: &Channel<DshRuntimeEvent>, event: DshRuntimeEvent) -> bool {
    channel.send(event).is_ok()
}

fn valid_run_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

impl DshRuntimeState {
    fn register(&self, run_id: &str) -> Result<(watch::Receiver<bool>, RunGuard), String> {
        let mut registry = self.cancel.lock().map_err(|_| "DSH 取消注册表不可用")?;
        if registry.active.contains_key(run_id) || registry.active.len() >= 4 {
            return Err("DSH 正在执行其他任务或运行队列已满".into());
        }
        let cancelled = registry.before_start.remove(run_id);
        let (sender, receiver) = watch::channel(cancelled);
        registry.active.insert(run_id.into(), sender);
        Ok((
            receiver,
            RunGuard {
                run_id: run_id.into(),
                cancel: self.cancel.clone(),
            },
        ))
    }

    fn cancel_run(&self, run_id: &str) -> Result<bool, String> {
        if !valid_run_id(run_id) {
            return Err("DSH run ID 不合法".into());
        }
        let mut registry = self.cancel.lock().map_err(|_| "DSH 取消注册表不可用")?;
        if let Some(sender) = registry.active.get(run_id) {
            sender.send_replace(true);
            return Ok(true);
        }
        if registry.before_start.len() >= 64 {
            return Err("DSH 取消队列已满".into());
        }
        registry.before_start.insert(run_id.into());
        Ok(true)
    }
}

struct RunGuard {
    run_id: String,
    cancel: Arc<Mutex<CancelState>>,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.cancel.lock() {
            registry.active.remove(&self.run_id);
            registry.before_start.remove(&self.run_id);
        }
    }
}

#[tauri::command]
pub async fn dsh_runtime_cancel(
    state: State<'_, DshRuntimeState>,
    run_id: String,
) -> Result<bool, String> {
    state.cancel_run(&run_id)
}

#[tauri::command]
pub async fn dsh_runtime_steer(
    state: State<'_, DshRuntimeState>,
    run_id: String,
    text: String,
    mode: Option<String>,
    message_id: Option<String>,
) -> Result<String, String> {
    let mode = mode.unwrap_or_else(|| "steer".into());
    if !valid_run_id(&run_id) || !matches!(mode.as_str(), "steer" | "queue" | "withdraw")
        || (mode != "withdraw" && (text.trim().is_empty() || text.chars().count() > MAX_PROMPT_CHARS))
        || (mode == "withdraw" && !message_id.as_ref().is_some_and(|id| !id.is_empty() && id.len() <= 160)) {
        return Err("DSH 补充指令无效或超过长度限制".into());
    }
    let sender = state
        .proposals
        .1
        .lock()
        .map_err(|_| "DSH 控制通道不可用")?
        .get(&run_id)
        .cloned()
        .ok_or("本轮尚未就绪或已经结束，请保留输入稍后发送")?;
    let (reply, received) = tokio::sync::oneshot::channel();
    sender
        .try_send(SteeringRequest { text, mode, message_id, reply })
        .map_err(|_| "补充队列已满或本轮已结束，请保留输入稍后发送")?;
    tokio::time::timeout(Duration::from_secs(35), received)
        .await
        .map_err(|_| "DSH 尚未确认补充指令，请核对会话后重试")?
        .map_err(|_| "DSH 本轮已结束，未确认补充指令")?
}

#[tauri::command]
pub async fn dsh_runtime_resolve_tool(
    state: State<'_, DshRuntimeState>,
    action_id: String,
    result: Value,
) -> Result<bool, String> {
    if action_id.len() > 160 || !action_id.starts_with("dsh:") {
        return Err("DSH Tool actionId 不合法".into());
    }
    let mut text_result = result.clone();
    if let Some(images) = text_result.as_object_mut().and_then(|object| object.remove("images")) {
        let images: Vec<DshImage> = serde_json::from_value(images).map_err(|_| "DSH 图片回执格式无效")?;
        validate_images(&images)?;
        if result["ok"] != true || result["status"] != "succeeded" { return Err("失败或取消的工具不能提交图片".into()); }
    }
    let size = serde_json::to_vec(&text_result)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if !result.is_object() || size > MAX_TOOL_RESULT_BYTES {
        return Err("DSH Tool 审批回执无效或超过大小限制".into());
    }
    state.proposals.resolve(&action_id, result)
}

#[tauri::command]
pub async fn dsh_runtime_prompt(
    app: AppHandle,
    state: State<'_, DshRuntimeState>,
    request: DshPromptRequest,
    events: Channel<DshRuntimeEvent>,
) -> Result<DshPromptResult, String> {
    validate_request(&request)?;
    let (mut cancel_rx, _guard) = state.register(&request.run_id)?;
    let proposals = state.proposals.clone();
    let started = SystemTime::now();
    let mut seq = 0;
    emit_status(
        &events,
        &request,
        &mut seq,
        "starting",
        "正在准备内嵌 DSH Runtime；首次使用需解包，后续会复用",
    );
    let binaries = tokio::task::spawn_blocking(runtime_binaries)
        .await
        .map_err(|error| format!("DSH Runtime 初始化线程失败: {error}"))?;
    let outcome = match (runtime_dirs(&app).await, binaries) {
        (Ok(dirs), Ok(binaries)) => {
            run_prompt_with(
                &dirs,
                &binaries,
                &request,
                &events,
                &mut seq,
                &mut cancel_rx,
                proposals,
                Some(state.residents.clone()),
            )
            .await
        }
        (Err(error), _) | (_, Err(error)) => Err(error),
    };
    let result = map_outcome(&events, &request, &mut seq, started, outcome);
    if let Some(error) = &result.error_message {
        super::http_log(&format!("DSH run={} outcome={} error={}", request.run_id, result.outcome, error));
    }
    Ok(result)
}

fn map_outcome(
    events: &Channel<DshRuntimeEvent>,
    request: &DshPromptRequest,
    seq: &mut u64,
    started: SystemTime,
    outcome: Result<TurnOutcome, String>,
) -> DshPromptResult {
    match outcome {
        Ok(TurnOutcome::Completed(text)) => {
            if text.trim().is_empty() {
                let message = "DSH 已结束，但没有返回可显示文本".to_owned();
                emit_error(
                    events,
                    request,
                    seq,
                    message.clone(),
                );
                DshPromptResult { error_message: Some(message), ..result("failed", String::new(), started) }
            } else {
                emit_status(events, request, seq, "idle", "DSH 本轮已完成");
                send_event(
                    events,
                    DshRuntimeEvent::Final {
                        run_id: request.run_id.clone(),
                        session_id: request.session_id,
                        seq: take_seq(seq),
                        at: now_ms(),
                        text: text.clone(),
                        rounds: 1,
                    },
                );
                result("completed", text, started)
            }
        }
        Ok(TurnOutcome::Cancelled(text)) => {
            send_event(
                &events,
                DshRuntimeEvent::Cancelled {
                    run_id: request.run_id.clone(),
                    session_id: request.session_id,
                    seq: take_seq(seq),
                    at: now_ms(),
                    cancellation: "process-terminated",
                    partial_text: text.clone(),
                },
            );
            result("cancelled", text, started)
        }
        Ok(TurnOutcome::Incomplete(text)) => {
            emit_error(
                events,
                request,
                seq,
                "模型达到输出上限，本轮回答不完整；请缩小任务或提高输出上限".into(),
            );
            result("incomplete", text, started)
        }
        Ok(TurnOutcome::Failed { text, message }) => {
            emit_error(events, request, seq, message.clone());
            DshPromptResult { error_message: Some(message), ..result("failed", text, started) }
        }
        Err(error) => {
            emit_error(events, request, seq, error.clone());
            DshPromptResult { error_message: Some(error), ..result("failed", String::new(), started) }
        }
    }
}

fn result(outcome: &'static str, text: String, started: SystemTime) -> DshPromptResult {
    DshPromptResult {
        outcome,
        text,
        elapsed_ms: started.elapsed().unwrap_or_default().as_millis(),
        error_message: None,
    }
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}
fn take_seq(seq: &mut u64) -> u64 {
    let current = *seq;
    *seq = seq.saturating_add(1);
    current
}

fn emit_status(
    channel: &Channel<DshRuntimeEvent>,
    request: &DshPromptRequest,
    seq: &mut u64,
    status: &'static str,
    detail: &'static str,
) {
    let (run_id, session_id, seq, at) =
        event_base(&request.run_id, request.session_id, take_seq(seq));
    send_event(
        channel,
        DshRuntimeEvent::Status {
            run_id,
            session_id,
            seq,
            at,
            status,
            detail,
            partial_text: None,
        },
    );
}

fn emit_error(
    channel: &Channel<DshRuntimeEvent>,
    request: &DshPromptRequest,
    seq: &mut u64,
    message: String,
) {
    let (run_id, session_id, seq, at) =
        event_base(&request.run_id, request.session_id, take_seq(seq));
    send_event(
        channel,
        DshRuntimeEvent::Error {
            run_id,
            session_id,
            seq,
            at,
            message,
            fatal: true,
        },
    );
}

fn validate_images(images: &[DshImage]) -> Result<(), String> {
    if images.len() > 4
        || images.iter().map(|i| i.data.len()).sum::<usize>() > 28 * 1024 * 1024
        || images.iter().any(|i| {
            i.data.is_empty()
                || i.data.len() % 4 != 0
                || !matches!(
                    i.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                )
                || !i
                    .data
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='))
        })
    {
        return Err("图片只支持 PNG/JPEG/WebP/GIF，最多 4 张，总编码大小不得超过 28 MiB".into());
    }
    Ok(())
}

fn validate_request(request: &DshPromptRequest) -> Result<(), String> {
    validate_images(&request.images)?;
    if request.session_id <= 0 {
        return Err("CostHub 会话 ID 不合法".into());
    }
    if request.text.trim().is_empty() || request.text.chars().count() > MAX_PROMPT_CHARS {
        return Err("DSH 仅接受 1–32,000 字符的纯文本提示".into());
    }
    validate_runtime_config(request)
}

fn validate_runtime_config(request: &DshPromptRequest) -> Result<(), String> {
    if !valid_run_id(&request.run_id) {
        return Err("DSH run ID 不合法".into());
    }
    if request.model.trim().is_empty()
        || request.model.chars().count() > 128
        || request.model.chars().any(char::is_control)
    {
        return Err("DSH 模型名称无效".into());
    }
    if let Some(base_url) = request.base_url.as_deref() {
        dsh_api_base_url(base_url)?;
    }
    if request.local_api.as_ref().and_then(|config| config.context_window).is_some_and(|size| !(8_192..=1_048_576).contains(&size)) {
        return Err("自定义本地 API 上下文必须在 8,192–1,048,576 之间，且不能超过服务实际配置".into());
    }
    if request
        .max_tokens
        .is_some_and(|tokens| tokens == 0 || tokens > 1_048_576)
    {
        return Err("DSH 输出上限必须在 1–1,048,576 之间".into());
    }
    if request
        .reasoning_effort
        .as_deref()
        .is_some_and(|effort| !matches!(effort, "low" | "medium" | "xhigh"))
    {
        return Err("DSH 推理强度无效".into());
    }
    Ok(())
}

fn dsh_initialize_params(workspace: &Path, request: &DshPromptRequest) -> Value {
    let mut params = json!({
        "cwd": workspace.to_string_lossy(),
        "provider": "costhub-local",
        "model": request.model.as_str(),
    });
    if let Some(tokens) = request.max_tokens {
        params["maxTokens"] = json!(tokens);
    }
    if let Some(effort) = &request.reasoning_effort {
        params["reasoningEffort"] = json!(effort);
    }
    params
}

fn dsh_api_base_url(value: &str) -> Result<String, String> {
    if value.len() > 512 {
        return Err("DSH 本地模型地址过长".into());
    }
    let mut url = super::normalize_loopback_url(value)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("DSH 本地模型地址不能包含凭据、查询参数或片段".into());
    }
    let path = url.path().trim_end_matches('/');
    if !path.ends_with("/v1") {
        let next_path = if path.is_empty() {
            "/v1".to_string()
        } else {
            format!("{path}/v1")
        };
        url.set_path(&next_path);
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}

async fn dsh_model_metadata(
    base_url: &str,
    requested_model: &str,
    local_api: Option<&DshLocalApiConfig>,
) -> Result<DshModelMetadata, String> {
    let api_base_url = dsh_api_base_url(base_url)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "无法准备本地 API 元数据请求")?;
    let models_url = format!("{api_base_url}/models");
    let models = dsh_get_server_json(&client, &models_url).await?;

    let mut props_url = reqwest::Url::parse(&api_base_url).map_err(|_| "llama-server 地址无效")?;
    let path = props_url
        .path()
        .strip_suffix("/v1")
        .ok_or("llama-server OpenAI API 地址无效")?;
    props_url.set_path(&format!("{path}/props"));
    props_url
        .query_pairs_mut()
        .append_pair("model", requested_model);
    let props = match dsh_get_server_json(&client, props_url.as_str()).await {
        Ok(props) => props,
        Err(error) if local_api.is_none() => return Err(error),
        Err(_) => json!({}),
    };

    if let Some(config) = local_api {
        return parse_dsh_local_api_metadata(&api_base_url, requested_model, &models, &props, config);
    }

    parse_dsh_model_metadata(&api_base_url, requested_model, &models, &props)
}

#[tauri::command]
pub async fn local_api_context_window(base_url: String, model: String, context_window: Option<u32>) -> Result<u32, String> {
    if model.trim().is_empty() || model.len() > 2048 || context_window.is_some_and(|size| !(8_192..=1_048_576).contains(&size)) {
        return Err("本地 API 模型或上下文设置无效".into());
    }
    Ok(dsh_model_metadata(&base_url, &model, Some(&DshLocalApiConfig { context_window, vision: None })).await?.context_window)
}

#[tauri::command]
pub async fn local_api_model_metadata(base_url: String, model: String, context_window: Option<u32>, vision: Option<bool>) -> Result<Value, String> {
    if model.trim().is_empty() || model.len() > 2048 || context_window.is_some_and(|size| !(8_192..=1_048_576).contains(&size)) {
        return Err("本地 API 模型或上下文设置无效".into());
    }
    let metadata = dsh_model_metadata(&base_url, &model, Some(&DshLocalApiConfig { context_window, vision })).await?;
    Ok(json!({"contextWindow":metadata.context_window,"vision":metadata.vision}))
}

fn parse_dsh_local_api_metadata(api_base_url: &str, requested_model: &str, models: &Value, props: &Value, config: &DshLocalApiConfig) -> Result<DshModelMetadata, String> {
    let model = models["data"].as_array().and_then(|items| items.iter().find(|item| item["id"].as_str() == Some(requested_model)))
        .ok_or("所选模型 ID 不在本地 API 的 /v1/models 清单中")?;
    let reported = [
        &props["default_generation_settings"]["n_ctx"], &props["n_ctx"],
        &model["context_window"], &model["max_model_len"], &model["context_length"],
        &model["meta"]["n_ctx"],
    ].into_iter().filter_map(Value::as_u64).find(|size| (8_192..=1_048_576).contains(size));
    let context_window = reported.or(config.context_window.map(u64::from))
        .filter(|size| (8_192..=1_048_576).contains(size))
        .ok_or("本地 API 未提供有效上下文：请在连接设置填写服务实际窗口（至少 8192 tokens）")? as u32;
    let vision = config.vision.unwrap_or_else(|| props["modalities"]["vision"].as_bool().unwrap_or_else(||
        [&model["input_modalities"], &model["architecture"]["input_modalities"], &model["capabilities"]]
            .iter().any(|value| value.as_array().is_some_and(|items| items.iter().any(|item| matches!(item.as_str(), Some("image" | "vision")))))));
    Ok(DshModelMetadata { api_base_url: api_base_url.to_owned(), model_id: requested_model.to_owned(), context_window, vision })
}

async fn dsh_get_server_json(client: &reqwest::Client, url: &str) -> Result<Value, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "无法连接已配置的本地模型 API 地址；请确认外部服务正在运行")?
        .error_for_status()
        .map_err(|_| "本地 API 未能提供模型运行信息")?;
    if response
        .content_length()
        .is_some_and(|length| length > 8 * 1024 * 1024)
    {
        return Err("本地 API 模型运行信息超过大小限制".into());
    }
    let body = response
        .bytes()
        .await
        .map_err(|_| "无法读取本地 API 模型运行信息")?;
    if body.len() > 8 * 1024 * 1024 {
        return Err("本地 API 模型运行信息超过大小限制".into());
    }
    serde_json::from_slice(&body).map_err(|_| "本地 API 返回了无效的模型运行信息".into())
}

fn parse_dsh_model_metadata(
    api_base_url: &str,
    requested_model: &str,
    models: &Value,
    props: &Value,
) -> Result<DshModelMetadata, String> {
    let model_id = models["data"]
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .filter_map(|item| item["id"].as_str())
                .find(|id| *id == requested_model)
        })
        .ok_or("所选模型 ID 不在已配置 llama-server 的 /v1/models 清单中")?;
    let context_window = props["default_generation_settings"]["n_ctx"]
        .as_u64()
        .filter(|value| *value > 0 && *value <= u32::MAX as u64)
        .ok_or("llama-server /props 未提供有效的当前运行上下文")? as u32;
    let _template = props["chat_template"]
        .as_str()
        .filter(|template| !template.trim().is_empty())
        .ok_or("llama-server /props 未提供聊天模板")?;
    let capabilities = &props["chat_template_caps"];
    if !capabilities["supports_tools"].as_bool().unwrap_or(false)
        || !capabilities["supports_tool_calls"]
            .as_bool()
            .unwrap_or(false)
    {
        return Err("所选 llama-server 聊天模板未声明支持工具调用".into());
    }
    Ok(DshModelMetadata {
        api_base_url: api_base_url.to_owned(),
        model_id: model_id.to_owned(),
        context_window,
        vision: props["modalities"]["vision"].as_bool().unwrap_or(false),
    })
}

fn dsh_profile_id(run_id: &str) -> String {
    format!("{PROFILE_ID}-{}", run_id.replace('-', ""))
}

fn is_runtime_profile_id(value: &str) -> bool {
    value
        .strip_prefix(PROFILE_PREFIX)
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

struct RuntimeProfileGuard(Option<PathBuf>);

impl RuntimeProfileGuard {
    fn new(home: &Path, profile_id: &str) -> Option<Self> {
        is_runtime_profile_id(profile_id)
            .then(|| Self(Some(home.join("profiles").join(profile_id))))
    }

    #[cfg(test)]
    fn preserve_for_diagnostics(&mut self) {
        self.0.take();
    }
}

impl Drop for RuntimeProfileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

#[derive(Default)]
struct TurnTracker {
    session_id: String,
    last_seq: Option<u64>,
    seen: HashSet<u64>,
    status: Option<String>,
    ended: bool,
    reason: Option<String>,
    failure: Option<String>,
    audit_failure: Option<String>,
    outputs: BTreeMap<(u64, u64, String), String>,
    tool_calls: HashMap<String, (String, Value)>,
    direct_tool_ids: HashSet<String>,
    pending_tool_events: Vec<TrackedToolEvent>,
    children: HashSet<String>,
    pending_child_events: Vec<(String, String, Value)>,
    pending_stream_events: Vec<(bool, String)>,
    stream_positions: HashMap<String, u64>,
    live_text: String,
    unknown_write_result: bool,
}

enum TrackedToolEvent {
    Start {
        call_id: String,
        tool_id: String,
        args: Value,
    },
    Result {
        call_id: String,
        tool_id: String,
        args: Value,
        ok: bool,
        text: String,
        result: Value,
    },
}

impl TurnTracker {
    fn new(session_id: String) -> Self {
        Self {
            session_id,
            ..Self::default()
        }
    }

    fn ingest(&mut self, value: &Value) -> bool {
        let method = value
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let params = &value["params"];
        let sid = params
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if method == "subagent.started" && params["parentSessionId"] == self.session_id {
            let child = params["childSessionId"].as_str().unwrap_or_default();
            if child.is_empty() || child.len() > 160 || child == self.session_id || child.chars().any(char::is_control) { return false; }
            self.children.insert(child.to_string());
            self.pending_child_events.push((child.to_string(), method.to_string(), params.clone()));
            return true;
        }
        if method == "subagent.finished" && params["parentSessionId"] == self.session_id {
            let child = params["childSessionId"].as_str().unwrap_or_default();
            if !self.children.contains(child) { return false; }
            self.pending_child_events.push((child.to_string(), method.to_string(), params.clone()));
            return true;
        }
        if (self.children.contains(sid) && matches!(method, "session.event" | "session.stream" | "session.status" | "costhub.model" | "costhub.context"))
            || sid == self.session_id && matches!(method, "costhub.model" | "costhub.context") {
            if method == "costhub.model" && params["type"] == "audit_error" {
                self.audit_failure = Some(params["message"].as_str().unwrap_or("本地模型日志写入失败，已停止本轮；请检查应用资料目录的权限和剩余空间后重试。").to_owned());
            }
            self.pending_child_events.push((sid.to_string(), method.to_string(), params.clone()));
            return true;
        }
        if sid != self.session_id {
            return false;
        }
        match method {
            "session.stream" => {
                let attempt = params["attemptId"].as_str().unwrap_or_default();
                let index = params["index"].as_u64();
                let kind = params["kind"].as_str().unwrap_or_default();
                let chunk = params["text"].as_str().unwrap_or_default();
                if attempt.len() > 160
                    || !attempt.starts_with(&self.session_id)
                    || !attempt[self.session_id.len()..].starts_with(':')
                    || index.is_none()
                    || chunk.is_empty()
                    || chunk.len() > 16_384
                    || !matches!(kind, "text-delta" | "reasoning-delta")
                {
                    return false;
                }
                let index = index.unwrap();
                if self
                    .stream_positions
                    .get(attempt)
                    .is_some_and(|last| index <= *last)
                {
                    return false;
                }
                self.stream_positions.insert(attempt.to_owned(), index);
                if kind == "text-delta" && self.live_text.len() < MAX_OUTPUT_CHARS {
                    self.live_text.push_str(chunk);
                }
                self.pending_stream_events
                    .push((kind == "reasoning-delta", chunk.to_owned()));
                true
            }
            "session.status" => {
                let next = params
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if next != "running" && next != "idle" || self.status.as_deref() == Some(next) {
                    return false;
                }
                self.status = Some(next.into());
                true
            }
            "session.event" => {
                let event = &params["event"];
                let Some(event_seq) = event.get("seq").and_then(Value::as_u64) else {
                    return false;
                };
                if !self.seen.insert(event_seq)
                    || self.last_seq.is_some_and(|last| event_seq <= last)
                {
                    return false;
                }
                self.last_seq = Some(event_seq);
                match event
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                {
                    "assistant/message" => {
                        let turn = event["data"]["turn"].as_u64().unwrap_or(0);
                        let step = event["data"]["step"].as_u64().unwrap_or(0);
                        let message = &event["data"]["message"];
                        let id = message["id"].as_str().unwrap_or_default().to_string();
                        let text = message["content"]
                            .as_array()
                            .map(|blocks| {
                                blocks
                                    .iter()
                                    .filter(|block| block["type"] == "text")
                                    .filter_map(|block| block["text"].as_str())
                                    .collect::<String>()
                            })
                            .unwrap_or_default();
                        if !text.is_empty() {
                            self.outputs.insert((turn, step, id), text);
                        }
                        true
                    }
                    "tool/call" => {
                        let data = &event["data"];
                        let call_id = data["callId"].as_str().unwrap_or_default();
                        let name = data["name"].as_str().unwrap_or_default();
                        let server_tool = match name.strip_prefix("mcp__costhub__") {
                            Some(tool) => tool,
                            None if DSH_AGENT_TOOLS.contains(&name) => name,
                            None => return true,
                        };
                        if call_id.is_empty()
                            || call_id.len() > 160
                            || (!is_costhub_tool(server_tool)
                                && !is_costhub_bridge_tool(server_tool) && !DSH_AGENT_TOOLS.contains(&server_tool)
                                && !self.direct_tool_ids.contains(server_tool))
                            || self.tool_calls.contains_key(call_id)
                        {
                            return true;
                        }
                        let arguments = &data["arguments"];
                        let args = if let Some(raw) = arguments.as_str() {
                            serde_json::from_str::<Value>(raw).ok()
                        } else if arguments.is_object() {
                            Some(arguments.clone())
                        } else {
                            None
                        };
                        let Some(raw_args) = args.filter(Value::is_object) else {
                            return true;
                        };
                        let (tool_id, args) = if matches!(server_tool, "execute_costhub_tool" | "execute_costhub_readonly_tool") {
                            let Some(tool_id) = raw_args.get("toolId").and_then(Value::as_str)
                            else {
                                return true;
                            };
                            let Some(args) = raw_args.get("args").filter(|value| value.is_object())
                            else {
                                return true;
                            };
                            (tool_id.to_owned(), args.clone())
                        } else {
                            (server_tool.to_owned(), raw_args)
                        };
                        if tool_id.is_empty()
                            || tool_id.len() > 128
                            || serde_json::to_vec(&args).map_or(true, |bytes| bytes.len() > 32_768)
                        {
                            return true;
                        }
                        self.tool_calls
                            .insert(call_id.to_string(), (tool_id.clone(), args.clone()));
                        self.pending_tool_events.push(TrackedToolEvent::Start {
                            call_id: call_id.to_string(),
                            tool_id,
                            args,
                        });
                        true
                    }
                    "tool/result" => {
                        let message = &event["data"]["message"];
                        let call_id = message["source"]["callId"]
                            .as_str()
                            .or_else(|| message["callId"].as_str())
                            .or_else(|| {
                                message["content"]
                                    .as_array()?
                                    .iter()
                                    .find_map(|block| block["toolCallId"].as_str())
                            })
                            .unwrap_or_default();
                        let Some((tool_id, args)) = self.tool_calls.remove(call_id) else {
                            return true;
                        };
                        let texts = message["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .flat_map(|block| {
                                let nested = block["content"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|inner| inner["text"].as_str());
                                let direct = block["text"].as_str().into_iter();
                                nested.chain(direct)
                            })
                            .collect::<Vec<_>>();
                        let parsed = texts
                            .iter()
                            .find_map(|text| serde_json::from_str::<Value>(text).ok())
                            .unwrap_or(Value::Null);
                        let summary = parsed["summary"]
                            .as_str()
                            .or_else(|| parsed["text"].as_str())
                            .or_else(|| parsed["message"].as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if parsed.is_null() {
                                    texts.join("")
                                } else {
                                    "工具已返回结构化结果".into()
                                }
                            });
                        let text = summary
                            .lines()
                            .next()
                            .unwrap_or_default()
                            .chars()
                            .take(300)
                            .collect::<String>();
                        let ok = !message["isError"].as_bool().unwrap_or(false)
                            && !message["content"].as_array().into_iter().flatten().any(|block| block["isError"].as_bool().unwrap_or(false))
                            && parsed["ok"].as_bool().unwrap_or(true);
                        let result = if let Some(tool_result) =
                            parsed.get("result").filter(|value| value.is_object())
                        {
                            tool_result.clone()
                        } else {
                            json!({
                                "ok": ok,
                                "summary": text,
                                "data": if parsed.is_null() && DSH_AGENT_TOOLS.contains(&tool_id.as_str()) { json!({"nativeReply":texts.join("")}) } else { parsed.get("data").or_else(|| parsed.get("project")).cloned().unwrap_or(Value::Null) },
                                "evidence": dsh_ui_evidence(parsed.get("evidence")),
                                "warnings": parsed.get("warnings").filter(|value| value.is_array()).cloned().unwrap_or_else(|| json!([])),
                                "freshness": parsed.get("freshness").and_then(Value::as_str).unwrap_or("本地查询")
                            })
                        };
                        self.unknown_write_result |= result["data"]["writeStatus"] == "unknown"
                            || parsed["failureKind"] == "unknown" || parsed["status"] == "unknown"
                            || parsed.is_null() && (tool_id.starts_with("save_") || tool_id.starts_with("import_") || tool_id.starts_with("delete_"));
                        self.pending_tool_events.push(TrackedToolEvent::Result {
                            call_id: call_id.to_string(),
                            tool_id,
                            args,
                            ok,
                            text,
                            result,
                        });
                        true
                    }
                    "turn/start" => { self.ended = false; self.reason = None; self.failure = None; true }
                    "turn/end" => {
                        self.ended = true;
                        self.reason = event["data"]["reason"]["kind"].as_str().map(str::to_string);
                        self.failure = event["data"]["reason"]["error"]["message"].as_str().map(str::to_owned);
                        true
                    }
                    _ => true,
                }
            }
            _ => false,
        }
    }

    fn complete(&self) -> bool {
        self.ended
    }

    fn can_continue_output(&self, continuations: usize) -> bool {
        self.ended && self.reason.as_deref() == Some("max-tokens")
            && continuations < 3 && self.tool_calls.is_empty() && !self.unknown_write_result
            && self.partial_text().chars().count() < MAX_OUTPUT_CHARS
    }

    fn text(&self) -> String {
        let mut text = self
            .outputs
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n\n");
        if text.chars().count() > MAX_OUTPUT_CHARS {
            text = text.chars().take(MAX_OUTPUT_CHARS).collect();
        }
        text
    }

    fn take_tool_events(&mut self) -> Vec<TrackedToolEvent> {
        std::mem::take(&mut self.pending_tool_events)
    }

    fn take_stream_events(&mut self) -> Vec<(bool, String)> {
        std::mem::take(&mut self.pending_stream_events)
    }

    fn partial_text(&self) -> String {
        let committed = self.text();
        if self.live_text.len() > committed.len() {
            self.live_text.clone()
        } else {
            committed
        }
    }
}

fn dsh_ui_evidence(value: Option<&Value>) -> Value {
    let Some(rows) = value.and_then(Value::as_array) else {
        return json!([]);
    };
    Value::Array(
        rows.iter()
            .take(100)
            .filter_map(|row| {
                let source = row["source"].as_str().unwrap_or_default();
                let (ref_type, id_key) = match source {
                    "projects" => ("project", "projectId"),
                    "project_boms" => ("bom", "bomId"),
                    "supplier_quote_batches" => ("quote_batch", "batchId"),
                    "supplier_quote_lines" => ("quote_line", "quoteLineId"),
                    "parts" => ("part", "partId"),
                    "part_supplier_price_history" => ("history", "historyId"),
                    "project_targets" => ("target", "targetId"),
                    "project_target_versions" => ("snapshot", "versionId"),
                    _ => return None,
                };
                let ref_id = row[id_key].as_i64().or_else(|| row["projectId"].as_i64())?;
                let project_id = row["projectId"]
                    .as_i64()
                    .or_else(|| (ref_type == "project").then_some(ref_id));
                let label = row["label"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{source} #{ref_id}"));
                let mut item = row.clone();
                item["refType"] = json!(ref_type);
                item["refId"] = json!(ref_id);
                item["label"] = json!(label);
                if !item.get("field").is_some_and(Value::is_string) {
                    item["field"] = json!(source);
                }
                if !item
                    .get("value")
                    .is_some_and(|value| value.is_string() || value.is_number())
                {
                    item.as_object_mut()?.remove("value");
                }
                if let Some(project_id) = project_id {
                    item["deepLink"] = json!({"page":"projects","params":{"projectId":project_id}});
                }
                Some(item)
            })
            .collect(),
    )
}

#[derive(Debug)]
enum TurnOutcome {
    Completed(String),
    Cancelled(String),
    Incomplete(String),
    Failed { text: String, message: String },
}

async fn run_prompt(
    dirs: &RuntimeDirs,
    request: &DshPromptRequest,
    events: &Channel<DshRuntimeEvent>,
    seq: &mut u64,
    cancel_rx: &mut watch::Receiver<bool>,
    proposals: ToolProposalRegistry,
) -> Result<TurnOutcome, String> {
    let binaries = runtime_binaries()?;
    run_prompt_with(
        dirs, &binaries, request, events, seq, cancel_rx, proposals, None,
    )
    .await
}

async fn run_prompt_with(
    dirs: &RuntimeDirs,
    binaries: &RuntimeBinaries,
    request: &DshPromptRequest,
    events: &Channel<DshRuntimeEvent>,
    seq: &mut u64,
    cancel_rx: &mut watch::Receiver<bool>,
    proposals: ToolProposalRegistry,
    residents: Option<ResidentPool>,
) -> Result<TurnOutcome, String> {
    let base_url = request
        .base_url
        .as_deref()
        .ok_or("请先配置外部 llama-server 地址")?;
    let metadata = dsh_model_metadata(base_url, &request.model, request.local_api.as_ref()).await?;
    run_prompt_with_metadata(
        dirs, binaries, request, &metadata, events, seq, cancel_rx, proposals, residents,
    )
    .await
}

async fn run_prompt_with_metadata(
    dirs: &RuntimeDirs,
    binaries: &RuntimeBinaries,
    request: &DshPromptRequest,
    metadata: &DshModelMetadata,
    events: &Channel<DshRuntimeEvent>,
    seq: &mut u64,
    cancel_rx: &mut watch::Receiver<bool>,
    proposals: ToolProposalRegistry,
    residents: Option<ResidentPool>,
) -> Result<TurnOutcome, String> {
    if *cancel_rx.borrow() {
        return Ok(TurnOutcome::Cancelled(String::new()));
    }
    if !request.images.is_empty() && !metadata.vision {
        return Err(if request.local_api.is_some() { "当前本地 API 未报告图片能力；请在设置 → 本地 AI 选择视觉模型，并将图片能力设为启用。Strata 服务也需实际启用视觉编码器，附件已保留。" } else { "当前 llama-server 未启用视觉能力；请配置匹配的视觉投影文件后重试，附件已保留。" }.into());
    }
    let (control_tx, mut controls) = tokio::sync::mpsc::channel::<SteeringRequest>(8);
    proposals
        .1
        .lock()
        .map_err(|_| "DSH 控制通道不可用")?
        .insert(request.run_id.clone(), control_tx);
    let _steering_guard = SteeringGuard(proposals.clone(), request.run_id.clone());
    fs::create_dir_all(&dirs.workspace).map_err(|_| "无法准备 DSH 专用工作目录")?;
    let key_for = |session_id: i64| json!([
        dirs.home,
        dirs.workspace,
        dirs.db_url,
        dirs.session_scope,
        session_id,
        request.project_id,
        metadata.api_base_url,
        metadata.model_id,
        metadata.context_window,
        metadata.vision,
        request.local_api.is_some(),
        request.max_tokens,
        request.reasoning_effort,
        request.tool_catalog,
    ])
    .to_string();
    let session_identity = json!([
        dirs.home,
        dirs.db_url,
        dirs.session_scope,
        request.session_id
    ])
    .to_string();
    let warming = request.session_id == 0;
    // Closing this sender wakes a concurrent send on success, error or cancellation.
    let mut _ready = None;
    let (lease, cached, stale) = if request.resident {
        let pool = residents.ok_or("DSH 会话池不可用")?;
        let standby = key_for(0);
        let key = if warming { standby.clone() } else { key_for(request.session_id) };
        let waiting = {
            let mut state = pool.0.lock().map_err(|_| "DSH 会话池不可用")?;
            if warming {
                if !state.busy.is_empty() || state.idle.contains_key(&key) || state.idle.len() >= 2 {
                    return Ok(TurnOutcome::Completed(String::new()));
                }
                let (tx, rx) = watch::channel(());
                _ready = Some(tx);
                state.preparing = Some((standby.clone(), rx));
                None
            } else if !state.idle.contains_key(&key) {
                state.preparing.as_ref().filter(|(k, _)| k == &standby).map(|(_, rx)| rx.clone())
            } else { None }
        };
        if let Some(mut ready) = waiting {
            tokio::select! {
                _ = cancel_rx.changed() => return Ok(TurnOutcome::Cancelled(String::new())),
                _ = tokio::time::timeout(Duration::from_secs(8), ready.changed()) => {}
            }
        }
        let (lease, cached, stale) = pool.acquire(key, session_identity.clone(), &standby)?;
        (Some(lease), cached, stale)
    } else {
        (None, None, Vec::new())
    };
    for mut previous in stale {
        super::kill_execution_process(&mut previous.child).await;
    }
    let reused = cached.is_some();
    let approval = WorklogApprovalContext {
        run_id: request.run_id.clone(),
        session_id: request.session_id,
        events: events.clone(),
        proposals,
        cancel_rx: cancel_rx.clone(),
        active: Arc::new(AtomicBool::new(!warming)),
    };
    let dsh_session_id = dsh_session_id(&dirs.session_scope, request.session_id);
    let mut runtime = if let Some(mut runtime) = cached {
        runtime.session_identity = session_identity.clone();
        runtime.mcp_server.reset_turn();
        runtime.mcp_server.set_approval(Some(approval));
        runtime
    } else {
        let profile_id = dsh_profile_id(&request.run_id);
        let profile_guard =
            RuntimeProfileGuard::new(&dirs.home, &profile_id).ok_or("DSH Profile ID 无效")?;
        let mcp_server = ProjectMcpServer::start(
            request.project_id,
            dirs.db_url.clone(),
            dirs.tool_calls.clone(),
            Some(approval),
        )?;
        ensure_profile(
            &binaries.node,
            &binaries.install,
            &dirs.home,
            &dirs.workspace,
            &profile_id,
            metadata,
            request,
            &mcp_server.endpoint,
            &mcp_server.token,
            PROFILE_PATCH,
            ACTIVE_PLUGIN_IDS,
        )
        .await?;
        if *cancel_rx.borrow() {
            return Ok(TurnOutcome::Cancelled(String::new()));
        }
        let mut child = spawn_runtime(
            &binaries.node,
            &binaries.install,
            &dirs.home,
            &dirs.workspace,
            &profile_id,
            &mcp_server.endpoint,
            &mcp_server.token,
        )
        .await?;
        let stdin = child.stdin.take().ok_or("DSH stdin 不可用")?;
        let stdout = BufReader::new(child.stdout.take().ok_or("DSH stdout 不可用")?);
        let mut stderr = child.stderr.take().ok_or("DSH stderr 不可用")?;
        #[cfg(test)]
        let stderr_task = tokio::spawn(async move {
            let mut buffer = [0u8; 4096];
            let mut output = Vec::new();
            loop {
                let count = stderr.read(&mut buffer).await.unwrap_or(0);
                if count == 0 {
                    break;
                }
                let retained = (16 * 1024usize).saturating_sub(output.len()).min(count);
                output.extend_from_slice(&buffer[..retained]);
            }
            String::from_utf8_lossy(&output).into_owned()
        });
        #[cfg(not(test))]
        tokio::spawn(async move {
            let mut buffer = [0u8; 4096];
            while stderr.read(&mut buffer).await.unwrap_or(0) > 0 {}
        });
        ResidentRuntime {
            child,
            stdin,
            stdout,
            mcp_server,
            _profile_guard: profile_guard,
            profile_id,
            session_identity,
            next_rpc_id: 0,
            last_used: std::time::Instant::now(),
            #[cfg(test)]
            stderr_task: Some(stderr_task),
        }
    };
    #[cfg(test)]
    let profile_id = runtime.profile_id.clone();
    let mut tracker = TurnTracker::new(dsh_session_id.clone());
    tracker.direct_tool_ids = request.tool_catalog.iter().filter_map(|tool| tool["id"].as_str().map(str::to_string)).collect();
    emit_status(
        events,
        request,
        seq,
        "starting",
        if reused {
            "正在复用 DSH 会话进程"
        } else {
            "正在检查本地 DSH Profile"
        },
    );
    let initialized = if reused {
        json!({"result":{"serverInfo":{"name":"deepseek-harness-sdk-runtime"}}})
    } else {
        match rpc_request(
            &mut runtime.stdin,
            &mut runtime.stdout,
            1,
            "initialize",
            Some(dsh_initialize_params(&dirs.workspace, request)),
            &mut tracker,
            events,
            request,
            seq,
            cancel_rx,
        )
        .await
        {
            Ok(value) => value,
            Err(RpcFailure::Cancelled) => {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Cancelled(tracker.partial_text()));
            }
            Err(RpcFailure::Message(error)) => {
                super::kill_execution_process(&mut runtime.child).await;
                #[cfg(test)]
                {
                    let diagnostics = dirs.home.join("diagnostics");
                    let _ = fs::create_dir_all(&diagnostics);
                    let stderr = runtime
                        .stderr_task
                        .take()
                        .unwrap()
                        .await
                        .unwrap_or_default();
                    let stderr = stderr
                        .replace(&runtime.mcp_server.token, "<redacted>")
                        .replace("loopback-placeholder", "<redacted>");
                    let _ = fs::write(
                        diagnostics.join(format!("{profile_id}.startup.stderr")),
                        stderr,
                    );
                    runtime._profile_guard.preserve_for_diagnostics();
                    return Err(format!(
                        "{error}; DSH startup diagnostics: {}",
                        diagnostics
                            .join(format!("{profile_id}.effective-config.yml"))
                            .display()
                    ));
                }
                #[cfg(not(test))]
                return Err(error);
            }
        }
    };
    if !reused {
        runtime.next_rpc_id = 1;
    }
    if initialized["result"]["serverInfo"]["name"] != "deepseek-harness-sdk-runtime" {
        super::kill_execution_process(&mut runtime.child).await;
        return Err("DSH SDK 握手返回了未知 Runtime".into());
    }
    if warming {
        runtime.mcp_server.set_approval(None);
        if let Some(mut evicted) = lease.ok_or("预热需要常驻运行环境")?.store(runtime) {
            super::kill_execution_process(&mut evicted.child).await;
        }
        return Ok(TurnOutcome::Completed(String::new()));
    }
    if !send_event(
        events,
        DshRuntimeEvent::Status {
            run_id: request.run_id.clone(),
            session_id: request.session_id,
            seq: take_seq(seq),
            at: now_ms(),
            status: "ready",
            detail: "DSH Profile 已就绪",
            partial_text: None,
        },
    ) {
        super::kill_execution_process(&mut runtime.child).await;
        return Err("DSH UI 通道已断开".into());
    }
    if *cancel_rx.borrow() {
        super::kill_execution_process(&mut runtime.child).await;
        return Ok(TurnOutcome::Cancelled(tracker.partial_text()));
    }
    let mut content_blocks = vec![json!({"type":"text", "text":request.text})];
    content_blocks.extend(
        request
            .images
            .iter()
            .map(|image| json!({"type":"image", "data":image.data, "mimeType":image.mime_type})),
    );
    runtime.next_rpc_id += 1;
    let manual_compaction = request.text.trim() == "/compact";
    let accepted = match rpc_request(
        &mut runtime.stdin,
        &mut runtime.stdout,
        runtime.next_rpc_id,
        if manual_compaction { "session/compact" } else { "session/prompt" },
        Some(if manual_compaction { json!({"sessionId": dsh_session_id}) } else { json!({
            "sessionId": dsh_session_id, "contentBlocks": content_blocks, "costhubInitialTools": &request.initial_tools
        }) }),
        &mut tracker,
        events,
        request,
        seq,
        cancel_rx,
    )
    .await
    {
        Ok(value) => value,
        Err(RpcFailure::Cancelled) => {
            super::kill_execution_process(&mut runtime.child).await;
            return Ok(TurnOutcome::Cancelled(tracker.partial_text()));
        }
        Err(RpcFailure::Message(error)) => {
            super::kill_execution_process(&mut runtime.child).await;
            return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: error });
        }
    };
    if manual_compaction {
        let Some(text) = accepted["result"]["text"].as_str().filter(|text| !text.is_empty() && text.len() < 4_096) else {
            super::kill_execution_process(&mut runtime.child).await;
            return Err("DSH 未返回可核对的压缩结果".into());
        };
        tracker.outputs.insert((0, 0, "compact".into()), text.to_owned());
        tracker.reason = Some("completed".into());
        tracker.ended = true;
        tracker.status = Some("idle".into());
    } else if accepted["result"]["messageId"].as_str().is_none() {
        super::kill_execution_process(&mut runtime.child).await;
        return Err("DSH 未确认接收本轮提示".into());
    }
    emit_status(
        events,
        request,
        seq,
        "running",
        "DSH 已接收提示，正在等待本地模型",
    );
    let mut control_id = runtime.next_rpc_id;
    let mut control_replies = HashMap::new();
    let mut output_continuations = 0;
    control_id += 1;
    let mut wait_id = control_id;
    let mut wait_done = manual_compaction;
    if !manual_compaction { if let Err(error) = send_session_wait(&mut runtime.stdin, wait_id, &dsh_session_id).await {
        super::kill_execution_process(&mut runtime.child).await;
        return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: error });
    } }
    loop {
        if let Some(message) = tracker.audit_failure.clone() {
            super::kill_execution_process(&mut runtime.child).await;
            return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message });
        }
        if tracker.complete() && wait_done {
            // 对话任务才自动续接；独立结构化生成保留“截断不可保存”的契约。
            if !request.resident || !tracker.can_continue_output(output_continuations) { break; }
            if *cancel_rx.borrow() {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Cancelled(tracker.partial_text()));
            }
            output_continuations += 1;
            emit_status(events,request,seq,"continuing","模型本次输出触顶，正在保留已完成工具回执自动续接（最多 3 次）");
            tracker.ended = false;
            tracker.reason = None;
            tracker.failure = None;
            control_id += 1;
            let accepted = rpc_request(&mut runtime.stdin,&mut runtime.stdout,control_id,"session/prompt",
                Some(json!({"sessionId":dsh_session_id,"contentBlocks":[{"type":"text","text":"【CostHub 自动续接】刚才单次输出达到模型服务上限。沿用当前会话完整历史，继续完成用户原任务的剩余部分，从中断处接下去，勿重复已有正文。已完成工具及人工批准的写入以实际回执为准，不要重新执行或重新申请同一个已成功动作；写入结果未知时停止并明确请用户核对。尚未执行的写入继续逐次人工审批，不能把此自动消息当授权。请精简思考，先完成剩余必要步骤和结论。"}]})),
                &mut tracker,events,request,seq,cancel_rx).await;
            match accepted {
                Ok(value) if value["result"]["messageId"].is_string() => {},
                Ok(_) => {super::kill_execution_process(&mut runtime.child).await;return Ok(TurnOutcome::Failed{text:tracker.partial_text(),message:"DSH 未确认接收输出续接提示；已保留前段内容与工具回执".into()});},
                Err(RpcFailure::Cancelled) => {super::kill_execution_process(&mut runtime.child).await;return Ok(TurnOutcome::Cancelled(tracker.partial_text()));},
                Err(RpcFailure::Message(message)) => {super::kill_execution_process(&mut runtime.child).await;return Ok(TurnOutcome::Failed{text:tracker.partial_text(),message});},
            }
            control_id += 1;
            wait_id = control_id;
            wait_done = false;
            if let Err(error) = send_session_wait(&mut runtime.stdin, wait_id, &dsh_session_id).await {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: error });
            }
            continue;
        }
        let frame = {
            let incoming = read_message(
                &mut runtime.stdout,
                &mut tracker,
                events,
                request,
                seq,
                cancel_rx,
                Duration::from_secs(600),
            );
            tokio::pin!(incoming);
            loop {
                tokio::select! {
                    frame = &mut incoming => break frame,
                    Some(control) = controls.recv() => {
                        if control.reply.is_closed() { continue; }
                        control_id += 1;
                        let mut bytes = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":control_id,"method":"session/steer","params":{"sessionId":dsh_session_id,"text":control.text,"mode":control.mode,"messageId":control.message_id}})).unwrap();
                        bytes.push(b'\n');
                        if runtime.stdin.write_all(&bytes).await.is_err() {
                            let _ = control.reply.send(Err("DSH 补充指令发送失败".into()));
                        } else { control_replies.insert(control_id, control.reply); }
                    }
                }
            }
        };
        match frame {
            Ok(Some(value)) => {
                if value["id"].as_u64() == Some(wait_id) {
                    if value["result"].is_object() { wait_done = true; }
                    else {
                        super::kill_execution_process(&mut runtime.child).await;
                        return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: value["error"]["message"].as_str().unwrap_or("DSH 未确认主任务及子 agent 已停止").to_owned() });
                    }
                }
                if let Some(reply) = value["id"]
                    .as_u64()
                    .and_then(|id| control_replies.remove(&id))
                {
                    let result = if let Some(message_id) = value["result"]["messageId"].as_str() {
                      if value["result"]["withdrawn"] != true {
                        control_id += 1;
                        wait_id = control_id;
                        wait_done = false;
                        if let Err(error) = send_session_wait(&mut runtime.stdin, wait_id, &dsh_session_id).await {
                            let _ = reply.send(Err(error.clone()));
                            super::kill_execution_process(&mut runtime.child).await;
                            return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: error });
                        }
                      }
                        Ok(message_id.to_owned())
                    } else {
                        Err(value["error"]["message"].as_str().unwrap_or("DSH 未接收补充指令，本轮可能已结束").to_owned())
                    };
                    let _ = reply.send(result);
                }
            }
            Ok(None) => {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: "DSH 子进程在完成事件前断开".into() });
            }
            Err(RpcFailure::Cancelled) => {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Cancelled(tracker.partial_text()));
            }
            Err(RpcFailure::Message(error)) => {
                super::kill_execution_process(&mut runtime.child).await;
                return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: error });
            }
        }
    }
    let text = tracker.text();
    runtime.next_rpc_id = control_id;
    if !matches!(tracker.reason.as_deref(), Some("completed" | "max-tokens")) {
        let failure = tracker.failure.as_deref().map(|message| {
            dsh_rpc_error("模型", &message.replace(&runtime.mcp_server.token, "<redacted>").replace("loopback-placeholder", "<redacted>"))
        });
        super::kill_execution_process(&mut runtime.child).await;
        #[cfg(test)]
        let diagnostic_note = {
            let diagnostics = dirs.home.join("diagnostics");
            let _ = fs::create_dir_all(&diagnostics);
            let stderr_path = diagnostics.join(format!("{profile_id}.turn.stderr"));
            let stderr = runtime
                .stderr_task
                .take()
                .unwrap()
                .await
                .unwrap_or_default()
                .replace(&runtime.mcp_server.token, "<redacted>")
                .replace("loopback-placeholder", "<redacted>");
            let _ = fs::write(&stderr_path, stderr);
            format!("; DSH stderr: {}", stderr_path.display())
        };
        #[cfg(not(test))]
        let diagnostic_note = String::new();
        return Ok(TurnOutcome::Failed { text: tracker.partial_text(), message: format!(
            "DSH 本轮未正常完成（{}）{}{}",
            tracker.reason.as_deref().unwrap_or("unknown"),
            failure.map(|message| format!("：{message}")).unwrap_or_default(),
            diagnostic_note
        ) });
    }
    if let Some(lease) = lease {
        runtime.mcp_server.set_approval(None);
        if let Some(mut evicted) = lease.store(runtime) {
            super::kill_execution_process(&mut evicted.child).await;
        }
        return if tracker.reason.as_deref() == Some("max-tokens") {
            Ok(TurnOutcome::Incomplete(text))
        } else {
            Ok(TurnOutcome::Completed(text))
        };
    }
    let (_shutdown_cancel_tx, mut shutdown_cancel_rx) = watch::channel(false);
    runtime.next_rpc_id += 1;
    match rpc_request(
        &mut runtime.stdin,
        &mut runtime.stdout,
        runtime.next_rpc_id,
        "shutdown",
        None,
        &mut tracker,
        events,
        request,
        seq,
        &mut shutdown_cancel_rx,
    )
    .await
    {
        Ok(_) => {}
        Err(RpcFailure::Cancelled) => {
            super::kill_execution_process(&mut runtime.child).await;
            return Ok(TurnOutcome::Cancelled(text));
        }
        Err(RpcFailure::Message(_)) => {
            super::kill_execution_process(&mut runtime.child).await;
            return Err("DSH 关闭握手失败".into());
        }
    }
    let exit = tokio::time::timeout(Duration::from_secs(10), runtime.child.wait())
        .await
        .map_err(|_| "DSH 关闭超时".to_string())?
        .map_err(|_| "无法确认 DSH 子进程退出".to_string())?;
    if !exit.success() {
        return Err("DSH 子进程异常退出".into());
    }
    if tracker.reason.as_deref() == Some("max-tokens") {
        Ok(TurnOutcome::Incomplete(text))
    } else {
        Ok(TurnOutcome::Completed(text))
    }
}

#[derive(Debug)]
enum RpcFailure {
    Cancelled,
    Message(String),
}

async fn rpc_request(
    stdin: &mut tokio::process::ChildStdin,
    stdout: &mut tokio::io::BufReader<tokio::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Option<Value>,
    tracker: &mut TurnTracker,
    events: &Channel<DshRuntimeEvent>,
    request: &DshPromptRequest,
    seq: &mut u64,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Value, RpcFailure> {
    let mut frame = json!({"jsonrpc":"2.0", "id":id, "method":method});
    if let Some(params) = params {
        frame["params"] = params;
    }
    let mut bytes =
        serde_json::to_vec(&frame).map_err(|_| RpcFailure::Message("无法编码 DSH 请求".into()))?;
    bytes.push(b'\n');
    tokio::time::timeout(RPC_TIMEOUT, stdin.write_all(&bytes))
        .await
        .map_err(|_| RpcFailure::Message("DSH 请求发送超时".into()))?
        .map_err(|_| RpcFailure::Message("无法向 DSH 发送请求".into()))?;
    loop {
        match read_message(
            stdout,
            tracker,
            events,
            request,
            seq,
            cancel_rx,
            RPC_TIMEOUT,
        )
        .await?
        {
            Some(value) if value.get("id").and_then(Value::as_u64) == Some(id) => {
                if let Some(message) = value
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                {
                    return Err(RpcFailure::Message(dsh_rpc_error(method, message)));
                }
                return Ok(value);
            }
            Some(_) => {}
            None => return Err(RpcFailure::Message("DSH 在 RPC 响应前断开".into())),
        }
    }
}

fn dsh_rpc_error(method: &str, message: &str) -> String {
    let parsed = message.find('{').and_then(|start| serde_json::from_str::<Value>(&message[start..]).ok());
    let explanation = parsed.as_ref().and_then(|value| value["error"]["message"].as_str().or_else(|| value["message"].as_str()).or_else(|| value["detail"].as_str()));
    let first_line = explanation.unwrap_or(message).lines().next().unwrap_or_default().trim();
    let looks_internal = first_line.starts_with('{')
        || first_line.contains(" at ")
        || first_line.contains("node_modules")
        || first_line.contains(".mjs:")
        || first_line.contains(".js:")
        || first_line.contains("file://")
        || first_line.contains(":\\");
    if first_line.is_empty() || looks_internal {
        return format!("DSH {method} 调用失败");
    }
    format!(
        "DSH {method} 调用失败：{}",
        first_line.chars().take(180).collect::<String>()
    )
}

async fn send_session_wait(stdin: &mut tokio::process::ChildStdin, id: u64, session_id: &str) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":id,"method":"session/wait","params":{"sessionId":session_id}})).map_err(|_| "无法编码 DSH 等待请求")?;
    bytes.push(b'\n');
    stdin.write_all(&bytes).await.map_err(|_| "无法等待 DSH 子 agent".to_owned())
}

async fn read_message(
    stdout: &mut tokio::io::BufReader<tokio::process::ChildStdout>,
    tracker: &mut TurnTracker,
    events: &Channel<DshRuntimeEvent>,
    request: &DshPromptRequest,
    seq: &mut u64,
    cancel_rx: &mut watch::Receiver<bool>,
    timeout_duration: Duration,
) -> Result<Option<Value>, RpcFailure> {
    loop {
        if *cancel_rx.borrow() {
            return Err(RpcFailure::Cancelled);
        }
        let mut line = String::new();
        let read = tokio::select! {
            result = tokio::time::timeout(timeout_duration, stdout.read_line(&mut line)) => result
                .map_err(|_| RpcFailure::Message("DSH 等待响应超时".into()))?
                .map_err(|_| RpcFailure::Message("读取 DSH 响应失败".into()))?,
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() { return Err(RpcFailure::Cancelled); }
                continue;
            }
        };
        if read == 0 {
            return Ok(None);
        }
        if line.len() > MAX_FRAME_BYTES {
            return Err(RpcFailure::Message("DSH JSON-RPC 帧超过 32MB 限制".into()));
        }
        let value: Value = serde_json::from_str(line.trim())
            .map_err(|_| RpcFailure::Message("DSH stdout 包含无效 JSON-RPC 帧".into()))?;
        if value.get("method").is_some() {
            let accepted_event = tracker.ingest(&value);
            if accepted_event {
                for (agent_id, event_type, payload) in std::mem::take(&mut tracker.pending_child_events) {
                    let (run_id, session_id, event_seq, at) = event_base(&request.run_id, request.session_id, take_seq(seq));
                    let event = if event_type == "costhub.context" && agent_id == tracker.session_id {
                        DshRuntimeEvent::DshContext { run_id, session_id, seq: event_seq, at, payload }
                    } else { DshRuntimeEvent::Subagent { run_id, session_id, seq: event_seq, at, agent_id, event_type, payload } };
                    if !send_event(events, event) {
                        return Err(RpcFailure::Message("DSH 子 agent 审计通道已断开".into()));
                    }
                }
                let method = value["method"].as_str().unwrap_or_default();
                for (reasoning, text) in tracker.take_stream_events() {
                    let (run_id, session_id, event_seq, at) =
                        event_base(&request.run_id, request.session_id, take_seq(seq));
                    let event = if reasoning {
                        DshRuntimeEvent::Thought {
                            run_id,
                            session_id,
                            seq: event_seq,
                            at,
                            text,
                        }
                    } else {
                        DshRuntimeEvent::Token {
                            run_id,
                            session_id,
                            seq: event_seq,
                            at,
                            text,
                        }
                    };
                    if !send_event(events, event) {
                        return Err(RpcFailure::Message("DSH UI 通道已断开".into()));
                    }
                }
                for tool_event in tracker.take_tool_events() {
                    let (run_id, session_id, event_seq, at) =
                        event_base(&request.run_id, request.session_id, take_seq(seq));
                    let event = match tool_event {
                        TrackedToolEvent::Start {
                            call_id,
                            tool_id,
                            args,
                        } => DshRuntimeEvent::ToolStart {
                            run_id,
                            session_id,
                            seq: event_seq,
                            at,
                            tool_id,
                            args,
                            call_id,
                        },
                        TrackedToolEvent::Result {
                            call_id,
                            tool_id,
                            args,
                            ok,
                            text,
                            result,
                        } => DshRuntimeEvent::ToolResult {
                            run_id,
                            session_id,
                            seq: event_seq,
                            at,
                            tool_id,
                            args,
                            ok,
                            text,
                            call_id,
                            result: Some(result),
                        },
                    };
                    if !send_event(events, event) {
                        return Err(RpcFailure::Message("DSH UI 通道已断开".into()));
                    }
                }
                if method == "session.status" {
                    let status = match value["params"]["status"].as_str().unwrap_or_default() {
                        "running" => "running",
                        "idle" => "idle",
                        _ => continue,
                    };
                    let detail = if status == "running" {
                        "DSH 本地模型正在运行"
                    } else {
                        "DSH Runtime 进入空闲"
                    };
                    let (run_id, session_id, event_seq, at) =
                        event_base(&request.run_id, request.session_id, take_seq(seq));
                    if !send_event(
                        events,
                        DshRuntimeEvent::Status {
                            run_id,
                            session_id,
                            seq: event_seq,
                            at,
                            status,
                            detail,
                            partial_text: None,
                        },
                    ) {
                        return Err(RpcFailure::Message("DSH UI 通道已断开".into()));
                    }
                }
                if method == "session.event" && value["params"]["event"]["type"] == "llm/retry" {
                    tracker.live_text = tracker.text();
                    let (run_id, session_id, event_seq, at) = event_base(&request.run_id, request.session_id, take_seq(seq));
                    if !send_event(events, DshRuntimeEvent::Status {
                        run_id, session_id, seq: event_seq, at, status: "retrying",
                        detail: "本地模型暂时失败，正在有限重试；已完成工具不会重放",
                        partial_text: Some(tracker.live_text.clone()),
                    }) { return Err(RpcFailure::Message("DSH UI 通道已断开".into())); }
                }
            }
            return Ok(Some(value));
        }
        return Ok(Some(value));
    }
}

fn dsh_session_id(session_scope: &str, session_id: i64) -> String {
    format!("{DSH_SESSION_PREFIX}{session_scope}-{session_id}")
}

async fn database_session_scope(db_url: &str) -> Result<String, String> {
    let pool = super::open_frontend_sql_pool(db_url)
        .await
        .map_err(|_| "无法访问 CostHub 数据库以恢复 DSH 会话")?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT DEFAULT '')",
    )
    .execute(&pool)
    .await
    .map_err(|_| "无法准备 CostHub DSH 数据库身份")?;
    sqlx::query(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?, lower(hex(randomblob(16))))",
    )
    .bind(DATABASE_ID_SETTING)
    .execute(&pool)
    .await
    .map_err(|_| "无法保存 CostHub DSH 数据库身份")?;
    let database_id: String = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(DATABASE_ID_SETTING)
        .fetch_one(&pool)
        .await
        .map_err(|_| "无法读取 CostHub DSH 数据库身份")?;
    pool.close().await;
    if database_id.len() != 32 || !database_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("CostHub DSH 数据库身份无效".into());
    }

    let path = db_url
        .strip_prefix("sqlite:")
        .map(PathBuf::from)
        .filter(|path| path.as_os_str() != ":memory:")
        .ok_or("CostHub DSH 会话需要文件数据库")?;
    let path = fs::canonicalize(path).map_err(|_| "无法解析 CostHub 数据库路径")?;
    #[cfg(windows)]
    let path_key = path.to_string_lossy().to_lowercase();
    #[cfg(not(windows))]
    let path_key = path.to_string_lossy().into_owned();
    let path_hash = Sha256::digest(path_key.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!("{database_id}-{path_hash}"))
}

async fn runtime_dirs(app: &AppHandle) -> Result<RuntimeDirs, String> {
    let db_url = super::get_db_url();
    let session_scope = database_session_scope(&db_url).await?;
    let root = if cfg!(windows) { env::var_os("APPDATA").map(|path| PathBuf::from(path).join("com.costhub.app")) } else { None }
        .unwrap_or(app.path().app_data_dir().map_err(|_| "无法定位 CostHub 应用数据目录")?)
        .join("dsh-runtime");
    Ok(RuntimeDirs {
        home: root.join("home"),
        workspace: root.join("workspace"),
        db_url,
        session_scope,
        tool_calls: None,
    })
}

#[cfg(any(not(windows), debug_assertions, test))]
fn dsh_install() -> Result<PathBuf, String> {
    if let Ok(path) = env::var("COSTHUB_DSH_BIN") {
        let candidate = PathBuf::from(path);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    let bin = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../tools/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js");
    if bin.is_file() {
        Ok(bin)
    } else {
        Err(format!("未找到 DSH Runtime {DSH_VERSION}；请运行 npm --prefix tools/dsh-runtime ci"))
    }
}

#[tauri::command]
pub async fn prime_dsh_runtime(
    app: AppHandle,
    state: State<'_, DshRuntimeState>,
    request: DshPromptRequest,
) -> Result<(), String> {
    if request.session_id != 0 || !request.text.is_empty() || !request.images.is_empty()
        || !request.initial_tools.is_empty() || !request.resident {
        return Err("预热仅接受运行配置".into());
    }
    validate_runtime_config(&request)?;
    let binaries = tokio::task::spawn_blocking(runtime_binaries)
        .await.map_err(|e| format!("本地 AI 运行环境准备失败: {e}"))??;
    let (_tx, mut rx) = watch::channel(false);
    run_prompt_with(
        &runtime_dirs(&app).await?, &binaries, &request, &Channel::new(|_| Ok(())),
        &mut 0, &mut rx, ToolProposalRegistry::default(), Some(state.residents.clone()),
    ).await?;
    Ok(())
}

#[tauri::command]
pub async fn prepare_dsh_runtime() -> Result<(), String> {
    // Use the same extraction lock and verified cache as the first prompt.
    tokio::task::spawn_blocking(|| runtime_binaries().map(|_| ()))
        .await.map_err(|e| format!("本地 AI 运行环境准备失败: {e}"))?
}

fn runtime_binaries() -> Result<RuntimeBinaries, String> {
    #[cfg(all(windows, not(debug_assertions), not(test)))]
    {
        return embedded_runtime_binaries();
    }
    #[cfg(any(not(windows), debug_assertions, test))]
    Ok(RuntimeBinaries {
        node: node_executable()?,
        install: dsh_install()?,
    })
}

pub(super) fn voice_runtime() -> Result<(PathBuf, PathBuf), String> {
    let binaries = runtime_binaries()?;
    let root = binaries.install.ancestors().nth(5).ok_or("语音运行环境路径无效")?;
    Ok((binaries.node, root.to_path_buf()))
}

pub(super) fn office_dependencies() -> Result<Value, String> {
    let binaries = runtime_binaries()?;
    let scope = binaries.install.parent().and_then(Path::parent).and_then(Path::parent).ok_or("Office Runtime 路径无效")?;
    #[cfg(all(windows, not(debug_assertions), not(test)))]
    let python_root = binaries.node.parent().ok_or("Python Runtime 路径无效")?.join("python");
    #[cfg(any(not(windows), debug_assertions, test))]
    let python_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build-portable/office-python");
    #[cfg(all(windows, not(debug_assertions), not(test)))]
    let node = binaries.node.clone();
    #[cfg(any(not(windows), debug_assertions, test))]
    let node = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build-portable/office-node/node.exe");
    let python = python_root.join("python.exe");
    let cli = scope.join("libreoffice-kit/lib/cli.js");
    let office_manifest: Value = fs::read(scope.join("libreoffice-kit/package.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Value::Null);
    let libraries = python_root.join("Lib/site-packages");
    let manifest: Value = fs::read(python_root.join("runtime.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Value::Null);
    Ok(json!({
        "node": {"available":node.is_file(),"path":node,"version":"bundled"},
        "python": {"available":python.is_file(),"path":python,"version":manifest["python"]},
        "pythonPackages": {"available":libraries.is_dir(),"path":libraries,"version":manifest["pythonPackages"].to_string()},
        "libreoffice": {"available":cli.is_file(),"path":cli,"version":office_manifest["version"]}
    }))
}

#[cfg(all(windows, not(debug_assertions)))]
static EMBEDDED_RUNTIME: &[u8]=include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"),"/../.build-portable/dsh-runtime.bin.gz"));

pub(super) fn embedded_runtime_cache() -> Result<(PathBuf,Option<String>),String> {
    let local_data=env::var_os("LOCALAPPDATA").ok_or("找不到 Windows 应用数据目录")?;
    let root=PathBuf::from(local_data).join("com.costhub.app").join("embedded-runtime");
    #[cfg(all(windows,not(debug_assertions)))]
    {
        static CHECKSUM:std::sync::OnceLock<String>=std::sync::OnceLock::new();
        let checksum=CHECKSUM.get_or_init(||Sha256::digest(EMBEDDED_RUNTIME).iter().map(|byte|format!("{byte:02x}")).collect::<String>());
        Ok((root,Some(checksum.clone())))
    }
    #[cfg(not(all(windows,not(debug_assertions))))]
    {Ok((root,None))}
}

#[cfg(all(windows, not(debug_assertions)))]
fn embedded_runtime_binaries() -> Result<RuntimeBinaries, String> {
    static EXTRACT_LOCK: Mutex<()> = Mutex::new(());
    let _lock = EXTRACT_LOCK
        .lock()
        .map_err(|_| "DSH Runtime 解包锁不可用")?;
    let (root,checksum)=embedded_runtime_cache()?;
    let checksum=checksum.ok_or("当前构建没有嵌入运行环境")?;
    let destination = root.join(&checksum[..16]);
    let binaries = RuntimeBinaries {
        node: destination.join("node.exe"),
        install: destination
            .join("node_modules")
            .join("@deepseek-ai")
            .join("dsh")
            .join("lib")
            .join("bin.js"),
    };
    let marker = destination.join("complete.sha256");
    if fs::read_to_string(&marker).is_ok_and(|value| value == checksum.as_str())
        && binaries.node.is_file()
        && binaries.install.is_file()
    {
        return Ok(binaries);
    }

    fs::create_dir_all(&root).map_err(|error| format!("无法创建 DSH Runtime 目录: {error}"))?;
    if destination.exists() {
        fs::remove_dir_all(&destination)
            .map_err(|error| format!("无法修复损坏的 DSH Runtime 缓存: {error}"))?;
    }
    let stage = root.join(format!(
        ".extract-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos()
    ));
    fs::create_dir(&stage).map_err(|error| format!("无法暂存 DSH Runtime: {error}"))?;
    let result = (|| -> Result<(), String> {
        unpack_embedded_runtime(EMBEDDED_RUNTIME, &stage)?;
        let staged_node = stage.join("node.exe");
        let staged_bin = stage.join("node_modules/@deepseek-ai/dsh/lib/bin.js");
        if !staged_node.is_file() || !staged_bin.is_file() {
            return Err("内嵌 DSH Runtime 缺少 Node.js 或 DSH 入口".into());
        }
        fs::write(stage.join("complete.sha256"), &checksum)
            .map_err(|error| format!("无法完成 DSH Runtime 校验: {error}"))?;
        activate_embedded_runtime_stage(&stage, &destination)
            .map_err(|error| format!("无法启用内嵌 DSH Runtime；目录可能被占用或权限不足，请稍后重试，持续失败时核对目录权限。目录：{}；原始错误：{error}", destination.display()))?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&stage);
        if fs::read_to_string(&marker).is_ok_and(|value| value == checksum.as_str())
            && binaries.node.is_file()
            && binaries.install.is_file()
        {
            return Ok(binaries);
        }
        return Err(error);
    }
    Ok(binaries)
}

#[cfg(windows)]
fn activate_embedded_runtime_stage(stage: &Path, destination: &Path) -> std::io::Result<()> {
    // Retry only activation of an already validated cache, never the model or business tools.
    for attempt in 0..=20 {
        match fs::rename(stage, destination) {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 20 && matches!(error.raw_os_error(), Some(5 | 32 | 33))
                && stage.is_dir() && !destination.exists() => thread::sleep(Duration::from_millis(100)),
            Err(error) => return Err(error),
        }
    }
    unreachable!()
}

#[cfg(windows)]
fn unpack_embedded_runtime(runtime: &[u8], stage: &Path) -> Result<(), String> {
    use flate2::read::GzDecoder;

    let mut archive = GzDecoder::new(runtime);
    let mut magic = [0u8; 5];
    archive
        .read_exact(&mut magic)
        .map_err(|error| format!("内嵌 Runtime 头损坏: {error}"))?;
    if &magic != b"CHRT1" {
        return Err("内嵌 Runtime 格式无效".into());
    }
    let mut total = 0u64;
    for _ in 0..50_000 {
        let mut path_length = [0u8; 4];
        archive
            .read_exact(&mut path_length)
            .map_err(|error| format!("内嵌 Runtime 记录损坏: {error}"))?;
        let path_length = u32::from_le_bytes(path_length) as usize;
        if path_length == 0 {
            let mut trailing = [0u8; 1];
            if archive
                .read(&mut trailing)
                .map_err(|error| format!("内嵌 Runtime 压缩数据损坏: {error}"))?
                != 0
            {
                return Err("内嵌 Runtime 含有多余数据".into());
            }
            return Ok(());
        }
        if path_length > 4096 {
            return Err("内嵌 Runtime 文件路径过长".into());
        }
        let mut size = [0u8; 8];
        archive
            .read_exact(&mut size)
            .map_err(|error| format!("内嵌 Runtime 文件长度损坏: {error}"))?;
        let size = u64::from_le_bytes(size);
        total = total.saturating_add(size);
        // Alpha.3 plus the Office engine and pinned Python are a larger trusted
        // payload; file-count, path, frame and total-size guards remain bounded.
        if total > 768 * 1024 * 1024 {
            return Err("内嵌 Runtime 超过解包大小上限".into());
        }
        let mut path = vec![0u8; path_length];
        archive
            .read_exact(&mut path)
            .map_err(|error| format!("内嵌 Runtime 文件名损坏: {error}"))?;
        let path = String::from_utf8(path).map_err(|_| "内嵌 Runtime 文件名编码无效")?;
        if path.contains('\\')
            || path
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == ".." || part.contains(':'))
        {
            return Err("内嵌 Runtime 文件路径不安全".into());
        }
        let target = stage.join(path);
        fs::create_dir_all(target.parent().ok_or("内嵌 Runtime 路径无效")?)
            .map_err(|error| format!("无法创建 Runtime 目录: {error}"))?;
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .map_err(|error| format!("无法写入 Runtime 文件: {error}"))?;
        let written = std::io::copy(&mut archive.by_ref().take(size), &mut output)
            .map_err(|error| format!("内嵌 Runtime 文件解包失败: {error}"))?;
        if written != size {
            return Err("内嵌 Runtime 文件内容不完整".into());
        }
    }
    Err("内嵌 Runtime 文件数量超过上限".into())
}

#[cfg(any(not(windows), debug_assertions, test))]
fn node_executable() -> Result<PathBuf, String> {
    let path = env::var_os("PATH").ok_or("当前应用环境没有 Node.js PATH")?;
    for folder in env::split_paths(&path) {
        for name in ["node.exe", "node"] {
            let candidate = folder.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err("找不到 Node.js；请在启动 CostHub 前将 Node.js 加入 PATH".into())
}

fn runtime_env(home: &Path, workspace: &Path) -> Vec<(String, String)> {
    let mut envs = Vec::new();
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "PROGRAMDATA",
    ] {
        if let Ok(value) = env::var(key) {
            envs.push((key.to_string(), value));
        }
    }
    envs.extend([
        ("DSH_HOME".into(), home.to_string_lossy().into_owned()),
        // Reuse compiled SDK modules across per-session processes, never model responses.
        ("NODE_COMPILE_CACHE".into(), home.join("node-compile-cache").to_string_lossy().into_owned()),
        ("DSH_TELEMETRY_DISABLED".into(), "1".into()),
        (
            "DSH_SYSTEM_PROMPT".into(),
            "You are CostHub, a local cost assistant. Call the listed typed tools directly; discover_costhub_tools loads other tools on demand. Query projects with include_configurations=true to identify exact project/SKU IDs. Preserve original evidence, duplicate BOM rows and exact price/quantity; unknown is not zero and generic hardware stays pending R&D. Business writes and external requests use CostHub previews, approvals, audit and recovery only. Never report success without a real receipt. Task files and scripts stay in the isolated workspace; preserve uploaded originals and deliver new files with present_file. Use skill for the bundled Office workflows and load_workspace_dependencies for actual interpreters. Use todo_write for multi-step progress. Native subagent/subagent_fork run local read-only analysis, at most 3 concurrently; verify their evidence and wait for real completion. After compaction recover original facts with search_history/read_evidence or result_read/read. Do not invent data, receipts, streaming text or confidence; report evidence gaps.".into(),
        ),
        (
            "COSTHUB_DSH_LOCAL_API_KEY".into(),
            "loopback-placeholder".into(),
        ),
        (
            "TEMP".into(),
            workspace.join("temp").to_string_lossy().into_owned(),
        ),
        (
            "TMP".into(),
            workspace.join("temp").to_string_lossy().into_owned(),
        ),
    ]);
    envs
}

fn configure_command(command: &mut Command, node: &Path, home: &Path, workspace: &Path) {
    command
        .env_clear()
        .current_dir(workspace)
        .kill_on_drop(true);
    for (key, value) in runtime_env(home, workspace) {
        command.env(key, value);
    }
    if let Some(folder) = node.parent() {
        let mut paths = vec![folder.to_path_buf()];
        paths.extend(
            env::var_os("PATH").map_or_else(Vec::new, |path| env::split_paths(&path).collect()),
        );
        if let Ok(path) = env::join_paths(paths) {
            command.env("PATH", path);
        }
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
}

async fn ensure_profile(
    node: &Path,
    install: &Path,
    home: &Path,
    workspace: &Path,
    profile_id: &str,
    metadata: &DshModelMetadata,
    request: &DshPromptRequest,
    mcp_endpoint: &str,
    mcp_token: &str,
    patch_template: &str,
    expected_plugin_ids: &[&str],
) -> Result<(), String> {
    let mcp_endpoint = super::normalize_loopback_url(mcp_endpoint)?.to_string();
    let profile = home.join("profiles").join(profile_id);
    fs::create_dir_all(home).map_err(|_| "无法创建 DSH 隔离 Home")?;
    fs::create_dir_all(workspace.join("temp")).map_err(|_| "无法创建 DSH 临时目录")?;
    fs::write(
        home.join("costhub-tool-inventory-guard.mjs"),
        TOOL_INVENTORY_GUARD,
    )
    .map_err(|_| "无法写入 DSH Tool 清单检查器")?;
    if patch_template.contains("__COSTHUB_SESSION_RESUME_PLUGIN_URL__") {
        fs::write(
            home.join("costhub-session-resume.mjs"),
            SESSION_RESUME_PLUGIN,
        )
        .map_err(|_| "无法写入 DSH 会话恢复插件")?;
    }
    if patch_template.contains("__COSTHUB_LIVE_STREAM_PLUGIN_URL__") {
        fs::write(home.join("costhub-live-stream.mjs"), LIVE_STREAM_PLUGIN)
            .map_err(|_| "无法写入 DSH 实时事件插件")?;
    }
    if patch_template.contains("__COSTHUB_SDK_CONTROL_URL__") {
        fs::write(home.join("costhub-sdk-control.mjs"), SDK_CONTROL_PLUGIN)
            .map_err(|_| "无法写入 DSH 控制插件")?;
    }
    let patch_file = profile.join("cordis.patch.yml");
    if !patch_file.exists() {
        let mut bootstrap = Command::new(node);
        configure_command(&mut bootstrap, node, home, workspace);
        bootstrap
            .env("COSTHUB_DSH_ENTRY", install)
            .env("COSTHUB_MCP_URL", &mcp_endpoint)
            .env("COSTHUB_MCP_TOKEN", mcp_token);
        bootstrap.args([
            install.as_os_str(),
            "--profile".as_ref(),
            profile_id.as_ref(),
            "--from-default-profile".as_ref(),
            "sdk-minimal".as_ref(),
            "--dump-config".as_ref(),
        ]);
        let output = tokio::time::timeout(Duration::from_secs(20), bootstrap.output())
            .await
            .map_err(|_| "DSH Profile 初始化超时")?
            .map_err(|_| "无法初始化 DSH Profile")?;
        if !output.status.success() {
            return Err("DSH Profile 初始化失败".into());
        }
        fs::create_dir_all(&profile).map_err(|_| "无法创建 DSH 隔离 Profile")?;
    }
    // Rewrite the app-owned profile on every run so an older empty or singleton tool inventory cannot survive.
    fs::create_dir_all(&profile).map_err(|_| "无法创建 DSH 隔离 Profile")?;
    let patch = profile_patch(
        patch_template,
        metadata,
        request,
        profile_id,
        &home.join("costhub-tool-inventory-guard.mjs"),
        &home.join("costhub-session-resume.mjs"),
    )?;
    fs::write(&patch_file, &patch).map_err(|_| "无法写入 DSH 最小权限 Profile")?;
    let mut verify = Command::new(node);
    configure_command(&mut verify, node, home, workspace);
    verify
        .env("COSTHUB_DSH_ENTRY", install)
        .env("COSTHUB_MCP_URL", &mcp_endpoint)
        .env("COSTHUB_MCP_TOKEN", mcp_token);
    verify.args([
        install.as_os_str(),
        "--profile".as_ref(),
        profile_id.as_ref(),
        "--dump-config".as_ref(),
    ]);
    let (output, installed_version) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(20), verify.output()),
        version(node, install, home, workspace)
    );
    let output = output
        .map_err(|_| "DSH Profile 权限检查超时")?
        .map_err(|_| "无法检查 DSH Profile")?;
    if !output.status.success() {
        return Err("DSH Profile 配置不可用".into());
    }
    let dump = String::from_utf8_lossy(&output.stdout);
    let actual = active_plugin_ids(&dump);
    #[cfg(test)]
    {
        let diagnostics = home.join("diagnostics");
        let _ = fs::create_dir_all(&diagnostics);
        let _ = fs::write(
            diagnostics.join(format!("{profile_id}.cordis.patch.yml")),
            &patch,
        );
        let _ = fs::write(
            diagnostics.join(format!("{profile_id}.effective-config.yml")),
            dump.as_ref(),
        );
    }
    let mut expected = expected_plugin_ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>();
    expected.sort();
    let has_costhub_bridge = patch_template.contains("costhub-readonly-project-mcp");
    let bridge_tools_present = costhub_bridge_tool_schemas().iter().all(|schema| {
        schema["name"]
            .as_str()
            .is_some_and(|name| patch_template.contains(name))
    });
    let has_model_config = patch_template.contains("__COSTHUB_DSH_BASE_URL__");
    if actual != expected
        || (has_model_config
            && (!dump.contains(&metadata.api_base_url)
                || !dump.contains(&metadata.model_id)
                || !dump.contains(&metadata.context_window.to_string())))
        || (has_costhub_bridge && (!dump.contains("COSTHUB_MCP_URL") || !bridge_tools_present))
    {
        return Err(format!(
            "DSH Profile 插件或模型端点与已验收的本地最小权限配置不一致（active={actual:?}, expected={expected:?}, bridge_tools_present={bridge_tools_present}）"
        ));
    }
    for id in [
        "persistent-pwsh",
        "persistent-bash",
        "dsh-tool-fs",
        "dsh-tool-web",
        "dsh-tool-bash",
        "dsh-tool-pwsh",
    ] {
        if actual.iter().any(|active| active == id) {
            return Err("DSH Profile 启用了任务 2 不允许的工具".into());
        }
    }
    if installed_version?.trim() != DSH_VERSION {
        return Err(format!("DSH 版本不匹配，要求 {DSH_VERSION}"));
    }
    Ok(())
}

fn profile_patch(
    template: &str,
    metadata: &DshModelMetadata,
    request: &DshPromptRequest,
    profile_id: &str,
    guard_path: &Path,
    resume_path: &Path,
) -> Result<String, String> {
    let model =
        serde_json::to_string(metadata.model_id.trim()).map_err(|_| "无法编码 DSH 模型名称")?;
    let model_url =
        serde_json::to_string(&metadata.api_base_url).map_err(|_| "无法编码 DSH 本地模型地址")?;
    let context = metadata.context_window;
    // With no explicit cap this is only compaction headroom, never a wire limit.
    let default_max_tokens = request.max_tokens.unwrap_or(
        (context / 2).min(130_000).min(context.saturating_sub(6_144)).max(1),
    );
    if default_max_tokens >= context.saturating_sub(4_096) {
        return Err(format!(
            "DSH 输出上限 {default_max_tokens} 与本地模型上下文 {context} 不相容；请增大服务端上下文 或降低输出上限"
        ));
    }
    // Native DSH resolves min(W * 0.8, W - output reserve - headroom).
    // Scale headroom for local windows; its 65536-token default cannot fit 8K models.
    let compaction_max_tokens = (context / 16).clamp(256, 8_192);
    let is_qwen = metadata.model_id.to_ascii_lowercase().contains("qwen");
    let (efforts, default_effort) = if request.local_api.is_some() {
        (
            "\n                  off: none\n                  low: low\n                  medium: medium\n                  xhigh: high",
            request.reasoning_effort.as_deref().unwrap_or("off"),
        )
    } else if is_qwen || request.reasoning_effort.is_some() {
        (
            "\n                  off: null\n                  low: low\n                  medium: medium\n                  xhigh: xhigh",
            request.reasoning_effort.as_deref().unwrap_or("off"),
        )
    } else {
        ("false", "off")
    };
    if request.tool_catalog.len() > 128 || serde_json::to_vec(&request.tool_catalog).map_or(true, |value| value.len() > 512 * 1024) {
        return Err("CostHub 工具目录无效或超过上限".into());
    }
    let child_tools: Vec<String> = ["mcp__costhub__discover_costhub_readonly_tools", "mcp__costhub__execute_costhub_readonly_tool", "send_message", "todo_write"]
        .iter().map(|name| name.to_string()).collect();
    Ok(template
        .replace("__COSTHUB_TOOL_CATALOG__", &json!(request.tool_catalog).to_string())
        .replace("__COSTHUB_INITIAL_TOOLS__", &json!(request.initial_tools).to_string())
        .replace("__COSTHUB_CHILD_TOOLS__", &json!(child_tools).to_string())
        .replace("costhub-task1", profile_id)
        .replace("__COSTHUB_PROFILE_ID__", profile_id)
        .replace("__COSTHUB_DSH_FOLLOW_SERVER_OUTPUT__", if request.max_tokens.is_none() { "true" } else { "false" })
        .replace(
            "__COSTHUB_SDK_CONTROL_URL__",
            &file_url(&guard_path.with_file_name("costhub-sdk-control.mjs")),
        )
        .replace(
            "__COSTHUB_TOOL_INVENTORY_GUARD_URL__",
            &file_url(guard_path),
        )
        .replace(
            "__COSTHUB_SESSION_RESUME_PLUGIN_URL__",
            &file_url(resume_path),
        )
        .replace(
            "__COSTHUB_LIVE_STREAM_PLUGIN_URL__",
            &file_url(&guard_path.with_file_name("costhub-live-stream.mjs")),
        )
        .replace("__COSTHUB_MODEL_URL__", &model_url)
        .replace("__COSTHUB_DSH_BASE_URL__", &model_url)
        .replace("__COSTHUB_DSH_MODEL__", &model)
        .replace(
            "__COSTHUB_DSH_INPUT__",
            if metadata.vision {
                "[text, image]"
            } else {
                "[text]"
            },
        )
        .replace(
            "__COSTHUB_DSH_THINKING_COMPAT__",
            if is_qwen && request.local_api.is_none() {
                "              thinkingFormat: qwen-chat-template"
            } else {
                ""
            },
        )
        .replace(
            "__COSTHUB_DSH_CONTEXT_WINDOW__",
            &metadata.context_window.to_string(),
        )
        .replace(
            "__COSTHUB_DSH_DEFAULT_MAX_TOKENS__",
            &default_max_tokens.to_string(),
        )
        .replace(
            "__COSTHUB_DSH_COMPACTION_MAX_TOKENS__",
            &compaction_max_tokens.to_string(),
        )
        .replace("__COSTHUB_DSH_REASONING_EFFORTS__", efforts)
        .replace("__COSTHUB_DSH_REASONING_DEFAULT__", default_effort))
}

async fn version(
    node: &Path,
    install: &Path,
    home: &Path,
    workspace: &Path,
) -> Result<String, String> {
    let mut command = Command::new(node);
    configure_command(&mut command, node, home, workspace);
    command.args([install.as_os_str(), "--version".as_ref()]);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .map_err(|_| "检查 DSH 版本超时")?
        .map_err(|_| "无法检查 DSH 版本")?;
    if !output.status.success() {
        return Err("DSH 版本检查失败".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().into())
}

fn active_plugin_ids(dump: &str) -> Vec<String> {
    let mut active = Vec::new();
    let mut id: Option<String> = None;
    let mut disabled = false;
    let commit = |id: &mut Option<String>, disabled: bool, active: &mut Vec<String>| {
        if !disabled {
            if let Some(value) = id.take() {
                active.push(value);
            }
        } else {
            id.take();
        }
    };
    for line in dump.lines() {
        if let Some(value) = line.strip_prefix("- id: ") {
            commit(&mut id, disabled, &mut active);
            id = Some(value.trim().to_string());
            disabled = false;
        } else if line.trim() == "disabled: true" {
            disabled = true;
        }
    }
    commit(&mut id, disabled, &mut active);
    active.sort();
    active
}

fn file_url(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("file:///{encoded}")
}

async fn spawn_runtime(
    node: &Path,
    install: &Path,
    home: &Path,
    workspace: &Path,
    profile_id: &str,
    mcp_endpoint: &str,
    mcp_token: &str,
) -> Result<Child, String> {
    let mut command = Command::new(node);
    configure_command(&mut command, node, home, workspace);
    command
        .env("COSTHUB_DSH_ENTRY", install)
        .env("COSTHUB_MCP_URL", mcp_endpoint)
        .env("COSTHUB_MCP_TOKEN", mcp_token);
    command.args([
        install.as_os_str(),
        "--profile".as_ref(),
        profile_id.as_ref(),
    ]);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
        .spawn()
        .map_err(|_| "无法启动 DSH Runtime；请检查 Node.js 与已安装的 DSH".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    const TEST_SESSION_SCOPE: &str = "test-database";

    #[cfg(windows)]
    #[test]
    fn embedded_runtime_activation_recovers_a_short_windows_directory_lock() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = env::temp_dir().join(format!("costhub-runtime-activation-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let stage = root.join("stage");
        let destination = root.join("ready");
        fs::create_dir_all(&stage).unwrap();
        fs::write(stage.join("node.exe"), b"verified runtime fixture").unwrap();
        let lock = fs::OpenOptions::new().read(true).share_mode(0).custom_flags(0x02000000).open(&stage).unwrap();
        let first_error = fs::rename(&stage, &destination).unwrap_err();
        assert!(matches!(first_error.raw_os_error(), Some(5 | 32 | 33)));
        let release = thread::spawn(move || { thread::sleep(Duration::from_millis(180)); drop(lock); });
        let activated = activate_embedded_runtime_stage(&stage, &destination);
        release.join().unwrap();
        assert!(activated.is_ok(), "temporary Windows lock must recover: {activated:?}");
        assert_eq!(fs::read(destination.join("node.exe")).unwrap(), b"verified runtime fixture");
        assert!(!stage.exists());
        let lock = fs::OpenOptions::new().read(true).share_mode(0).custom_flags(0x02000000).open(&destination).unwrap();
        assert!(activate_embedded_runtime_stage(&destination, &root.join("blocked")).is_err());
        assert_eq!(fs::read(destination.join("node.exe")).unwrap(), b"verified runtime fixture");
        assert!(!root.join("blocked").exists());
        drop(lock);
        assert_eq!(activate_embedded_runtime_stage(&root.join("absent"), &root.join("missing")).unwrap_err().kind(), std::io::ErrorKind::NotFound);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn embedded_runtime_rejects_parent_directory() {
        use flate2::{write::GzEncoder, Compression};

        let root =
            env::temp_dir().join(format!("costhub-runtime-path-test-{}", std::process::id()));
        let stage = root.join("stage");
        fs::create_dir_all(&stage).unwrap();
        let mut payload = GzEncoder::new(Vec::new(), Compression::default());
        payload.write_all(b"CHRT1").unwrap();
        payload.write_all(&13u32.to_le_bytes()).unwrap();
        payload.write_all(&1u64.to_le_bytes()).unwrap();
        payload.write_all(b"../escape.txt").unwrap();
        payload.write_all(b"x").unwrap();
        let archive = payload.finish().unwrap();
        assert!(unpack_embedded_runtime(&archive, &stage).is_err());
        assert!(!root.join("escape.txt").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(all(windows, not(debug_assertions)))]
    #[test]
    fn embedded_runtime_starts_without_system_node_or_dsh() {
        let binaries = embedded_runtime_binaries().unwrap();
        let node = std::process::Command::new(&binaries.node)
            .arg("--version")
            .output()
            .unwrap();
        assert!(node.status.success());
        let dsh = std::process::Command::new(&binaries.node)
            .arg(&binaries.install)
            .arg("--version")
            .output()
            .unwrap();
        assert!(
            dsh.status.success(),
            "{}",
            String::from_utf8_lossy(&dsh.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&dsh.stdout).trim(), DSH_VERSION);
    }

    fn notify(method: &str, params: Value) -> Value {
        json!({"jsonrpc":"2.0", "method":method, "params":params})
    }
    fn session_event(session: &str, seq: u64, kind: &str, data: Value) -> Value {
        notify(
            "session.event",
            json!({"sessionId":session,"event":{"seq":seq,"type":kind,"data":data}}),
        )
    }

    #[test]
    fn ordinary_runtime_events_use_the_frontend_camel_case_contract() {
        let id = || "00000000-0000-4000-8000-000000000001".to_owned();
        let events = [
            DshRuntimeEvent::Status { run_id: id(), session_id: 42, seq: 0, at: 1, status: "ready", detail: "ready", partial_text: None },
            DshRuntimeEvent::Thought { run_id: id(), session_id: 42, seq: 1, at: 1, text: "thinking".into() },
            DshRuntimeEvent::Token { run_id: id(), session_id: 42, seq: 2, at: 1, text: "answer".into() },
            DshRuntimeEvent::Final { run_id: id(), session_id: 42, seq: 3, at: 1, text: "answer".into(), rounds: 1 },
            DshRuntimeEvent::Error { run_id: id(), session_id: 42, seq: 4, at: 1, message: "rejected".into(), fatal: true },
            DshRuntimeEvent::Cancelled { run_id: id(), session_id: 42, seq: 5, at: 1, cancellation: "process-terminated", partial_text: "partial".into() },
        ];
        for event in events {
            let value = serde_json::to_value(event).unwrap();
            assert_eq!(value["runId"], id());
            assert_eq!(value["sessionId"], 42);
            assert!(value.get("run_id").is_none());
            assert!(value.get("session_id").is_none());
            if value["type"] == "cancelled" { assert_eq!(value["partialText"], "partial"); }
        }
    }

    fn test_model_base_url() -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        format!(
            "http://127.0.0.1:{}/v1",
            listener.local_addr().unwrap().port()
        )
    }

    fn test_model_metadata(model_id: &str) -> DshModelMetadata {
        DshModelMetadata {
            api_base_url: dsh_api_base_url(&test_model_base_url()).unwrap(),
            model_id: model_id.into(),
            context_window: 12_345,
            vision: false,
        }
    }

    #[test]
    fn maps_only_current_dsh_session_and_deduplicates_monotonic_events() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 42);
        let mut turn = TurnTracker::new(session.clone());
        let assistant = session_event(
            &session,
            2,
            "assistant/message",
            json!({"turn":1,"step":1,"message":{"id":"m1","content":[{"type":"text","text":"短答"},{"type":"thinking","thinking":"hidden"}]}}),
        );
        assert!(turn.ingest(&assistant));
        assert!(!turn.ingest(&assistant));
        assert!(!turn.ingest(&session_event(
            &dsh_session_id(TEST_SESSION_SCOPE, 7),
            3,
            "turn/end",
            json!({"reason":{"kind":"completed"}})
        )));
        assert!(!turn.ingest(&session_event(
            &session,
            1,
            "turn/end",
            json!({"reason":{"kind":"completed"}})
        )));
        assert_eq!(turn.text(), "短答");
    }

    #[test]
    fn live_stream_is_scoped_ordered_and_keeps_real_partial_text() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 42);
        let mut turn = TurnTracker::new(session.clone());
        let frame = |session_id: &str, attempt_id: &str, index: u64, kind: &str, text: &str| {
            notify(
                "session.stream",
                json!({
                    "sessionId": session_id, "attemptId": attempt_id,
                    "index": index, "kind": kind, "text": text,
                }),
            )
        };
        let attempt = format!("{session}:1");
        assert!(!turn.ingest(&frame("other-session", &attempt, 0, "text-delta", "wrong")));
        assert!(turn.ingest(&frame(&session, &attempt, 0, "reasoning-delta", "思考")));
        assert!(turn.ingest(&frame(&session, &attempt, 1, "text-delta", "你好")));
        assert!(!turn.ingest(&frame(&session, &attempt, 1, "text-delta", "duplicate")));
        assert!(!turn.ingest(&frame(&session, &attempt, 2, "tool-call-delta", "secret")));
        assert_eq!(
            turn.take_stream_events(),
            vec![(true, "思考".into()), (false, "你好".into())]
        );
        assert_eq!(turn.partial_text(), "你好");
    }

    #[test]
    fn turn_end_is_authoritative_completion_and_keeps_empty_output_empty() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 3);
        let mut turn = TurnTracker::new(session.clone());
        assert!(!turn.complete());
        assert!(turn.ingest(&session_event(
            &session,
            1,
            "turn/end",
            json!({"reason":{"kind":"completed"}})
        )));
        assert!(turn.complete());
        assert_eq!(turn.text(), "");
    }

    #[test]
    fn output_limit_is_reported_as_incomplete_and_preserves_partial_text() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 3);
        let mut turn = TurnTracker::new(session.clone());
        assert!(turn.ingest(&session_event(
            &session,
            1,
            "turn/end",
            json!({"reason":{"kind":"max-tokens"}}),
        )));
        assert_eq!(turn.reason.as_deref(), Some("max-tokens"));
        assert!(turn.can_continue_output(0));
        assert!(!turn.can_continue_output(3));
        turn.tool_calls.insert("pending".into(),("save_project_sku".into(),json!({})));
        assert!(!turn.can_continue_output(0));turn.tool_calls.clear();
        turn.unknown_write_result=true;assert!(!turn.can_continue_output(0));turn.unknown_write_result=false;
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000111".into(),
            session_id: 3,
            text: "test".into(),
            model: "fixture-model".into(),
            base_url: None,
            max_tokens: Some(1),
            reasoning_effort: None,
            project_id: None,
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let mut seq = 0;
        let mapped = map_outcome(
            &test_channel(events.clone()),
            &request,
            &mut seq,
            SystemTime::now(),
            Ok(TurnOutcome::Incomplete("部分回答".into())),
        );
        assert_eq!(mapped.outcome, "incomplete");
        assert_eq!(mapped.text, "部分回答");
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "error"));
    }

    #[test]
    fn model_failure_keeps_the_runtime_reason_in_the_final_result() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 3);
        let mut turn = TurnTracker::new(session.clone());
        let failure = "422 Unsupported API field";
        assert!(turn.ingest(&session_event(&session, 1, "turn/end",
            json!({"reason":{"kind":"error","error":{"code":"INVALID_REQUEST","message":failure}}}))));
        assert_eq!(turn.reason.as_deref(), Some("error"));
        assert_eq!(turn.failure.as_deref(), Some(failure));
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None, images: Vec::new(), resident: false,
            run_id: "00000000-0000-4000-8000-000000000111".into(), session_id: 3,
            text: "test".into(), model: "fixture-model".into(), base_url: None,
            max_tokens: None, reasoning_effort: None, project_id: None,
        };
        let mapped = map_outcome(&Channel::new(|_| Ok(())), &request, &mut 0,
            SystemTime::now(), Err(failure.to_owned()));
        assert_eq!(mapped.outcome, "failed");
        assert_eq!(mapped.text, "");
        assert_eq!(serde_json::to_value(mapped).unwrap()["errorMessage"], failure);
        let partial = map_outcome(&Channel::new(|_| Ok(())), &request, &mut 0,
            SystemTime::now(), Ok(TurnOutcome::Failed { text: "已输出的部分答案".into(), message: failure.into() }));
        assert_eq!(partial.outcome, "failed");
        assert_eq!(partial.text, "已输出的部分答案");
        assert_eq!(partial.error_message.as_deref(), Some(failure));
    }

    #[test]
    fn dsh_tool_call_and_result_are_projected_with_allowlisted_ids_and_evidence() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 5);
        let mut turn = TurnTracker::new(session.clone());
        assert!(turn.ingest(&session_event(
            &session,
            1,
            "tool/call",
            json!({"callId":"call-1","name":"mcp__costhub__get_bom","arguments":"{\"offset\":0,\"limit\":20}"})
        )));
        let start = turn.take_tool_events();
        assert!(matches!(
            start.as_slice(),
            [TrackedToolEvent::Start { call_id, tool_id, args }]
                if call_id == "call-1" && tool_id == "get_bom" && args["limit"] == 20
        ));

        let output = json!({
            "ok": true,
            "status": "ok",
            "summary": "已读取 3 条 BOM 明细",
            "data": {"rows": [{"name":"面板"}]},
            "evidence": [{"source":"project_boms","projectId":321,"bomId":18,"label":"项目 BOM"}],
            "warnings": []
        });
        assert!(turn.ingest(&session_event(
            &session,
            2,
            "tool/result",
            json!({"message":{"source":{"kind":"tool","callId":"call-1"},"isError":false,"content":[{"type":"tool-result","toolCallId":"call-1","content":[{"type":"text","text":output.to_string()}]}]}})
        )));
        let result = turn.take_tool_events();
        assert!(matches!(
            result.as_slice(),
            [TrackedToolEvent::Result { call_id, tool_id, ok, text, result, .. }]
                if call_id == "call-1"
                    && tool_id == "get_bom"
                    && *ok
                    && text == "已读取 3 条 BOM 明细"
                    && result["evidence"][0]["refType"] == "bom"
                    && result["evidence"][0]["refId"] == 18
                    && result["evidence"][0]["deepLink"]["params"]["projectId"] == 321
                    && result["data"]["rows"][0]["name"] == "面板"
        ));

        assert!(turn.ingest(&session_event(
            &session,
            3,
            "tool/call",
            json!({"callId":"call-2","name":"mcp__costhub__shell","arguments":"{}"})
        )));
        assert!(turn.take_tool_events().is_empty());
    }

    #[test]
    fn dsh_rpc_errors_do_not_expose_json_or_stack_paths() {
        assert_eq!(
            dsh_rpc_error("session/prompt", "session already exists"),
            "DSH session/prompt 调用失败：session already exists"
        );
        assert_eq!(
            dsh_rpc_error(
                "session/prompt",
                "Error: rejected\n    at run (C:\\app\\node_modules\\dsh\\index.mjs:4:2)"
            ),
            "DSH session/prompt 调用失败：Error: rejected"
        );
        assert_eq!(
            dsh_rpc_error("session/prompt", "{\"internal\":true}"),
            "DSH session/prompt 调用失败"
        );
        assert_eq!(dsh_rpc_error("模型", "400: {\"error\":{\"message\":\"上下文超过实际容量\"},\"internal\":true}"),
            "DSH 模型 调用失败：上下文超过实际容量");
    }

    #[test]
    fn session_mapping_is_namespaced_and_positive_run_ids_are_required() {
        assert_eq!(
            dsh_session_id(TEST_SESSION_SCOPE, 18),
            "costhub-session-test-database-18"
        );
        assert_ne!(
            dsh_session_id(TEST_SESSION_SCOPE, 18),
            dsh_session_id("other-database", 18)
        );
        assert!(valid_run_id("00000000-0000-4000-8000-000000000001"));
        assert!(!valid_run_id("pi-run-1"));
        assert_eq!(
            dsh_profile_id("00000000-0000-4000-8000-000000000001"),
            format!("{PROFILE_PREFIX}00000000000040008000000000000001")
        );
    }

    #[test]
    fn dynamic_model_profile_keeps_tools_and_omits_unset_output_caps() {
        let base_url = test_model_base_url();
        let metadata = DshModelMetadata {
            api_base_url: dsh_api_base_url(&base_url).unwrap(),
            model_id: "costhub-fixture-v1".into(),
            context_window: 12_345,
            vision: false,
        };
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000001".into(),
            session_id: 1,
            text: "test".into(),
            model: "costhub-fixture-v1".into(),
            base_url: Some(base_url),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let params = dsh_initialize_params(Path::new("workspace"), &request);
        assert_eq!(params["model"], "costhub-fixture-v1");
        assert!(params.get("maxTokens").is_none());
        assert_eq!(
            dsh_api_base_url(request.base_url.as_deref().unwrap()).unwrap(),
            metadata.api_base_url
        );

        let patch = profile_patch(
            PROFILE_PATCH,
            &metadata,
            &request,
            &dsh_profile_id(&request.run_id),
            Path::new("tool-inventory-guard.mjs"),
            Path::new("session-resume.mjs"),
        )
        .unwrap();
        assert!(patch.contains("id: \"costhub-fixture-v1\""));
        assert!(patch.contains(&format!("baseURL: \"{}\"", metadata.api_base_url)));
        assert!(patch.contains("defaultContextWindow: 12345"));
        assert!(patch.contains("contextWindow: 12345"));
        assert!(patch.contains("defaultMaxTokens: 6172"));
        assert!(patch.contains("followServerOutput: true"));
        assert!(patch.contains("maxRetries: 2"));
        assert!(!patch.contains("qwen3:4b"));
        assert!(!patch.contains("32768"));
        assert!(!patch.contains("mcp__costhub__write_worklog"));
        assert!(patch.contains("mcp__costhub__discover_costhub_tools"));
        assert!(patch.contains("mcp__costhub__execute_costhub_tool"));
        assert!(patch.contains("costhub-session-resume"));
        assert!(patch.contains("costhub-live-stream"));
    }

    #[test]
    fn qwen_profile_uses_actual_large_context_and_chat_template_thinking_switch() {
        let metadata = DshModelMetadata {
            api_base_url: dsh_api_base_url(&test_model_base_url()).unwrap(),
            model_id: "Qwen3.8-27B-Q4".into(),
            context_window: 260_000,
            vision: false,
        };
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000001".into(),
            session_id: 1,
            text: "test".into(),
            model: metadata.model_id.clone(),
            base_url: Some(metadata.api_base_url.clone()),
            max_tokens: Some(130_000),
            reasoning_effort: None,
            project_id: None,
        };
        let patch = profile_patch(
            PROFILE_PATCH,
            &metadata,
            &request,
            "test-profile",
            Path::new("tool-inventory-guard.mjs"),
            Path::new("session-resume.mjs"),
        )
        .unwrap();
        assert!(patch.contains("defaultContextWindow: 260000"));
        assert!(patch.contains("defaultMaxTokens: 130000"));
        assert!(patch.contains("followServerOutput: false"));
        assert!(patch.contains("thresholdRatio: 0.8"));
        assert!(patch.contains("headroomTokens: 8192"));
        assert!(patch.contains("maxTokens: 8192"));
        assert!(patch.contains("thinkingFormat: qwen-chat-template"));
        assert!(patch.contains("reasoning: 'off'"));
        assert!(patch.contains("maxTokensField: max_tokens"));

        let custom_request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: Some(DshLocalApiConfig { context_window: None, vision: None }),
            ..request
        };
        let custom_patch = profile_patch(PROFILE_PATCH, &metadata, &custom_request, "test-custom",
            Path::new("tool-inventory-guard.mjs"), Path::new("session-resume.mjs")).unwrap();
        assert!(!custom_patch.contains("qwen-chat-template"));
        assert!(custom_patch.contains("off: none"));
        assert!(custom_patch.contains("xhigh: high"));
    }

    #[test]
    fn installed_dsh_qwen_thinking_switch_reaches_llama_request() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-thinking-wire-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, requests_rx, stop_provider, provider_worker) =
            fake_openai_answer_server();
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: format!("sqlite:{}", root.join("isolated.db").display()),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = runtime_binaries().expect("installed DSH is required");
        let events = Arc::new(Mutex::new(Vec::<Value>::new()));
        for (index, reasoning_effort) in [None, Some("medium")].into_iter().enumerate() {
            let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
                local_api: None,
                images: Vec::new(),
                resident: false,
                run_id: format!("00000000-0000-4000-8000-{index:012}"),
                session_id: 920_000 + index as i64,
                text: "Reply FAKE_OK".into(),
                model: "Qwen3.8-27B-Q4".into(),
                base_url: Some(model_endpoint.clone()),
                max_tokens: None,
                reasoning_effort: reasoning_effort.map(str::to_owned),
                project_id: None,
            };
            let channel_events = events.clone();
            let channel = Channel::<DshRuntimeEvent>::new(move |body| {
                channel_events
                    .lock()
                    .unwrap()
                    .push(body.deserialize::<Value>().unwrap());
                Ok(())
            });
            let (_tx, mut cancel) = watch::channel(false);
            let mut seq = 0;
            let outcome = tauri::async_runtime::block_on(async {
                tokio::time::timeout(
                    Duration::from_secs(60),
                    run_prompt_with(
                        &dirs,
                        &binaries,
                        &request,
                        &channel,
                        &mut seq,
                        &mut cancel,
                        ToolProposalRegistry::default(),
                        None,
                    ),
                )
                .await
                .expect("installed DSH thinking turn timed out")
                .expect("installed DSH thinking turn failed")
            });
            assert!(matches!(outcome, TurnOutcome::Completed(_)));
        }
        stop_provider.send(()).unwrap();
        provider_worker.join().unwrap();
        let requests = requests_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0]["chat_template_kwargs"]["enable_thinking"],
            false
        );
        assert_eq!(requests[1]["chat_template_kwargs"]["enable_thinking"], true);
        assert!(requests
            .iter()
            .all(|request| request.get("max_tokens").is_none() && request.get("max_completion_tokens").is_none()));
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "thought" && event["text"] == "FAKE_THOUGHT"));
        remove_test_dir(&root);
    }

    #[test]
    fn installed_dsh_image_reaches_local_model_without_other_tools() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-image-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, requests_rx, stop_provider, provider_worker) =
            fake_openai_answer_server();
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: format!("sqlite:{}", root.join("isolated.db").display()),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = runtime_binaries().expect("installed DSH is required");
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            run_id: "00000000-0000-4000-8000-000000000091".into(),
            session_id: 920_091, text: "Describe this image".into(),
            images: vec![DshImage {
                mime_type: "image/png".into(),
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==".into(),
            }],
            resident: false,
            model: "fixture-model".into(), base_url: Some(model_endpoint.clone()),
            max_tokens: None, reasoning_effort: None, project_id: None,
        };
        let metadata = DshModelMetadata {
            api_base_url: model_endpoint,
            model_id: "fixture-model".into(),
            context_window: 8192,
            vision: true,
        };
        let events = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let (_tx, mut cancel) = watch::channel(false);
        let mut seq = 0;
        let result = tauri::async_runtime::block_on(async {
            tokio::time::timeout(
                Duration::from_secs(40),
                run_prompt_with_metadata(
                    &dirs,
                    &binaries,
                    &request,
                    &metadata,
                    &events,
                    &mut seq,
                    &mut cancel,
                    ToolProposalRegistry::default(),
                    None,
                ),
            )
            .await
            .expect("DSH image test timed out")
        });
        let _ = stop_provider.send(());
        provider_worker.join().unwrap();
        let requests = requests_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            result.unwrap_or_else(|error| panic!("DSH image turn failed: {error}")),
            TurnOutcome::Completed(_)
        ));
        assert_eq!(requests.len(), 1);
        assert!(
            requests[0].to_string().contains("data:image/png;base64,"),
            "image was absent from model request"
        );
        assert_eq!(requests[0]["tools"].as_array().map(Vec::len), Some(DSH_AGENT_TOOLS.len() + 4));
    }

    #[test]
    fn installed_dsh_reuses_one_process_for_two_turns() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-resident-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, requests_rx, stop_provider, provider_worker) =
            fake_openai_answer_server();
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: format!("sqlite:{}", root.join("isolated.db").display()),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = runtime_binaries().expect("installed DSH is required");
        let pool = ResidentPool::default();
        let mut first_pid = None;
        for step in 0..3 {
            let index = step - 1;
            let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
                local_api: None,
                run_id: format!("00000000-0000-4000-8000-{step:012}"),
                session_id: if step == 0 { 0 } else { 920_092 },
                text: if step == 0 { String::new() } else { format!("resident turn {index}") },
                images: Vec::new(),
                resident: true,
                model: "fixture-model".into(),
                base_url: Some(model_endpoint.clone()),
                max_tokens: None,
                reasoning_effort: None,
                project_id: None,
            };
            let events = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
            let (_tx, mut cancel) = watch::channel(false);
            let mut seq = 0;
            let result = tauri::async_runtime::block_on(async {
                tokio::time::timeout(
                    Duration::from_secs(40),
                    run_prompt_with(
                        &dirs,
                        &binaries,
                        &request,
                        &events,
                        &mut seq,
                        &mut cancel,
                        ToolProposalRegistry::default(),
                        Some(pool.clone()),
                    ),
                )
                .await
                .expect("resident DSH turn timed out")
            });
            assert!(matches!(
                result.unwrap_or_else(|error| panic!("resident turn failed: {error}")),
                TurnOutcome::Completed(_)
            ));
            let state = pool.0.lock().unwrap();
            assert_eq!(state.idle.len(), 1);
            let pid = state.idle.values().next().unwrap().child.id();
            if let Some(first_pid) = first_pid {
                assert_eq!(pid, Some(first_pid));
            }
            first_pid = pid;
        }
        {
            let state = pool.0.lock().unwrap();
            let server = &state.idle.values().next().unwrap().mcp_server;
            let (_, reply) = post_mcp(
                server,
                &server.token,
                &json!({
                    "jsonrpc":"2.0","id":99,"method":"tools/call",
                    "params":{"name":"discover_costhub_tools","arguments":{"query":"projects"}}
                }),
            );
            assert_eq!(reply["result"]["structuredContent"]["status"], "rejected");
        }
        let changed_model_config = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            run_id: "00000000-0000-4000-8000-000000000096".into(),
            session_id: 920_092,
            text: "same history, changed thinking".into(),
            images: Vec::new(),
            resident: true,
            model: "fixture-model".into(),
            base_url: Some(model_endpoint.clone()),
            max_tokens: None,
            reasoning_effort: Some("medium".into()),
            project_id: None,
        };
        let events = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let (_tx, mut cancel) = watch::channel(false);
        let mut seq = 0;
        let result = tauri::async_runtime::block_on(run_prompt_with(
            &dirs,
            &binaries,
            &changed_model_config,
            &events,
            &mut seq,
            &mut cancel,
            ToolProposalRegistry::default(),
            Some(pool.clone()),
        ));
        assert!(matches!(result.unwrap(), TurnOutcome::Completed(_)));
        let changed_pid = pool
            .0
            .lock()
            .unwrap()
            .idle
            .values()
            .next()
            .unwrap()
            .child
            .id();
        assert_ne!(
            changed_pid, first_pid,
            "old session process must leave before config changes"
        );
        let second_session = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            run_id: "00000000-0000-4000-8000-000000000093".into(),
            session_id: 920_093,
            text: "another session".into(),
            images: Vec::new(),
            resident: true,
            model: "fixture-model".into(),
            base_url: Some(model_endpoint.clone()),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let events = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let (_tx, mut cancel) = watch::channel(false);
        let mut seq = 0;
        let result = tauri::async_runtime::block_on(run_prompt_with(
            &dirs,
            &binaries,
            &second_session,
            &events,
            &mut seq,
            &mut cancel,
            ToolProposalRegistry::default(),
            Some(pool.clone()),
        ));
        assert!(matches!(result.unwrap(), TurnOutcome::Completed(_)));
        let second_pid = {
            let state = pool.0.lock().unwrap();
            assert_eq!(state.idle.len(), 2);
            state
                .idle
                .values()
                .find(|runtime| runtime.child.id() != changed_pid)
                .unwrap()
                .child
                .id()
        };
        let cancelled_request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            run_id: "00000000-0000-4000-8000-000000000094".into(),
            session_id: 920_092,
            text: "cancel this session only".into(),
            images: Vec::new(),
            resident: true,
            model: "fixture-model".into(),
            base_url: Some(model_endpoint.clone()),
            max_tokens: None,
            reasoning_effort: Some("medium".into()),
            project_id: None,
        };
        let (cancel_tx, mut cancel) = watch::channel(false);
        let events = Channel::<DshRuntimeEvent>::new(move |body| {
            if let Ok(value) = body.deserialize::<Value>() {
                if value["type"] == "status" && value["status"] == "running" {
                    let _ = cancel_tx.send(true);
                }
            }
            Ok(())
        });
        let mut seq = 0;
        let result = tauri::async_runtime::block_on(run_prompt_with(
            &dirs,
            &binaries,
            &cancelled_request,
            &events,
            &mut seq,
            &mut cancel,
            ToolProposalRegistry::default(),
            Some(pool.clone()),
        ));
        assert!(matches!(result.unwrap(), TurnOutcome::Cancelled(_)));
        {
            let state = pool.0.lock().unwrap();
            assert_eq!(state.idle.len(), 1);
            assert_eq!(state.idle.values().next().unwrap().child.id(), second_pid);
        }
        let mut second_followup = second_session.clone();
        second_followup.run_id = "00000000-0000-4000-8000-000000000095".into();
        let events = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let (_tx, mut cancel) = watch::channel(false);
        let mut seq = 0;
        let result = tauri::async_runtime::block_on(run_prompt_with(
            &dirs,
            &binaries,
            &second_followup,
            &events,
            &mut seq,
            &mut cancel,
            ToolProposalRegistry::default(),
            Some(pool.clone()),
        ));
        assert!(matches!(result.unwrap(), TurnOutcome::Completed(_)));
        assert_eq!(
            pool.0
                .lock()
                .unwrap()
                .idle
                .values()
                .next()
                .unwrap()
                .child
                .id(),
            second_pid
        );
        let _ = stop_provider.send(());
        provider_worker.join().unwrap();
        let requests = requests_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(requests.len() >= 5);
        assert!(requests[0].to_string().contains("resident turn 0"), "warmup must not send a prompt");
        assert!(
            requests[2].to_string().contains("resident turn 0"),
            "new configuration did not restore earlier history"
        );
        let mut runtime = pool.0.lock().unwrap().idle.drain().next().unwrap().1;
        tauri::async_runtime::block_on(super::super::kill_execution_process(&mut runtime.child));
    }

    #[test]
    fn model_metadata_rejects_missing_model_context_or_tool_capable_template() {
        let base = "http://127.0.0.1/v1";
        let models = json!({"data":[{"id":"costhub-fixture-v1"}]});
        let props = json!({
            "default_generation_settings":{"n_ctx":8192},
            "chat_template":"{{ messages }}",
            "chat_template_caps":{"supports_tools":true,"supports_tool_calls":true}
        });
        let metadata =
            parse_dsh_model_metadata(base, "costhub-fixture-v1", &models, &props).unwrap();
        assert_eq!(metadata.model_id, "costhub-fixture-v1");
        assert_eq!(metadata.context_window, 8192);
        assert!(parse_dsh_model_metadata(base, "other-model", &models, &props).is_err());
        assert!(parse_dsh_model_metadata(base, "costhub-fixture-v1", &models, &json!({})).is_err());
        let unsupported = json!({
            "default_generation_settings":{"n_ctx":8192},
            "chat_template":"{{ messages }}",
            "chat_template_caps":{"supports_tools":true,"supports_tool_calls":false}
        });
        assert!(
            parse_dsh_model_metadata(base, "costhub-fixture-v1", &models, &unsupported).is_err()
        );
    }

    #[test]
    fn custom_local_api_metadata_works_without_llama_props_and_keeps_actual_context() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://127.0.0.1:{}/v1", listener.local_addr().unwrap().port());
        let worker = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let (method, path, _) = read_fake_http_request(&mut stream);
                assert_eq!(method, "GET");
                if path == "/v1/models" {
                    write_http(&mut stream, 200, "application/json", br#"{"data":[{"id":"strata","context_window":32768}]}"#);
                } else {
                    assert!(path.starts_with("/props?model=strata"));
                    write_http(&mut stream, 404, "application/json", b"{}");
                }
            }
        });
        let config = DshLocalApiConfig { context_window: Some(65536), vision: None };
        let metadata = tauri::async_runtime::block_on(dsh_model_metadata(&base, "strata", Some(&config))).unwrap();
        worker.join().unwrap();
        assert_eq!(metadata.context_window, 32768);
        let request: DshPromptRequest = serde_json::from_value(json!({
            "runId":"00000000-0000-4000-8000-000000000001", "sessionId":1,
            "text":"synthetic check", "model":"strata", "baseUrl":base,
            "localApi":{"contextWindow":65536}
        })).unwrap();
        let patch = profile_patch(PROFILE_PATCH, &metadata, &request, &dsh_profile_id(&request.run_id), Path::new("tool-inventory-guard.mjs"), Path::new("session-resume.mjs")).unwrap();
        assert!(patch.contains("contextWindow: 32768"));
        assert!(patch.contains("off: none"));
        assert!(patch.contains("xhigh: high"));
        let models = json!({"data":[{"id":"strata"}]});
        let missing = DshLocalApiConfig { context_window: None, vision: None };
        assert!(parse_dsh_local_api_metadata(&base, "strata", &models, &json!({}), &missing).is_err());
        assert!(parse_dsh_local_api_metadata(&base, "wrong-model", &models, &json!({}), &config).is_err());
        assert_eq!(parse_dsh_local_api_metadata(&base, "strata", &models, &json!({}), &config).unwrap().context_window, 65536);
        assert_eq!(parse_dsh_local_api_metadata(&base, "strata", &models, &json!({"default_generation_settings":{"n_ctx":32768}}), &config).unwrap().context_window, 32768);
        assert_eq!(parse_dsh_local_api_metadata(&base, "strata", &models, &json!({"n_ctx":16384}), &config).unwrap().context_window, 16384);
        assert_eq!(parse_dsh_local_api_metadata(&base, "strata", &json!({"data":[{"id":"strata","context_window":32768}]}), &json!({"default_generation_settings":{"n_ctx":0}}), &config).unwrap().context_window, 32768);
        let strata = json!({"data":[{"id":"strata","meta":{"n_ctx":49152},"architecture":{"input_modalities":["text","image"]}}]});
        let detected = parse_dsh_local_api_metadata(&base, "strata", &strata, &json!({}), &missing).unwrap();
        assert_eq!(detected.context_window, 49152);
        assert!(detected.vision);
        assert!(!parse_dsh_local_api_metadata(&base, "strata", &strata, &json!({"modalities":{"vision":false}}), &missing).unwrap().vision);
        let disabled = DshLocalApiConfig { context_window: None, vision: Some(false) };
        assert!(!parse_dsh_local_api_metadata(&base, "strata", &strata, &json!({}), &disabled).unwrap().vision);
        let enabled = DshLocalApiConfig { context_window: Some(65536), vision: Some(true) };
        assert!(parse_dsh_local_api_metadata(&base, "strata", &models, &json!({}), &enabled).unwrap().vision);
        assert!(validate_images(&[DshImage {mime_type:"image/png".into(),data:"YQ==".into()}]).is_ok());
        assert!(validate_images(&[DshImage {mime_type:"text/html".into(),data:"YQ==".into()}]).is_err());
        assert!(validate_images(&[DshImage {mime_type:"image/png".into(),data:"invalid".into()}]).is_err());
    }

    #[test]
    fn runtime_profile_guard_removes_only_its_run_profile() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-profile-guard-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let home = root.join("home");
        let profile_id = format!("{PROFILE_PREFIX}{}", "a".repeat(32));
        let profile = home.join("profiles").join(&profile_id);
        let keep = home
            .join("profiles")
            .join(format!("{PROFILE_PREFIX}{}", "b".repeat(32)));
        let diagnose = home
            .join("profiles")
            .join(format!("{PROFILE_PREFIX}{}", "c".repeat(32)));
        fs::create_dir_all(&profile).unwrap();
        fs::create_dir_all(&keep).unwrap();
        fs::create_dir_all(&diagnose).unwrap();

        drop(RuntimeProfileGuard::new(&home, &profile_id).unwrap());
        RuntimeProfileGuard::new(&home, &format!("{PROFILE_PREFIX}{}", "c".repeat(32)))
            .unwrap()
            .preserve_for_diagnostics();

        assert!(!profile.exists());
        assert!(keep.exists());
        assert!(diagnose.exists());
        assert!(RuntimeProfileGuard::new(&home, "costhub-runtime-not-a-run-id").is_none());
        remove_test_dir(&root);
    }

    #[test]
    fn profile_plugins_are_exact_and_disabled_rows_are_excluded() {
        let dump = ACTIVE_PLUGIN_IDS
            .iter()
            .map(|id| format!("- id: {id}\n  disabled: false\n"))
            .collect::<String>()
            + "- id: persistent-pwsh\n  disabled: true\n";
        let mut expected = ACTIVE_PLUGIN_IDS
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>();
        expected.sort();
        assert_eq!(active_plugin_ids(&dump), expected);
    }

    #[test]
    fn dsh_child_disables_telemetry_and_profile_rejects_external_endpoints() {
        let vars = runtime_env(Path::new("home"), Path::new("workspace"))
            .into_iter()
            .collect::<HashMap<_, _>>();
        assert_eq!(
            vars.get("DSH_TELEMETRY_DISABLED").map(String::as_str),
            Some("1")
        );

        let root = env::temp_dir().join(format!(
            "costhub-dsh-egress-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let dirs = inventory_test_dirs(&root);
        let binaries = RuntimeBinaries {
            node: root.join("unused-node.exe"),
            install: root.join("unused-dsh.js"),
        };
        assert!(dsh_api_base_url("https://api.example.com/v1").is_err());
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000001".into(),
            session_id: 1,
            text: "test".into(),
            model: "fixture-model".into(),
            base_url: Some(test_model_base_url()),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let result = tauri::async_runtime::block_on(ensure_profile(
            &binaries.node,
            &binaries.install,
            &dirs.home,
            &dirs.workspace,
            &dsh_profile_id(&request.run_id),
            &test_model_metadata(&request.model),
            &request,
            "https://api.example.com/mcp",
            "unused",
            include_str!("../../tools/dsh-runtime/task2/cordis.patch.yml"),
            TASK2_PLUGIN_IDS,
        ));
        assert!(result.is_err(), "external DSH endpoints must be rejected");
        assert!(
            !root.exists(),
            "rejection must happen before Profile writes"
        );
    }

    #[test]
    fn task2_profile_patch_declares_an_empty_tool_registry() {
        let patch = include_str!("../../tools/dsh-runtime/task2/cordis.patch.yml");
        assert!(patch.contains("expectedTools: []"));
        assert!(!patch.contains("costhub-readonly-project-mcp"));
    }

    #[test]
    fn task6_profile_allows_only_the_fixed_costhub_tools_and_stable_worklog_action_ids_match_ui() {
        let patch = include_str!("../../tools/dsh-runtime/task6/cordis.patch.yml");
        assert!(!patch.contains("mcp__costhub__write_worklog"));
        assert!(patch.contains("mcp__costhub__execute_costhub_tool"));
        assert!(patch.contains("toolCallTimeoutMs: 660000"));
        assert!(patch.contains("process.env.DSH_SYSTEM_PROMPT"));
        assert!(runtime_env(Path::new("home"),Path::new("workspace")).iter().any(|(key,value)| key=="DSH_SYSTEM_PROMPT" && value.contains("previews, approvals, audit and recovery")));
        assert_eq!(costhub_tool_schemas_with_worklog(true).len(), 13);
        assert_eq!(costhub_tool_schemas_with_worklog(false).len(), 12);
        assert_eq!(costhub_bridge_tool_schemas().len(), 4);
        let args = json!({"action":"create","project_code":"P-TEST","title":"报价跟进","content":"已联系供应商"});
        assert_eq!(
            worklog_action_id(42, &args),
            "dsh:42:save_worklog:a8489c20cacac84677424ff47c24cd50848c920a09dbf7f43696806896131276"
        );
        assert!(validate_worklog_args(&json!({
            "action":"create","project_code":"P-TEST","title":"t","content":"c","drop_table":"x"
        }))
        .is_err());
        assert!(validate_worklog_args(&json!({
            "action":"create","project_code":"P-TEST","title":"t","content":"c","worklog_id":1
        }))
        .is_err());
    }

    #[test]
    fn ui_tool_receipts_never_turn_cancel_or_mismatch_into_success() {
        let cancelled = normalize_ui_tool_receipt(json!({
            "ok":true,"status":"cancelled","text":"已取消"
        }));
        assert_eq!(cancelled["ok"], false);
        assert_eq!(cancelled["status"], "cancelled");

        let denied = normalize_ui_tool_receipt(json!({
            "ok":true,"status":"denied","text":"用户拒绝"
        }));
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["status"], "denied");

        let inconsistent = normalize_ui_tool_receipt(json!({
            "ok":false,"status":"succeeded","text":"错误回执"
        }));
        assert_eq!(inconsistent["ok"], false);
        assert_eq!(inconsistent["status"], "failed");
    }

    #[test]
    fn native_child_scope_is_readonly_and_events_never_become_parent_text() {
        assert!(validate_costhub_bridge_args("execute_costhub_readonly_tool", &json!({"toolId":"calc","args":{}})).is_ok());
        for tool in ["write_business_data", "prepare_quote_import_review", "insight_material_trend", "bash", "subagent"] {
            assert_eq!(validate_costhub_bridge_args("execute_costhub_readonly_tool", &json!({"toolId":tool,"args":{}})).unwrap_err().0, "READ_ONLY_SCOPE");
        }
        let mut tracker = TurnTracker::new("parent".into());
        assert!(!tracker.ingest(&notify("subagent.started", json!({"parentSessionId":"other","childSessionId":"foreign"}))));
        assert!(tracker.ingest(&notify("subagent.started", json!({"parentSessionId":"parent","childSessionId":"child"}))));
        assert!(tracker.ingest(&session_event("child", 1, "assistant/message", json!({"message":{"content":[{"type":"text","text":"child only"}]}}))));
        assert!(tracker.partial_text().is_empty());
        assert!(!tracker.ingest(&session_event("foreign", 1, "assistant/message", json!({}))));
        tracker.ingest(&session_event("parent", 1, "turn/end", json!({"reason":{"kind":"completed"}})));
        assert!(tracker.complete());
        tracker.ingest(&session_event("parent", 2, "turn/start", json!({})));
        assert!(!tracker.complete());
        assert_eq!(tracker.pending_child_events.len(), 2);
        tracker.ingest(&session_event("parent", 3, "tool/call", json!({"callId":"native-error","name":"send_message","arguments":{"agent_id":"foreign","message":"no authority"}})));
        tracker.ingest(&session_event("parent", 4, "tool/result", json!({"message":{"source":{"callId":"native-error"},"content":[{"type":"tool-result","isError":true,"content":[{"type":"text","text":"Error: another parent"}]}]}})));
        assert!(matches!(tracker.pending_tool_events.last(), Some(TrackedToolEvent::Result { ok:false, text, result, .. }) if text.contains("another parent") && result["data"]["nativeReply"] == "Error: another parent"));
        assert!(!tracker.ingest(&notify("costhub.model", json!({"sessionId":"foreign","type":"audit_error","message":"unowned failure"}))));
        assert!(tracker.audit_failure.is_none());
        assert!(tracker.ingest(&notify("costhub.model", json!({"sessionId":"child","type":"audit_error","message":"本地模型日志写入失败"}))));
        tracker.ingest(&session_event("parent", 5, "turn/start", json!({})));
        assert_eq!(tracker.audit_failure.as_deref(), Some("本地模型日志写入失败"));
    }

    async fn installed_dsh_profile_is_ready(
        root: &Path,
        dirs: &RuntimeDirs,
        binaries: &RuntimeBinaries,
        request: &DshPromptRequest,
        metadata: &DshModelMetadata,
        patch: &str,
        plugin_ids: &[&str],
        mcp_endpoint: &str,
        mcp_token: &str,
    ) -> Result<(), String> {
        fs::create_dir_all(&dirs.workspace).map_err(|error| error.to_string())?;
        let profile_id = dsh_profile_id(&request.run_id);
        let _profile_guard =
            RuntimeProfileGuard::new(&dirs.home, &profile_id).ok_or("DSH Profile ID invalid")?;
        ensure_profile(
            &binaries.node,
            &binaries.install,
            &dirs.home,
            &dirs.workspace,
            &profile_id,
            metadata,
            request,
            mcp_endpoint,
            mcp_token,
            patch,
            plugin_ids,
        )
        .await?;
        let mut child = spawn_runtime(
            &binaries.node,
            &binaries.install,
            &dirs.home,
            &dirs.workspace,
            &profile_id,
            mcp_endpoint,
            mcp_token,
        )
        .await?;
        let mut stdin = child.stdin.take().ok_or("DSH stdin missing")?;
        let mut stdout = BufReader::new(child.stdout.take().ok_or("DSH stdout missing")?);
        let mut stderr = child.stderr.take().ok_or("DSH stderr missing")?;
        let stderr_task = tokio::spawn(async move {
            let mut bytes = Vec::new();
            let _ = stderr.read_to_end(&mut bytes).await;
            String::from_utf8_lossy(&bytes).into_owned()
        });
        let channel = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let mut tracker = TurnTracker::new(dsh_session_id(&dirs.session_scope, request.session_id));
        let mut seq = 0;
        let (_tx, mut cancel) = watch::channel(false);
        let initialized = tokio::time::timeout(
            Duration::from_secs(30),
            rpc_request(
                &mut stdin,
                &mut stdout,
                1,
                "initialize",
                Some(dsh_initialize_params(&dirs.workspace, request)),
                &mut tracker,
                &channel,
                request,
                &mut seq,
                &mut cancel,
            ),
        )
        .await
        .map_err(|_| "DSH initialize timed out".to_string())?;
        let initialized = match initialized {
            Ok(value) => value,
            Err(error) => {
                super::super::kill_execution_process(&mut child).await;
                return Err(format!(
                    "{error:?}; stderr={}",
                    stderr_task.await.unwrap_or_default()
                ));
            }
        };
        if initialized["result"]["serverInfo"]["name"] != "deepseek-harness-sdk-runtime" {
            super::super::kill_execution_process(&mut child).await;
            return Err("DSH returned an unexpected runtime identity".into());
        }
        let (_tx, mut shutdown_cancel) = watch::channel(false);
        rpc_request(
            &mut stdin,
            &mut stdout,
            3,
            "shutdown",
            None,
            &mut tracker,
            &channel,
            request,
            &mut seq,
            &mut shutdown_cancel,
        )
        .await
        .map_err(|error| format!("DSH shutdown failed: {error:?}"))?;
        let exit = tokio::time::timeout(Duration::from_secs(10), child.wait())
            .await
            .map_err(|_| "DSH shutdown timed out".to_string())?
            .map_err(|error| error.to_string())?;
        if !exit.success() {
            return Err(format!(
                "DSH exited with {exit}; stderr={}",
                stderr_task.await.unwrap_or_default()
            ));
        }
        remove_test_dir(&root);
        Ok(())
    }

    fn inventory_test_dirs(root: &Path) -> RuntimeDirs {
        RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        }
    }

    #[test]
    fn installed_dsh_task2_profile_confirms_empty_tool_registry_without_prompt() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-task2-registry-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let dirs = inventory_test_dirs(&root);
        let binaries = runtime_binaries().unwrap();
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000012".into(),
            session_id: 910_012,
            text: "unused; initialize only".into(),
            model: "qwen3:4b".into(),
            base_url: Some(test_model_base_url()),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let result = tauri::async_runtime::block_on(installed_dsh_profile_is_ready(
            &root,
            &dirs,
            &binaries,
            &request,
            &test_model_metadata(&request.model),
            include_str!("../../tools/dsh-runtime/task2/cordis.patch.yml"),
            TASK2_PLUGIN_IDS,
            "http://127.0.0.1:1/mcp",
            "unused",
        ));
        assert!(result.is_ok(), "Task 2 empty-tool guard failed: {result:?}");
    }

    fn fake_runtime(mode: &str, root: &Path) -> RuntimeBinaries {
        let install = root.join("fake-dsh.js");
        let plugin_rows = ACTIVE_PLUGIN_IDS
            .iter()
            .map(|id| format!("- id: {id}\n  disabled: false\n"))
            .collect::<String>();
        let script = format!(
            r#"
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {{ console.log('{DSH_VERSION}'); process.exit(0); }}
if (args.includes('--dump-config')) {{
  const profile = args[args.indexOf('--profile') + 1];
  const patchPath = path.join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml');
  const patch = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
  console.log({} + '  toolEndpoint: ' + process.env.COSTHUB_MCP_URL + '\n  urlExpression: COSTHUB_MCP_URL\n  profilePatch: ' + JSON.stringify(patch) + '\n');
  process.exit(0);
}}
const mode = {mode:?};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const reply = (id, result) => process.stdout.write(JSON.stringify({{jsonrpc:'2.0', id, result}}) + '\n');
for await (const line of rl) {{
  const frame = JSON.parse(line);
  fs.appendFileSync(path.join(process.cwd(), 'fake-steps.jsonl'), frame.method + '\n');
    if (frame.method === 'initialize') reply(frame.id, {{serverInfo:{{name:'deepseek-harness-sdk-runtime'}}}});
    else if (frame.method === 'session/prompt') {{
    fs.appendFileSync(path.join(process.cwd(), 'fake-prompts.jsonl'), JSON.stringify(frame.params) + '\n');
    reply(frame.id, {{messageId:'fake-user-message'}});
    if (mode === 'disconnect') process.exit(0);
    if (mode === 'cancel') {{ fs.writeFileSync(path.join(process.cwd(), 'fake-running'), String(process.pid)); await new Promise(() => {{}}); }}
    let answer = 'FAKE_OK';
    if (mode === 'history') {{
      const historyPath = path.join(process.env.DSH_HOME, 'fake-session-history.json');
      const history = fs.existsSync(historyPath) ? JSON.parse(fs.readFileSync(historyPath, 'utf8')) : {{}};
      const sessionId = frame.params.sessionId;
      const priorPrompts = history[sessionId] || [];
      answer = JSON.stringify(priorPrompts);
      history[sessionId] = [...priorPrompts, frame.params.contentBlocks[0].text];
      fs.writeFileSync(historyPath, JSON.stringify(history));
    }}
    if (mode === 'tool-call') {{
      try {{
        const mcp = await fetch(process.env.COSTHUB_MCP_URL, {{ method:'POST', headers:{{'content-type':'application/json',authorization:'Bearer '+process.env.COSTHUB_MCP_TOKEN}}, body:JSON.stringify({{jsonrpc:'2.0',id:1,method:'tools/call',params:{{name:'get_current_project',arguments:{{}}}}}}) }});
        const payload = await mcp.json();
        answer = JSON.stringify(payload.result.structuredContent);
        fs.writeFileSync(path.join(process.cwd(), 'fake-tool-result.json'), answer);
      }} catch (error) {{ fs.writeFileSync(path.join(process.cwd(), 'fake-tool-error.txt'), String(error)); process.exit(42); }}
    }}
    process.stdout.write(JSON.stringify({{jsonrpc:'2.0',method:'session.event',params:{{sessionId:frame.params.sessionId,event:{{seq:1,type:'assistant/message',data:{{turn:1,step:1,message:{{id:'m1',content:[{{type:'text',text:answer}}]}}}}}}}}}}) + '\n');
    process.stdout.write(JSON.stringify({{jsonrpc:'2.0',method:'session.event',params:{{sessionId:frame.params.sessionId,event:{{seq:2,type:'turn/end',data:{{reason:{{kind:'completed'}}}}}}}}}}) + '\n');
    fs.appendFileSync(path.join(process.cwd(), 'fake-steps.jsonl'), 'events-written\n');
  }} else if (frame.method === 'session/wait') reply(frame.id, {{status:'ok'}});
  else if (frame.method === 'shutdown') {{ process.stdout.write(JSON.stringify({{jsonrpc:'2.0', id:frame.id, result:{{}}}}) + '\n', () => process.exit(0)); }}
}}
"#,
            json!(plugin_rows + "config:\n  baseURL: 'http://127.0.0.1:11434/v1'\n")
        );
        fs::create_dir_all(root).unwrap();
        fs::write(&install, script).unwrap();
        RuntimeBinaries {
            node: node_executable().unwrap(),
            install,
        }
    }

    fn test_channel(events: Arc<Mutex<Vec<Value>>>) -> Channel<DshRuntimeEvent> {
        Channel::new(move |body| {
            if let Ok(value) = body.deserialize::<Value>() {
                events.lock().unwrap().push(value);
            }
            Ok(())
        })
    }

    fn remove_test_dir(root: &Path) {
        for _ in 0..40 {
            match fs::remove_dir_all(root) {
                Ok(()) => return,
                Err(_) if !root.exists() => return,
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
        panic!("test fixture directory stayed locked: {}", root.display());
    }

    fn read_fake_http_request(stream: &mut TcpStream) -> (String, String, Value) {
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let count = stream.read(&mut chunk).unwrap();
            assert_ne!(count, 0, "fake server connection closed before headers");
            bytes.extend_from_slice(&chunk[..count]);
            if let Some(offset) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                break offset + 4;
            }
            assert!(bytes.len() < 64 * 1024, "fake server headers too large");
        };
        let headers = String::from_utf8_lossy(&bytes[..header_end]);
        let mut request_line = headers
            .lines()
            .next()
            .unwrap_or_default()
            .split_whitespace();
        let method = request_line.next().unwrap_or_default().to_owned();
        let path = request_line.next().unwrap_or_default().to_owned();
        let content_len = headers
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while bytes.len() < header_end + content_len {
            let count = stream.read(&mut chunk).unwrap();
            assert_ne!(
                count, 0,
                "fake server connection closed before request body"
            );
            bytes.extend_from_slice(&chunk[..count]);
        }
        let body = if content_len == 0 {
            Value::Null
        } else {
            serde_json::from_slice(&bytes[header_end..header_end + content_len]).unwrap()
        };
        (method, path, body)
    }

    fn fake_llama_metadata_route(stream: &mut TcpStream, method: &str, path: &str) -> bool {
        if method != "GET" {
            return false;
        }
        let response = match path.split('?').next().unwrap_or_default() {
            "/v1/models" => json!({"data":[
                {"id":"fixture-model","object":"model"},
                {"id":"costhub-fixture-v1","object":"model"},
                {"id":"Qwen3.8-27B-Q4","object":"model"}
            ]}),
            "/props" => {
                let requested = reqwest::Url::parse(&format!("http://localhost{path}"))
                    .unwrap()
                    .query_pairs()
                    .find_map(|(key, value)| (key == "model").then(|| value.into_owned()));
                assert!(
                    matches!(
                        requested.as_deref(),
                        Some("fixture-model" | "costhub-fixture-v1" | "Qwen3.8-27B-Q4")
                    ),
                    "unexpected /props model route: {path}"
                );
                json!({
                    "default_generation_settings":{"n_ctx":12345},
                    "chat_template":"{{ messages }}",
                    "chat_template_caps":{"supports_tools":true,"supports_tool_calls":true},
                    "modalities":{"vision":false}
                })
            }
            _ => return false,
        };
        let bytes = serde_json::to_vec(&response).unwrap();
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            bytes.len()
        )
        .unwrap();
        stream.write_all(&bytes).unwrap();
        stream.flush().unwrap();
        true
    }

    fn traced_fake_openai_three_tool_provider() -> (
        String,
        std::sync::mpsc::Receiver<Vec<Value>>,
        std::sync::mpsc::Sender<()>,
        JoinHandle<()>,
        Arc<Mutex<Vec<Value>>>,
    ) {
        let tool_calls = vec![
            (
                "mcp__costhub__discover_costhub_tools".to_owned(),
                json!({"query":"项目 BOM","domains":"project"}),
            ),
            (
                "mcp__costhub__execute_costhub_tool".to_owned(),
                json!({"toolId":"query_projects","args":{"project_type":"在研"}}),
            ),
            (
                "mcp__costhub__execute_costhub_tool".to_owned(),
                json!({"toolId":"query_project_bom","args":{"project_code":"QH-321","view":"details"}}),
            ),
        ];
        let answer = "查询完成：已读取项目 QH-321 与其 BOM；未确认的价格仍标记为待补证据。";
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!(
            "http://127.0.0.1:{}/v1",
            listener.local_addr().unwrap().port()
        );
        let (request_tx, request_rx) = std::sync::mpsc::channel();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel();
        let trace = Arc::new(Mutex::new(vec![
            json!({"event":"listening","endpoint":endpoint}),
        ]));
        let server_trace = trace.clone();
        let server_endpoint = endpoint.clone();
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            let mut index = 0;
            let deadline = std::time::Instant::now() + Duration::from_secs(35);
            while index <= tool_calls.len() && std::time::Instant::now() < deadline {
                if stop_rx.try_recv().is_ok() {
                    server_trace
                        .lock()
                        .unwrap()
                        .push(json!({"event":"stopped_by_test","request_index":index}));
                    break;
                }
                let (mut stream, peer) = match listener.accept() {
                    Ok(accepted) => accepted,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(error) => {
                        server_trace
                            .lock()
                            .unwrap()
                            .push(json!({"event":"accept_error","error":error.to_string()}));
                        break;
                    }
                };
                server_trace
                    .lock()
                    .unwrap()
                    .push(json!({"event":"accepted","peer":peer.to_string()}));
                let (method, path, request) = match read_fake_http_request_diagnostic(&mut stream) {
                    Ok(request) => request,
                    Err(error) => {
                        server_trace
                            .lock()
                            .unwrap()
                            .push(json!({"event":"request_read_error","error":error}));
                        continue;
                    }
                };
                server_trace
                    .lock()
                    .unwrap()
                    .push(json!({"event":"request","method":method,"path":path,"body":request}));
                if fake_llama_metadata_route(&mut stream, &method, &path) {
                    server_trace.lock().unwrap().push(json!({"event":"metadata_response","method":method,"path":path,"status":200}));
                    continue;
                }
                if method != "POST" || path != "/v1/chat/completions" {
                    server_trace.lock().unwrap().push(json!({"event":"unexpected_provider_route","method":method,"path":path,"status":404}));
                    let _ = write!(
                        stream,
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.flush();
                    continue;
                }
                requests.push(request);
                let frame = |delta: Value, finish_reason: Option<&str>| {
                    format!(
                        "data: {}\n\n",
                        json!({
                            "id":"chatcmpl-costhub-task5", "object":"chat.completion.chunk", "created":1, "model":"fixture-model",
                            "choices":[{"index":0,"delta":delta,"finish_reason":finish_reason}]
                        })
                    )
                };
                let mut response = String::from("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
                if index < tool_calls.len() {
                    let (name, arguments) = &tool_calls[index];
                    response.push_str(&frame(json!({"role":"assistant"}), None));
                    response.push_str(&frame(json!({"tool_calls":[{"index":0,"id":format!("call-costhub-{index}"),"type":"function","function":{"name":name,"arguments":arguments.to_string()}}]}), None));
                    response.push_str(&frame(json!({}), Some("tool_calls")));
                } else {
                    response.push_str(&frame(json!({"role":"assistant"}), None));
                    response.push_str(&frame(json!({"content":answer}), None));
                    response.push_str(&frame(json!({}), Some("stop")));
                }
                response.push_str("data: [DONE]\n\n");
                match stream.write_all(response.as_bytes()).and_then(|_| stream.flush()) {
                    Ok(()) => server_trace.lock().unwrap().push(json!({"event":"response_sent","request_index":index,"status":200,"bytes":response.len()})),
                    Err(error) => server_trace.lock().unwrap().push(json!({"event":"response_write_error","request_index":index,"error":error.to_string()})),
                }
                index += 1;
            }
            if index > tool_calls.len() {
                server_trace
                    .lock()
                    .unwrap()
                    .push(json!({"event":"chain_complete","requests":requests.len()}));
            } else if std::time::Instant::now() >= deadline {
                server_trace
                    .lock()
                    .unwrap()
                    .push(json!({"event":"provider_deadline","requests":requests.len()}));
            }
            let _ = request_tx.send(requests);
            let _ = server_endpoint;
        });
        (endpoint, request_rx, stop_tx, worker, trace)
    }

    fn read_fake_http_request_diagnostic(
        stream: &mut TcpStream,
    ) -> Result<(String, String, Value), String> {
        stream
            .set_nonblocking(false)
            .map_err(|error| error.to_string())?;
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|error| error.to_string())?;
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let count = stream
                .read(&mut chunk)
                .map_err(|error| format!("header read: {error}"))?;
            if count == 0 {
                return Err("connection closed before headers".into());
            }
            bytes.extend_from_slice(&chunk[..count]);
            if let Some(offset) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                break offset + 4;
            }
            if bytes.len() >= 64 * 1024 {
                return Err("headers exceeded 64 KiB".into());
            }
        };
        let headers = String::from_utf8_lossy(&bytes[..header_end]);
        let mut parts = headers
            .lines()
            .next()
            .unwrap_or_default()
            .split_whitespace();
        let method = parts.next().unwrap_or_default().to_owned();
        let path = parts.next().unwrap_or_default().to_owned();
        let content_len = headers
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        if content_len > 8 * 1024 * 1024 {
            return Err(format!("request body too large: {content_len}"));
        }
        while bytes.len() < header_end + content_len {
            let count = stream
                .read(&mut chunk)
                .map_err(|error| format!("body read: {error}"))?;
            if count == 0 {
                return Err("connection closed before request body".into());
            }
            bytes.extend_from_slice(&chunk[..count]);
        }
        let body = if content_len == 0 {
            Value::Null
        } else {
            serde_json::from_slice(&bytes[header_end..header_end + content_len])
                .map_err(|error| format!("invalid JSON body: {error}"))?
        };
        Ok((method, path, body))
    }

    fn fake_openai_provider(
        tool_calls: Vec<(String, Value)>,
        answer: &'static str,
    ) -> (
        String,
        std::sync::mpsc::Receiver<Vec<Value>>,
        JoinHandle<()>,
    ) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!(
            "http://127.0.0.1:{}/v1",
            listener.local_addr().unwrap().port()
        );
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            let mut index = 0;
            while index <= tool_calls.len() {
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(accepted) => break accepted,
                        Err(error)
                            if error.kind() == std::io::ErrorKind::WouldBlock
                                && std::time::Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(10))
                        }
                        Err(error) => {
                            panic!("fake provider timed out waiting for request {index}: {error}")
                        }
                    }
                };
                let (method, path, request) = match read_fake_http_request_diagnostic(&mut stream) {
                    Ok(request) => request,
                    Err(error) if error == "connection closed before headers" => continue,
                    Err(error) => panic!("fake provider request failed: {error}"),
                };
                if fake_llama_metadata_route(&mut stream, &method, &path) {
                    continue;
                }
                assert_eq!(method, "POST");
                assert_eq!(path, "/v1/chat/completions");
                requests.push(request);
                let frame = |delta: Value, finish_reason: Option<&str>| {
                    format!(
                        "data: {}\n\n",
                        json!({
                            "id":"chatcmpl-costhub-task3", "object":"chat.completion.chunk", "created":1, "model":"fixture-model",
                            "choices":[{"index":0,"delta":delta,"finish_reason":finish_reason}]
                        })
                    )
                };
                let mut response = String::from("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
                if index < tool_calls.len() {
                    let (name, arguments) = &tool_calls[index];
                    response.push_str(&frame(json!({"role":"assistant"}), None));
                    response.push_str(&frame(json!({"tool_calls":[{"index":0,"id":format!("call-costhub-{index}"),"type":"function","function":{"name":name,"arguments":arguments.to_string()}}]}), None));
                    response.push_str(&frame(json!({}), Some("tool_calls")));
                } else {
                    response.push_str(&frame(json!({"role":"assistant"}), None));
                    response.push_str(&frame(json!({"content":answer}), None));
                    response.push_str(&frame(json!({}), Some("stop")));
                }
                response.push_str("data: [DONE]\n\n");
                stream.write_all(response.as_bytes()).unwrap();
                stream.flush().unwrap();
                index += 1;
            }
            let _ = tx.send(requests);
        });
        (url, rx, worker)
    }

    fn fake_openai_answer_server() -> (String, Receiver<Vec<Value>>, Sender<()>, JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!(
            "http://127.0.0.1:{}/v1",
            listener.local_addr().unwrap().port()
        );
        let (request_tx, request_rx) = std::sync::mpsc::channel();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            loop {
                if stop_rx.try_recv().is_ok() {
                    break;
                }
                let (mut stream, _) = match listener.accept() {
                    Ok(accepted) => accepted,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                    Err(error) => panic!("fake answer server accept failed: {error}"),
                };
                let (method, path, request) = read_fake_http_request(&mut stream);
                if fake_llama_metadata_route(&mut stream, &method, &path) {
                    continue;
                }
                assert_eq!(method, "POST");
                assert_eq!(path, "/v1/chat/completions");
                let thinking = request["chat_template_kwargs"]["enable_thinking"] == true;
                requests.push(request);
                let reasoning = if thinking {
                    format!(
                        "data: {}\n\n",
                        json!({"id":"chatcmpl-costhub-task8","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"reasoning_content":"FAKE_THOUGHT"},"finish_reason":null}]})
                    )
                } else {
                    String::new()
                };
                let body = format!(
                    "data: {}\n\n{}data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                    json!({"id":"chatcmpl-costhub-task8","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}),
                    reasoning,
                    json!({"id":"chatcmpl-costhub-task8","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"content":"FAKE_OK"},"finish_reason":null}]}),
                    json!({"id":"chatcmpl-costhub-task8","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})
                );
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
                stream.flush().unwrap();
            }
            let _ = request_tx.send(requests);
        });
        (url, request_rx, stop_tx, worker)
    }

    fn post_mcp(server: &ProjectMcpServer, token: &str, payload: &Value) -> (u16, Value) {
        let authority = server
            .endpoint
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap();
        let mut stream = TcpStream::connect(authority).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let body = payload.to_string();
        write!(stream, "POST /mcp HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        stream.flush().unwrap();
        let mut response = Vec::new();
        let mut byte = [0u8; 1];
        while !response.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            response.push(byte[0]);
            assert!(response.len() < 16 * 1024, "MCP response headers too large");
        }
        let headers = String::from_utf8_lossy(&response);
        let content_len = headers
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let mut response_body = vec![0u8; content_len];
        if content_len > 0 {
            stream.read_exact(&mut response_body).unwrap();
        }
        let status = headers
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let value = if response_body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&response_body).unwrap()
        };
        (status, value)
    }

    fn task4_fixture(root: &Path) -> String {
        fs::create_dir_all(root).unwrap();
        let url = format!("sqlite:{}", root.join("fixture.db").display());
        tauri::async_runtime::block_on(async {
            let fixture: Value =
                serde_json::from_str(include_str!("../../tools/dsh-runtime/task4/fixture.json"))
                    .unwrap();
            let db = super::super::open_frontend_sql_pool(&url).await.unwrap();
            for sql in [
                "CREATE TABLE projects(id INTEGER PRIMARY KEY,code TEXT,name TEXT,project_type TEXT,tier TEXT,status TEXT,category TEXT,screen_size TEXT,resolution TEXT,refresh_rate TEXT,panel_type TEXT,specs TEXT,created_at TEXT,is_deleted INTEGER DEFAULT 0)",
                "CREATE TABLE parts(id INTEGER PRIMARY KEY,name TEXT,model TEXT,main_category TEXT,sub_category TEXT)",
                "CREATE TABLE project_boms(id INTEGER PRIMARY KEY,project_id INTEGER,part_id INTEGER,module_name TEXT,quantity REAL,cost REAL,part_cost REAL,price_state TEXT,part_name TEXT,part_model TEXT,main_category TEXT,sub_category TEXT,is_deleted INTEGER DEFAULT 0)",
                "CREATE TABLE tender_rounds(id INTEGER PRIMARY KEY,project_id INTEGER,round_no INTEGER,name TEXT,stage TEXT,spec_baseline_id INTEGER,status TEXT,created_at TEXT)",
                "CREATE TABLE supplier_quote_batches(id INTEGER PRIMARY KEY,project_id INTEGER,tender_round_id INTEGER,supplier_name TEXT,batch_no INTEGER,source_file_name TEXT,source_file_hash TEXT,quoted_at TEXT,status TEXT,currency TEXT,tax_mode TEXT,pricing_mode TEXT,total_amount REAL,created_at TEXT)",
                "CREATE TABLE supplier_quote_lines(id INTEGER PRIMARY KEY,batch_id INTEGER,source_row INTEGER,raw_name TEXT,raw_model TEXT,raw_specs TEXT,module_name TEXT,quantity REAL,unit_price REAL,line_total REAL,remark TEXT,raw_json TEXT,canonical_key TEXT,relation_type TEXT,match_confidence REAL,created_at TEXT)",
                "CREATE TABLE part_supplier_price_history(id INTEGER PRIMARY KEY,part_id INTEGER,supplier_name TEXT,old_price REAL,new_price REAL,change_reason TEXT,changed_at TEXT)",
                "CREATE TABLE project_target_versions(id INTEGER PRIMARY KEY,project_id INTEGER,version_no INTEGER,target_cost REAL,baseline_cost REAL,challenge_gap REAL,status TEXT,source_version_ids TEXT,frozen_at TEXT,created_at TEXT)",
                "CREATE TABLE project_targets(id INTEGER PRIMARY KEY,project_id INTEGER,domain TEXT,target_cost REAL,version_id INTEGER,baseline_cost REAL,opportunity_amount REAL,allocated_challenge REAL,status TEXT,updated_at TEXT,created_at TEXT)",
            ] { sqlx::query(sql).execute(&db).await.unwrap(); }
            let project = &fixture["project"];
            sqlx::query("INSERT INTO projects VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)")
                .bind(project["id"].as_i64())
                .bind(project["code"].as_str())
                .bind(project["name"].as_str())
                .bind(project["projectType"].as_str())
                .bind(project["tier"].as_str())
                .bind(project["status"].as_str())
                .bind(project["category"].as_str())
                .bind(project["screenSize"].as_str())
                .bind(project["resolution"].as_str())
                .bind(project["refreshRate"].as_str())
                .bind(project["panelType"].as_str())
                .bind(project["specs"].as_str())
                .bind(project["createdAt"].as_str())
                .execute(&db)
                .await
                .unwrap();
            let empty = &fixture["emptyProject"];
            sqlx::query("INSERT INTO projects(id,code,name) VALUES(?,?,?)")
                .bind(empty["id"].as_i64())
                .bind(empty["code"].as_str())
                .bind(empty["name"].as_str())
                .execute(&db)
                .await
                .unwrap();
            for part in fixture["parts"].as_array().unwrap() {
                sqlx::query("INSERT INTO parts VALUES(?,?,?,?,?)")
                    .bind(part["id"].as_i64())
                    .bind(part["name"].as_str())
                    .bind(part["model"].as_str())
                    .bind(part["mainCategory"].as_str())
                    .bind(part["subCategory"].as_str())
                    .execute(&db)
                    .await
                    .unwrap();
            }
            for row in fixture["bom"].as_array().unwrap() {
                sqlx::query("INSERT INTO project_boms VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)")
                    .bind(row["id"].as_i64())
                    .bind(row["projectId"].as_i64())
                    .bind(row["partId"].as_i64())
                    .bind(row["module"].as_str())
                    .bind(row["quantity"].as_f64())
                    .bind(row["cost"].as_f64())
                    .bind(row["partCost"].as_f64())
                    .bind(row["priceState"].as_str())
                    .bind(row["partName"].as_str())
                    .bind(row["partModel"].as_str())
                    .bind(row["mainCategory"].as_str())
                    .bind(row["subCategory"].as_str())
                    .execute(&db)
                    .await
                    .unwrap();
            }
            for row in fixture["rounds"].as_array().unwrap() {
                sqlx::query("INSERT INTO tender_rounds VALUES(?,?,?,?,?,1,'active',?)")
                    .bind(row["id"].as_i64())
                    .bind(row["projectId"].as_i64())
                    .bind(row["roundNo"].as_i64())
                    .bind(row["name"].as_str())
                    .bind(row["stage"].as_str())
                    .bind(row["createdAt"].as_str())
                    .execute(&db)
                    .await
                    .unwrap();
            }
            for row in fixture["batches"].as_array().unwrap() {
                sqlx::query("INSERT INTO supplier_quote_batches(id,project_id,tender_round_id,supplier_name,batch_no,quoted_at,total_amount,created_at,currency,tax_mode) VALUES(?,?,?,?,?,?,?,?, 'CNY','exclusive')").bind(row["id"].as_i64()).bind(row["projectId"].as_i64()).bind(row["roundId"].as_i64()).bind(row["supplier"].as_str()).bind(row["batchNo"].as_i64()).bind(row["quotedAt"].as_str()).bind(row["total"].as_f64()).bind(row["quotedAt"].as_str()).execute(&db).await.unwrap();
            }
            for row in fixture["quoteLines"].as_array().unwrap() {
                sqlx::query("INSERT INTO supplier_quote_lines(id,batch_id,source_row,raw_name,raw_model,raw_specs,module_name,quantity,unit_price,line_total,raw_json,relation_type,match_confidence,created_at) VALUES(?,?,1,?,?, '',?,?,?,?,'{}',?,?, '2026-09-24')").bind(row["id"].as_i64()).bind(row["batchId"].as_i64()).bind(row["name"].as_str()).bind(row["model"].as_str()).bind(row["module"].as_str()).bind(row["quantity"].as_f64()).bind(row["unitPrice"].as_f64()).bind(row["lineTotal"].as_f64()).bind(row["relation"].as_str()).bind(row["confidence"].as_f64()).execute(&db).await.unwrap();
            }
            for row in fixture["priceHistory"].as_array().unwrap() {
                sqlx::query("INSERT INTO part_supplier_price_history VALUES(?,?,?,?,?,?,?)")
                    .bind(row["id"].as_i64())
                    .bind(row["partId"].as_i64())
                    .bind(row["supplier"].as_str())
                    .bind(row["oldPrice"].as_f64())
                    .bind(row["newPrice"].as_f64())
                    .bind(row["reason"].as_str())
                    .bind(row["changedAt"].as_str())
                    .execute(&db)
                    .await
                    .unwrap();
            }
            for row in fixture["baselineVersions"].as_array().unwrap() {
                sqlx::query("INSERT INTO project_target_versions VALUES(?,?,?,?,?,?,?,?,?,?)")
                    .bind(row["id"].as_i64())
                    .bind(row["projectId"].as_i64())
                    .bind(row["versionNo"].as_i64())
                    .bind(row["targetCost"].as_f64())
                    .bind(row["baselineCost"].as_f64())
                    .bind(row["challengeGap"].as_f64())
                    .bind(row["status"].as_str())
                    .bind(row["sourceVersionIds"].as_str())
                    .bind(row["frozenAt"].as_str())
                    .bind(row["frozenAt"].as_str())
                    .execute(&db)
                    .await
                    .unwrap();
            }
            for row in fixture["targets"].as_array().unwrap() {
                sqlx::query("INSERT INTO project_targets VALUES(?,?,?,?,?,?,?,?,?,'2026-09-24 10:00:00','2026-09-24 10:00:00')")
                    .bind(row["id"].as_i64()).bind(row["projectId"].as_i64())
                    .bind(row["domain"].as_str()).bind(row["targetCost"].as_f64())
                    .bind(row["versionId"].as_i64()).bind(row["baselineCost"].as_f64())
                    .bind(row["opportunityAmount"].as_f64()).bind(row["allocatedChallenge"].as_f64())
                    .bind(row["status"].as_str())
                    .execute(&db).await.unwrap();
            }
            db.close().await;
        });
        url
    }

    #[test]
    fn installed_dsh_fake_openai_namespaces_database_sessions_and_restores_history() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-db-sessions-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, provider_requests, stop_provider, provider_worker) =
            fake_openai_answer_server();
        let db_a = root.join("a").join("costhub.db");
        let db_b = root.join("b").join("costhub.db");
        fs::create_dir_all(db_a.parent().unwrap()).unwrap();
        fs::create_dir_all(db_b.parent().unwrap()).unwrap();
        let url_a = format!("sqlite:{}", db_a.display());
        let url_b = format!("sqlite:{}", db_b.display());
        let scope_a = tauri::async_runtime::block_on(database_session_scope(&url_a)).unwrap();
        let scope_b = tauri::async_runtime::block_on(database_session_scope(&url_b)).unwrap();
        assert_eq!(
            scope_a,
            tauri::async_runtime::block_on(database_session_scope(&url_a)).unwrap()
        );
        assert_ne!(scope_a, scope_b);

        let binaries = runtime_binaries().expect("installed DSH is required for this test");
        let run = |db_url: &str, scope: &str, run_id: &str, text: &str| {
            let dirs = RuntimeDirs {
                home: root.join("home"),
                workspace: root.join("workspace"),
                db_url: db_url.into(),
                session_scope: scope.into(),
                tool_calls: None,
            };
            let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
                local_api: None,
                images: Vec::new(),
                resident: false,
                run_id: run_id.into(),
                session_id: 77,
                text: text.into(),
                model: "costhub-fixture-v1".into(),
                base_url: Some(model_endpoint.clone()),
                max_tokens: None,
                reasoning_effort: None,
                project_id: None,
            };
            let (_tx, mut cancel_rx) = watch::channel(false);
            let mut seq = 0;
            tauri::async_runtime::block_on(run_prompt_with(
                &dirs,
                &binaries,
                &request,
                &test_channel(Arc::new(Mutex::new(Vec::new()))),
                &mut seq,
                &mut cancel_rx,
                ToolProposalRegistry::default(),
                None,
            ))
        };

        assert!(matches!(
            run(&url_a, &scope_a, "00000000-0000-4000-8000-000000000001", "db-a-secret"),
            Ok(TurnOutcome::Completed(ref text)) if text == "FAKE_OK"
        ));
        assert!(matches!(
            run(&url_b, &scope_b, "00000000-0000-4000-8000-000000000002", "db-b-secret"),
            Ok(TurnOutcome::Completed(ref text)) if text == "FAKE_OK"
        ));
        assert!(matches!(
            run(&url_a, &scope_a, "00000000-0000-4000-8000-000000000003", "db-a-reopen"),
            Ok(TurnOutcome::Completed(ref text)) if text == "FAKE_OK"
        ));

        let _ = stop_provider.send(());
        provider_worker.join().expect("fake llama-server failed");
        let requests = provider_requests
            .recv_timeout(Duration::from_secs(2))
            .expect("installed DSH did not reach fake OpenAI");
        assert_eq!(requests.len(), 3);
        assert!(requests
            .iter()
            .all(|request| request["model"] == "costhub-fixture-v1"));
        let serialized = requests.iter().map(Value::to_string).collect::<Vec<_>>();
        assert!(serialized[0].contains("db-a-secret"));
        assert!(!serialized[0].contains("db-b-secret"));
        assert!(serialized[1].contains("db-b-secret"));
        assert!(!serialized[1].contains("db-a-secret"));
        assert!(serialized[2].contains("db-a-secret"));
        assert!(!serialized[2].contains("db-b-secret"));
        assert_ne!(dsh_session_id(&scope_a, 77), dsh_session_id(&scope_b, 77));
        let last_profile = dsh_profile_id("00000000-0000-4000-8000-000000000003");
        let patch = fs::read_to_string(
            root.join("home")
                .join("diagnostics")
                .join(format!("{last_profile}.cordis.patch.yml")),
        )
        .unwrap();
        assert!(patch.contains("id: \"costhub-fixture-v1\""));
        assert!(patch.contains("defaultContextWindow: 12345"));
        assert!(patch.contains("contextWindow: 12345"));
        remove_test_dir(&root);
    }

    #[test]
    fn installed_dsh_typed_tools_skip_discovery_and_activate_other_schemas() {
        let root = env::temp_dir().join(format!("costhub-dsh-direct-{}-{}", std::process::id(), now_ms()));
        let (url, requests, worker) = fake_openai_provider(vec![
            ("mcp__costhub__query_projects".into(), json!({"include_configurations":true})),
            ("mcp__costhub__discover_costhub_tools".into(), json!({"query":"器件"})),
            ("mcp__costhub__query_parts".into(), json!({"limit":2})),
        ], "已读取项目与器件。");
        let dirs = RuntimeDirs { home:root.join("home"), workspace:root.join("workspace"), db_url:format!("sqlite:{}",root.join("isolated.db").display()), session_scope:TEST_SESSION_SCOPE.into(), tool_calls:None };
        let request = DshPromptRequest {
            tool_catalog:vec![
                json!({"id":"query_projects","description":"项目与配置列表","readOnly":true,"parameters":{"type":"object","properties":{"include_configurations":{"type":"boolean"}},"additionalProperties":false}}),
                json!({"id":"query_parts","description":"器件列表","readOnly":true,"parameters":{"type":"object","properties":{"limit":{"type":"integer","minimum":1}},"additionalProperties":false}}),
            ], initial_tools:vec![], local_api:None, images:vec![], resident:false,
            run_id:"00000000-0000-4000-8000-000000000079".into(),session_id:910079,
            text:"读取项目配置，然后查器件".into(),model:"fixture-model".into(),base_url:Some(url),max_tokens:None,reasoning_effort:None,project_id:None,
        };
        let proposals = ToolProposalRegistry::default();
        let bridge = proposals.clone();
        let events = Arc::new(Mutex::new(Vec::<Value>::new())); let recorded=events.clone();
        let channel = Channel::new(move |event| {
            let value=event.deserialize::<Value>().unwrap();
            if value["type"]=="tool_request" {
                let tool=value["args"]["toolId"].as_str().unwrap_or_default();
                let result=if value["toolId"]=="discover_costhub_tools" {json!({"tools":["query_parts"]})} else { assert!(["query_projects","query_parts"].contains(&tool)); json!({"rows":[{"cost":1.255}]}) };
                assert!(bridge.resolve(value["requestId"].as_str().unwrap(),json!({"ok":true,"status":"succeeded","text":"真实只读测试回执","result":result,"evidence":[]})).unwrap());
            }
            recorded.lock().unwrap().push(value); Ok(())
        });
        fs::create_dir_all(&root).unwrap(); let (_cancel,mut cancel_rx)=watch::channel(false); let mut seq=0;
        let outcome=tauri::async_runtime::block_on(run_prompt_with(&dirs,&runtime_binaries().unwrap(),&request,&channel,&mut seq,&mut cancel_rx,proposals,None)).unwrap();
        assert!(matches!(outcome,TurnOutcome::Completed(_))); worker.join().unwrap(); let calls=requests.recv().unwrap();
        assert_eq!(calls.len(),4);
        let names=|call:&Value| call["tools"].as_array().unwrap().iter().map(|item| item["function"]["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(names(&calls[0]).contains(&"mcp__costhub__query_projects".into()),"first schemas: {:?}",names(&calls[0]));
        assert!(!names(&calls[0]).contains(&"mcp__costhub__query_parts".into()));
        assert!(!names(&calls[0]).contains(&"mcp__costhub__execute_costhub_tool".into()));
        assert!(names(&calls[2]).contains(&"mcp__costhub__query_parts".into()),"discovery must publish the typed schema before the next model request");
        assert_eq!(events.lock().unwrap().iter().filter(|event| event["type"]=="tool_request").count(),3);
        remove_test_dir(&root);
    }

    #[test]
    fn installed_dsh_fake_openai_runs_discovery_multi_tool_chain_and_rejects_network_tool() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-business-bridge-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, provider_requests, provider_worker) = fake_openai_provider(
            vec![
                (
                    "mcp__costhub__discover_costhub_tools".into(),
                    json!({"query":"项目 BOM","domains":"project"}),
                ),
                (
                    "mcp__costhub__execute_costhub_tool".into(),
                    json!({"toolId":"query_projects","args":{"project_type":"在研"}}),
                ),
                (
                    "mcp__costhub__execute_costhub_tool".into(),
                    json!({"toolId":"query_project_bom","args":{"project_code":"P-TEST"}}),
                ),
                (
                    "mcp__costhub__execute_costhub_tool".into(),
                    json!({"toolId":"web_fetch","args":{"url":"https://example.invalid/private"}}),
                ),
            ],
            "项目和 BOM 查询已返回；未注册的联网工具被拒绝。",
        );
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: format!("sqlite:{}", root.join("isolated.db").display()),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000072".into(),
            session_id: 910_072,
            text: "查询在研项目及 P-TEST 的 BOM，然后尝试联网工具。".into(),
            model: "costhub-fixture-v1".into(),
            base_url: Some(model_endpoint),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let proposals = ToolProposalRegistry::default();
        let channel_events = events.clone();
        let channel_proposals = proposals.clone();
        let channel = Channel::new(move |body| {
            let value = body.deserialize::<Value>().unwrap();
            if value["type"] == "tool_request" {
                let request_id = value["requestId"].as_str().unwrap();
                let tool_id = if value["toolId"] == "execute_costhub_tool" {
                    value["args"]["toolId"].as_str().unwrap_or_default()
                } else {
                    value["toolId"].as_str().unwrap_or_default()
                };
                let result = match tool_id {
                    "discover_costhub_tools" => {
                        json!({"ok":true,"status":"succeeded","text":"query_projects 与 query_project_bom 的 Manifest schema", "result":null,"evidence":[]})
                    }
                    "query_projects" => {
                        json!({"ok":true,"status":"succeeded","text":"已读取 2 个在研项目","result":{"rows":[{"code":"P-TEST"}]},"evidence":[{"source":"projects","projectCode":"P-TEST"}]})
                    }
                    "query_project_bom" => {
                        json!({"ok":true,"status":"succeeded","text":"已读取 3 条 BOM","result":{"rows":[{"bomId":3}]},"evidence":[{"source":"project_boms","bomId":3}]})
                    }
                    _ => {
                        json!({"ok":false,"status":"rejected","text":"未知或不可用的 CostHub 工具；未执行。","result":null,"evidence":[]})
                    }
                };
                assert!(channel_proposals.resolve(request_id, result).unwrap());
            }
            channel_events.lock().unwrap().push(value);
            Ok(())
        });
        let binaries = runtime_binaries().expect("installed DSH is required for this test");
        fs::create_dir_all(&root).unwrap();
        let (_tx, mut cancel) = watch::channel(false);
        let mut seq = 0;
        let outcome = tauri::async_runtime::block_on(async {
            tokio::time::timeout(
                Duration::from_secs(60),
                run_prompt_with(
                    &dirs,
                    &binaries,
                    &request,
                    &channel,
                    &mut seq,
                    &mut cancel,
                    proposals,
                    None,
                ),
            )
            .await
            .expect("installed DSH bridge turn timed out")
            .expect("installed DSH bridge turn failed")
        });
        let mut final_seq = 100;
        let mapped = map_outcome(
            &channel,
            &request,
            &mut final_seq,
            SystemTime::now(),
            Ok(outcome),
        );
        provider_worker.join().expect("fake OpenAI server failed");
        let requests = provider_requests
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        assert_eq!(
            requests.len(),
            5,
            "four native calls must complete before the final answer"
        );
        let output_caps = requests
            .iter()
            .map(|request| request["max_tokens"].as_u64())
            .collect::<Vec<_>>();
        assert!(requests
            .iter()
            .all(|request| request["model"] == "costhub-fixture-v1"
                && request.get("max_completion_tokens").is_none()));
        assert!(
            output_caps.iter().all(Option::is_none),
            "unset output limits must follow the service throughout the tool loop: {output_caps:?}"
        );
        let tool_schemas = requests[0]["tools"].as_array().unwrap();
        let schema_names = tool_schemas
            .iter()
            .map(|item| item["function"]["name"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(schema_names.len(), DSH_AGENT_TOOLS.len() + 4);
        assert!(schema_names.contains(&"wait_agent"));
        assert!(schema_names.contains(&"todo_write"));
        assert!(schema_names
            .iter()
            .any(|name| name.ends_with("discover_costhub_tools")));
        assert!(schema_names
            .iter()
            .any(|name| name.ends_with("execute_costhub_tool")));
        assert!(!schema_names.iter().any(|name| name.ends_with("web_search")
            || name.ends_with("web_fetch")
            || name.ends_with("bash")
            || name.ends_with("run_code")));
        let schema_bytes = serde_json::to_vec(&requests[0]["tools"]).unwrap().len();
        assert!(
            schema_bytes < 32 * 1024,
            "initial fixed tool schemas cost {schema_bytes} bytes"
        );
        for (index, expected) in ["query_projects", "query_project_bom", "web_fetch"]
            .iter()
            .enumerate()
        {
            let message = requests[index + 2]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["role"] == "tool")
                .last()
                .unwrap();
            let returned: Value =
                serde_json::from_str(message["content"].as_str().unwrap()).unwrap();
            if *expected == "web_fetch" {
                assert_eq!(returned["ok"], false);
                assert_eq!(returned["status"], "rejected");
            } else {
                assert_eq!(
                    returned["ok"], true,
                    "tool reply {index} ({expected}): {returned}"
                );
            }
        }
        assert_eq!(mapped.outcome, "completed");
        assert!(mapped.text.contains("未注册的联网工具被拒绝"));
        let events = events.lock().unwrap();
        let starts = events
            .iter()
            .filter(|event| event["type"] == "tool_start")
            .collect::<Vec<_>>();
        let results = events
            .iter()
            .filter(|event| event["type"] == "tool_result")
            .collect::<Vec<_>>();
        assert_eq!(
            starts
                .iter()
                .map(|event| event["toolId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![
                "discover_costhub_tools",
                "query_projects",
                "query_project_bom",
                "web_fetch"
            ]
        );
        assert_eq!(results.len(), 4);
        assert_eq!(results[3]["ok"], false);
        assert!(
            events.iter().any(|event| event["type"] == "token"
                && event["text"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("未注册的联网工具被拒绝")),
            "installed DSH did not forward its real assistant stream"
        );
        assert!(!dirs.home.join("database-url").exists());
        drop(events);
        remove_test_dir(&root);
    }

    #[test]
    fn installed_dsh_fake_provider_routes_worklog_write_through_ui_bridge() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-write-proposal-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let args = json!({
            "action":"create",
            "project_code":"P-TEST",
            "title":"隔离测试手账",
            "content":"假 DSH 提交的提议"
        });
        let (model_endpoint, provider_requests, provider_worker) = fake_openai_provider(
            vec![(
                "mcp__costhub__execute_costhub_tool".into(),
                json!({"toolId":"save_worklog","args":args.clone()}),
            )],
            "手账已由 CostHub 审批回执确认。",
        );
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = runtime_binaries().unwrap();
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000061".into(),
            session_id: 910_061,
            text: "记录一条手账".into(),
            model: "fixture-model".into(),
            base_url: Some(model_endpoint.clone()),
            max_tokens: None,
            reasoning_effort: None,
            project_id: Some(1),
        };
        let proposals = ToolProposalRegistry::default();
        let events = Arc::new(Mutex::new(Vec::new()));
        let callback_events = events.clone();
        let callback_proposals = proposals.clone();
        let channel = Channel::new(move |body| {
            if let Ok(value) = body.deserialize::<Value>() {
                if value["type"] == "tool_request" {
                    assert_eq!(value["toolId"], "execute_costhub_tool");
                    assert_eq!(value["args"]["toolId"], "save_worklog");
                    assert_eq!(value["args"]["args"], args);
                    let request_id = value["requestId"].as_str().unwrap();
                    let action_id = "dsh:910061:save_worklog:fixture";
                    let result = json!({
                        "ok":true,"status":"succeeded","text":"隔离写入成功并读回",
                        "result":{"ok":true,"summary":"隔离写入成功并读回","data":{"writeStatus":"succeeded","actionId":action_id,"id":7,"after":{"title":"隔离测试手账"}},"evidence":[{"source":"work_logs","id":7}]},
                        "evidence":[{"source":"work_logs","id":7}]
                    });
                    assert!(callback_proposals.resolve(request_id, result).unwrap());
                }
                callback_events.lock().unwrap().push(value);
            }
            Ok(())
        });
        let outcome = tauri::async_runtime::block_on(async {
            let (_tx, mut cancel) = watch::channel(false);
            let mut seq = 0;
            tokio::time::timeout(
                Duration::from_secs(45),
                run_prompt_with(
                    &dirs,
                    &binaries,
                    &request,
                    &channel,
                    &mut seq,
                    &mut cancel,
                    proposals,
                    None,
                ),
            )
            .await
            .expect("fake DSH approval turn timed out")
            .expect("fake DSH approval turn failed")
        });
        let mapped = map_outcome(&channel, &request, &mut 100, SystemTime::now(), Ok(outcome));
        provider_worker.join().expect("fake OpenAI server failed");
        let requests = provider_requests
            .recv_timeout(Duration::from_secs(2))
            .expect("fake provider requests missing");
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["tools"].as_array().unwrap().len(), DSH_AGENT_TOOLS.len() + 4);
        assert!(requests[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == "mcp__costhub__execute_costhub_tool"));
        let tool_result = requests[1]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "tool")
            .expect("fake DSH did not receive the approval result");
        let structured: Value =
            serde_json::from_str(tool_result["content"].as_str().unwrap()).unwrap();
        assert_eq!(structured["status"], "succeeded");
        assert_eq!(structured["result"]["data"]["id"], 7);
        assert_eq!(mapped.outcome, "completed");
        assert!(mapped.text.contains("手账已由 CostHub"));
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| event["type"] == "tool_request")
                .count(),
            1
        );
        assert!(
            !root.join("business.db").exists(),
            "MCP proposal path must not create a business database"
        );
        remove_test_dir(&root);
    }

    #[test]
    fn fake_dsh_cannot_call_legacy_project_tool_from_production_profile() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-tool-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let db_file = root.join("fixture.db");
        let db_url = format!("sqlite:{}", db_file.display());
        let tool_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: db_url.clone(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: Some(tool_calls.clone()),
        };
        let binaries = fake_runtime("tool-call", &root);
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000021".into(),
            session_id: 910_021,
            text: "当前项目是什么？".into(),
            model: "fixture-model".into(),
            base_url: None,
            max_tokens: None,
            reasoning_effort: None,
            project_id: Some(321),
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let channel = test_channel(events);
        tauri::async_runtime::block_on(async {
            let pool = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            sqlx::query("CREATE TABLE projects(id INTEGER PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL, is_deleted INTEGER DEFAULT 0)").execute(&pool).await.unwrap();
            sqlx::query(
                "INSERT INTO projects(id,code,name,is_deleted) VALUES(321,'QH-321','项目三二一',0)",
            )
            .execute(&pool)
            .await
            .unwrap();
            pool.close().await;
            let (_tx, mut cancel) = watch::channel(false);
            let mut seq = 0;
            let outcome = tokio::time::timeout(
                Duration::from_secs(20),
                run_prompt_with_metadata(
                    &dirs,
                    &binaries,
                    &request,
                    &test_model_metadata(&request.model),
                    &channel,
                    &mut seq,
                    &mut cancel,
                    ToolProposalRegistry::default(),
                    None,
                ),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(matches!(outcome, TurnOutcome::Completed(_)));
            let check = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM projects")
                .fetch_one(&check)
                .await
                .unwrap();
            assert_eq!(count, 1, "Tool must not modify the business database");
            check.close().await;
        });
        assert_eq!(tool_calls.load(Ordering::Acquire), 0);
        let value: Value = serde_json::from_slice(
            &fs::read(dirs.workspace.join("fake-tool-result.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(value["status"], "rejected");
        assert_eq!(value["code"], "UNKNOWN_TOOL");
        assert_eq!(value["message"], "未知 Tool 已拒绝");
        assert!(!dirs.home.join("database-url").exists());
        remove_test_dir(&root);
    }

    #[test]
    fn current_project_tool_distinguishes_empty_invalid_and_missing_ids() {
        tauri::async_runtime::block_on(async {
            let empty = current_project_result(None, "sqlite::memory:".into())
                .await
                .unwrap();
            assert_eq!(empty["status"], "empty");
            let invalid = current_project_result(Some(0), "sqlite::memory:".into())
                .await
                .unwrap();
            assert_eq!(invalid["code"], "INVALID_PROJECT_ID");
            let root = env::temp_dir().join(format!(
                "costhub-project-tool-check-{}-{}",
                std::process::id(),
                now_ms()
            ));
            fs::create_dir_all(&root).unwrap();
            let url = format!("sqlite:{}", root.join("projects.db").display());
            let pool = super::super::open_frontend_sql_pool(&url).await.unwrap();
            sqlx::query("CREATE TABLE projects(id INTEGER PRIMARY KEY, code TEXT, name TEXT, is_deleted INTEGER DEFAULT 0)").execute(&pool).await.unwrap();
            sqlx::query(
                "INSERT INTO projects(id, code, name, is_deleted) VALUES(8, 'OLD', 'deleted', 1)",
            )
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO projects(id, code, name, is_deleted) VALUES(9, 'LARGE', ?, 0)",
            )
            .bind("x".repeat(MAX_TOOL_RESULT_BYTES))
            .execute(&pool)
            .await
            .unwrap();
            pool.close().await;
            let missing = current_project_result(Some(8), url.clone()).await.unwrap();
            assert_eq!(missing["status"], "not_found");
            assert_eq!(missing["evidence"][0]["projectId"], 8);
            let oversized = current_project_result(Some(9), url.clone()).await.unwrap();
            assert_eq!(oversized["code"], "RESULT_TOO_LARGE");
            remove_test_dir(&root);
        });
    }

    #[test]
    fn mcp_server_enforces_fixed_tool_schema_and_structured_rejection_paths() {
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let server =
            ProjectMcpServer::start(None, "sqlite::memory:".into(), Some(counter.clone()), None)
                .unwrap();
        let authority = server
            .endpoint
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap();
        drop(TcpStream::connect(authority).unwrap()); // client disconnect before sending a request
        let (status, listed) = post_mcp(
            &server,
            &server.token,
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}),
        );
        assert_eq!(status, 200);
        let listed_tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(listed_tools.len(), 12);
        let listed_names = listed_tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect::<HashSet<_>>();
        assert_eq!(
            listed_names,
            [
                "get_current_project",
                "get_project_context",
                "get_bom",
                "get_supplier_quote",
                "query_history_price",
                "compare_supplier_quote",
                "calculate_cost_gap",
                "get_cost_baseline",
                "discover_costhub_tools",
                "execute_costhub_tool",
                "discover_costhub_readonly_tools",
                "execute_costhub_readonly_tool",
            ]
            .into_iter()
            .collect()
        );
        assert!(listed_tools
            .iter()
            .all(|tool| tool["inputSchema"]["additionalProperties"] == false));

        let (status, unknown_method) = post_mcp(
            &server,
            &server.token,
            &json!({"jsonrpc":"2.0","id":2,"method":"database/query","params":{}}),
        );
        assert_eq!(status, 200);
        assert_eq!(unknown_method["error"]["code"], -32601);

        let call = |id, name: &str, arguments: Value| {
            post_mcp(
                &server,
                &server.token,
                &json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}}),
            )
        };
        assert_eq!(
            call(3, "arbitrary_sql", json!({})).1["result"]["structuredContent"]["code"],
            "UNKNOWN_TOOL"
        );
        assert_eq!(
            call(4, "get_current_project", json!({"sql":"SELECT *"})).1["result"]
                ["structuredContent"]["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            call(5, "get_current_project", json!({})).1["result"]["structuredContent"]["status"],
            "empty"
        );
        assert_eq!(
            call(6, "get_current_project", json!({})).1["result"]["structuredContent"]["code"],
            "DUPLICATE_CALL"
        );
        assert_eq!(
            counter.load(Ordering::Acquire),
            1,
            "only the first valid helper execution is counted"
        );

        let invalid = call(7, "discover_costhub_tools", json!({"sql":"SELECT *"})).1;
        let invalid = &invalid["result"]["structuredContent"];
        assert_eq!(invalid["code"], "INVALID_ARGUMENTS");
        assert!(invalid["text"].is_string());
        let unavailable = call(
            8,
            "execute_costhub_tool",
            json!({"toolId":"query_projects","args":{}}),
        ).1;
        let unavailable = &unavailable["result"]["structuredContent"];
        assert_eq!(unavailable["code"], "UI_BRIDGE_UNAVAILABLE");
        assert!(unavailable["text"].is_string());
        assert!(unavailable.get("result").is_some_and(Value::is_null));
        counter.store(MAX_TOOL_CALLS_PER_TURN, Ordering::Release);
        for (index, (name, args)) in [
            ("discover_costhub_tools", json!({"query":"projects"})),
            ("execute_costhub_tool", json!({"toolId":"query_projects","args":{}})),
            ("discover_costhub_readonly_tools", json!({"query":"projects"})),
            ("execute_costhub_readonly_tool", json!({"toolId":"query_projects","args":{}})),
        ].into_iter().enumerate() {
            let denied = call(9 + index, name, args).1;
            let denied = &denied["result"]["structuredContent"];
            assert_eq!(denied["ok"], false);
            assert_eq!(denied["code"], "TOOL_CALL_LIMIT");
            assert_eq!(denied["text"], "本轮 CostHub 工具调用已达上限");
            assert!(denied.get("result").is_some_and(Value::is_null));
            assert!(denied["status"].is_string());
        }

        let mut unauthorized = TcpStream::connect(authority).unwrap();
        write!(unauthorized, "GET /mcp HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer invalid-token\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = [0u8; 64];
        let read = unauthorized.read(&mut response).unwrap();
        assert!(String::from_utf8_lossy(&response[..read]).starts_with("HTTP/1.1 401"));
    }

    #[test]
    fn task4_tools_return_project_bom_quote_and_history_with_bounded_null_safe_shapes() {
        let root = env::temp_dir().join(format!(
            "costhub-task4-fixture-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let db_url = task4_fixture(&root);
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let server =
            ProjectMcpServer::start(Some(321), db_url.clone(), Some(counter.clone()), None)
                .unwrap();
        let call = |id, name: &str, args: Value| {
            post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":args}})).1["result"]["structuredContent"].clone()
        };

        let context = call(1, "get_project_context", json!({}));
        assert_eq!(context["status"], "found");
        assert_eq!(context["data"]["code"], "QH-321");
        assert_eq!(context["data"]["specs"]["screenSize"], "27英寸");
        assert_eq!(context["data"]["version"], "current_project_record");
        assert_eq!(context["evidence"][0]["source"], "projects");

        let bom = call(2, "get_bom", json!({"offset":0,"limit":1}));
        assert_eq!(bom["data"]["version"], "current_live_bom");
        assert_eq!(
            bom["data"]["total"],
            Value::Null,
            "unknown BOM prices must not become zero"
        );
        assert_eq!(bom["data"]["knownSubtotal"], 6.0);
        assert_eq!(bom["data"]["missingLineIds"], json!([2]));
        assert_eq!(bom["data"]["rows"][0]["unitCost"], 3.0);
        assert_eq!(bom["data"]["rows"][0]["extendedCost"], 6.0);
        assert_eq!(bom["data"]["pagination"]["nextOffset"], 1);
        assert_eq!(bom["evidence"][0]["source"], "project_boms");

        let quote = call(3, "get_supplier_quote", json!({}));
        assert_eq!(
            quote["data"]["version"],
            "latest_round_latest_supplier_batches"
        );
        assert_eq!(quote["data"]["pagination"]["totalRows"], 3);
        assert_eq!(quote["data"]["rows"][0]["unitPrice"], 4.0);
        assert_eq!(quote["data"]["rows"][0]["lineTotal"], 8.0);
        assert_eq!(quote["data"]["rows"][0]["batchTotal"], 10.0);
        assert_eq!(quote["data"]["rows"][1]["unitPrice"], Value::Null);
        assert_eq!(quote["data"]["rows"][1]["lineTotal"], Value::Null);
        assert_eq!(quote["evidence"][0]["source"], "supplier_quote_lines");

        let history = call(
            4,
            "query_history_price",
            json!({"partId":11,"supplierName":"Supplier A"}),
        );
        assert_eq!(history["data"]["part"]["name"], "面板");
        assert_eq!(history["data"]["rows"][0]["newPrice"], 4.0);
        assert_eq!(
            history["evidence"][0]["source"],
            "part_supplier_price_history"
        );
        assert_eq!(
            call(
                5,
                "query_history_price",
                json!({"partId":11,"supplierName":"missing"})
            )["status"],
            "empty"
        );
        assert_eq!(
            call(6, "query_history_price", json!({"partId":99}))["code"],
            "PART_NOT_IN_CURRENT_PROJECT"
        );

        assert_eq!(
            call(7, "get_bom", json!({"offset":-1}))["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            call(8, "get_supplier_quote", json!({"limit":51}))["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            call(9, "get_bom", json!({"offset":MAX_TOOL_OFFSET + 1}))["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            call(10, "query_history_price", json!({"partId":0}))["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            call(11, "get_project_context", json!({"sql":"select *"}))["code"],
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            counter.load(Ordering::Acquire),
            6,
            "invalid calls must not run business helpers"
        );

        let empty_server = ProjectMcpServer::start(Some(322), db_url.clone(), None, None).unwrap();
        let empty_bom = post_mcp(&empty_server, &empty_server.token, &json!({"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"get_bom","arguments":{}}})).1;
        let empty_quote = post_mcp(&empty_server, &empty_server.token, &json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"get_supplier_quote","arguments":{}}})).1;
        assert_eq!(empty_bom["result"]["structuredContent"]["status"], "empty");
        assert_eq!(
            empty_quote["result"]["structuredContent"]["status"],
            "empty"
        );

        drop(empty_server);
        drop(server);
        tauri::async_runtime::block_on(async {
            let db = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM project_boms")
                .fetch_one(&db)
                .await
                .unwrap();
            assert_eq!(rows, 2, "read-only tools must not change the fixture");
            db.close().await;
        });
        remove_test_dir(&root);
    }

    #[test]
    fn task5_deterministic_comparisons_preserve_unknowns_and_frozen_baseline() {
        let root = env::temp_dir().join(format!(
            "costhub-task5-fixture-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let db_url = task4_fixture(&root);
        let server = ProjectMcpServer::start(Some(321), db_url.clone(), None, None).unwrap();
        let call = |id, name: &str| {
            post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":{}}})).1["result"]["structuredContent"].clone()
        };

        let quote = call(1, "compare_supplier_quote");
        assert_eq!(
            quote["data"]["version"],
            "latest_round_latest_supplier_batches"
        );
        let quote_row = &quote["data"]["rows"][0];
        assert_eq!(quote_row["comparableLow"]["supplier"], "Supplier A");
        assert_eq!(quote_row["comparableLow"]["unitPrice"], 4.0);
        assert_eq!(quote_row["comparableLow"]["lineTotal"], 8.0);
        assert_eq!(quote_row["opportunity"], 2.0);
        assert_eq!(quote_row["comparisonStatus"], "comparable");
        let missing_offer = quote_row["offers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|offer| offer["supplier"] == "Supplier B")
            .unwrap();
        assert_eq!(missing_offer["unitPrice"], Value::Null);
        assert_eq!(missing_offer["lineTotal"], Value::Null);
        assert_eq!(quote["evidence"].as_array().unwrap().len(), 3);
        tauri::async_runtime::block_on(async {
            let db = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            sqlx::query("UPDATE supplier_quote_batches SET currency='USD' WHERE id=5")
                .execute(&db)
                .await
                .unwrap();
            db.close().await;
        });
        let mixed_basis = post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"compare_supplier_quote","arguments":{}}})).1["result"]["structuredContent"].clone();
        assert_eq!(
            mixed_basis["data"]["rows"][0]["comparisonStatus"],
            "currency_or_tax_mismatch"
        );
        assert_eq!(mixed_basis["data"]["rows"][0]["comparableLow"], Value::Null);
        assert_eq!(mixed_basis["data"]["rows"][0]["opportunity"], Value::Null);
        tauri::async_runtime::block_on(async {
            let db = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            sqlx::query("UPDATE supplier_quote_batches SET currency='CNY' WHERE id=5")
                .execute(&db)
                .await
                .unwrap();
            sqlx::query("UPDATE supplier_quote_lines SET quantity=1 WHERE id=5")
                .execute(&db)
                .await
                .unwrap();
            db.close().await;
        });
        let mixed_quantity = post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"compare_supplier_quote","arguments":{}}})).1["result"]["structuredContent"].clone();
        assert_eq!(
            mixed_quantity["data"]["rows"][0]["comparisonStatus"],
            "quantity_mismatch"
        );
        assert_eq!(
            mixed_quantity["data"]["rows"][0]["opportunity"],
            Value::Null
        );
        tauri::async_runtime::block_on(async {
            let db = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            sqlx::query("UPDATE supplier_quote_batches SET currency='' WHERE id IN (3,5)")
                .execute(&db)
                .await
                .unwrap();
            db.close().await;
        });
        let missing_basis = post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"compare_supplier_quote","arguments":{}}})).1["result"]["structuredContent"].clone();
        assert_eq!(
            missing_basis["data"]["rows"][0]["comparisonStatus"],
            "missing_currency_or_tax"
        );
        assert_eq!(
            missing_basis["data"]["rows"][0]["comparableLow"],
            Value::Null
        );

        let gap = call(2, "calculate_cost_gap");
        let hardware = gap["data"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["domain"] == "硬件类")
            .unwrap();
        assert_eq!(hardware["actual"], 6.0);
        assert_eq!(hardware["target"], 5.0);
        assert_eq!(hardware["gap"], 1.0);
        assert_eq!(hardware["achievementRate"], 80.0);
        assert_eq!(hardware["missed"], true);
        assert!(gap["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["source"] == "project_boms" && item["bomId"] == 1));
        assert!(gap["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["source"] == "project_targets" && item["targetId"] == 1001));
        let electric = gap["data"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["domain"] == "电源类")
            .unwrap();
        assert_eq!(electric["actual"], Value::Null);
        assert_eq!(electric["gap"], Value::Null);
        assert_eq!(electric["unknown"], true);

        let baseline = call(3, "get_cost_baseline");
        assert_eq!(baseline["status"], "found");
        assert_eq!(baseline["data"]["versionNo"], 3);
        assert_eq!(baseline["data"]["status"], "frozen");
        assert_eq!(baseline["data"]["targetCost"], 14.0);
        assert_eq!(baseline["data"]["baselineCost"], 15.0);
        assert_eq!(baseline["data"]["rows"].as_array().unwrap().len(), 2);
        assert_eq!(baseline["evidence"][0]["source"], "project_target_versions");

        let empty_server = ProjectMcpServer::start(Some(322), db_url, None, None).unwrap();
        let empty_baseline = post_mcp(&empty_server, &empty_server.token, &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_cost_baseline","arguments":{}}})).1;
        assert_eq!(
            empty_baseline["result"]["structuredContent"]["status"],
            "empty"
        );
        assert_eq!(
            empty_baseline["result"]["structuredContent"]["data"],
            Value::Null
        );
        drop(empty_server);
        drop(server);
        remove_test_dir(&root);
    }

    #[test]
    fn task5_installed_dsh_fake_provider_completes_three_bridge_tool_chain_with_trace() {
        let root = env::temp_dir().join(format!(
            "costhub-task5-installed-chain-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let db_url = task4_fixture(&root);
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (model_endpoint, provider_requests, provider_stop, provider_worker, provider_trace) =
            traced_fake_openai_three_tool_provider();
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: db_url.clone(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: Some(counter.clone()),
        };
        let binaries = runtime_binaries().unwrap();
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000051".into(),
            session_id: 910_051,
            text: "查询在研项目及该项目 BOM。".into(),
            model: "fixture-model".into(),
            base_url: Some(model_endpoint.clone()),
            max_tokens: None,
            reasoning_effort: None,
            project_id: Some(321),
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let proposals = ToolProposalRegistry::default();
        let channel_events = events.clone();
        let channel_proposals = proposals.clone();
        let steering_ack = Arc::new(AtomicBool::new(false));
        let channel_steering_ack = steering_ack.clone();
        let channel = Channel::new(move |body| {
            if let Ok(value) = body.deserialize::<Value>() {
                if value["type"] == "tool_request" {
                    let request_id = value["requestId"].as_str().unwrap();
                    let tool_id = if value["toolId"] == "execute_costhub_tool" {
                        value["args"]["toolId"].as_str().unwrap_or_default()
                    } else {
                        value["toolId"].as_str().unwrap_or_default()
                    };
                    let result = match tool_id {
                        "discover_costhub_tools" => {
                            json!({"ok":true,"status":"succeeded","text":"query_projects 和 query_project_bom 的参数与范围","result":null,"evidence":[]})
                        }
                        "query_projects" => {
                            json!({"ok":true,"status":"succeeded","text":"已读取隔离项目 QH-321","result":{"ok":true,"summary":"项目列表","data":{"rows":[{"code":"QH-321"}]},"evidence":[{"source":"projects","projectCode":"QH-321"}]}})
                        }
                        "query_project_bom" => {
                            json!({"ok":true,"status":"succeeded","text":"已读取隔离 BOM","result":{"ok":true,"summary":"BOM 明细","data":{"rows":[{"partName":"供电组件","quantity":2.0,"unitCost":null}]},"evidence":[{"source":"project_boms","projectCode":"QH-321"}]}})
                        }
                        _ => {
                            json!({"ok":false,"status":"rejected","text":"未知 CostHub 工具；未执行。","result":null,"evidence":[]})
                        }
                    };
                    if tool_id == "discover_costhub_tools"
                        && !channel_steering_ack.load(Ordering::SeqCst)
                    {
                        let control = channel_proposals
                            .1
                            .lock()
                            .unwrap()
                            .get("00000000-0000-4000-8000-000000000051")
                            .cloned()
                            .unwrap();
                        let (reply, received) = tokio::sync::oneshot::channel();
                        control
                            .try_send(SteeringRequest {
                                text: "补充：只读，不得修改业务数据。".into(),
                                mode: "steer".into(),
                                message_id: None,
                                reply,
                            })
                            .unwrap();
                        let proposals = channel_proposals.clone();
                        let request_id = request_id.to_owned();
                        let accepted = channel_steering_ack.clone();
                        tauri::async_runtime::spawn(async move {
                            if matches!(
                                tokio::time::timeout(Duration::from_secs(10), received).await,
                                Ok(Ok(Ok(_)))
                            ) {
                                accepted.store(true, Ordering::SeqCst);
                                let _ = proposals.resolve(&request_id, result);
                            }
                        });
                    } else {
                        assert!(channel_proposals.resolve(request_id, result).unwrap());
                    }
                }
                channel_events.lock().unwrap().push(value);
            }
            Ok(())
        });
        let outcome = tauri::async_runtime::block_on(async {
            let (_tx, mut cancel) = watch::channel(false);
            let mut seq = 0;
            match tokio::time::timeout(
                Duration::from_secs(60),
                run_prompt_with(
                    &dirs,
                    &binaries,
                    &request,
                    &channel,
                    &mut seq,
                    &mut cancel,
                    proposals,
                    None,
                ),
            )
            .await
            {
                Ok(result) => result,
                Err(error) => Err(format!("three-tool fake DSH chain timed out: {error}")),
            }
        });
        let run_error = outcome.as_ref().err().cloned();
        let mapped = map_outcome(&channel, &request, &mut 100, SystemTime::now(), outcome);
        let _ = provider_stop.send(());
        let worker_result = provider_worker
            .join()
            .map_err(|_| "fake provider worker panicked".to_owned());
        let requests = provider_requests.try_recv().unwrap_or_default();
        assert!(
            steering_ack.load(Ordering::SeqCst),
            "original DSH did not acknowledge Agent.steer"
        );
        assert!(
            requests.iter().skip(1).any(|request| request
                .to_string()
                .contains("补充：只读，不得修改业务数据。")),
            "steered message did not reach the next model step"
        );
        let session_root = root.join("home").join("sessions");
        let session_log = fs::read_dir(&session_root).ok().and_then(|entries| {
            entries.flatten().find_map(|entry| {
                let path = entry
                    .path()
                    .join(format!(
                        "costhub-session-test-database-{}",
                        request.session_id
                    ))
                    .join("session.v3.jsonl");
                fs::read_to_string(&path)
                    .ok()
                    .map(|content| (path, content))
            })
        });
        let session_log_path = session_log
            .as_ref()
            .map(|(path, _)| path.display().to_string());
        let session_log_tail = session_log.as_ref().map(|(_, content)| {
            content
                .lines()
                .rev()
                .take(12)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n")
        });
        let profile_id = dsh_profile_id(&request.run_id);
        let profile_diagnostics = root.join("home").join("diagnostics");
        let effective_config_path =
            profile_diagnostics.join(format!("{profile_id}.effective-config.yml"));
        let stderr_path = profile_diagnostics.join(format!("{profile_id}.turn.stderr"));
        let effective_config_saved = effective_config_path.is_file();
        let dsh_stderr = fs::read_to_string(&stderr_path).ok();
        let event_snapshot = events.lock().unwrap().clone();
        let evidence = json!({
            "endpoint": model_endpoint,
            "effective_config_path": effective_config_path,
            "effective_config_saved": effective_config_saved,
            "dsh_stderr_path": stderr_path,
            "dsh_stderr": dsh_stderr,
            "provider_trace": provider_trace.lock().unwrap().clone(),
            "provider_requests": requests,
            "provider_worker": worker_result,
            "run_error": run_error,
            "mapped_outcome": mapped.outcome,
            "mapped_text": mapped.text,
            "runtime_events": event_snapshot,
            "session_log_path": session_log_path,
            "session_log_tail": session_log_tail,
        });
        let diagnostics = root.join("diagnostics");
        fs::create_dir_all(&diagnostics).unwrap();
        let evidence_path = diagnostics.join("task5-first-request-evidence.json");
        fs::write(
            &evidence_path,
            serde_json::to_vec_pretty(&evidence).unwrap(),
        )
        .unwrap();
        eprintln!(
            "Task 5 connection evidence retained at {}",
            evidence_path.display()
        );
        assert!(
            worker_result.is_ok(),
            "fake provider worker failed; evidence: {}",
            evidence_path.display()
        );
        let trace = provider_trace.lock().unwrap().clone();
        assert!(
            trace.iter().any(|item| item["event"] == "accepted"),
            "no TCP connection accepted; evidence: {}",
            evidence_path.display()
        );
        assert_eq!(
            trace
                .iter()
                .filter(|item| item["event"] == "request"
                    && item["method"] == "POST"
                    && item["path"] == "/v1/chat/completions")
                .count(),
            4,
            "provider request route mismatch; evidence: {}",
            evidence_path.display()
        );
        assert!(
            trace.iter().any(|item| item["event"] == "chain_complete"),
            "provider did not finish the multi-tool chain; evidence: {}",
            evidence_path.display()
        );
        assert_eq!(
            requests.len(),
            4,
            "expected three ToolCalls followed by one final answer; evidence: {}",
            evidence_path.display()
        );
        assert_eq!(requests[0]["tools"].as_array().unwrap().len(), DSH_AGENT_TOOLS.len() + 4);
        let final_tool_results = requests[3]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|message| message["role"] == "tool")
            .collect::<Vec<_>>();
        assert_eq!(final_tool_results.len(), 3);
        let results = final_tool_results
            .iter()
            .map(|message| {
                serde_json::from_str::<Value>(message["content"].as_str().unwrap()).unwrap()
            })
            .collect::<Vec<_>>();
        assert!(results.iter().all(|result| result["ok"] == true));
        assert!(results
            .iter()
            .any(|result| result["result"]["data"]["rows"][0]["code"] == "QH-321"));
        assert!(results
            .iter()
            .any(|result| result["result"]["data"]["rows"][0]["unitCost"] == Value::Null));
        assert!(results
            .iter()
            .any(|result| result["result"]["data"]["rows"][0]["quantity"] == 2.0));
        assert_eq!(counter.load(Ordering::Acquire), 3);
        assert_eq!(
            mapped.outcome,
            "completed",
            "evidence: {}",
            evidence_path.display()
        );
        assert!(
            mapped.text.contains("完成"),
            "evidence: {}",
            evidence_path.display()
        );
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "final"));
        assert!(!dirs.home.join("database-url").exists());
    }

    #[test]
    fn task4_read_tools_fail_closed_on_sqlite_lock() {
        use sqlx::Connection;
        let root = env::temp_dir().join(format!(
            "costhub-task4-timeout-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let db_url = task4_fixture(&root);
        let mut blocker = tauri::async_runtime::block_on(async {
            let db = super::super::open_frontend_sql_pool(&db_url).await.unwrap();
            sqlx::query("PRAGMA journal_mode=DELETE")
                .execute(&db)
                .await
                .unwrap();
            db.close().await;
            let options = db_url
                .strip_prefix("sqlite:")
                .unwrap()
                .parse::<sqlx::sqlite::SqliteConnectOptions>()
                .unwrap();
            let mut connection = sqlx::SqliteConnection::connect_with(&options)
                .await
                .unwrap();
            sqlx::query("BEGIN EXCLUSIVE")
                .execute(&mut connection)
                .await
                .unwrap();
            connection
        });
        let server = ProjectMcpServer::start(Some(321), db_url.clone(), None, None).unwrap();
        for (id, name, args) in [
            (1, "get_project_context", json!({})),
            (2, "get_bom", json!({})),
            (3, "get_supplier_quote", json!({})),
            (4, "query_history_price", json!({"partId":11})),
            (5, "compare_supplier_quote", json!({})),
            (6, "calculate_cost_gap", json!({})),
            (7, "get_cost_baseline", json!({})),
        ] {
            let response = post_mcp(&server, &server.token, &json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":args}})).1;
            assert_eq!(
                response["result"]["structuredContent"]["code"], "TIMEOUT",
                "{name} must return a structured timeout"
            );
        }
        tauri::async_runtime::block_on(async {
            let _ = sqlx::query("ROLLBACK").execute(&mut blocker).await;
            blocker.close().await.unwrap();
        });
        drop(server);
        let mut removed = false;
        for _ in 0..40 {
            match fs::remove_dir_all(&root) {
                Ok(()) => {
                    removed = true;
                    break;
                }
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
        assert!(
            removed,
            "timeout fixture did not release SQLite file handles"
        );
    }

    #[test]
    fn mcp_lookup_returns_structured_timeout_when_sqlite_is_exclusively_locked() {
        use sqlx::Connection;
        let root = env::temp_dir().join(format!(
            "costhub-project-tool-timeout-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&root).unwrap();
        let url = format!("sqlite:{}", root.join("locked.db").display());
        let mut blocker = tauri::async_runtime::block_on(async {
            let pool = super::super::open_frontend_sql_pool(&url).await.unwrap();
            sqlx::query("CREATE TABLE projects(id INTEGER PRIMARY KEY, code TEXT, name TEXT, is_deleted INTEGER DEFAULT 0)").execute(&pool).await.unwrap();
            sqlx::query(
                "INSERT INTO projects(id,code,name,is_deleted) VALUES(1,'LOCK','locked',0)",
            )
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("PRAGMA journal_mode=DELETE")
                .execute(&pool)
                .await
                .unwrap();
            pool.close().await;
            let options = url
                .strip_prefix("sqlite:")
                .unwrap()
                .parse::<sqlx::sqlite::SqliteConnectOptions>()
                .unwrap();
            let mut connection = sqlx::SqliteConnection::connect_with(&options)
                .await
                .unwrap();
            sqlx::query("BEGIN EXCLUSIVE")
                .execute(&mut connection)
                .await
                .unwrap();
            connection
        });
        let server = ProjectMcpServer::start(Some(1), url, None, None).unwrap();
        let (_, response) = post_mcp(
            &server,
            &server.token,
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_current_project","arguments":{}}}),
        );
        tauri::async_runtime::block_on(async {
            let _ = sqlx::query("ROLLBACK").execute(&mut blocker).await;
            blocker.close().await.unwrap();
        });
        assert_eq!(response["result"]["structuredContent"]["code"], "TIMEOUT");
        drop(server);
        let mut removed = false;
        for _ in 0..40 {
            match fs::remove_dir_all(&root) {
                Ok(()) => {
                    removed = true;
                    break;
                }
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
        assert!(
            removed,
            "timeout fixture did not release SQLite file handles"
        );
    }

    #[test]
    fn fake_bridge_reports_disconnect_and_kills_running_child_on_cancel() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-fake-cancel-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = fake_runtime("cancel", &root);
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000003".into(),
            session_id: 910_002,
            text: "cancel me".into(),
            model: "fixture-model".into(),
            base_url: None,
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let channel = test_channel(events.clone());
        tauri::async_runtime::block_on(async {
            let (cancel_tx, mut cancel_rx) = watch::channel(false);
            let run_dirs = RuntimeDirs {
                home: dirs.home.clone(),
                workspace: dirs.workspace.clone(),
                db_url: dirs.db_url.clone(),
                session_scope: dirs.session_scope.clone(),
                tool_calls: None,
            };
            let run_binaries = RuntimeBinaries {
                node: binaries.node.clone(),
                install: binaries.install.clone(),
            };
            let run_events = events.clone();
            let test_request = request.clone();
            let task = tauri::async_runtime::spawn(async move {
                let mut seq = 0;
                let outcome = run_prompt_with_metadata(
                    &run_dirs,
                    &run_binaries,
                    &test_request,
                    &test_model_metadata(&test_request.model),
                    &test_channel(run_events),
                    &mut seq,
                    &mut cancel_rx,
                    ToolProposalRegistry::default(),
                    None,
                )
                .await;
                (outcome, seq)
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                while !dirs.workspace.join("fake-running").exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            cancel_tx.send_replace(true);
            let (outcome, mut seq) = task.await.unwrap();
            assert!(matches!(
                outcome.as_ref().unwrap(),
                TurnOutcome::Cancelled(_)
            ));
            assert_eq!(
                map_outcome(&channel, &request, &mut seq, SystemTime::now(), outcome).outcome,
                "cancelled"
            );
        });
        let pid: u32 = fs::read_to_string(dirs.workspace.join("fake-running"))
            .unwrap()
            .parse()
            .unwrap();
        let process = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            !String::from_utf8_lossy(&process.stdout).contains(&pid.to_string()),
            "fake DSH process {pid} still exists"
        );
        let disconnected_root = root.join("disconnect");
        let disconnected_dirs = RuntimeDirs {
            home: disconnected_root.join("home"),
            workspace: disconnected_root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let disconnected_binaries = fake_runtime("disconnect", &disconnected_root);
        let (_tx, mut cancel_rx) = watch::channel(false);
        let mut seq = 0;
        let disconnect_request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000004".into(),
            session_id: 910_003,
            text: "disconnect".into(),
            model: "fixture-model".into(),
            base_url: None,
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let result = tauri::async_runtime::block_on(run_prompt_with_metadata(
            &disconnected_dirs,
            &disconnected_binaries,
            &disconnect_request,
            &test_model_metadata(&disconnect_request.model),
            &channel,
            &mut seq,
            &mut cancel_rx,
            ToolProposalRegistry::default(),
            None,
        ));
        let failure = match result.unwrap() { TurnOutcome::Failed { message, .. } => message, _ => panic!("disconnect must remain failed") };
        assert!(failure.contains("断开"));
        let disconnected_request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000004".into(),
            session_id: 910_003,
            text: "disconnect".into(),
            model: "fixture-model".into(),
            base_url: None,
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        assert_eq!(
            map_outcome(
                &channel,
                &disconnected_request,
                &mut seq,
                SystemTime::now(),
                Err(failure)
            )
            .outcome,
            "failed"
        );
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "error"));
        remove_test_dir(&root);
    }

    #[test]
    fn cancellation_is_scoped_to_one_run_and_covers_before_start_race() {
        let state = DshRuntimeState::default();
        let run = "00000000-0000-4000-8000-000000000001";
        assert!(state.cancel_run(run).unwrap());
        let (receiver, guard) = state.register(run).unwrap();
        assert!(*receiver.borrow());
        drop(guard);

        let (receiver, guard) = state.register(run).unwrap();
        assert!(!*receiver.borrow());
        assert!(state.cancel_run(run).unwrap());
        assert!(*receiver.borrow());
        drop(guard);
    }

    #[test]
    fn disconnect_before_turn_end_is_not_success() {
        let session = dsh_session_id(TEST_SESSION_SCOPE, 5);
        let mut turn = TurnTracker::new(session.clone());
        assert!(turn.ingest(&session_event(&session, 1, "assistant/message", json!({"turn":1,"step":1,"message":{"id":"m","content":[{"type":"text","text":"partial"}]}}))));
        assert!(!turn.complete());
        assert_eq!(turn.text(), "partial");
    }

    #[test]
    fn installed_dsh_compacts_long_history_and_keeps_source_events_after_session_reopen() {
        let root = env::temp_dir().join(format!(
            "costhub-dsh-task8-compaction-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let (model_endpoint, provider_requests, stop_provider, provider_worker) =
            fake_openai_answer_server();
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        let binaries = runtime_binaries().unwrap();
        let captured_events = Arc::new(Mutex::new(Vec::new()));
        let events_for_channel = captured_events.clone();
        let channel = Channel::<DshRuntimeEvent>::new(move |event| {
            if let Ok(value) = event.deserialize::<Value>() {
                events_for_channel.lock().unwrap().push(value);
            }
            Ok(())
        });
        tauri::async_runtime::block_on(async {
            for index in 0..6 {
                let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
                    local_api: None,
                    images: Vec::new(),
                    resident: false,
                    run_id: format!("00000000-0000-4000-8000-{index:012}"),
                    session_id: 910_801,
                    text: format!("task8-source-turn-{index} {}", "context ".repeat(3_000)),
                    model: "fixture-model".into(),
                    base_url: Some(model_endpoint.clone()),
                    max_tokens: None,
                    reasoning_effort: None,
                    project_id: None,
                };
                let (_cancel_tx, mut cancel_rx) = watch::channel(false);
                let mut seq = 0;
                let outcome = tokio::time::timeout(
                    Duration::from_secs(90),
                    run_prompt_with(
                        &dirs,
                        &binaries,
                        &request,
                        &channel,
                        &mut seq,
                        &mut cancel_rx,
                        ToolProposalRegistry::default(),
                        None,
                    ),
                )
                .await;
                let outcome = match outcome {
                    Ok(Ok(outcome)) => outcome,
                    Ok(Err(error)) => {
                        let event_types = captured_events
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|event| event["type"].as_str().unwrap_or("?").to_owned())
                            .collect::<Vec<_>>();
                        let _ = stop_provider.send(());
                        let requests = provider_requests
                            .recv_timeout(Duration::from_secs(2))
                            .unwrap_or_default();
                        panic!("installed DSH resumed session failed on turn {index}: {error}; channel events={event_types:?}; fake-provider requests={}", requests.len());
                    }
                    Err(_) => {
                        let event_types = captured_events
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|event| event["type"].as_str().unwrap_or("?").to_owned())
                            .collect::<Vec<_>>();
                        let _ = stop_provider.send(());
                        let requests = provider_requests
                            .recv_timeout(Duration::from_secs(2))
                            .unwrap_or_default();
                        panic!("installed DSH resumed session timed out on turn {index}; channel events={event_types:?}; fake-provider requests={}", requests.len());
                    }
                };
                assert!(
                    matches!(outcome, TurnOutcome::Completed(ref text) if text == "FAKE_OK"),
                    "installed DSH did not complete resumed turn {index}: {outcome:?}"
                );
            }
            for (index, text) in ["/compact", "task8-after-manual"].into_iter().enumerate() {
                let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
                    local_api: None, images: Vec::new(), resident: false,
                    run_id: format!("00000000-0000-4000-8000-{:012}", index + 6), session_id: 910_801,
                    text: text.into(), model: "fixture-model".into(), base_url: Some(model_endpoint.clone()),
                    max_tokens: None, reasoning_effort: None, project_id: None,
                };
                let (_cancel_tx, mut cancel_rx) = watch::channel(false);
                let outcome = run_prompt_with(&dirs, &binaries, &request, &channel, &mut 0, &mut cancel_rx, ToolProposalRegistry::default(), None).await.unwrap();
                if index == 0 {
                    assert!(matches!(outcome, TurnOutcome::Completed(ref answer) if answer.starts_with("已压缩 ")), "native manual compaction failed");
                } else { assert!(matches!(outcome, TurnOutcome::Completed(ref answer) if answer == "FAKE_OK")); }
            }
        });
        stop_provider.send(()).unwrap();
        provider_worker.join().expect("fake provider failed");
        let requests = provider_requests
            .recv_timeout(Duration::from_secs(2))
            .expect("fake provider request log missing");
        assert!(
            requests.len() > 7,
            "long history should trigger a local fake compaction request"
        );
        let summary_calls = requests.iter().filter(|request| request["messages"].to_string().contains("acting as a compaction engine")).collect::<Vec<_>>();
        assert!(!summary_calls.is_empty());
        assert!(summary_calls.iter().all(|request| request["max_tokens"].as_u64().is_some_and(|cap| (256..=8192).contains(&cap))), "summary calls must retain the configured budget, not a silently clamped single token");
        assert!(summary_calls.iter().all(|request| request["tools"].as_array().map_or(true, Vec::is_empty)), "a checkpoint preserves original receipts without advertising callable tools");
        let last_messages = requests.last().unwrap()["messages"].as_array().unwrap();
        assert!(
            last_messages.len() >= 3 && last_messages.to_vec().iter().any(|message| message.to_string().contains("<compacted-summary>")),
            "reopened DSH session must send the native checkpoint with the current prompt"
        );
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("captured-provider-requests.json"), serde_json::to_vec_pretty(&requests).unwrap()).unwrap();
        assert!(requests.iter().all(|request| request["messages"].as_array().unwrap().iter().all(|message| {
            message["content"].as_str().map_or(true, |text| text.trim() != "/compact")
                && message["content"].as_array().map_or(true, |blocks| blocks.iter().all(|block| block["text"].as_str().map_or(true, |text| text.trim() != "/compact")))
        })), "manual command must never be a model prompt: {}", root.display());
        let context_events = captured_events.lock().unwrap();
        assert!(context_events.iter().any(|event| event["type"] == "dsh_context" && event["payload"]["eventType"] == "compaction/end"));
        assert!(context_events.iter().any(|event| event["type"] == "dsh_context" && event["payload"]["contextWindow"] == 12345));

        let sessions_root = dirs.home.join("sessions");
        assert!(sessions_root.exists(), "DSH session log was not persisted");
        let mut pending = vec![sessions_root];
        let mut session_log = String::new();
        while let Some(path) = pending.pop() {
            for entry in fs::read_dir(path).unwrap() {
                let child = entry.unwrap().path();
                if child.is_dir() {
                    pending.push(child);
                } else if child.is_file() {
                    session_log.push_str(&fs::read_to_string(child).unwrap());
                }
            }
        }
        assert!(session_log.contains("compaction/summary"));
        assert!(session_log.contains("shadowedSeqs"));
        assert!(session_log.contains("sourceEventSeqs"));
        for index in 0..6 {
            assert!(
                session_log.contains(&format!("task8-source-turn-{index}")),
                "append-only DSH log lost source turn {index}"
            );
        }
        remove_test_dir(&root);
    }

    #[test]
    #[ignore = "one explicitly requested local Ollama short-answer smoke"]
    fn installed_dsh_runs_one_short_local_answer_without_costhub_data() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = env::temp_dir().join(format!(
            "costhub-dsh-task2-live-{}-{stamp}",
            std::process::id()
        ));
        let dirs = RuntimeDirs {
            home: root.join("home"),
            workspace: root.join("workspace"),
            db_url: "sqlite::memory:".into(),
            session_scope: TEST_SESSION_SCOPE.into(),
            tool_calls: None,
        };
        fs::create_dir_all(&dirs.workspace).unwrap();
        let request = DshPromptRequest {
            tool_catalog: Vec::new(),
            initial_tools: Vec::new(),
            local_api: None,
            images: Vec::new(),
            resident: false,
            run_id: "00000000-0000-4000-8000-000000000001".into(),
            session_id: 900_001,
            text: "Reply with exactly the single word OK.".into(),
            model: env::var("COSTHUB_DSH_TEST_MODEL")
                .expect("set COSTHUB_DSH_TEST_MODEL for the ignored local smoke test"),
            base_url: Some(
                env::var("COSTHUB_DSH_TEST_BASE_URL")
                    .expect("set COSTHUB_DSH_TEST_BASE_URL for the ignored local smoke test"),
            ),
            max_tokens: None,
            reasoning_effort: None,
            project_id: None,
        };
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let _keep_cancel_sender = cancel_tx;
        let channel = Channel::<DshRuntimeEvent>::new(|_| Ok(()));
        let mut seq = 0;
        let started = SystemTime::now();
        let outcome = tauri::async_runtime::block_on(run_prompt(
            &dirs,
            &request,
            &channel,
            &mut seq,
            &mut cancel_rx,
            ToolProposalRegistry::default(),
        ));
        let _ = fs::remove_dir_all(&root);
        let TurnOutcome::Completed(text) = outcome.unwrap() else {
            panic!("local short turn did not complete");
        };
        assert!(
            !text.trim().is_empty(),
            "DSH returned an empty local answer"
        );
        println!(
            "DSH 0.1.5-rc.2 local short answer completed in {} ms; content suppressed",
            started.elapsed().unwrap().as_millis()
        );
    }
}
