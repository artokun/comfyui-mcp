// Process boundary test: this script stands in for the app-server. The original
// writer never changes its catalog, even when ordinary reload reports success.
// Only an independent listing and the new process see the healthy wrappers.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CodexBackend } from "../../orchestrator/codex-backend.js";
import type { AgentEvent } from "../../orchestrator/agent-backend.js";

const mock = String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const scenario = readFileSync("mode", "utf8");
const first = !existsSync("requests");
const record = x => appendFileSync("requests",x+"\n");
record(first ? "first" : "replacement");
const send = m => process.stdout.write(JSON.stringify(m)+"\n");
const id = "thread-original";
const good = { panel_graph_outline:{}, panel_set_widget:{} };
const gateway = scenario.startsWith('gateway-');
let reads = 0;
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const msg=JSON.parse(line);
  if (msg.id === undefined) continue;
  const {method, params} = msg;
  const reply = result => send({ id: msg.id, result });
  switch (method) {
    case 'initialize': reply({}); break;
    case 'account/read': reply({ requiresOpenaiAuth:false }); break;
    case 'model/list': reply({ data:[] }); break;
    case 'thread/start': record('start'); reply({ thread:{ id } }); break;
    case 'thread/resume':
      record('resume '+params.threadId);
      reply({thread:{id:scenario==='mismatch'?'other-thread':id}});
      break;
    case 'thread/loaded/list':
      reply({data:scenario==='shared'?[id,'another']:[id]}); break;
    case 'thread/read':
      reply({thread:{id, path:'session', ephemeral:scenario==='ephemeral',
        status:{type:scenario==='active'?'active':'idle'}}});
      break;
    case 'turn/start':
      record('input '+params.threadId+' '+params.input[0].text);
      const tid = 'turn-'+(++turn);
      reply({turn:{id:tid}});
      send({method:'turn/completed',params:{threadId:id,turn:{id:tid,status:'completed'}}});
      break;
    case 'mcpServerStatus/list': {
      const independent = !params.threadId;
      if (independent) record('probe '+params.serverName);
      if (scenario.startsWith('startup-')) {
        const data = [
          {name:'comfyui',runtimeStatus:'connected',toolsError:null,tools:{call_tool:{},list_tools:{}}},
          {name:'panel',runtimeStatus:'connected',toolsError:null,tools:good},
          {name:'history',runtimeStatus:'connected',toolsError:null,tools:{history_status:{}}},
        ];
        if (turn) { reply({data}); break; }
        record('discovery '+params.threadId+' '+params.detail);
        if (scenario === 'startup-unsupported') {
          send({id:msg.id,error:{code:-32601,message:'status unavailable'}});
        } else {
          setTimeout(() => { record('ready'); reply({data}); }, 40);
        }
        break;
      }
      if (gateway) {
        if (!independent) reads++;
        const stale = independent
          ? scenario === 'gateway-unavailable'
          : scenario === 'gateway-unverified' ||
            (first && !(scenario === 'gateway-recovered' && reads > 1));
        const tools = stale ? { list_tools:{} } : { list_tools:{}, call_tool:{} };
        const data = [{name:'comfyui',runtimeStatus:independent?null:'connected',toolsError:null,tools}];
        const panelTools = !first && scenario === 'gateway-panel-lost' ? {} : good;
        if (!independent) data.push({name:'panel',runtimeStatus:'connected',toolsError:null,tools:panelTools});
        if (!independent && scenario === 'gateway-foreign') {
          data.push({name:'extra',runtimeStatus:'connected',toolsError:null,tools:{}});
        }
        reply({data,nextCursor:null});
        break;
      }
      const stale = independent ? scenario==='disabled' : first || scenario==='unverified';
      const tools = stale ? (scenario==='partial'?{panel_graph_outline:{}}:{}) : good;
      const data = [{name:'panel',runtimeStatus:independent?null:'connected',toolsError:null,tools}];
      if(scenario==='foreign')data.push({name:'other',runtimeStatus:'connected',toolsError:null,tools:{}});
      reply({data,nextCursor:null});
      break;
    }
    case 'config/mcpServer/reload': record('reload'); reply({}); break;
    default: record('unexpected '+method); reply({});
  }
}
`;

async function scenario(mode: string, resume?: string) {
  const dir = mkdtempSync(join(tmpdir(), "codex-reconnect-"));
  const bin = join(dir, "codex.mjs");
  writeFileSync(bin, mock);
  writeFileSync(join(dir, "mode"), mode);
  let checks = 0;
  const backend = new CodexBackend({
    cwd: dir,
    mcpServers: {
      panel: { transport: "http", url: "http://127.0.0.1:9198/tab" },
      ...(/^(gateway|startup)-/.test(mode) ? { comfyui: { transport: "stdio" as const, command: "node" } } : {}),
    },
    requiredMcpTools: {
      panel: ["panel_graph_outline", "panel_set_widget"],
      ...(/^(gateway|startup)-/.test(mode) ? { comfyui: ["call_tool", "list_tools"] } : {}),
    },
    canResumeAfterCatalogLoss: (id) => {
      if (mode === "startup-busy") return false;
      checks++;
      return id === "thread-original" && mode !== "busy" && mode !== "gateway-busy" &&
        !(mode === "changed" && checks > 2);
    },
  });
  Object.assign(backend, { bin });
  async function* channel() {
    if (mode.startsWith("startup-")) appendFileSync(join(dir, "requests"), "dequeue\n");
    for (const text of ["one","two","three"]) yield { text };
  }
  const events: AgentEvent[] = [];
  try {
    for await (const ev of backend.run({ channel: channel(), resume })) events.push(ev);
    const rows = readFileSync(join(dir, "requests"), "utf8").trim().split("\n");
    return { rows, events, messages: events.flatMap((ev) => ev.type === "error" ? [ev.message] : []) };
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([
  ["startup-fresh", undefined],
  ["startup-resume", "thread-original"],
  ["startup-busy", "thread-original"],
])("#2139 waits for the thread's tool discovery before pulling its first input (%s)", async (mode, resume) => {
  const { rows, messages } = await scenario(mode, resume);
  expect(rows).toEqual([
    "first", resume ? "resume thread-original" : "start",
    "discovery thread-original toolsAndAuthOnly", "ready", "dequeue",
    "input thread-original one", "input thread-original two", "input thread-original three",
  ]);
  expect(messages).toEqual([]);
}, 20_000);

it("#2139 an unavailable status method still lets the first turn through exactly once", async () => {
  const { rows, messages } = await scenario("startup-unsupported");
  expect(rows).toEqual([
    "first", "start", "discovery thread-original toolsAndAuthOnly", "dequeue",
    "input thread-original one", "input thread-original two", "input thread-original three",
  ]);
  expect(messages).toEqual([]);
}, 20_000);

it.each(["empty", "partial"])("resumes the same thread after verified %s catalog loss, with no turn replay", async (mode) => {
  const { rows, messages } = await scenario(mode);
  expect(rows).toEqual([
    "first", "start", "input thread-original one", "reload", "input thread-original two",
    "probe panel", "replacement", "resume thread-original", "input thread-original three",
  ]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatch(/reconnect brought it back/);
}, 20_000);

it.each(["busy", "disabled", "foreign", "shared", "ephemeral", "active", "changed"])(
  "keeps the current writer when recovery is unsafe or unproven (%s)", async (mode) => {
    const { rows, messages } = await scenario(mode);
    expect(rows.filter((s) => s.startsWith("input "))).toHaveLength(3);
    expect(rows.filter((s) => s === "reload")).toHaveLength(1);
    expect(rows.some((s) => s.startsWith("resume "))).toBe(false);
    if (mode !== "changed") expect(rows).not.toContain("replacement");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/did not bring it back/);
  }, 20_000,
);

it("rejects a resume onto another thread before sending the next input", async () => {
  const { rows, messages } = await scenario("mismatch");
  expect(rows.at(-1)).toBe("resume thread-original");
  expect(messages.join(" ")).not.toMatch(/reconnect brought it back/);
}, 20_000);

it("never calls a fresh process alone a recovery", async () => {
  const { rows, messages } = await scenario("unverified");
  expect(rows.filter((s) => s === "replacement")).toHaveLength(1);
  expect(messages.join(" ")).not.toMatch(/reconnect brought it back/);
}, 20_000);

it("#2139 restores a missing call_tool before consuming the first input on an idle resumed thread", async () => {
  const { rows, messages } = await scenario("gateway-resumed", "thread-original");
  expect(rows).toEqual([
    "first", "resume thread-original", "probe comfyui", "replacement", "resume thread-original",
    "input thread-original one", "input thread-original two", "input thread-original three",
  ]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatch(/reconnect brought it back/);
}, 20_000);

it("#2139 a connected but stale gateway does not cost another turn", async () => {
  const { rows, messages } = await scenario("gateway-dropped");
  expect(rows).toEqual([
    "first", "start", "input thread-original one", "probe comfyui", "replacement", "resume thread-original",
    "input thread-original two", "input thread-original three",
  ]);
  expect(messages).toHaveLength(1);
}, 20_000);

it("#2139 does not replace the client when the thread inventory catches up during discovery", async () => {
  const { rows } = await scenario("gateway-recovered", "thread-original");
  expect(rows).not.toContain("replacement");
  expect(rows).not.toContain("reload");
  expect(rows.filter((row) => row.startsWith("input "))).toHaveLength(3);
}, 20_000);

it.each(["gateway-unavailable", "gateway-unverified", "gateway-busy", "gateway-foreign"])(
  "#2139 no repeated replacement or success claim on %s", async (mode) => {
    const { rows, messages } = await scenario(mode);
    expect(rows.filter((row) => row === "replacement")).toHaveLength(mode === "gateway-unverified" ? 1 : 0);
    expect(rows.filter((row) => row.startsWith("input "))).toHaveLength(3);
    expect(messages).toHaveLength(1);
    expect(messages.join(" ")).not.toMatch(/reconnect brought it back/);
  }, 20_000,
);

it("#2139 cannot confirm a repaired gateway at the cost of losing the panel", async () => {
  const { rows, messages } = await scenario("gateway-panel-lost");
  expect(rows.filter((s) => s === "replacement")).toHaveLength(1);
  expect(messages[0]).not.toMatch(/reconnect brought it back/);
}, 20_000);
