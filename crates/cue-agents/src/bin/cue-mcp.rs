//! `cue-mcp`: cue's MCP server over stdio (03 §7), spawned by an ACP agent from
//! `session/new` → `mcpServers`. `--space <id>` names the space the session acts in (a draft
//! that `clone` adopts, or an existing space); paths come from the environment ([`Paths`]).
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;

use cue_agents::exec::Executor;
use cue_agents::mcp::McpServer;
use cue_agents::paths::Paths;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let space = args.iter().position(|a| a == "--space").and_then(|i| args.get(i + 1)).cloned();
    let hx = match Paths::from_env().harness() {
        Ok(h) => Arc::new(h),
        Err(e) => {
            eprintln!("cue-mcp: {e}");
            std::process::exit(2);
        }
    };
    let mut server = McpServer::new(Executor::new(hx.clone(), space, cue_harness::critic::gates_from_env(hx)));
    let stdin = std::io::stdin();
    if let Err(e) = server.serve(stdin.lock(), std::io::stdout()) {
        eprintln!("cue-mcp: {e}");
        std::process::exit(1);
    }
}
