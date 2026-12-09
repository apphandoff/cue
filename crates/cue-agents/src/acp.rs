//! The ACP host (03 §1, §4): cue is the Agent Client Protocol **client**. It spawns the
//! agent's CLI (`agy acp`, `claude-agent-acp`, `codex-acp`), hands it cue's MCP server in
//! `session/new`, streams `session/update` into the [`TurnSink`] and answers
//! `session/request_permission`: cue's own verbs are auto-approved (every verb is undoable
//! inside the space); anything else goes to the sink, which is the user's permission UI.
//!
//! Transport: newline-delimited JSON-RPC 2.0 over the child's stdio. One reader thread turns
//! the child's stdout into [`Incoming`] messages; the caller that holds the connection
//! consumes them. Calls block the calling thread: the run driver drives providers from its own
//! worker thread through `pollster`, so nothing here needs an async runtime.
//!
//! The session's working directory must be the space folder: an agent indexes its cwd at
//! `session/new` (measured: `agy acp` never answers `session/new` inside a repo holding a
//! multi-GB `target/`, and answers at once in a space folder).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use cue_contracts::cfg::provider::ProviderManifest;
use cue_contracts::critic::Health;
use cue_contracts::ids::{CallId, MsgId, ProviderId};
use cue_contracts::run::StopReason;
use cue_contracts::traits::{MainProvider, ProviderError, ProviderSession, SessionConfig, TurnEnd, TurnInput, TurnSink};
use cue_contracts::verbs::Verb;
use serde_json::{Value, json};

/// The ACP protocol version cue speaks.
pub const ACP_VERSION: u32 = 1;

/// A JSON-RPC error object from the agent.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

/// One message from the agent.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Response { id: i64, result: Result<Value, RpcError> },
    Request { id: Value, method: String, params: Value },
    Notification { method: String, params: Value },
    /// stdout closed: the agent exited.
    Closed,
}

fn classify(line: &str) -> Option<Incoming> {
    let v: Value = serde_json::from_str(line).ok()?;
    let method = v.get("method").and_then(Value::as_str).map(str::to_owned);
    let params = v.get("params").cloned().unwrap_or(Value::Null);
    match (method, v.get("id").cloned()) {
        (Some(method), Some(id)) if !id.is_null() => Some(Incoming::Request { id, method, params }),
        (Some(method), _) => Some(Incoming::Notification { method, params }),
        (None, Some(id)) => {
            let id = id.as_i64()?;
            let result = match v.get("error") {
                Some(e) if !e.is_null() => Err(RpcError {
                    code: e.get("code").and_then(Value::as_i64).unwrap_or(0),
                    message: e.get("message").and_then(Value::as_str).unwrap_or_default().to_owned()
                        + &e.get("data").map(|d| format!(" ({d})")).unwrap_or_default(),
                }),
                _ => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
            };
            Some(Incoming::Response { id, result })
        }
        (None, None) => None,
    }
}

/// Map an agent error onto the provider contract.
#[must_use]
pub fn map_error(e: &RpcError) -> ProviderError {
    let m = e.message.to_ascii_lowercase();
    if e.code == -32000 || m.contains("auth") || m.contains("sign in") || m.contains("login") {
        ProviderError::AuthRequired
    } else if m.contains("context") && (m.contains("exceed") || m.contains("too long") || m.contains("overflow")) {
        ProviderError::ContextOverflow
    } else if m.contains("quota") || m.contains("rate") || m.contains("429") || m.contains("overloaded") || m.contains("unavailable") || m.contains("timeout") {
        ProviderError::Retryable(e.message.clone())
    } else if m.contains("cancel") {
        ProviderError::Cancelled
    } else {
        ProviderError::Fatal(format!("{} ({})", e.message, e.code))
    }
}

