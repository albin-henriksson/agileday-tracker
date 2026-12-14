//! Local API: a small HTTP server on 127.0.0.1 that lets local tools — mainly
//! Claude Code — read the running timer and update its description.
//!
//! Endpoints:
//! - `GET  /v1/timer`              → current timer as JSON
//! - `PUT  /v1/timer/description`  → `{"description": "..."}` replaces the running timer's description
//! - `POST /v1/claude/context`     → plain-text context for a Claude Code `UserPromptSubmit` hook.
//!   Takes the hook's stdin JSON and answers at most once per [`REMINDER_INTERVAL_MS`] per
//!   Claude session (and once per new timer); otherwise, or with no timer running, it's empty.
//!   `GET` returns the same text unthrottled, for debugging.
//! - `POST /mcp`                   → MCP server (Streamable HTTP transport, JSON responses, stateless):
//!   tools `get_current_timer` / `set_timer_description`, prompt `describe_timer`
//!
//! Hardening against browsers (any web page can make requests to localhost):
//! - the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (blocks DNS rebinding)
//! - requests carrying an `Origin` header are rejected (browsers set it; CLI tools don't)
//! - writes require `Content-Type: application/json` (forces a CORS preflight, which we never allow)
//!
//! This module has no Tauri dependency so it can be unit-tested on any platform.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::Duration;

pub const PORT: u16 = 19848;
pub const MAX_DESCRIPTION_CHARS: usize = 500;
const MAX_HEADER_BYTES: usize = 16 * 1024;
// Hook input includes the user's whole prompt, which can be large.
const MAX_BODY_BYTES: usize = 1024 * 1024;
/// How often the hook reminds a Claude session about the running timer.
pub const REMINDER_INTERVAL_MS: u64 = 30 * 60 * 1000;
const MAX_TRACKED_SESSIONS: usize = 200;
const SUPPORTED_MCP_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// What the frontend reports about the timer. Sent from React on every timer change.
#[derive(Debug, Clone, Default, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TimerSnapshot {
    pub running: bool,
    pub description: String,
    pub customer_name: Option<String>,
    pub project_name: Option<String>,
    pub task_name: Option<String>,
    /// ISO-8601 start time, as stored by the frontend
    pub start_time: Option<String>,
    /// Start time in the user's local time zone, e.g. "09:12", for human-readable text
    pub start_time_local: Option<String>,
    /// Start time as Unix epoch milliseconds, used to compute elapsed time
    pub started_at_ms: Option<u64>,
}

/// The app-side operations the API needs. Implemented in `lib.rs` on top of Tauri state.
pub trait Backend {
    fn enabled(&self) -> bool;
    fn snapshot(&self) -> TimerSnapshot;
    /// Apply a validated description to the running timer.
    fn set_description(&self, description: &str) -> Result<(), String>;
    fn now_ms(&self) -> u64;
    fn sessions(&self) -> &SessionTracker;
    /// The user's own instructions for writing descriptions (may be empty).
    fn custom_instructions(&self) -> String;
}

const MAX_INSTRUCTION_CHARS: usize = 1000;

/// "\nThe user's own instructions: ..." or empty.
fn instructions_suffix(backend: &dyn Backend) -> String {
    let raw = backend.custom_instructions();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let text: String = trimmed.chars().take(MAX_INSTRUCTION_CHARS).collect();
    format!("\nThe user's own instructions for descriptions (follow them): {text}")
}

/// Remembers when each Claude Code session was last told about the timer, so the
/// hook stays quiet most of the time instead of adding context to every prompt.
#[derive(Default)]
pub struct SessionTracker {
    /// session id → (timer start ms, last reminder ms)
    seen: Mutex<HashMap<String, (u64, u64)>>,
}

impl SessionTracker {
    /// True if `session_id` should get a reminder now: first prompt since this timer
    /// started, or [`REMINDER_INTERVAL_MS`] since the last reminder. Records the reminder.
    pub fn should_remind(&self, session_id: &str, timer_start_ms: u64, now_ms: u64) -> bool {
        let Ok(mut seen) = self.seen.lock() else {
            return true;
        };
        let due = match seen.get(session_id) {
            Some(&(start, last)) => {
                start != timer_start_ms || now_ms.saturating_sub(last) >= REMINDER_INTERVAL_MS
            }
            None => true,
        };
        if due {
            if seen.len() >= MAX_TRACKED_SESSIONS {
                let day = 24 * 60 * 60 * 1000;
                seen.retain(|_, &mut (_, last)| now_ms.saturating_sub(last) < day);
                if seen.len() >= MAX_TRACKED_SESSIONS {
                    seen.clear();
                }
            }
            seen.insert(session_id.to_string(), (timer_start_ms, now_ms));
        }
        due
    }
}

