//! Runs Claude Code headless (`claude -p`) in the background so it can write
//! time entry descriptions from the user's meetings and Linear/ClickUp tasks.
//!
//! Safety:
//! - `--tools ""` removes every built-in tool (no shell, no file access); only
//!   MCP tools (the user's connectors) remain.
//! - `--permission-mode dontAsk` denies any tool call that isn't pre-allowed, and
//!   the frontend only passes read-only tools in `--allowedTools`.
//! - Hooks are disabled for the run, it runs in an empty directory, nothing is
//!   saved to session history, and spend is capped with `--max-budget-usd`.
//! - Claude answers with structured output (`--json-schema`); it can't change
//!   anything in the app itself. The frontend shows the result as a suggestion.
//!
//! No Tauri dependency: the pure parts are unit-tested.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PATH_MARKER: &str = "__QTE_PATH__";
const CLAUDE_MARKER: &str = "__QTE_CLAUDE__";
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub prompt: String,
    /// JSON Schema (as a string) for the structured answer
    pub json_schema: String,
    /// Model alias, e.g. "sonnet"
    pub model: String,
    pub allowed_tools: Vec<String>,
    pub max_budget_usd: f64,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeInstall {
    pub path: String,
    /// PATH to run it with (from the user's login shell), so a Node-based
    /// install can find `node`.
    pub path_env: String,
}

/// Parse the output of the login-shell probe. Shells may print banners, so we
/// look for our markers on their own lines.
pub fn parse_probe_output(output: &str) -> (Option<String>, Option<String>) {
    let mut path_env = None;
    let mut claude = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix(PATH_MARKER) {
            if !rest.trim().is_empty() {
                path_env = Some(rest.trim().to_string());
            }
        } else if let Some(rest) = line.strip_prefix(CLAUDE_MARKER) {
            // `command -v` prints an alias definition for aliases; only accept paths
            let rest = rest.trim();
            if rest.starts_with('/') {
                claude = Some(rest.to_string());
            }
        }
    }
    (path_env, claude)
}

/// Where Claude Code usually lives on macOS, in order of preference.
pub fn fallback_locations(home: &Path) -> Vec<PathBuf> {
    vec![
        home.join(".claude/local/claude"),
        home.join(".local/bin/claude"),
        PathBuf::from("/opt/homebrew/bin/claude"),
        PathBuf::from("/usr/local/bin/claude"),
        home.join(".npm-global/bin/claude"),
        home.join(".bun/bin/claude"),
    ]
}

fn fallback_path_env(home: &Path) -> String {
    let mut parts: Vec<String> = vec![
        home.join(".local/bin").display().to_string(),
        home.join(".claude/local").display().to_string(),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
    ];
    if let Ok(existing) = std::env::var("PATH") {
        parts.push(existing);
    } else {
        parts.push("/usr/bin:/bin:/usr/sbin:/sbin".into());
    }
    parts.join(":")
}

/// Error text for a run the user cancelled; the frontend matches on it.
pub const CANCELLED: &str = "Cancelled";

/// Wait for a child with a timeout, killing it when time's up or when `cancel`
/// is set.
fn wait_with_timeout(
    child: &mut Child,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<std::process::ExitStatus, String> {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CANCELLED.into());
            }
            Ok(None) if start.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Timed out after {}s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Spawn a child and collect stdout/stderr on threads (so a full pipe never blocks it).
fn run_collect(
    mut cmd: Command,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<(std::process::ExitStatus, String, String), String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut out = child.stdout.take().ok_or("no stdout")?;
    let mut err = child.stderr.take().ok_or("no stderr")?;
    let out_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    let status = wait_with_timeout(&mut child, timeout, cancel)?;
    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();
    Ok((status, stdout, stderr))
}

fn probe_login_shell() -> (Option<String>, Option<String>) {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let script = format!(
        "printf '\\n{PATH_MARKER}%s\\n' \"$PATH\"; printf '{CLAUDE_MARKER}%s\\n' \"$(command -v claude)\""
    );
    let mut cmd = Command::new(shell);
    // -i so rc files that set up PATH (nvm, asdf, ...) are read; -l for profile files
    cmd.args(["-ilc", &script]);
    match run_collect(cmd, PROBE_TIMEOUT, None) {
        Ok((_, stdout, _)) => parse_probe_output(&stdout),
        Err(_) => (None, None),
    }
}

