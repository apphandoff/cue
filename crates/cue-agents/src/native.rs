//! The native loop's model client (03 §8): an OpenAI-compatible chat-completions client with
//! tool calling, for API-key models that have no agent CLI (Groq, DeepSeek, any future one).
//! cue owns this loop: the run driver builds the wire projection (03 §11), sends it as one
//! [`TurnInput::Projection`], executes the returned tool calls through the executor and
//! compacts (03 §13). Keys go through the multi-key failover pool ([`GroqPool`]): rotation on
//! 429 with the provider's own reset hints, retirement on 401/403.
//!
//! Keys come from the environment, never from a model's context: `GROQ_API_KEYS` /
//! `GROQ_API_KEY` / `~/.cue/groq-keys` for `groq`, `<ID>_API_KEYS` / `<ID>_API_KEY` for any
//! other native provider.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use async_trait::async_trait;
use cue_contracts::cfg::provider::ProviderManifest;
use cue_contracts::critic::Health;
use cue_contracts::ids::{CallId, MsgId, ProviderId};
use cue_contracts::run::StopReason;
use cue_contracts::traits::{MainProvider, ProviderError, ProviderSession, SessionConfig, TurnEnd, TurnInput, TurnSink};
use cue_contracts::verbs::tool_defs;
use cue_index::groq::{self, GroqError, GroqPool};
use serde_json::{Value, json};

use crate::project::to_openai;

/// Completion budget per turn.
pub const MAX_COMPLETION_TOKENS: u32 = 4096;

/// The keys a native provider has, in order.
#[must_use]
pub fn keys_for(id: &str) -> Vec<String> {
    if id == "groq" {
        return groq::keys_from_env();
    }
    let up = id.to_ascii_uppercase().replace('-', "_");
    let mut keys: Vec<String> = Vec::new();
    for var in [format!("{up}_API_KEYS"), format!("{up}_API_KEY")] {
        if let Ok(v) = std::env::var(&var) {
            for k in v.split([',', ';', '\n', ' ']).map(str::trim).filter(|k| !k.is_empty()) {
                if !keys.iter().any(|x| x == k) {
                    keys.push(k.to_owned());
                }
            }
        }
    }
    keys
}

/// The tools as OpenAI function definitions.
#[must_use]
pub fn openai_tools() -> Value {
    openai_tools_of(tool_defs())
}

/// Any tool list (a session's own, e.g. the Toolsmith's) in the OpenAI function format.
#[must_use]
pub fn openai_tools_of(tools: Vec<cue_contracts::verbs::ToolDef>) -> Value {
    Value::Array(
        tools
            .into_iter()
            .map(|t| json!({ "type": "function", "function": { "name": t.name, "description": t.description, "parameters": t.input_schema } }))
            .collect(),
    )
}

