import {describe,expect,it} from "vitest";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {createServer} from "../src/mcp.js";
import {run} from "../src/media/ffprobe.js";
import {REPO} from "./proof-project.js";

describe("compact CLI and MCP discovery",()=>{
  it("advertises the same tools and returns identical JSON for schemas and errors",async()=>{
    const [clientSide,serverSide]=InMemoryTransport.createLinkedPair();
    const client=new Client({name:"cue-tests",version:"0.3.0"});
    const server=createServer();
    const cli=async(name:string,args:object={})=>{
      const {stdout,code}=await run(process.execPath,["--import","tsx","src/cli.ts",name,"--json",JSON.stringify(args)],{cwd:REPO,allowFail:true});
      return {code,body:JSON.parse(stdout.toString("utf8"))};
    };
    try{
      await server.connect(serverSide);
      await client.connect(clientSide);
      const tools=(await client.listTools()).tools;
      expect((await cli("tools")).body).toEqual(tools);
      for(const tool of ["text_and_captions","project_and_export","invalid_tool_name"]){
        const args={name:tool};
        const answer=await client.callTool({name:"get_tool_schema",arguments:args});
        const result=await cli("get_tool_schema",args);
        const blocks=answer.content as {type:string;text:string}[];
        expect(blocks[0].type).toBe("text");
        expect(JSON.parse(blocks[0].text)).toEqual(result.body);
        if(tool==="invalid_tool_name"){
          expect(answer.isError).toBe(true);
          expect(result.code).toBe(1);
          expect(result.body.ok).toBe(false);
        }else{
          expect(result.code).toBe(0);
          expect(answer.structuredContent).toEqual(result.body);
        }
      }
    }finally{await client.close();await server.close();}
  },120_000);
});
