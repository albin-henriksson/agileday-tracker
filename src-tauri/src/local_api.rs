//! Local API: a small HTTP server on 127.0.0.1 that lets local tools — mainly
//! Claude Code — read the running timer and update its description.
//!
//! Endpoints:
//! - `GET  /v1/timer`              → current timer as JSON
//! - `PUT  /v1/timer/description`  → `{"description": "..."}` replaces the running timer's description
//! - `GET  /v1/claude/context`     → plain-text context for a Claude Code `UserPromptSubmit` hook,
//!   empty when no timer is running
//! - `POST /mcp`                   → MCP server (Streamable HTTP transport, JSON responses, stateless)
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
use std::time::Duration;

pub const PORT: u16 = 19848;
pub const MAX_DESCRIPTION_CHARS: usize = 500;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024;
const SUPPORTED_MCP_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// What the frontend reports about the timer. Sent from React on every timer change.
#[derive(Debug, Clone, Default, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TimerSnapshot {
    pub running: bool,
    pub description: String,
    pub project_name: Option<String>,
    pub task_name: Option<String>,
    /// ISO-8601 start time, as stored by the frontend
    pub start_time: Option<String>,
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

fn timer_summary(s: &TimerSnapshot, now_ms: u64) -> String {
    if !s.running {
        return "No timer is running in QTE Time Tracker.".into();
    }
    let project = s.project_name.as_deref().unwrap_or("unknown project");
    let task = s.task_name.as_deref().unwrap_or("unknown task");
    let elapsed = elapsed_seconds(s, now_ms)
        .map(|e| format!(", running for {}", format_duration(e)))
        .unwrap_or_default();
    let description = if s.description.trim().is_empty() {
        "(empty)".to_string()
    } else {
        format!("\"{}\"", s.description)
    };
    format!(
        "QTE Time Tracker timer is running on project \"{project}\", task \"{task}\"{elapsed}. Current description: {description}."
    )
}

const DESCRIPTION_GUIDELINES: &str = "The description is shown to the customer on their invoice. Keep it short (a few words up to one sentence), outcome-focused and customer-readable — no file names, internal jargon, secrets or personal data. Write it in the same language as the existing description (English if empty). If it already covers the work, leave it alone; if the work has grown, extend it rather than dropping what was there.";

/// Text for a Claude Code `UserPromptSubmit` hook. Empty when there's nothing to say,
/// so the hook adds no context.
pub fn claude_context(backend: &dyn Backend) -> String {
    let s = backend.snapshot();
    if !s.running {
        return String::new();
    }
    format!(
        "{summary}\n\
         If the work in this conversation isn't reflected in that description, update it — with the `set_timer_description` tool from the `qte-time-tracker` MCP server if you have it, otherwise:\n\
         curl -s -X PUT http://127.0.0.1:{PORT}/v1/timer/description -H 'Content-Type: application/json' -d '{{\"description\": \"...\"}}'\n\
         {DESCRIPTION_GUIDELINES} Don't mention the time tracker to the user unless you change the description.",
        summary = timer_summary(&s, backend.now_ms()),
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
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "qte-time-tracker", "version": env!("CARGO_PKG_VERSION") },
        "instructions": format!(
            "Reads and updates the running timer in the user's QTE Time Tracker (AgileDay time reporting). When you work on something for the user while a timer is running, keep the timer's description in line with that work using set_timer_description. {DESCRIPTION_GUIDELINES}"
        ),
    })
}

fn mcp_tools() -> Value {
    json!([
        {
            "name": "get_current_timer",
            "description": "Get the running timer in QTE Time Tracker: whether it's running, its project, task, description and elapsed time.",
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
    use std::cell::RefCell;

    struct FakeBackend {
        enabled: bool,
        snapshot: RefCell<TimerSnapshot>,
    }

    impl FakeBackend {
        fn running() -> Self {
            FakeBackend {
                enabled: true,
                snapshot: RefCell::new(TimerSnapshot {
                    running: true,
                    description: "Fix login".into(),
                    project_name: Some("Acme".into()),
                    task_name: Some("Development".into()),
                    start_time: Some("2026-12-14T09:00:00.000Z".into()),
                    started_at_ms: Some(1_000_000),
                }),
            }
        }
        fn stopped() -> Self {
            FakeBackend {
                enabled: true,
                snapshot: RefCell::new(TimerSnapshot::default()),
            }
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
            1_000_000 + 5_400_000 // 1h 30m after start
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
        assert_eq!(v["projectName"], "Acme");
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
        assert!(res
            .body
            .contains("project \"Acme\", task \"Development\", running for 1h 30m"));
        assert!(res.body.contains("Current description: \"Fix login\""));
        assert!(res.body.contains("set_timer_description"));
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