fn map(e: GroqError) -> ProviderError {
    match e {
        GroqError::NoKeys | GroqError::Auth => ProviderError::AuthRequired,
        GroqError::Offline(s) => ProviderError::Retryable(s),
        GroqError::RateLimited { retry_after_s } => ProviderError::Retryable(format!("rate-limited for {retry_after_s:.0} s")),
        GroqError::TooLarge(_) => ProviderError::ContextOverflow,
        GroqError::Api(s) => {
            let l = s.to_ascii_lowercase();
            if l.contains("context") && (l.contains("length") || l.contains("exceed") || l.contains("too long")) {
                ProviderError::ContextOverflow
            } else if l.contains("503") || l.contains("502") || l.contains("overloaded") || l.contains("timeout") {
                ProviderError::Retryable(s)
            } else {
                ProviderError::Fatal(s)
            }
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One chat-completions API as a [`MainProvider`].
#[derive(Debug)]
pub struct NativeProvider {
    pub manifest: ProviderManifest,
    pool: Option<GroqPool>,
    /// Per session: the model, and its tools in the wire format (cue's verbs unless the
    /// session brought its own).
    sessions: Mutex<HashMap<String, (String, Value)>>,
    cancelled: AtomicBool,
    nonce: String,
    n: AtomicU64,
}

/// Parse one chat-completions answer into the turn's end (text streamed to the sink first).
pub fn parse_completion(v: &Value, msg: MsgId, sink: &dyn TurnSink) -> Result<TurnEnd, ProviderError> {
    let choice = v.pointer("/choices/0").ok_or_else(|| ProviderError::Fatal(format!("no choices in {v}")))?;
    let m = &choice["message"];
    if let Some(t) = m.get("content").and_then(Value::as_str) {
        let t = groq::strip_think(t);
        if !t.is_empty() {
            sink.text_delta(&msg, &t);
        }
    }
    let mut tool_calls = Vec::new();
    for c in m.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
        let raw = c.get("id").and_then(Value::as_str).unwrap_or_default();
        let s: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
        let id = CallId::parse(&s).map_err(|e| ProviderError::Fatal(format!("tool call id {raw:?}: {e}")))?;
        let name = c.pointer("/function/name").and_then(Value::as_str).unwrap_or_default().to_owned();
        let args_s = c.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}");
        sink.tool_call_start(&id, &name);
        sink.tool_args_delta(&id, args_s);
        // malformed arguments reach the executor as a string, which answers E_ARGS with the
        // parse error: the model repairs it on the next turn (03 §12)
        let args = serde_json::from_str(args_s).unwrap_or_else(|_| Value::String(args_s.to_owned()));
        tool_calls.push((id, name, args));
    }
    let stop = if !tool_calls.is_empty() {
        StopReason::ToolUse
    } else if choice.get("finish_reason").and_then(Value::as_str) == Some("length") {
        StopReason::MaxTokens
    } else {
        StopReason::EndTurn
    };
    let u = |p: &str| v.pointer(p).and_then(Value::as_u64).map_or(0, |x| u32::try_from(x).unwrap_or(u32::MAX));
    Ok(TurnEnd {
        msg,
        stop,
        tool_calls,
        input_tokens: u("/usage/prompt_tokens"),
        cached_tokens: u("/usage/prompt_tokens_details/cached_tokens").max(u("/usage/prompt_cache_hit_tokens")),
        output_tokens: u("/usage/completion_tokens"),
    })
}

impl NativeProvider {
    #[must_use]
    pub fn new(manifest: ProviderManifest) -> NativeProvider {
        let pool = GroqPool::new(keys_for(manifest.provider.id.as_str()));
        let nonce = format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis()) % 0xffff_ffff);
        NativeProvider { manifest, pool, sessions: Mutex::new(HashMap::new()), cancelled: AtomicBool::new(false), nonce, n: AtomicU64::new(0) }
    }

    fn endpoint(&self) -> Result<String, ProviderError> {
        self.manifest.provider.endpoint.clone().ok_or_else(|| ProviderError::Fatal(format!("{} has no endpoint", self.manifest.provider.id)))
    }

    fn model(&self, asked: Option<&str>) -> Result<String, ProviderError> {
        let p = &self.manifest.provider;
        asked.map(str::to_owned).or_else(|| p.default_model.clone()).or_else(|| p.models.first().cloned()).ok_or_else(|| ProviderError::Fatal(format!("{} lists no model", p.id)))
    }
}

#[async_trait]
impl MainProvider for NativeProvider {
    fn id(&self) -> &ProviderId {
        &self.manifest.provider.id
    }

    fn auth_methods(&self) -> Vec<String> {
        self.manifest.provider.auth.clone()
    }

    async fn authenticate(&self, _method: &str) -> Result<(), ProviderError> {
        // api_key: the key is set outside cue's model surface; "authenticating" is checking it
        let (_, usable) = self.pool.as_ref().map_or((0, 0), GroqPool::size);
        if usable == 0 { Err(ProviderError::AuthRequired) } else { Ok(()) }
    }

    async fn start_session(&self, cfg: SessionConfig) -> Result<ProviderSession, ProviderError> {
        if self.pool.is_none() {
            return Err(ProviderError::AuthRequired);
        }
        let model = self.model(cfg.model.as_deref())?;
        let id = format!("n-{}-{}", self.nonce, self.n.fetch_add(1, Ordering::SeqCst));
        let tools = if cfg.tools.is_empty() { openai_tools() } else { openai_tools_of(cfg.tools) };
        lock(&self.sessions).insert(id.clone(), (model, tools));
        Ok(ProviderSession { provider: self.manifest.provider.id.clone(), id })
    }

