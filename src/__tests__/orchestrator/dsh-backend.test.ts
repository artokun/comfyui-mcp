import { it, expect, vi } from "vitest";
import { DshBackend, dshMcpServers } from "../../orchestrator/dsh-backend.js";
const A = '["provider","a"]',
  B = '["provider","b"]';
function fixture({
  catalogProbe = false,
  failFirstProbe = false,
  emptyFirstProbe = false,
  fail = false,
  failOnce = false,
  send = undefined as
    undefined | ((command: Record<string, unknown>) => Promise<unknown>),
  duringPrompt = undefined as
    undefined | ((permission: any, signal: AbortSignal) => Promise<void>),
  resumeFails = false,
  resumeFailsOnce = false,
  systemAppend = "",
  usageEvents = [] as Array<{ used: number; size: number; sessionId?: string }>,
  noticeEvents = [] as any[],
  failAfterNotices = false,
} = {}) {
  const calls: any[] = [];
  const connections: any[] = [];
  const statuses: any[] = [];
  const connect = async (_: unknown, model = A, permission?: any) => {
    const abort = new AbortController();
    let selected = model;
    const options = () => [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: selected,
        options: [
          { value: A, name: "A" },
          { value: B, name: "B" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Effort",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const c: any = {
      info: {
        agentCapabilities: { promptCapabilities: { image: model === B } },
      },
      close: async () => {
        c.closed = true;
        abort.abort();
      },
      rpc: {
        signal: abort.signal,
        newSession: async (p: any) => {
          calls.push(["new", p]);
          if (connections.length === 1) {
            if (failFirstProbe) throw Error("agent unavailable");
            if (emptyFirstProbe)
              return { sessionId: "empty", configOptions: [] };
          }
          return { sessionId: "original", configOptions: options() };
        },
        resumeSession: async (p: any) => {
          calls.push(["resume", p]);
          if (resumeFails) throw Error("missing session");
          if (resumeFailsOnce) {
            resumeFailsOnce = false;
            throw Error("profile busy");
          }
          return { configOptions: options() };
        },
        closeSession: async (p: any) => {
          calls.push(["closeSession", p]);
          return {};
        },
        setSessionConfigOption: async (p: any) => {
          calls.push(["select", p]);
          if (p.configId === "model") selected = p.value;
          return { configOptions: options() };
        },
        cancel: async () => {
          calls.push(["cancel"]);
        },
        prompt: async (p: any) => {
          calls.push(["prompt", p]);
          if (fail || failOnce) {
            failOnce = false;
            abort.abort();
            throw Error("ACP connection closed");
          }
          for (const usage of usageEvents)
            c.onUpdate?.({
              sessionId: usage.sessionId ?? p.sessionId,
              update: { sessionUpdate: "usage_update", ...usage },
            });
          for (const update of noticeEvents)
            c.onUpdate?.({ sessionId: p.sessionId, update });
          await duringPrompt?.(permission, abort.signal);
          if (failAfterNotices) throw Error("Interrupted test turn");
          if (!noticeEvents.length)
            c.onUpdate?.({
              sessionId: p.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "OK" },
              },
            });
          return { stopReason: "end_turn" };
        },
      },
    };
    connections.push(c);
    return c;
  };
  const backend = new DshBackend({
    catalogProbe,
    cwd: process.cwd(),
    initialRoute: A,
    send,
    systemAppend,
    installation: {
      command: "node",
      args: [],
      home: process.cwd(),
      source: "configured",
    },
    connect: connect as any,
  });
  return { backend, calls, connections, statuses };
}
async function* one() {
  yield { text: "only OK" };
}
const textNotice = (text: string, thought = false) => ({
  sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
  content: { type: "text", text },
});
const toolStart = (id = "tool") => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  title: "read-only fixture",
});
const toolEnd = (id = "tool") => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  status: "completed",
});
async function transcript(noticeEvents: any[], failAfterNotices = false) {
  const f = fixture({ noticeEvents, failAfterNotices }),
    events: any[] = [];
  try {
    for await (const e of f.backend.run({ channel: one(), resume: "original" }))
      events.push(e);
    return events;
  } finally {
    await f.backend.close();
  }
}
it("places the final summary in a new bubble after tool results", async () => {
  const events = await transcript([
    textNotice("inspect", true),
    textNotice("先读取节点。"),
    toolStart(),
    toolEnd(),
    textNotice("验证完毕，已写入。"),
  ]);
  const commits = events.filter((e) => e.type === "assistant");
  expect(commits.map((e) => e.text)).toEqual([
    "先读取节点。",
    "验证完毕，已写入。",
  ]);
  expect(commits[0].id).not.toBe(commits[1].id);
  const finalStart = events.findIndex(
    (e) => e.type === "stream_start" && e.id === commits[1].id,
  );
  expect(finalStart).toBeGreaterThan(
    events.findIndex((e) => e.type === "tool_call" && e.phase === "end"),
  );
  expect(
    events.filter((e) => e.type === "dsh_process").map((e) => e.id),
  ).toEqual([commits[0].id]);
  expect(events.filter((e) => e.type === "result")).toHaveLength(1);
});
it("closes a thought-only bubble before tools without attaching the later summary to it", async () => {
  const events = await transcript([
    textNotice("inspect", true),
    toolStart(),
    toolEnd(),
    textNotice("完成"),
  ]);
  const start = events.find((e) => e.type === "stream_start");
  expect(events.find((e) => e.type === "dsh_thought_end")).toMatchObject({
    id: start.id,
  });
  expect(events.find((e) => e.type === "assistant").id).not.toBe(start.id);
});
it("keeps contiguous text fragments in one bubble and does not duplicate commits for parallel tools", async () => {
  const events = await transcript([
    textNotice("开始"),
    textNotice("检查"),
    toolStart("a"),
    toolStart("b"),
    toolEnd("b"),
    toolEnd("a"),
    textNotice("全部"),
    textNotice("完成"),
  ]);
  expect(
    events.filter((e) => e.type === "assistant").map((e) => e.text),
  ).toEqual(["开始检查", "全部完成"]);
  expect(events.filter((e) => e.type === "stream_start")).toHaveLength(2);
});
it("keeps a normal tool-free answer together", async () => {
  const events = await transcript([
    textNotice("think", true),
    textNotice("A"),
    textNotice("B"),
  ]);
  expect(
    events.filter((e) => e.type === "assistant").map((e) => e.text),
  ).toEqual(["AB"]);
  expect(events.filter((e) => e.type === "stream_start")).toHaveLength(1);
  expect(events.filter((e) => e.type === "dsh_process")).toHaveLength(0);
});
it("closes thought-only streams on failure and reports one failed turn", async () => {
  const events = await transcript([textNotice("thinking", true)], true);
  expect(events.filter((e) => e.type === "dsh_thought_end")).toHaveLength(1);
  expect(events.filter((e) => e.type === "result")).toEqual([
    expect.objectContaining({ ok: false }),
  ]);
});
it("updates the context ring on each ACP usage report, including reset and overflow", async () => {
  const f = fixture({
    usageEvents: [
      { used: 77600, size: 1000000 },
      { used: 128000, size: 1000000 },
      { used: 0, size: 1000000 },
      { used: 2000000, size: 1000000 },
      { used: 900000, size: 1000000, sessionId: "other" },
    ],
  });
  try {
    for await (const ev of f.backend.run({
      channel: one(),
      resume: "original",
      model: A,
    })) {
      if (ev.type === "session_usage") f.statuses.push(ev.status);
    }
    expect(f.statuses.map((s) => s.contextPct)).toEqual([0.0776, 0.128, 0, 1]);
    expect(f.statuses.map((s) => s.used)).toEqual([77600, 128000, 0, 2000000]);
    expect(
      f.statuses.every((s) => s.sessionId === "original" && s.model === A),
    ).toBe(true);
  } finally {
    await f.backend.close();
  }
});
it("does not send invalid context ratios to the panel", async () => {
  const f = fixture({
    usageEvents: [
      { used: -1, size: 1000 },
      { used: 1, size: 0 },
      { used: NaN, size: 1000 },
      { used: 1, size: Infinity },
    ],
  });
  try {
    for await (const ev of f.backend.run({
      channel: one(),
      resume: "original",
    })) {
      if (ev.type === "session_usage") f.statuses.push(ev.status);
    }
    expect(f.statuses).toEqual([]);
  } finally {
    await f.backend.close();
  }
});
it("injects instructions once for a new session, never on resume, preserving user text", async () => {
  for (const resume of [undefined, "original"]) {
    const f = fixture({ systemAppend: "DSH instructions" });
    async function* turns() {
      yield { text: "用户原文" };
      yield { text: "second" };
    }
    try {
      for await (const _ of f.backend.run({ channel: turns(), resume })) {
      }
      const p = f.calls.filter((c) => c[0] === "prompt");
      expect(p[0][1].prompt[0].text).toBe(
        resume ? "用户原文" : "DSH instructions\n\n用户原文",
      );
      expect(p[1][1].prompt[0].text).toBe("second");
    } finally {
      await f.backend.close();
    }
  }
});
it("uses standard ACP, streams a result, and keeps session identity", async () => {
  const f = fixture();
  const events = [];
  for await (const e of f.backend.run({
    channel: one(),
    resume: "original",
    model: A,
  }))
    events.push(e);
  expect(f.calls.filter((c) => c[0] === "new")).toHaveLength(0);
  const prompts = f.calls.filter((c) => c[0] === "prompt");
  expect(prompts).toHaveLength(1);
  expect(prompts[0][1]).not.toHaveProperty("_meta");
  expect(events.filter((e) => e.type === "result")).toEqual([
    { type: "result", ok: true, subtype: "end_turn", turn: 1 },
  ]);
  expect(events.find((e) => e.type === "assistant")).toMatchObject({
    text: "OK",
    turn: 1,
  });
  await f.backend.close();
});
it("never replays a turn whose connection failed", async () => {
  const f = fixture({ fail: true });
  const events = [];
  for await (const e of f.backend.run({ channel: one(), resume: "original" }))
    events.push(e);
  expect(f.calls.filter((c) => c[0] === "prompt")).toHaveLength(1);
  expect(events.filter((e) => e.type === "result")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ ok: false });
  await f.backend.close();
});
it("does not replace a failed resume with a new session", async () => {
  const f = fixture({ resumeFails: true });
  await expect(async () => {
    for await (const _ of f.backend.run({
      channel: one(),
      resume: "missing",
    })) {
    }
  }).rejects.toThrow("missing");
  expect(
    f.calls.filter((c) => c[0] === "new" || c[0] === "prompt"),
  ).toHaveLength(0);
  await f.backend.close();
});
it("model change renegotiates image capability and resumes the same session", async () => {
  const f = fixture();
  async function* turns() {
    yield { text: "first" };
    yield { text: "second" };
  }
  let switched = false;
  for await (const e of f.backend.run({
    channel: turns(),
    resume: "original",
    model: A,
  }))
    if (e.type === "result" && !switched) {
      switched = true;
      await f.backend.setModel(B);
    }
  expect(f.connections).toHaveLength(2);
  expect(f.connections[0].closed).toBe(true);
  expect(f.backend.capabilities.vision).toBe(true);
  expect(
    f.calls
      .filter((c) => c[0] === "resume")
      .every((c) => c[1].sessionId === "original"),
  ).toBe(true);
  expect(f.calls.filter((c) => c[0] === "prompt")).toHaveLength(2);
  await f.backend.close();
});
it("discards the replacement process after a failed resume and retries only the restore", async () => {
  const f = fixture({ resumeFailsOnce: true });
  async function* turns() {
    yield { text: "change the graph" };
    await expect(f.backend.setModel(B)).rejects.toThrow("profile busy");
    expect(f.connections[1].closed).toBe(true);
    yield { text: "inspect the graph" };
  }
  try {
    const results = [];
    for await (const event of f.backend.run({ channel: turns() })) {
      if (event.type === "result") results.push(event.ok);
    }
    expect(results).toEqual([true, true]);
    expect(f.calls.filter(([type]) => type === "new")).toHaveLength(1);
    expect(
      f.calls
        .filter(([type]) => type === "resume")
        .map(([, args]) => args.sessionId),
    ).toEqual(["original", "original"]);
    expect(f.calls.filter(([type]) => type === "prompt")).toHaveLength(2);
  } finally {
    await f.backend.close();
  }
});
it("model catalog requests share the empty probe instead of creating one per call", async () => {
  const f = fixture();
  const results = await Promise.all([
    f.backend.listModels(),
    f.backend.listModels(),
  ]);
  expect(results[0]).toHaveLength(2);
  expect(f.calls.filter((c) => c[0] === "new")).toHaveLength(1);
  expect(f.calls.filter((c) => c[0] === "prompt")).toHaveLength(0);
  await f.backend.close();
});
it.each(["failed", "empty"])(
  "recovers from a %s catalog without reusing a closed process",
  async (mode) => {
    const f = fixture({
      catalogProbe: true,
      failFirstProbe: mode === "failed",
      emptyFirstProbe: mode === "empty",
    });
    if (mode === "failed")
      await expect(f.backend.listModels()).rejects.toThrow("unavailable");
    else expect(await f.backend.listModels()).toEqual([]);
    expect(f.connections[0].closed).toBe(true);
    await f.backend.prepare();
    expect(await f.backend.listModels()).toHaveLength(2);
    expect(f.connections[1].closed).toBe(true);
    await f.backend.prepare();
    expect(await f.backend.listModels()).toHaveLength(2);
    expect(f.connections).toHaveLength(2);
    expect(f.calls.some(([action]) => action === "prompt")).toBe(false);
    await f.backend.close();
  },
);
it("DSH receives the public HTTP MCP variant and explicit stdio arguments", () => {
  const servers = dshMcpServers({
    panel: { transport: "http", url: "http://127.0.0.1:9198/example" },
    comfyui: {
      transport: "stdio",
      command: process.execPath,
      args: ["index.js"],
      env: { MODE: "compact" },
    },
  });
  expect(servers[0]).toMatchObject({ type: "http", headers: [] });
  expect(servers[1]).toMatchObject({
    command: process.execPath,
    args: ["index.js"],
    env: [{ name: "MODE", value: "compact" }],
  });
});
it("refuses a second live owner and releases ownership on close", async () => {
  const a = fixture(),
    b = fixture();
  for await (const _ of a.backend.run({ channel: one(), resume: "original" })) {
  }
  await expect(async () => {
    for await (const _ of b.backend.run({
      channel: one(),
      resume: "original",
    })) {
    }
  }).rejects.toThrow("already owned");
  expect(b.calls.filter((c) => c[0] === "prompt")).toHaveLength(0);
  await a.backend.close();
  await b.backend.close();
  const c = fixture();
  for await (const _ of c.backend.run({ channel: one(), resume: "original" })) {
  }
  expect(c.calls.filter((c) => c[0] === "prompt")).toHaveLength(1);
  await c.backend.close();
});