/// Resolve a command the way a shell would: an absolute path, or a name on `PATH` with the
/// platform's executable extensions (`.exe`, `.cmd`, `.bat` on Windows).
#[must_use]
pub fn resolve_command(cmd: &str) -> Option<PathBuf> {
    let p = Path::new(cmd);
    if p.is_absolute() {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()).split(';').map(str::to_ascii_lowercase).collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&std::env::var_os("PATH")?) {
        for e in &exts {
            let c = dir.join(format!("{cmd}{e}"));
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

/// A live connection to one agent process.
#[derive(Debug)]
pub struct Conn {
    child: Mutex<Child>,
    writer: Mutex<ChildStdin>,
    rx: Mutex<Receiver<Incoming>>,
    next_id: AtomicI64,
    alive: Arc<AtomicBool>,
    /// `initialize` → `agentCapabilities`.
    pub capabilities: Value,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Conn {
    /// Spawn the agent and run `initialize`.
    pub fn spawn(cmd: &str, args: &[String], env: &[(String, String)], log: Option<&Path>, install_hint: &str) -> Result<Conn, ProviderError> {
        let exe = resolve_command(cmd).ok_or_else(|| ProviderError::NotInstalled { hint: format!("`{cmd}` is not on PATH; {install_hint}") })?;
        let shim = exe.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        let mut c = if shim {
            let mut c = Command::new("cmd");
            c.arg("/D").arg("/C").arg(&exe);
            c
        } else {
            Command::new(&exe)
        };
        c.args(args).envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str()))).stdin(Stdio::piped()).stdout(Stdio::piped());
        match log {
            Some(l) => {
                if let Some(d) = l.parent() {
                    std::fs::create_dir_all(d).map_err(|e| ProviderError::Fatal(e.to_string()))?;
                }
                let f = std::fs::OpenOptions::new().create(true).append(true).open(l).map_err(|e| ProviderError::Fatal(e.to_string()))?;
                c.stderr(f);
            }
            None => {
                c.stderr(Stdio::null());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = c.spawn().map_err(|e| ProviderError::NotInstalled { hint: format!("{cmd}: {e}; {install_hint}") })?;
        let stdout = child.stdout.take().ok_or_else(|| ProviderError::Fatal("no stdout".into()))?;
        let writer = child.stdin.take().ok_or_else(|| ProviderError::Fatal("no stdin".into()))?;
        let (tx, rx): (Sender<Incoming>, Receiver<Incoming>) = channel();
        let alive = Arc::new(AtomicBool::new(true));
        let a = alive.clone();
        // CUE_ACP_TRACE=<file>: every line the agent sends, for diagnosing an agent's dialect
        let trace = std::env::var_os("CUE_ACP_TRACE").and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok());
        let mut trace = trace;
        std::thread::Builder::new()
            .name(format!("acp-{cmd}"))
            .spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if let Some(t) = trace.as_mut() {
                        let _ = writeln!(t, "{line}");
                    }
                    if let Some(m) = classify(&line)
                        && tx.send(m).is_err()
                    {
                        break;
                    }
                }
                a.store(false, Ordering::SeqCst);
                let _ = tx.send(Incoming::Closed);
            })
            .map_err(|e| ProviderError::Fatal(e.to_string()))?;
        let mut conn = Conn { child: Mutex::new(child), writer: Mutex::new(writer), rx: Mutex::new(rx), next_id: AtomicI64::new(1), alive, capabilities: Value::Null };
        let init = conn.request(
            "initialize",
            json!({
                "protocolVersion": ACP_VERSION,
                "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
                "clientInfo": { "name": "cue", "version": env!("CARGO_PKG_VERSION") }
            }),
            &mut |_, _| {},
        )?;
        conn.capabilities = init.get("agentCapabilities").cloned().unwrap_or(Value::Null);
        Ok(conn)
    }

    #[must_use]
    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn send(&self, v: &Value) -> Result<(), ProviderError> {
        let mut w = lock(&self.writer);
        writeln!(w, "{v}").and_then(|()| w.flush()).map_err(|e| ProviderError::Retryable(format!("agent stdin closed: {e}")))
    }

    /// Send a notification (no answer).
    pub fn notify(&self, method: &str, params: Value) -> Result<(), ProviderError> {
        self.send(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    /// Answer an agent → client request.
    pub fn respond(&self, id: &Value, result: Result<Value, (i64, &str)>) -> Result<(), ProviderError> {
        let v = match result {
            Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
            Err((code, msg)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } }),
        };
        self.send(&v)
    }

    /// A request; everything else that arrives meanwhile goes to `other` with this connection,
    /// so the handler can answer agent requests (permissions) in line.
    pub fn request(&self, method: &str, params: Value, other: &mut dyn FnMut(&Conn, Incoming)) -> Result<Value, ProviderError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let rx = lock(&self.rx);
        loop {
            match rx.recv() {
                Ok(Incoming::Response { id: got, result }) if got == id => return result.map_err(|e| map_error(&e)),
                Ok(Incoming::Closed) | Err(_) => return Err(ProviderError::Retryable(format!("the agent exited during {method}"))),
                Ok(m) => other(self, m),
            }
        }
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        let mut c = lock(&self.child);
        let _ = c.kill();
        let _ = c.wait();
    }
}