#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    /// Header names are lower-cased.
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
}

impl Response {
    fn json(status: u16, value: Value) -> Self {
        Response {
            status,
            content_type: "application/json",
            body: value.to_string(),
        }
    }
    fn error(status: u16, message: &str) -> Self {
        Self::json(status, json!({ "error": message }))
    }
    fn text(body: String) -> Self {
        Response {
            status: 200,
            content_type: "text/plain; charset=utf-8",
            body,
        }
    }
    fn empty(status: u16) -> Self {
        Response {
            status,
            content_type: "text/plain; charset=utf-8",
            body: String::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

pub fn handle(req: &Request, backend: &dyn Backend) -> Response {
    if !host_allowed(req.headers.get("host").map(String::as_str)) {
        return Response::error(403, "Forbidden host");
    }
    if req.headers.contains_key("origin") {
        return Response::error(403, "Browser requests are not allowed");
    }
    if !backend.enabled() {
        return Response::error(
            403,
            "The local API is turned off. Enable it in QTE Time Tracker → Settings → Integrations.",
        );
    }

    let path = req.path.split('?').next().unwrap_or("");
    match (req.method.as_str(), path) {
        ("GET", "/v1/timer") => Response::json(200, timer_json(backend)),
        ("PUT", "/v1/timer/description") | ("POST", "/v1/timer/description") => {
            if !is_json(req) {
                return Response::error(415, "Content-Type must be application/json");
            }
            let body: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(_) => return Response::error(400, "Body must be JSON"),
            };
            match body.get("description").and_then(Value::as_str) {
                Some(d) => match apply_description(backend, d) {
                    Ok(()) => Response::json(200, timer_json(backend)),
                    Err((status, msg)) => Response::error(status, &msg),
                },
                None => Response::error(400, "Expected {\"description\": \"...\"}"),
            }
        }
        ("GET", "/v1/claude/context") => Response::text(claude_context(backend)),
        ("POST", "/v1/claude/context") => {
            if !is_json(req) {
                return Response::error(415, "Content-Type must be application/json");
            }
            let session_id = serde_json::from_slice::<Value>(&req.body)
                .ok()
                .and_then(|v| v.get("session_id")?.as_str().map(str::to_string));
            let s = backend.snapshot();
            let due = match (session_id, s.running) {
                (_, false) => false,
                (Some(id), true) => backend.sessions().should_remind(
                    &id,
                    s.started_at_ms.unwrap_or(0),
                    backend.now_ms(),
                ),
                (None, true) => true,
            };
            Response::text(if due {
                claude_context(backend)
            } else {
                String::new()
            })
        }
        ("POST", "/mcp") => {
            if !is_json(req) {
                return Response::error(415, "Content-Type must be application/json");
            }
            handle_mcp(&req.body, backend)
        }
        // No server-initiated SSE stream and no sessions to delete.
        ("GET", "/mcp") | ("DELETE", "/mcp") => Response::error(405, "Method not allowed"),
        _ => Response::error(404, "Not found"),
    }
}

fn host_allowed(host: Option<&str>) -> bool {
    let Some(host) = host else { return false };
    let host = host.trim().to_ascii_lowercase();
    host == format!("127.0.0.1:{PORT}") || host == format!("localhost:{PORT}")
}

fn is_json(req: &Request) -> bool {
    req.headers
        .get("content-type")
        .map(|ct| {
            ct.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false)
}

/// Normalise and validate a description. Collapses whitespace (descriptions are
/// one line on an invoice) and enforces a length limit.
pub fn normalize_description(raw: &str) -> Result<String, String> {
    let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        return Err("Description must not be empty".into());
    }
    if cleaned.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(format!(
            "Description is too long (max {MAX_DESCRIPTION_CHARS} characters)"
        ));
    }
    Ok(cleaned)
}

fn apply_description(backend: &dyn Backend, raw: &str) -> Result<(), (u16, String)> {
    let description = normalize_description(raw).map_err(|e| (400, e))?;
    if !backend.snapshot().running {
        return Err((409, "No timer is running".into()));
    }
    backend.set_description(&description).map_err(|e| (500, e))
}

fn elapsed_seconds(snapshot: &TimerSnapshot, now_ms: u64) -> Option<u64> {
    if !snapshot.running {
        return None;
    }
    snapshot
        .started_at_ms
        .map(|start| now_ms.saturating_sub(start) / 1000)
}

fn timer_json(backend: &dyn Backend) -> Value {
    let s = backend.snapshot();
    json!({
        "running": s.running,
        "description": s.description,
        "customerName": s.customer_name,
        "projectName": s.project_name,
        "taskName": s.task_name,
        "startTime": s.start_time,
        "elapsedSeconds": elapsed_seconds(&s, backend.now_ms()),
    })
}

fn format_duration(seconds: u64) -> String {
    let h = seconds / 3600;
    let m = (seconds % 3600) / 60;
    if h > 0 {
        format!("{h}h {m}m")
    } else {
        format!("{m}m")
    }
}

/// The customer the timer is for. Falls back to the project when the customer is unknown.
fn customer_label(s: &TimerSnapshot) -> String {
    match (&s.customer_name, &s.project_name) {
        (Some(c), _) if !c.trim().is_empty() => c.clone(),
        (_, Some(p)) => format!("project {p}"),
        _ => "this project".into(),
    }
}

fn quoted_description(s: &TimerSnapshot) -> String {
    if s.description.trim().is_empty() {
        "(empty)".to_string()
    } else {
        format!("\"{}\"", s.description)
    }
}

fn timer_summary(s: &TimerSnapshot, now_ms: u64) -> String {
    if !s.running {
        return "No timer is running in QTE Time Tracker.".into();
    }
    let customer = s.customer_name.as_deref().unwrap_or("unknown customer");
    let project = s.project_name.as_deref().unwrap_or("unknown project");
    let task = s.task_name.as_deref().unwrap_or("unknown task");
    let since = s
        .start_time_local
        .as_deref()
        .map(|t| format!(" since {t}"))
        .unwrap_or_default();
    let elapsed = elapsed_seconds(s, now_ms)
        .map(|e| format!(" ({})", format_duration(e)))
        .unwrap_or_default();
    format!(
        "QTE Time Tracker timer running{since}{elapsed} for customer \"{customer}\", project \"{project}\", task \"{task}\". Description: {}.",
        quoted_description(s)
    )
}

/// Rules every description must follow. Shared by the hook text, the MCP tools and the prompt.
const DESCRIPTION_GUIDELINES: &str = "Only describe work for the timer's customer: this session's work if it was for them, meetings with them, and their Linear/ClickUp tasks. Leave out internal work and other customers. It's invoice text the customer reads: short (a few words up to one sentence), customer-readable, no file names, internal jargon, secrets or personal data, same language as the existing description (English if empty). Cover only this timer session — earlier sessions today are saved separately. Extend rather than drop what's already there.";

/// Text for a Claude Code `UserPromptSubmit` hook. Empty when no timer is running,
/// so the hook adds no context. Kept short: it lands in the conversation history.
pub fn claude_context(backend: &dyn Backend) -> String {
    let s = backend.snapshot();
    if !s.running {
        return String::new();
    }
    let customer = customer_label(&s);
    format!(
        "{summary}\n\
         If you do work for {customer} in this conversation that the description doesn't cover, update it with the qte-time-tracker `set_timer_description` tool (or PUT {{\"description\": \"...\"}} to http://127.0.0.1:{PORT}/v1/timer/description). Work that isn't for {customer} doesn't count — leave the description alone. Invoice text: short, customer-readable, no file names or secrets, same language as now. Don't mention this unless you change it.{instructions}",
        summary = timer_summary(&s, backend.now_ms()),
        instructions = instructions_suffix(backend),
    )
}

/// Prompt for the `describe_timer` MCP prompt (`/mcp__qte-time-tracker__describe_timer`
/// in Claude Code): gathers the customer's meetings and Linear/ClickUp tasks on demand.
fn describe_timer_prompt(s: &TimerSnapshot, now_ms: u64, instructions: &str) -> String {
    if !s.running {
        return "No timer is running in QTE Time Tracker, so there's no description to write. Tell me that in one sentence.".into();
    }
    let customer = customer_label(s);
    let window = match (&s.start_time_local, &s.start_time) {
        (Some(local), Some(iso)) => format!("from {local} ({iso}) until now"),
        (_, Some(iso)) => format!("from {iso} until now"),
        _ => "today".into(),
    };
    format!(
        "Write the description for my running QTE Time Tracker timer.\n\n\
         {summary}\n\n\
         Find what I did for {customer} {window}, using only these sources:\n\
         1. Meetings with {customer} in that window — from my meeting notes or calendar (e.g. Granola, Google Calendar), if connected.\n\
         2. Linear and ClickUp tasks belonging to {customer} that I worked on, commented on or moved in that window, if connected.\n\
         3. Work in this conversation, if it was for {customer}.\n\n\
         Include something only if it clearly belongs to {customer}; when unsure, leave it out. Skip internal work and other customers. Only read from those tools — don't create or change anything in them.\n\n\
         Then call `set_timer_description` once. {DESCRIPTION_GUIDELINES}\n\
         Finish by telling me the new description and which meetings/tasks it's based on, in two lines at most. If you found nothing for {customer}, say so and leave the description unchanged.{instructions}",
        summary = timer_summary(s, now_ms),
    )
}

// ---------------------------------------------------------------------------
// MCP (JSON-RPC 2.0 over Streamable HTTP, stateless, no SSE)
// ---------------------------------------------------------------------------

fn handle_mcp(body: &[u8], backend: &dyn Backend) -> Response {
    let msg: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return Response::json(400, rpc_error(Value::Null, -32700, "Parse error")),
    };
    if !msg.is_object() {
        return Response::json(400, rpc_error(Value::Null, -32600, "Invalid request"));
    }
    let method = msg.get("method").and_then(Value::as_str);
    let id = msg.get("id").cloned();