it("opens the original session on the next message after a disconnect, without resending the first mutation", async () => {
  const f = fixture({ failOnce: true });
  async function* turns() {
    yield { text: "add one node" };
    yield { text: "inspect my graph" };
  }
  try {
    const events = [];
    for await (const event of f.backend.run({ channel: turns() }))
      events.push(event);
    expect(f.calls.filter((c) => c[0] === "new")).toHaveLength(1);
    expect(
      f.calls.filter((c) => c[0] === "resume").map((c) => c[1].sessionId),
    ).toEqual(["original"]);
    expect(
      f.calls.filter((c) => c[0] === "prompt").map((c) => c[1].prompt[0].text),
    ).toEqual(["add one node", "inspect my graph"]);
    expect(events.filter((e) => e.type === "result").map((e) => e.ok)).toEqual([
      false,
      true,
    ]);
    expect(f.connections).toHaveLength(2);
  } finally {
    await f.backend.close();
  }
});

it("rejects unadvertised routes without tearing down the working model", async () => {
  const f = fixture();
  try {
    for await (const event of f.backend.run({ channel: one() })) {
      if (event.type === "session")
        await expect(f.backend.setModel('["missing","model"]')).rejects.toThrow(
          /catalog/,
        );
    }
    expect(f.connections).toHaveLength(1);
    expect(f.calls.filter((c) => c[0] === "prompt")).toHaveLength(1);
  } finally {
    await f.backend.close();
  }
});

