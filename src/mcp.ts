#!/usr/bin/env node
// cue v0.2 MCP server (stdio). Exposes exactly the tools in src/tools.ts with JSON Schemas generated from their Zod inputs.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EditError } from "./ops.js";
import { TOOLS, callTool, shutdown } from "./tools.js";

export function createServer(): Server {
  const server = new Server({ name: "cue", version: "0.2.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => {
      const schema = z.toJSONSchema(t.input as z.ZodType, { target: "draft-7", io: "input" }) as Record<string, unknown>;
      delete schema.$schema;
      return { name: t.name, description: t.description, inputSchema: { type: "object" as const, ...schema } };
    }),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const result = await callTool(req.params.name, req.params.arguments ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], structuredContent: result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : undefined };
    } catch (e) {
      const body: Record<string, unknown> = { ok: false, error: (e as Error).message };
      if (e instanceof EditError) { body.op_index = e.op_index; body.op = e.op_name; body.rolled_back = true; }
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
    }
  });
  return server;
}

const isMain = process.argv[1] && /mcp\.(ts|js)$|cue-mcp(\.js)?$/.test(process.argv[1]);
if (isMain) {
  const server = createServer();
  const close = async () => { await shutdown(); await server.close(); process.exit(0); };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  server.connect(new StdioServerTransport()).catch((e) => { process.stderr.write(`${(e as Error).stack}\n`); process.exit(1); });
}