    // Notifications and responses from the client get 202 with no body.
    let (Some(method), Some(id)) = (method, id) else {
        return Response::empty(202);
    };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);

    let result = match method {
        "initialize" => Ok(mcp_initialize(&params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": mcp_tools() })),
        "tools/call" => mcp_call_tool(&params, backend),
        "prompts/list" => Ok(json!({ "prompts": mcp_prompts() })),
        "prompts/get" => mcp_get_prompt(&params, backend),
        _ => Err((-32601, format!("Method not found: {method}"))),
    };
    match result {
        Ok(result) => Response::json(200, json!({ "jsonrpc": "2.0", "id": id, "result": result })),
        Err((code, message)) => Response::json(200, rpc_error(id, code, &message)),
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn mcp_initialize(params: &Value) -> Value {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let version = match requested {
        Some(v) if SUPPORTED_MCP_VERSIONS.contains(&v) => v,
        _ => SUPPORTED_MCP_VERSIONS[0],
    };
    json!({
        "protocolVersion": version,
        "capabilities": {
            "tools": { "listChanged": false },
            "prompts": { "listChanged": false }
        },
        "serverInfo": { "name": "qte-time-tracker", "version": env!("CARGO_PKG_VERSION") },
        "instructions": format!(
            "Reads and updates the running timer in the user's QTE Time Tracker (AgileDay time reporting). When you do work for the timer's customer, keep the timer's description in line with it using set_timer_description. {DESCRIPTION_GUIDELINES}"
        ),
    })
}

fn mcp_tools() -> Value {
    json!([
        {
            "name": "get_current_timer",
            "description": "Get the running timer in QTE Time Tracker: whether it's running, its customer, project, task, start time, description and elapsed time.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "set_timer_description",
            "description": format!(
                "Replace the description of the running timer in QTE Time Tracker. Only works while a timer is running; project and task can't be changed. The description is saved to AgileDay when the user stops the timer. {DESCRIPTION_GUIDELINES}"
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "description": {
                        "type": "string",
                        "description": "The new description (single line, max 500 characters).",
                        "maxLength": MAX_DESCRIPTION_CHARS
                    }
                },
                "required": ["description"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }
    ])
}

fn mcp_prompts() -> Value {
    json!([{
        "name": "describe_timer",
        "title": "Describe timer from meetings & tasks",
        "description": "Write the running timer's description from this customer's meetings and Linear/ClickUp tasks since the timer started."
    }])
}

fn mcp_get_prompt(params: &Value, backend: &dyn Backend) -> Result<Value, (i64, String)> {
    match params.get("name").and_then(Value::as_str).unwrap_or("") {
        "describe_timer" => Ok(json!({
            "description": "Write the running timer's description from the customer's meetings and tasks",
            "messages": [{
                "role": "user",
                "content": {
                    "type": "text",
                    "text": describe_timer_prompt(
                        &backend.snapshot(),
                        backend.now_ms(),
                        &instructions_suffix(backend),
                    )
                }
            }]
        })),
        name => Err((-32602, format!("Unknown prompt: {name}"))),
    }
}

fn tool_result(text: String, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

fn mcp_call_tool(params: &Value, backend: &dyn Backend) -> Result<Value, (i64, String)> {
    let name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    match name {
        "get_current_timer" => Ok(tool_result(
            timer_summary(&backend.snapshot(), backend.now_ms()),
            false,
        )),
        "set_timer_description" => {
            let Some(description) = args.get("description").and_then(Value::as_str) else {
                return Ok(tool_result("Missing `description` argument.".into(), true));
            };
            Ok(match apply_description(backend, description) {
                Ok(()) => tool_result(
                    format!(
                        "Description updated. {}",
                        timer_summary(&backend.snapshot(), backend.now_ms())
                    ),
                    false,
                ),
                Err((_, msg)) => tool_result(msg, true),
            })
        }
        _ => Err((-32602, format!("Unknown tool: {name}"))),
    }
}

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 I/O
// ---------------------------------------------------------------------------

pub fn read_request(stream: &TcpStream) -> Result<Request, String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream);

    let mut request_line = String::new();
    reader
        .read_line(&mut request_line)
        .map_err(|e| e.to_string())?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("Empty request")?.to_string();
    let path = parts.next().ok_or("Missing path")?.to_string();

    let mut headers = HashMap::new();
    let mut header_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            return Err("Headers too large".into());
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if n == 0 || line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if len > MAX_BODY_BYTES {
        return Err("Body too large".into());
    }
    let mut body = vec![0; len];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;

    Ok(Request {
        method,
        path,
        headers,
        body,
    })
}

pub fn write_response(mut stream: &TcpStream, res: &Response) -> std::io::Result<()> {
    let reason = match res.status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        _ => "Internal Server Error",
    };
    let allow = if res.status == 405 {
        "Allow: POST\r\n"
    } else {
        ""
    };
    write!(
        stream,
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{}Cache-Control: no-store\r\nConnection: close\r\n\r\n{}",
        res.status,
        reason,
        res.content_type,
        res.body.len(),
        allow,
        res.body
    )?;
    stream.flush()
}

/// Serve one connection: read, handle, respond.
pub fn serve_connection(stream: TcpStream, backend: &dyn Backend) {
    let res = match read_request(&stream) {
        Ok(req) => handle(&req, backend),
        Err(e) if e.contains("too large") => Response::error(413, &e),
        Err(e) => Response::error(400, &e),
    };
    let _ = write_response(&stream, &res);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const START_MS: u64 = 1_000_000;

    struct FakeBackend {
        enabled: bool,
        snapshot: RefCell<TimerSnapshot>,
        now: Cell<u64>,
        sessions: SessionTracker,
        instructions: RefCell<String>,
    }

    impl FakeBackend {
        fn running() -> Self {
            FakeBackend {
                enabled: true,
                snapshot: RefCell::new(TimerSnapshot {
                    running: true,
                    description: "Fix login".into(),
                    customer_name: Some("DHL".into()),
                    project_name: Some("DHL - PIL".into()),
                    task_name: Some("Development".into()),
                    start_time: Some("2026-12-14T08:00:00.000Z".into()),
                    start_time_local: Some("09:00".into()),
                    started_at_ms: Some(START_MS),
                }),
                now: Cell::new(START_MS + 5_400_000), // 1h 30m after start
                sessions: SessionTracker::default(),
                instructions: RefCell::new(String::new()),
            }
        }
        fn stopped() -> Self {
            FakeBackend {
                snapshot: RefCell::new(TimerSnapshot::default()),
                ..Self::running()
            }
        }
        fn advance(&self, ms: u64) {
            self.now.set(self.now.get() + ms);
        }
    }

    impl Backend for FakeBackend {
        fn enabled(&self) -> bool {
            self.enabled
        }
        fn snapshot(&self) -> TimerSnapshot {
            self.snapshot.borrow().clone()
        }
        fn set_description(&self, d: &str) -> Result<(), String> {
            self.snapshot.borrow_mut().description = d.to_string();
            Ok(())
        }
        fn now_ms(&self) -> u64 {
            self.now.get()
        }
        fn sessions(&self) -> &SessionTracker {
            &self.sessions
        }
        fn custom_instructions(&self) -> String {
            self.instructions.borrow().clone()
        }
    }

    fn req(method: &str, path: &str, body: &str, extra: &[(&str, &str)]) -> Request {
        let mut headers = HashMap::new();
        headers.insert("host".into(), format!("127.0.0.1:{PORT}"));
        if !body.is_empty() {
            headers.insert("content-type".into(), "application/json".into());
        }
        for (k, v) in extra {
            headers.insert(k.to_string(), v.to_string());
        }
        Request {
            method: method.into(),
            path: path.into(),
            headers,
            body: body.as_bytes().to_vec(),
        }
    }

    fn body_json(res: &Response) -> Value {
        serde_json::from_str(&res.body).unwrap()
    }

    #[test]
    fn get_timer_returns_snapshot_with_elapsed() {
        let b = FakeBackend::running();
        let res = handle(&req("GET", "/v1/timer", "", &[]), &b);
        assert_eq!(res.status, 200);
        let v = body_json(&res);
        assert_eq!(v["running"], true);
        assert_eq!(v["description"], "Fix login");
        assert_eq!(v["customerName"], "DHL");
        assert_eq!(v["projectName"], "DHL - PIL");
        assert_eq!(v["elapsedSeconds"], 5400);
    }

    #[test]
    fn put_description_updates_running_timer() {
        let b = FakeBackend::running();
        let res = handle(
            &req(
                "PUT",
                "/v1/timer/description",
                r#"{"description":"  Fix login\nand  signup "}"#,
                &[],
            ),
            &b,
        );
        assert_eq!(res.status, 200);
        assert_eq!(b.snapshot().description, "Fix login and signup");
        assert_eq!(body_json(&res)["description"], "Fix login and signup");
    }

    #[test]
    fn put_description_without_running_timer_is_conflict() {
        let b = FakeBackend::stopped();
        let res = handle(
            &req(
                "PUT",
                "/v1/timer/description",
                r#"{"description":"x"}"#,
                &[],
            ),
            &b,
        );
        assert_eq!(res.status, 409);
    }

    #[test]
    fn put_description_validates_input() {
        let b = FakeBackend::running();
        let empty = handle(
            &req(
                "PUT",
                "/v1/timer/description",
                r#"{"description":"   "}"#,
                &[],
            ),
            &b,
        );
        assert_eq!(empty.status, 400);
        let long = format!(
            r#"{{"description":"{}"}}"#,
            "a".repeat(MAX_DESCRIPTION_CHARS + 1)
        );
        assert_eq!(
            handle(&req("PUT", "/v1/timer/description", &long, &[]), &b).status,
            400
        );
        let missing = handle(
            &req("PUT", "/v1/timer/description", r#"{"text":"x"}"#, &[]),
            &b,
        );
        assert_eq!(missing.status, 400);
        assert_eq!(b.snapshot().description, "Fix login");
    }

    #[test]
    fn write_requires_json_content_type() {
        let b = FakeBackend::running();
        let mut r = req(
            "PUT",
            "/v1/timer/description",
            r#"{"description":"x"}"#,
            &[],
        );
        r.headers.insert("content-type".into(), "text/plain".into());
        assert_eq!(handle(&r, &b).status, 415);
        assert_eq!(b.snapshot().description, "Fix login");
    }

    #[test]
    fn rejects_browser_origin_and_foreign_host() {
        let b = FakeBackend::running();
        let with_origin = req(
            "GET",
            "/v1/timer",
            "",
            &[("origin", "https://evil.example")],
        );
        assert_eq!(handle(&with_origin, &b).status, 403);
        let rebinding = req("GET", "/v1/timer", "", &[("host", "evil.example:19848")]);
        assert_eq!(handle(&rebinding, &b).status, 403);
        let mut no_host = req("GET", "/v1/timer", "", &[]);
        no_host.headers.remove("host");
        assert_eq!(handle(&no_host, &b).status, 403);
        let localhost = req("GET", "/v1/timer", "", &[("host", "localhost:19848")]);
        assert_eq!(handle(&localhost, &b).status, 200);
    }

    #[test]
    fn disabled_api_is_forbidden() {
        let mut b = FakeBackend::running();
        b.enabled = false;
        assert_eq!(handle(&req("GET", "/v1/timer", "", &[]), &b).status, 403);
    }

    #[test]
    fn claude_context_is_empty_when_stopped() {
        let b = FakeBackend::stopped();
        let res = handle(&req("GET", "/v1/claude/context", "", &[]), &b);
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "");
    }

    #[test]
    fn claude_context_describes_running_timer() {
        let b = FakeBackend::running();
        let res = handle(&req("GET", "/v1/claude/context", "", &[]), &b);
        assert!(res.body.contains(
            "running since 09:00 (1h 30m) for customer \"DHL\", project \"DHL - PIL\", task \"Development\""
        ));
        assert!(res.body.contains("Description: \"Fix login\""));
        assert!(res.body.contains("If you do work for DHL"));
        assert!(res.body.contains("Work that isn't for DHL doesn't count"));
        assert!(res.body.contains("set_timer_description"));
        // It's added to the conversation, so keep it small (~100 tokens)
        assert!(res.body.len() < 700, "context is {} bytes", res.body.len());
    }

    #[test]
    fn custom_instructions_reach_hook_and_prompt() {
        let b = FakeBackend::running();
        let ctx = handle(&req("GET", "/v1/claude/context", "", &[]), &b).body;
        assert!(!ctx.contains("own instructions"));
        *b.instructions.borrow_mut() = "  Always write in Swedish. DHL = Linear team PIL.  ".into();
        let ctx = handle(&req("GET", "/v1/claude/context", "", &[]), &b).body;
        assert!(ctx.ends_with(
            "The user's own instructions for descriptions (follow them): Always write in Swedish. DHL = Linear team PIL."
        ));
        let prompt = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"describe_timer"}}"#,
                &[],
            ),
            &b,
        ));
        assert!(prompt["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("DHL = Linear team PIL"));
    }

    #[test]
    fn claude_context_falls_back_to_project_without_customer() {
        let b = FakeBackend::running();
        b.snapshot.borrow_mut().customer_name = None;
        let res = handle(&req("GET", "/v1/claude/context", "", &[]), &b);
        assert!(res.body.contains("If you do work for project DHL - PIL"));
    }

    fn hook(b: &FakeBackend, session: &str) -> String {
        let body = format!(
            r#"{{"session_id":"{session}","prompt":"hi","hook_event_name":"UserPromptSubmit"}}"#
        );
        let res = handle(&req("POST", "/v1/claude/context", &body, &[]), b);
        assert_eq!(res.status, 200);
        res.body
    }

    #[test]
    fn hook_reminds_each_session_at_most_every_interval() {
        let b = FakeBackend::running();
        assert!(!hook(&b, "a").is_empty(), "first prompt gets context");
        assert!(hook(&b, "a").is_empty(), "second prompt is quiet");
        assert!(
            !hook(&b, "b").is_empty(),
            "other sessions are tracked separately"
        );
        b.advance(REMINDER_INTERVAL_MS - 1);
        assert!(hook(&b, "a").is_empty());
        b.advance(1);
        assert!(
            !hook(&b, "a").is_empty(),
            "reminded again after the interval"
        );
        assert!(hook(&b, "a").is_empty());
    }

    #[test]
    fn hook_reminds_again_when_a_new_timer_starts() {
        let b = FakeBackend::running();
        assert!(!hook(&b, "a").is_empty());
        b.snapshot.borrow_mut().started_at_ms = Some(START_MS + 60_000);
        assert!(!hook(&b, "a").is_empty());
    }

    #[test]
    fn hook_is_quiet_without_timer() {
        let b = FakeBackend::stopped();
        assert!(hook(&b, "a").is_empty());
    }

    #[test]
    fn session_tracker_stays_bounded() {
        let t = SessionTracker::default();
        for i in 0..(MAX_TRACKED_SESSIONS * 3) {
            assert!(t.should_remind(&format!("s{i}"), 1, 1));
        }
        assert!(t.seen.lock().unwrap().len() <= MAX_TRACKED_SESSIONS);
    }

    #[test]
    fn mcp_initialize_negotiates_version() {
        let b = FakeBackend::running();
        let res = handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#,
                &[],
            ),
            &b,
        );
        let v = body_json(&res);
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(v["result"]["serverInfo"]["name"], "qte-time-tracker");

        let unknown = handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}"#,
                &[],
            ),
            &b,
        );
        assert_eq!(
            body_json(&unknown)["result"]["protocolVersion"],
            SUPPORTED_MCP_VERSIONS[0]
        );
    }

    #[test]
    fn mcp_notification_gets_202() {
        let b = FakeBackend::running();
        let res = handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                &[],
            ),
            &b,
        );
        assert_eq!(res.status, 202);
        assert_eq!(res.body, "");
    }

    #[test]
    fn mcp_lists_and_calls_tools() {
        let b = FakeBackend::running();
        let list = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":"a","method":"tools/list"}"#,
                &[],
            ),
            &b,
        ));
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["get_current_timer", "set_timer_description"]);

        let call = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"set_timer_description","arguments":{"description":"Build local API"}}}"#,
                &[],
            ),
            &b,
        ));
        assert_eq!(call["result"]["isError"], false);
        assert_eq!(b.snapshot().description, "Build local API");

        let get = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_current_timer","arguments":{}}}"#,
                &[],
            ),
            &b,
        ));
        assert!(get["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Build local API"));
    }

    #[test]
    fn mcp_tool_errors_are_reported_as_tool_results() {
        let b = FakeBackend::stopped();
        let call = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"set_timer_description","arguments":{"description":"x"}}}"#,
                &[],
            ),
            &b,
        ));
        assert_eq!(call["result"]["isError"], true);
        assert_eq!(call["result"]["content"][0]["text"], "No timer is running");
    }

    #[test]
    fn mcp_describe_timer_prompt_is_customer_scoped() {
        let b = FakeBackend::running();
        let list = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":7,"method":"prompts/list"}"#,
                &[],
            ),
            &b,
        ));
        assert_eq!(list["result"]["prompts"][0]["name"], "describe_timer");

        let get = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":8,"method":"prompts/get","params":{"name":"describe_timer"}}"#,
                &[],
            ),
            &b,
        ));
        let msg = &get["result"]["messages"][0];
        assert_eq!(msg["role"], "user");
        let text = msg["content"]["text"].as_str().unwrap();
        assert!(text
            .contains("Find what I did for DHL from 09:00 (2026-12-14T08:00:00.000Z) until now"));
        assert!(text.contains("Meetings with DHL"));
        assert!(text.contains("Linear and ClickUp tasks belonging to DHL"));
        assert!(text.contains("when unsure, leave it out"));
        assert!(text.contains("set_timer_description"));

        let unknown = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"nope"}}"#,
                &[],
            ),
            &b,
        ));
        assert_eq!(unknown["error"]["code"], -32602);
    }

    #[test]
    fn mcp_protocol_errors() {
        let b = FakeBackend::running();
        let parse = handle(&req("POST", "/mcp", "{not json", &[]), &b);
        assert_eq!(parse.status, 400);
        assert_eq!(body_json(&parse)["error"]["code"], -32700);
        let unknown = body_json(&handle(
            &req(
                "POST",
                "/mcp",
                r#"{"jsonrpc":"2.0","id":6,"method":"resources/list"}"#,
                &[],
            ),
            &b,
        ));
        assert_eq!(unknown["error"]["code"], -32601);
        assert_eq!(handle(&req("GET", "/mcp", "", &[]), &b).status, 405);
    }

    #[test]
    fn serves_over_real_socket() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let client = std::thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            let body = r#"{"description":"Over the wire"}"#;
            write!(
                s,
                "PUT /v1/timer/description HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        });
        let (stream, _) = listener.accept().unwrap();
        let b = FakeBackend::running();
        serve_connection(stream, &b);
        let out = client.join().unwrap();
        assert!(out.starts_with("HTTP/1.1 200 OK"), "{out}");
        assert!(out.contains("Over the wire"));
        assert_eq!(b.snapshot().description, "Over the wire");
    }
}