it("keeps text and the asset on a non-vision route and never blindly retries an ACP error", async () => {
  const f = fixture({ fail: true });
  async function* turns() {
    yield {
      text: "use the full-size input",
      images: [{ filename: "big.png", type: "input", subfolder: "refs" }],
    };
  }
  try {
    const events = [];
    for await (const ev of f.backend.run({ channel: turns() })) events.push(ev);
    const prompts = f.calls.filter((c) => c[0] === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0][1].prompt).toEqual([
      { type: "text", text: "use the full-size input" },
      {
        type: "text",
        text: expect.stringContaining(
          '{"filename":"big.png","type":"input","subfolder":"refs"}',
        ),
      },
    ]);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      outcomeUnknown: true,
    });
  } finally {
    await f.backend.close();
  }
});

const permit = {
  sessionId: "original",
  toolCall: { toolCallId: "active" },
  options: [
    { optionId: "always", kind: "allow_always", name: "Allow once" },
    { optionId: "no", kind: "reject_once", name: "Reject" },
    { optionId: "yes", kind: "allow_once", name: "Allow once" },
  ],
};
const currentTool = {
  ...toolStart("active"),
  title: "bash",
  rawInput: { command: "pwd" },
};
const cancelled = { outcome: { outcome: "cancelled" } };

