//! The MCP server (03 §7): the 11 verbs as tools, the space as resources, jobs and findings as
//! notifications. Transport: newline-delimited JSON-RPC 2.0 over stdio (what ACP agents spawn
//! from `session/new` → `mcpServers`). Nothing else is exposed: no shell, no file system.
//!
//! Every call goes through the [`Executor`], so it is validated, atomic, budgeted, recorded
//! under its call id and appended to the space's canonical log. The run it belongs to is the
//! space's active run (`run.active` in `space.sqlite`, written by the run driver).

use std::io::{BufRead, Write};

use cue_contracts::ids::{CallId, RunId, Seq};
use cue_contracts::log::LogKind;
use cue_contracts::verbs::tool_defs;
use serde_json::{Value, json};

use crate::exec::Executor;

/// The MCP protocol version this server speaks when the client does not ask for one.
pub const PROTOCOL: &str = "2025-06-18";

/// One server over one executor.
#[derive(Debug)]
pub struct McpServer {
    pub exec: Executor,
    nonce: String,
    /// Log events already announced as notifications.
    announced: Seq,
}

fn reply(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

impl McpServer {
    #[must_use]
    pub fn new(exec: Executor) -> McpServer {
        let nonce = format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis()) ^ u128::from(std::process::id()));
        McpServer { exec, nonce, announced: Seq(0) }
    }

    fn active_run(&self) -> Option<RunId> {
        let id = self.exec.space()?;
        let o = self.exec.hx.open(&id).ok()?;
        o.space.db.meta("run.active").ok().flatten().and_then(|r| RunId::parse(&r).ok())
    }

    /// Handle one JSON-RPC message; `None` for notifications.
    pub fn handle(&mut self, msg: &Value) -> Option<Value> {
        let method = msg.get("method").and_then(Value::as_str).unwrap_or_default();
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let id = id?;
        Some(match method {
            "initialize" => {
                let v = params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL);
                reply(
                    &id,
                    json!({
                        "protocolVersion": v,
                        "capabilities": { "tools": { "listChanged": false }, "resources": { "listChanged": false }, "logging": {} },
                        "serverInfo": { "name": "cue", "version": env!("CARGO_PKG_VERSION") },
                        "instructions": "cue edits one video document through 11 verbs. Every verb is atomic and undoable. On status awaiting_user, end your turn."
                    }),
                )
            }
            "ping" => reply(&id, json!({})),
            "tools/list" => {
                let tools: Vec<Value> = tool_defs()
                    .into_iter()
                    .map(|t| json!({ "name": t.name, "description": t.description, "inputSchema": t.input_schema }))
                    .collect();
                reply(&id, json!({ "tools": tools }))
            }
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let raw = match &id {
                    Value::String(s) => s.clone(),
                    v => v.to_string(),
                };
                let call = CallId::parse(&format!("mcp-{}-{}", self.nonce, raw.replace(|c: char| !c.is_ascii_alphanumeric(), "")));
                let Ok(call) = call else { return Some(error(&id, -32602, "bad request id")) };
                let run = self.active_run();
                let env = self.exec.call(run.as_ref(), None, &call, &name, args, true);
                let text = serde_json::to_string(&env).unwrap_or_default();
                reply(&id, json!({ "content": [{ "type": "text", "text": text }], "isError": !env.ok }))
            }
            "resources/list" => {
                let mut list = Vec::new();
                if let Some(s) = self.exec.space() {
                    for (r, d) in [("beats", "beat records"), ("storyboard", "storyboard.kdl"), ("doc", "scene.kdl"), ("style", "style.cue")] {
                        list.push(json!({ "uri": format!("cue://space/{s}/{r}"), "name": r, "description": d, "mimeType": "text/plain" }));
                    }
                }
                reply(&id, json!({ "resources": list }))
            }
            "resources/read" => {
                let uri = params.get("uri").and_then(Value::as_str).unwrap_or_default();
                match self.read_resource(uri) {
                    Ok(text) => reply(&id, json!({ "contents": [{ "uri": uri, "mimeType": "text/plain", "text": text }] })),
                    Err(e) => error(&id, -32002, &e),
                }
            }
            "resources/templates/list" | "prompts/list" => reply(&id, json!({ "resourceTemplates": [], "prompts": [] })),
            "logging/setLevel" => reply(&id, json!({})),
            other => error(&id, -32601, &format!("method not found: {other}")),
        })
    }

    fn read_resource(&self, uri: &str) -> Result<String, String> {
        let body = uri.strip_prefix("cue://space/").ok_or("cue resources are cue://space/<id>/…")?;
        let (sid, what) = body.split_once('/').ok_or("cue://space/<id>/<beats|storyboard|doc|style|spill/sha>")?;
        let o = self.exec.hx.open(sid).map_err(|e| e.to_string())?;
        let file = |f: &str| o.space.read(f).map_err(|e| e.to_string()).map(Option::unwrap_or_default);
        match what {
            "beats" => Ok(self.exec.hx.records(&o).map_err(|e| e.hint)?.iter().map(|r| r.compact()).collect::<Vec<_>>().join("\n")),
            "storyboard" => file("storyboard.kdl"),
            "doc" => file("scene.kdl"),
            "style" => file("style.cue"),
            s if s.starts_with("spill/") => {
                let sha = &s[6..];
                if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
                    return Err("a spill is 64 hex chars".into());
                }
                std::fs::read_to_string(o.space.path(".cue/spill").join(format!("{sha}.json"))).map_err(|e| e.to_string())
            }
            other => Err(format!("no resource {other}")),
        }
    }

    /// Notifications for what the log gained since the last call: job progress, findings,
    /// taste commits (03 §7).
    pub fn notifications(&mut self) -> Vec<Value> {
        let Some(sid) = self.exec.space() else { return vec![] };
        let Ok(o) = self.exec.hx.open(&sid) else { return vec![] };
        let Ok(evs) = o.space.db.events_after(self.announced) else { return vec![] };
        let mut out = Vec::new();
        for e in &evs {
            let data = match &e.payload {
                LogKind::Job { job, verb, done } => {
                    let kind = match (verb.as_str(), done) {
                        ("index", true) => "index.ready",
                        ("index", false) => "index.progress",
                        (_, _) => "render.progress",
                    };
                    let result = o.space.db.meta(&format!("job.{job}")).ok().flatten().and_then(|s| serde_json::from_str::<Value>(&s).ok());
                    json!({ "kind": kind, "job": job.as_str(), "done": done, "result": result })
                }
                LogKind::Findings { findings } => json!({ "kind": "critic.findings", "findings": findings }),
                _ => continue,
            };
            out.push(json!({ "jsonrpc": "2.0", "method": "notifications/message", "params": { "level": "info", "logger": "cue", "data": data } }));
        }
        if let Some(l) = evs.last() {
            self.announced = l.seq;
        }
        out
    }

    /// Serve until stdin closes; background jobs are finished before exit.
    pub fn serve(&mut self, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
        if let Some(sid) = self.exec.space()
            && let Ok(o) = self.exec.hx.open(&sid)
        {
            self.announced = o.space.db.last_seq().unwrap_or(Seq(0));
        }
        for line in input.lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(e) => {
                    writeln!(output, "{}", error(&Value::Null, -32700, &format!("parse error: {e}")))?;
                    output.flush()?;
                    continue;
                }
            };
            if let Some(r) = self.handle(&msg) {
                writeln!(output, "{r}")?;
            }
            for n in self.notifications() {
                writeln!(output, "{n}")?;
            }
            output.flush()?;
        }
        self.exec.join_workers();
        Ok(())
    }
}