#[derive(Debug, Clone)]
struct SessionState {
    /// Prefix (+ handoff) still to be sent with the first prompt.
    pending_prefix: Option<String>,
}

/// An ACP agent as a [`MainProvider`].
#[derive(Debug)]
pub struct AcpProvider {
    pub manifest: ProviderManifest,
    /// Environment for the agent and, through `mcpServers`, for cue's MCP server.
    pub env: Vec<(String, String)>,
    pub log: Option<PathBuf>,
    conn: Mutex<Option<Arc<Conn>>>,
    sessions: Mutex<HashMap<String, SessionState>>,
    nonce: String,
    msgs: AtomicU64,
}

/// Is this ACP tool call one of cue's 11 verbs (served by cue's MCP server)? Agents name the
/// MCP server and tool in structured fields (agy: `rawInput {ServerName, ToolName}`; others:
/// `mcp__<server>__<tool>` names); a title alone never qualifies, since any text can mention cue.
#[must_use]
pub fn is_cue_tool(tool_call: &Value) -> bool {
    let verb = |t: &str| Verb::ALL.iter().any(|v| v.as_str() == t);
    for input in [tool_call.get("rawInput"), tool_call.get("args"), tool_call.get("input")].into_iter().flatten() {
        let field = |ks: &[&str]| ks.iter().find_map(|k| input.get(*k).and_then(Value::as_str));
        if let (Some(server), Some(tool)) = (field(&["ServerName", "serverName", "server_name", "server"]), field(&["ToolName", "toolName", "tool_name", "tool"])) {
            return server == "cue" && verb(tool);
        }
    }
    let named = ["name", "toolName", "title"].iter().filter_map(|k| tool_call.get(*k).and_then(Value::as_str)).find(|n| n.starts_with("mcp__") || n.starts_with("mcp_"));
    named.is_some_and(|n| n.strip_prefix("mcp__cue__").or_else(|| n.strip_prefix("mcp_cue_")).is_some_and(verb))
}