it.each([
  ["Allow once", "yes"],
  ["Reject", "no"],
  ["allow", undefined],
  ["disconnect", undefined],
  ["timeout", undefined],
])(
  "only forwards explicit one-shot approval for a live action (%s)",
  async (reply, expected) => {
    const send = vi.fn(async () => {
      if (reply === "timeout") throw Error("card timed out");
      if (reply === "disconnect") await f.backend.interrupt();
      return reply;
    });
    const f = fixture({
      send,
      noticeEvents: [currentTool],
      duringPrompt: async (permission, signal) => {
        expect(
          await permission({ ...permit, sessionId: "different" }, signal),
        ).toEqual(cancelled);
        expect(
          await permission(
            { ...permit, toolCall: { toolCallId: "gone" } },
            signal,
          ),
        ).toEqual(cancelled);
        const outcome = await permission(permit, signal);
        expect(outcome).toEqual(
          expected
            ? { outcome: { outcome: "selected", optionId: expected } }
            : cancelled,
        );
        expect(await permission(permit, signal)).toEqual(cancelled);
      },
    });
    try {
      const events = [];
      for await (const ev of f.backend.run({ channel: one() })) events.push(ev);
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          cmd: "ask_user",
          question: "Allow DSH to run bash once?",
          options: [
            { label: "Reject" },
            { label: "Allow once", description: '{"command":"pwd"}' },
          ],
        }),
        285000,
      );
    } finally {
      await f.backend.close();
    }
  },
);

it("does not offer a blind grant or include credential-bearing input in a prompt card", async () => {
  const send = vi.fn(async () => "Allow once");
  for (const rawInput of [
    undefined,
    { apiKey: "fixture-private" },
    { command: "a".repeat(3000) },
  ]) {
    let answer;
    const f = fixture({
      send,
      noticeEvents: [{ ...currentTool, rawInput }],
      duringPrompt: async (permission, signal) => {
        answer = await permission(permit, signal);
      },
    });
    try {
      for await (const _ of f.backend.run({ channel: one() })) {
      }
      expect(answer).toEqual(cancelled);
    } finally {
      await f.backend.close();
    }
  }
  expect(send).not.toHaveBeenCalled();
});