static INSTALL: Mutex<Option<ClaudeInstall>> = Mutex::new(None);

/// Find the `claude` CLI. Cached after the first success.
pub fn find_claude(refresh: bool) -> Result<ClaudeInstall, String> {
    if !refresh {
        if let Ok(guard) = INSTALL.lock() {
            if let Some(found) = guard.as_ref() {
                return Ok(found.clone());
            }
        }
    }
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let (shell_path, shell_claude) = probe_login_shell();
    let path_env = shell_path.unwrap_or_else(|| fallback_path_env(&home));
    let path = shell_claude
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| fallback_locations(&home).into_iter().find(|p| p.is_file()))
        .ok_or_else(|| {
            "Claude Code isn't installed (couldn't find the `claude` command). Install it from claude.com/claude-code and sign in."
                .to_string()
        })?;
    let found = ClaudeInstall {
        path: path.display().to_string(),
        path_env,
    };
    if let Ok(mut guard) = INSTALL.lock() {
        *guard = Some(found.clone());
    }
    Ok(found)
}

/// `claude --version`, to show in Settings.
pub fn claude_version(install: &ClaudeInstall) -> Result<String, String> {
    let mut cmd = Command::new(&install.path);
    cmd.arg("--version").env("PATH", &install.path_env);
    let (status, stdout, stderr) = run_collect(cmd, Duration::from_secs(20), None)?;
    if status.success() {
        Ok(stdout.trim().to_string())
    } else {
        Err(stderr.trim().to_string())
    }
}

/// Built-in tools to deny on top of `--tools ""`, in case user settings allow them.
const ALWAYS_DENIED: &[&str] = &[
    "Bash",
    "Edit",
    "Write",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "mcp__qte-time-tracker__set_timer_description",
];

pub fn build_args(req: &RunRequest) -> Vec<String> {
    let allowed: Vec<&str> = req
        .allowed_tools
        .iter()
        .map(|t| t.trim())
        .filter(|t| !t.is_empty() && t.starts_with("mcp__"))
        .collect();
    let mut args = vec![
        "-p".to_string(),
        req.prompt.clone(),
        "--output-format".into(),
        "json".into(),
        "--json-schema".into(),
        req.json_schema.clone(),
        "--model".into(),
        req.model.clone(),
        "--tools".into(),
        String::new(),
        "--permission-mode".into(),
        "dontAsk".into(),
        "--no-session-persistence".into(),
        "--settings".into(),
        r#"{"disableAllHooks":true}"#.into(),
        "--max-budget-usd".into(),
        format!("{:.2}", req.max_budget_usd.clamp(0.01, 10.0)),
        "--disallowedTools".into(),
        ALWAYS_DENIED.join(","),
    ];
    if !allowed.is_empty() {
        args.push("--allowedTools".into());
        args.push(allowed.join(","));
    }
    args
}

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// Stop the run in progress, if any. It returns `Err(CANCELLED)`.
pub fn cancel() {
    if RUNNING.load(Ordering::SeqCst) {
        CANCEL.store(true, Ordering::SeqCst);
    }
}

