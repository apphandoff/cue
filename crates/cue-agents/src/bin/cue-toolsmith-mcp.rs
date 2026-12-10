//! Stdio MCP for a single ACP Toolsmith session. The editor server remains separate.
#![deny(clippy::todo, clippy::unimplemented)]
use cue_agents::reverse::ToolsmithSession;
use cue_reverse::{Forge, Step};
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    io::{BufRead, Write},
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = std::env::args_os().nth(1).ok_or("cue-toolsmith-mcp SESSION.json")?;
    let config: ToolsmithSession = serde_json::from_slice(&std::fs::read(config)?)?;
    let mut results = OpenOptions::new().append(true).open(&config.results)?;
    let mut remaining = config.budget;
    let mut forge = Forge::open(config.paths, config.name)?;
    forge.measured = config.measured;
    let mut closed = false;
    let tools: Vec<_> = cue_reverse::tool_defs()
        .into_iter()
        .map(|x| {
            json!({
                "name":x.name,"description":x.description,"inputSchema":x.input_schema
            })
        })
        .collect();
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                writeln!(
                    out,
                    "{}",
                    json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"invalid JSON"}})
                )?;
                continue;
            }
        };
        let Some(id) = request.get("id") else { continue };
        let params = &request["params"];
        let answer = match request["method"].as_str() {
            Some("initialize") => Ok(json!({"protocolVersion":match params["protocolVersion"].as_str(){
                Some("2025-03-26")=>"2025-03-26",Some("2025-06-18")=>"2025-06-18",_=>"2024-11-05"
            },"capabilities":{"tools":{}},"serverInfo":{"name":"cue-toolsmith","version":env!("CARGO_PKG_VERSION")}})),
            Some("ping") => Ok(json!({})),
            Some("tools/list") => Ok(json!({"tools":tools})),
            Some("tools/call") => {
                let name = params["name"].as_str().unwrap_or_default();
                let empty = json!({});
                match cue_reverse::run::step_of(name, params.get("arguments").unwrap_or(&empty)) {
                    Ok(Step::Finish) => {
                        closed = true;
                        Ok(json!({"content":[{"type":"text","text":"Finished forging."}]}))
                    }
                    Ok(Step::Call(call)) if remaining > 0 && !closed => {
                        if let cue_contracts::reverse::ToolsmithCall::Measure { input } = call.as_ref()
                            && !forge.measured.iter().any(|item| item.input == *input)
                        {
                            Err((-32602, "measure requires a reference declared in this run"))
                        } else {
                            remaining -= 1;
                            let result = forge.call(&call);
                            serde_json::to_writer(&mut results, &result)?;
                            writeln!(results)?;
                            results.flush()?;
                            let mut content = vec![json!({"type":"text","text":serde_json::to_string(&result)?})];
                            for frame in &result.frames {
                                content.push(json!({"type":"image","mimeType":"image/png","data":base64::encode(std::fs::read(frame)?)}));
                            }
                            Ok(json!({"content":content,"isError":!result.ok}))
                        }
                    }
                    Ok(Step::Call(_)) => {
                        Err((-32602, "the Toolsmith call budget is spent or the session has finished"))
                    }
                    _ => Err((-32602, "unknown tool or invalid tool arguments")),
                }
            }
            _ => Err((-32601, "unknown MCP method")),
        };
        let response = match answer {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err((code, message)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
        };
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    Ok(())
}
