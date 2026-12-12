// #2898 — check_runtime asserted "PAID THIRD-PARTY SERVICE" for AV_OpenAIApi by node
// type alone, even when the graph points it at a LAN llama.cpp endpoint. A user-provided
// local endpoint does not establish third-party billing; it is not proven free either.
import { describe, expect, it } from "vitest";
import { checkWorkflowRuntime, isPrivateEndpointHost } from "../../services/api-nodes.js";
import type { ComfyUINodeDef, ObjectInfo } from "../../comfyui/types.js";

const def = (over: Partial<ComfyUINodeDef>): ComfyUINodeDef =>
  ({
    input: { required: {} },
    output: [],
    name: "n",
    display_name: "n",
    description: "",
    category: "",
    python_module: "nodes",
    ...over,
  }) as ComfyUINodeDef;

/** comfyui-art-venture's OpenAI connection node: a credential input plus an endpoint. */
const AV_OPENAI_API = def({
  name: "AV_OpenAIApi",
  category: "ArtVenture/LLM",
  python_module: "custom_nodes.comfyui-art-venture",
  input: {
    required: {
      openai_api_key: ["STRING", { default: "" }],
      endpoint: ["STRING", { default: "https://api.openai.com/v1" }],
    },
  },
  output: ["LLM_API"],
});
const AV_LLM_CHAT = def({
  name: "AV_LLMChat",
  category: "ArtVenture/LLM",
  python_module: "custom_nodes.comfyui-art-venture",
  input: { required: { api: ["LLM_API", {}], messages: ["LLM_MESSAGE", {}] } },
  output: ["LLM_MESSAGE"],
});
const PREVIEW = def({ name: "PreviewAny", category: "utils" });
const PARTNER = def({ name: "ClaudeNode", category: "api node/text", api_node: true } as never);

const objectInfo: ObjectInfo = {
  AV_OpenAIApi: AV_OPENAI_API,
  AV_LLMChat: AV_LLM_CHAT,
  PreviewAny: PREVIEW,
  ClaudeNode: PARTNER,
};
const deps = { getObjectInfo: async () => objectInfo, enqueue: async () => ({ prompt_id: "x" }) } as never;

function apiGraph(endpoint?: string, extra: Record<string, unknown> = {}) {
  return {
    "1": {
      class_type: "AV_OpenAIApi",
      inputs: { openai_api_key: "llama.cpp", ...(endpoint !== undefined ? { endpoint } : {}) },
    },
    "2": { class_type: "AV_LLMChat", inputs: { api: ["1", 0], messages: ["9", 0] } },
    "3": { class_type: "PreviewAny", inputs: { source: ["2", 0] } },
    ...extra,
  };
}

describe("check_runtime: user-provided local endpoints (#2898)", () => {
  it("a private-LAN endpoint is billing-undetermined, not paid and not free", async () => {
    const out = await checkWorkflowRuntime(apiGraph("http://10.0.0.2:8081/v1"), deps);
    expect(out.externalApiNodes).toEqual([]);
    expect(out.billingUndeterminedNodes).toEqual(["AV_OpenAIApi"]);
    expect(out.userEndpointHosts).toEqual(["10.0.0.2"]);
    expect(out.runtime).toBe("unknown");
    expect(out.usesApiNodes).toBeNull();
  });

  it("the public OpenAI endpoint keeps the paid verdict", async () => {
    const out = await checkWorkflowRuntime(apiGraph("https://api.openai.com/v1"), deps);
    expect(out.externalApiNodes).toEqual(["AV_OpenAIApi"]);
    expect(out.billingUndeterminedNodes).toBeUndefined();
    expect(out.usesApiNodes).toBe(true);
  });

  it("an unset or unreadable endpoint means the node's default service: still paid", async () => {
    for (const g of [apiGraph(), apiGraph("not a url"), apiGraph(["7", 0] as never)]) {
      const out = await checkWorkflowRuntime(g, deps);
      expect(out.externalApiNodes).toEqual(["AV_OpenAIApi"]);
      expect(out.usesApiNodes).toBe(true);
    }
  });

  it("any instance on a public host keeps the whole class paid", async () => {
    const g = apiGraph("http://127.0.0.1:8080/v1", {
      "4": { class_type: "AV_OpenAIApi", inputs: { endpoint: "https://api.openai.com/v1" } },
    });
    const out = await checkWorkflowRuntime(g, deps);
    expect(out.externalApiNodes).toEqual(["AV_OpenAIApi"]);
    expect(out.billingUndeterminedNodes).toBeUndefined();
  });

  it("a real paid partner node alongside still makes the run paid", async () => {
    const g = apiGraph("http://192.168.1.5:8081/v1", {
      "5": { class_type: "ClaudeNode", inputs: {} },
    });
    const out = await checkWorkflowRuntime(g, deps);
    expect(out.apiNodes).toEqual(["ClaudeNode"]);
    expect(out.billingUndeterminedNodes).toEqual(["AV_OpenAIApi"]);
    expect(out.usesApiNodes).toBe(true);
    expect(out.runtime).toBe("mixed");
  });

  it("reads UI-format widget values too", async () => {
    const ui = {
      nodes: [
        { id: 1, type: "AV_OpenAIApi", widgets_values: ["llama.cpp", "http://llm.local:8081/v1"] },
        { id: 2, type: "AV_LLMChat", widgets_values: [] },
      ],
      links: [],
    };
    const out = await checkWorkflowRuntime(ui, deps);
    expect(out.billingUndeterminedNodes).toEqual(["AV_OpenAIApi"]);
    expect(out.userEndpointHosts).toEqual(["llm.local"]);

    ui.nodes[0].widgets_values = ["sk-x", "https://api.openai.com/v1"];
    const paid = await checkWorkflowRuntime(ui, deps);
    expect(paid.externalApiNodes).toEqual(["AV_OpenAIApi"]);
  });

  it("classifies private hosts by IP literal, never by a DNS name that merely looks private", () => {
    for (const h of ["localhost", "127.0.0.1", "10.0.0.2", "172.16.4.1", "192.168.1.5", "169.254.1.1", "[::1]", "fd00::1", "fe80::1", "llm.local", "llamabox"]) {
      expect(isPrivateEndpointHost(h), h).toBe(true);
    }
    for (const h of ["api.openai.com", "10.example.com", "172.32.0.1", "8.8.8.8", "2001:4860::8888", "192.168.example.com"]) {
      expect(isPrivateEndpointHost(h), h).toBe(false);
    }
  });
});