struct RunningGuard;
impl Drop for RunningGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Run Claude once and return its JSON result (`--output-format json`) as text.
/// Only one run at a time.
pub fn run(req: &RunRequest, work_dir: &Path) -> Result<String, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("Claude is already working on another request".into());
    }
    let _guard = RunningGuard;
    CANCEL.store(false, Ordering::SeqCst);

    let install = find_claude(false)?;
    std::fs::create_dir_all(work_dir)
        .map_err(|e| format!("Couldn't create {}: {e}", work_dir.display()))?;

    let mut cmd = Command::new(&install.path);
    cmd.args(build_args(req))
        .current_dir(work_dir)
        .env("PATH", &install.path_env)
        .env("NO_COLOR", "1");
    let timeout = Duration::from_secs(req.timeout_secs.clamp(30, 1800));
    let (status, stdout, stderr) = run_collect(cmd, timeout, Some(&CANCEL))?;

    // Errors (budget exceeded, schema failure, ...) still come back as a JSON result
    if stdout.trim_start().starts_with('{') {
        return Ok(stdout);
    }
    let detail = stderr
        .lines()
        .rfind(|l| !l.trim().is_empty())
        .unwrap_or("no output")
        .to_string();
    Err(format!("Claude Code exited with {status}: {detail}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req() -> RunRequest {
        RunRequest {
            prompt: "Describe".into(),
            json_schema: r#"{"type":"object"}"#.into(),
            model: "sonnet".into(),
            allowed_tools: vec![
                "mcp__claude_ai_Linear__list_issues".into(),
                " mcp__claude_ai_Granola__search_meetings ".into(),
                "Bash".into(),
                "".into(),
            ],
            max_budget_usd: 0.5,
            timeout_secs: 300,
        }
    }

    #[test]
    fn probe_output_finds_markers_among_noise() {
        let out = "Welcome to zsh!\nlast login...\n\n__QTE_PATH__/opt/homebrew/bin:/usr/bin\n__QTE_CLAUDE__/Users/a/.local/bin/claude\n";
        let (path, claude) = parse_probe_output(out);
        assert_eq!(path.as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(claude.as_deref(), Some("/Users/a/.local/bin/claude"));
    }

    #[test]
    fn probe_output_ignores_aliases_and_missing() {
        let (_, alias) = parse_probe_output("__QTE_CLAUDE__alias claude='/x/claude'\n");
        assert_eq!(alias, None);
        let (path, missing) = parse_probe_output("__QTE_PATH__\n__QTE_CLAUDE__\n");
        assert_eq!(path, None);
        assert_eq!(missing, None);
    }

    #[test]
    fn args_lock_down_the_run() {
        let args = build_args(&req());
        let pos = |flag: &str| args.iter().position(|a| a == flag).expect(flag);
        assert_eq!(args[pos("-p") + 1], "Describe");
        assert_eq!(args[pos("--tools") + 1], "");
        assert_eq!(args[pos("--permission-mode") + 1], "dontAsk");
        assert_eq!(args[pos("--output-format") + 1], "json");
        assert_eq!(args[pos("--max-budget-usd") + 1], "0.50");
        assert!(args[pos("--settings") + 1].contains("disableAllHooks"));
        assert!(args[pos("--disallowedTools") + 1].contains("Bash"));
        assert!(args.contains(&"--no-session-persistence".to_string()));
        // Only MCP tools are passed through, trimmed
        assert_eq!(
            args[pos("--allowedTools") + 1],
            "mcp__claude_ai_Linear__list_issues,mcp__claude_ai_Granola__search_meetings"
        );
    }

    #[test]
    fn args_without_allowed_tools_omit_the_flag() {
        let mut r = req();
        r.allowed_tools = vec!["Bash".into()];
        assert!(!build_args(&r).contains(&"--allowedTools".to_string()));
    }

    #[test]
    fn budget_is_clamped() {
        let mut r = req();
        r.max_budget_usd = 100.0;
        let args = build_args(&r);
        let i = args.iter().position(|a| a == "--max-budget-usd").unwrap();
        assert_eq!(args[i + 1], "10.00");
    }

    #[test]
    fn fallbacks_include_common_install_locations() {
        let locs = fallback_locations(Path::new("/Users/a"));
        assert!(locs.contains(&PathBuf::from("/Users/a/.local/bin/claude")));
        assert!(locs.contains(&PathBuf::from("/opt/homebrew/bin/claude")));
    }

    #[test]
    fn wait_with_timeout_kills_slow_children() {
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        let err = run_collect(cmd, Duration::from_millis(300), None).unwrap_err();
        assert!(err.contains("Timed out"));
    }

    #[test]
    fn wait_with_timeout_stops_on_cancel() {
        let flag = AtomicBool::new(false);
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        let started = Instant::now();
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                flag.store(true, Ordering::SeqCst);
            });
            let err = run_collect(cmd, Duration::from_secs(30), Some(&flag)).unwrap_err();
            assert_eq!(err, CANCELLED);
        });
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