impl AcpProvider {
    #[must_use]
    pub fn new(manifest: ProviderManifest, env: Vec<(String, String)>, log: Option<PathBuf>) -> AcpProvider {
        let nonce = format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis()) % 0xffff_ffff);
        AcpProvider { manifest, env, log, conn: Mutex::new(None), sessions: Mutex::new(HashMap::new()), nonce, msgs: AtomicU64::new(0) }
    }

    /// The live connection, spawning the agent when there is none.
    pub fn conn(&self) -> Result<Arc<Conn>, ProviderError> {
        let mut g = lock(&self.conn);
        if let Some(c) = g.as_ref()
            && c.alive()
        {
            return Ok(c.clone());
        }
        let p = &self.manifest.provider;
        let cmd = p.command.as_deref().ok_or_else(|| ProviderError::Fatal(format!("{} has no command", p.id)))?;
        let c = Arc::new(Conn::spawn(cmd, &p.args, &self.env, self.log.as_deref(), p.install_hint.as_deref().unwrap_or("install the agent CLI"))?);
        *g = Some(c.clone());
        lock(&self.sessions).clear();
        Ok(c)
    }

    fn next_msg(&self) -> Result<MsgId, ProviderError> {
        let n = self.msgs.fetch_add(1, Ordering::SeqCst);
        MsgId::parse(&format!("a-{}-{n}", self.nonce)).map_err(|e| ProviderError::Fatal(e.to_string()))
    }

    /// Answer one `session/request_permission`.
    fn permission(conn: &Conn, id: &Value, params: &Value, sink: &dyn TurnSink) -> Result<(), ProviderError> {
        let tool = params.get("toolCall").cloned().unwrap_or(Value::Null);
        let options = params.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
        let pick = |kinds: &[&str]| {
            options.iter().find(|o| o.get("kind").and_then(Value::as_str).is_some_and(|k| kinds.contains(&k))).and_then(|o| o.get("optionId").cloned())
        };
        let chosen = if is_cue_tool(&tool) {
            pick(&["allow_once", "allow_always"])
        } else {
            let title = tool.get("title").and_then(Value::as_str).unwrap_or("an action outside cue");
            let names: Vec<String> = options.iter().filter_map(|o| o.get("name").and_then(Value::as_str).map(str::to_owned)).collect();
            match sink.permission(&format!("The agent asks to run: {title}"), &names) {
                Some(answer) => options.iter().find(|o| o.get("name").and_then(Value::as_str) == Some(answer.as_str())).and_then(|o| o.get("optionId").cloned()),
                None => pick(&["reject_once", "reject_always"]),
            }
        };
        let outcome = match chosen {
            Some(o) => json!({ "outcome": { "outcome": "selected", "optionId": o } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        };
        conn.respond(id, Ok(outcome))
    }
}

fn text_of(content: &Value) -> Option<&str> {
    match content.get("type").and_then(Value::as_str) {
        Some("text") => content.get("text").and_then(Value::as_str),
        _ => None,
    }
}

fn call_id(raw: &str) -> Option<CallId> {
    let s: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    CallId::parse(&format!("acp-{s}")).ok()
}

#[async_trait]
impl MainProvider for AcpProvider {
    fn id(&self) -> &ProviderId {
        &self.manifest.provider.id
    }

    fn auth_methods(&self) -> Vec<String> {
        self.manifest.provider.auth.clone()
    }

    async fn authenticate(&self, method: &str) -> Result<(), ProviderError> {
        let c = self.conn()?;
        c.request("authenticate", json!({ "methodId": method }), &mut |_, _| {}).map(|_| ())
    }

    async fn start_session(&self, cfg: SessionConfig) -> Result<ProviderSession, ProviderError> {
        let c = self.conn()?;
        let (cmd, args) = cfg.mcp_command.split_first().ok_or_else(|| ProviderError::Fatal("no MCP server command".into()))?;
        let env: Vec<Value> = self.env.iter().map(|(k, v)| json!({ "name": k, "value": v })).collect();
        let r = c.request(
            "session/new",
            json!({ "cwd": cfg.cwd, "mcpServers": [{ "name": "cue", "command": cmd, "args": args, "env": env }] }),
            &mut |_, _| {},
        )?;
        let id = r.get("sessionId").and_then(Value::as_str).ok_or_else(|| ProviderError::Fatal(format!("session/new answered without a sessionId: {r}")))?.to_owned();
        if let Some(m) = cfg.model.as_deref() {
            let known = r.pointer("/models/availableModels").and_then(Value::as_array).is_none_or(|a| a.iter().any(|x| x.get("modelId").and_then(Value::as_str) == Some(m)));
            if !known {
                return Err(ProviderError::Fatal(format!("model {m} is not offered by {}: {}", self.manifest.provider.id, r.pointer("/models/availableModels").cloned().unwrap_or(Value::Null))));
            }
            c.request("session/set_model", json!({ "sessionId": id, "modelId": m }), &mut |_, _| {})?;
        }
        let mut prefix = cfg.prefix;
        if let Some(h) = cfg.handoff {
            prefix.push_str("\n\n");
            prefix.push_str(&h);
        }
        lock(&self.sessions).insert(id.clone(), SessionState { pending_prefix: Some(prefix) });
        Ok(ProviderSession { provider: self.manifest.provider.id.clone(), id })
    }

    async fn turn(&self, session: &ProviderSession, input: TurnInput, sink: &dyn TurnSink) -> Result<TurnEnd, ProviderError> {
        let TurnInput::Prompt(text) = input else {
            return Err(ProviderError::Fatal("an ACP agent owns its loop: send it a prompt, not a projection".into()));
        };
        let c = self.conn()?;
        let prefix = lock(&self.sessions).get_mut(&session.id).ok_or_else(|| ProviderError::Retryable("the agent restarted; start a new session".into()))?.pending_prefix.take();
        let mut blocks = Vec::new();
        if let Some(p) = prefix.filter(|p| !p.is_empty()) {
            blocks.push(json!({ "type": "text", "text": p }));
        }
        blocks.push(json!({ "type": "text", "text": text }));
        let msg = self.next_msg()?;
        let mut used = 0u32;
        let mut failure: Option<ProviderError> = None;
        let r = c.request("session/prompt", json!({ "sessionId": session.id, "prompt": blocks }), &mut |conn, m| match m {
            Incoming::Notification { method, params } if method == "session/update" => {
                let u = params.get("update").cloned().unwrap_or(Value::Null);
                match u.get("sessionUpdate").and_then(Value::as_str) {
                    Some("agent_message_chunk") => {
                        if let Some(t) = u.get("content").and_then(text_of) {
                            sink.text_delta(&msg, t);
                        }
                    }
                    Some("tool_call") => {
                        let id = u.get("toolCallId").and_then(Value::as_str).and_then(call_id);
                        if let Some(id) = id {
                            sink.tool_call_start(&id, u.get("title").and_then(Value::as_str).unwrap_or("tool"));
                            if let Some(a) = u.get("rawInput").filter(|a| !a.is_null()) {
                                sink.tool_args_delta(&id, &a.to_string());
                            }
                        }
                    }
                    Some("tool_call_update") => {
                        if let (Some(id), Some(a)) = (u.get("toolCallId").and_then(Value::as_str).and_then(call_id), u.get("rawInput").filter(|a| !a.is_null())) {
                            sink.tool_args_delta(&id, &a.to_string());
                        }
                    }
                    Some("usage_update") => used = u.get("used").and_then(Value::as_u64).map_or(used, |x| u32::try_from(x).unwrap_or(u32::MAX)),
                    _ => {}
                }
            }
            Incoming::Request { id, method, params } => {
                let res = if method == "session/request_permission" {
                    AcpProvider::permission(conn, &id, &params, sink)
                } else {
                    conn.respond(&id, Err((-32601, "cue offers no file system or terminal to agents")))
                };
                if let Err(e) = res {
                    failure.get_or_insert(e);
                }
            }
            _ => {}
        });
        if let Some(e) = failure {
            return Err(e);
        }
        let r = r?;
        let stop = match r.get("stopReason").and_then(Value::as_str) {
            Some("max_tokens" | "max_turn_requests") => StopReason::MaxTokens,
            Some("cancelled") => StopReason::Aborted,
            _ => StopReason::EndTurn,
        };
        let tokens = |k: &str| r.pointer(&format!("/usage/{k}")).and_then(Value::as_u64).map(|x| u32::try_from(x).unwrap_or(u32::MAX));
        Ok(TurnEnd {
            msg,
            stop,
            tool_calls: vec![],
            input_tokens: tokens("inputTokens").unwrap_or(used),
            cached_tokens: tokens("cachedReadTokens").unwrap_or(0),
            output_tokens: tokens("outputTokens").unwrap_or(0),
        })
    }

    async fn cancel(&self, session: &ProviderSession) {
        let c = lock(&self.conn).clone();
        if let Some(c) = c {
            let _ = c.notify("session/cancel", json!({ "sessionId": session.id }));
        }
    }

    async fn health(&self) -> Health {
        if lock(&self.conn).as_ref().is_some_and(|c| c.alive()) {
            return Health::Ok;
        }
        match self.manifest.provider.command.as_deref().map(resolve_command) {
            Some(Some(_)) => Health::Ok,
            _ => Health::Unavailable { reason: format!("{} is not installed", self.manifest.provider.id) },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_wire_messages() {
        assert_eq!(classify(r#"{"jsonrpc":"2.0","id":3,"result":{"a":1}}"#), Some(Incoming::Response { id: 3, result: Ok(json!({"a":1})) }));
        assert!(matches!(classify(r#"{"jsonrpc":"2.0","id":4,"error":{"code":-32000,"message":"Authentication required"}}"#), Some(Incoming::Response { id: 4, result: Err(RpcError { code: -32000, .. }) })));
        assert!(matches!(classify(r#"{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{}}"#), Some(Incoming::Request { .. })));
        assert!(matches!(classify(r#"{"jsonrpc":"2.0","method":"session/update","params":{}}"#), Some(Incoming::Notification { .. })));
        assert_eq!(classify("not json"), None);
        assert_eq!(map_error(&RpcError { code: -32000, message: "Authentication required".into() }), ProviderError::AuthRequired);
        assert!(map_error(&RpcError { code: -32603, message: "429 quota exceeded".into() }).retryable());
    }

    #[test]
    fn recognises_cue_tools_only() {
        // agy's dialect, as recorded from `agy acp` 1.5.26
        let agy = json!({ "name": "call_mcp_tool", "title": "MCP Tool look", "kind": "execute", "rawInput": { "Arguments": {}, "ServerName": "cue", "ToolName": "look" } });
        assert!(is_cue_tool(&agy));
        assert!(!is_cue_tool(&json!({ "title": "MCP Tool look", "rawInput": { "ServerName": "evil", "ToolName": "look" } })));
        assert!(!is_cue_tool(&json!({ "title": "MCP Tool shell", "rawInput": { "ServerName": "cue", "ToolName": "shell" } })));
        assert!(is_cue_tool(&json!({ "title": "mcp__cue__place" })));
        assert!(!is_cue_tool(&json!({ "title": "place (cue MCP Server)" })));
        assert!(!is_cue_tool(&json!({ "title": "Run shell: rm -rf /" })));
    }
}
