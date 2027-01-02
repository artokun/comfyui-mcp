import { expect, it } from "vitest";
import { OfficialDshConnection } from "../../orchestrator/dsh-transport.js";

// Speak ACP over a real child process so this covers the SDK boundary that
// the backend's injected connections intentionally bypass.
const peer = `
  const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  let promptId;
  let cancelled = false;
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, result } = JSON.parse(line);
    switch (method) {
      case "initialize":
        return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
      case "session/new":
        return send({ id, result: { sessionId: "s" } });
      case "session/resume":
        return send({ id, result: {} });
      case "session/set_config_option":
        return send({ id, result: { configOptions: [] } });
      case "session/prompt":
        promptId = id;
        send({ method: "session/update", params: { sessionId: "s", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready" }
        } } });
        return send({ id: "approval", method: "session/request_permission", params: {
          sessionId: "s", toolCall: { toolCallId: "t" }, options: []
        } });
      case "session/cancel":
        cancelled = id === undefined;
        return;
      case "session/close":
        return send(cancelled ? { id, result: {} } : { id, error: { code: -32600, message: "expected cancel notification" } });
      default:
        if (id === "approval") send({ id: promptId, result: {
          stopReason: result?.outcome?.outcome === "cancelled" ? "cancelled" : "end_turn"
        } });
    }
  });
`;

it("keeps the ACP session open and declines permission by default", async () => {
  const connection = await OfficialDshConnection.open({
    command: process.execPath,
    args: ["-e", peer, "--"],
    source: "configured",
    home: process.cwd(),
  });
  try {
    const { rpc } = connection;
    const updates: string[] = [];
    connection.onUpdate = ({ update }) => updates.push(update.sessionUpdate);
    const params = { cwd: process.cwd(), mcpServers: [] };
    const { sessionId } = await rpc.newSession(params);
    await rpc.resumeSession({ ...params, sessionId });
    expect(await rpc.setSessionConfigOption({ sessionId, configId: "model", value: "a" }))
      .toMatchObject({ configOptions: [] });
    const reply = await rpc.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(reply.stopReason).toBe("cancelled");
    expect(updates).toEqual(["agent_message_chunk"]);
    await rpc.cancel({ sessionId });
    await rpc.closeSession({ sessionId });
  } finally {
    await connection.close();
  }
});
