#!/usr/bin/env node
import { register } from "tsx/esm/api";
register();
process.argv[1] = "cue-mcp";
await import("../src/mcp.ts");
