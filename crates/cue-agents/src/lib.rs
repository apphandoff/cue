//! # cue-agents
//!
//! The production harness around the main model (03 §9–14):
//!
//! - [`exec`]: the self-repairing tool executor (validate, loop guard, atomic execute, jobs,
//!   head/tail budget with `.cue/spill/`, idempotent per `call_id`)
//! - [`project`]: the pure wire projection of the canonical log, with two-tier compaction
//! - [`runs`]: the Run FSM driver (persisted transitions, abort, orphan repair, gates)
//! - [`events`]: the resumable `CueEvent` stream (replay after `seq`, snapshot on a gap)
//! - [`mcp`]: the MCP server exposing the 11 verbs, resources and notifications
//! - [`acp`]: the ACP client (`agy acp`, `claude-agent-acp`, any ACP agent)
//! - [`native`]: the native OpenAI-compatible loop (Groq key pool, DeepSeek, any API)
//! - [`providers`]: provider manifests (`providers/*.toml`)
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]
#![allow(clippy::result_large_err)]

pub mod exec;
pub mod project;
pub mod events;
pub mod mcp;
pub mod paths;
pub mod acp;
pub mod native;
pub mod providers;
pub mod reverse;
pub mod runs;