    async fn turn(&self, session: &ProviderSession, input: TurnInput, sink: &dyn TurnSink) -> Result<TurnEnd, ProviderError> {
        let TurnInput::Projection(msgs) = input else {
            return Err(ProviderError::Fatal("the native loop sends the projected conversation, not a bare prompt".into()));
        };
        let pool = self.pool.as_ref().ok_or(ProviderError::AuthRequired)?;
        let (model, tools) =
            lock(&self.sessions).get(&session.id).cloned().ok_or_else(|| ProviderError::Fatal("unknown session".into()))?;
        self.cancelled.store(false, Ordering::SeqCst);
        let body = json!({
            "model": model,
            "messages": to_openai(&msgs),
            "tools": tools,
            "tool_choice": "auto",
            "temperature": 0.3,
            "max_completion_tokens": MAX_COMPLETION_TOKENS,
        });
        let bytes = serde_json::to_vec(&body).map_err(|e| ProviderError::Fatal(e.to_string()))?;
        let url = format!("{}/chat/completions", self.endpoint()?.trim_end_matches('/'));
        let agent = groq::agent(300);
        let text = pool
            .call(|key| {
                let resp = agent.post(&url).header("authorization", &format!("Bearer {key}")).header("content-type", "application/json").send(bytes.as_slice()).map_err(groq::transport)?;
                groq::reply(resp)
            })
            .map_err(map)?;
        if self.cancelled.swap(false, Ordering::SeqCst) {
            return Err(ProviderError::Cancelled);
        }
        let v: Value = serde_json::from_str(&text).map_err(|e| ProviderError::Fatal(format!("answer: {e}")))?;
        let msg = MsgId::parse(&format!("a-{}-{}", self.nonce, self.n.fetch_add(1, Ordering::SeqCst))).map_err(|e| ProviderError::Fatal(e.to_string()))?;
        parse_completion(&v, msg, sink)
    }

    async fn cancel(&self, _session: &ProviderSession) {
        // the request in flight is dropped on return: its answer is discarded, never applied
        self.cancelled.store(true, Ordering::SeqCst);
    }

    async fn health(&self) -> Health {
        match self.pool.as_ref().map(GroqPool::size) {
            Some((_, u)) if u > 0 => Health::Ok,
            Some(_) => Health::AuthExpired,
            None => Health::Unavailable { reason: format!("no {} API key", self.manifest.provider.id) },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Rec(Mutex<Vec<String>>);
    impl TurnSink for Rec {
        fn text_delta(&self, _: &MsgId, t: &str) {
            lock(&self.0).push(format!("text:{t}"));
        }
        fn tool_call_start(&self, c: &CallId, n: &str) {
            lock(&self.0).push(format!("tool:{c}:{n}"));
        }
        fn tool_args_delta(&self, _: &CallId, j: &str) {
            lock(&self.0).push(format!("args:{j}"));
        }
        fn permission(&self, _: &str, _: &[String]) -> Option<String> {
            None
        }
    }

    #[test]
    fn parses_tool_calls_and_usage() {
        let v = json!({
            "choices": [{ "finish_reason": "tool_calls", "message": { "content": "<think>x</think>Placing it.", "tool_calls": [
                { "id": "call_9a", "type": "function", "function": { "name": "place", "arguments": "{\"beat\":\"b06\"}" } },
                { "id": "call_9b", "type": "function", "function": { "name": "look", "arguments": "{bad" } }
            ]}}],
            "usage": { "prompt_tokens": 1200, "completion_tokens": 40, "prompt_tokens_details": { "cached_tokens": 1024 } }
        });
        let rec = Rec::default();
        let msg = MsgId::parse("a-1").unwrap_or_else(|_| unreachable!());
        let end = parse_completion(&v, msg, &rec).unwrap_or_else(|e| unreachable!("{e}"));
        assert_eq!(end.stop, StopReason::ToolUse);
        assert_eq!(end.tool_calls.len(), 2);
        assert_eq!(end.tool_calls[0].2, json!({"beat": "b06"}));
        assert_eq!(end.tool_calls[1].2, json!("{bad"));
        assert_eq!((end.input_tokens, end.cached_tokens, end.output_tokens), (1200, 1024, 40));
        assert_eq!(lock(&rec.0)[0], "text:Placing it.");
        assert!(openai_tools().as_array().is_some_and(|a| a.len() == 11));
    }
}
