import { describe, expect, it } from "vitest";
import type { ObjectInfo, SubgraphDefinition, UiLink, UiNode, UiWorkflow } from "../../comfyui/types.js";
import { convertUiToApi, expandComponents } from "../../services/workflow-converter.js";

const component = "9585d43c-cb1e-4ad4-9805-1676710c4fb7";
const info = {
  Produce: { input: { required: {} }, output: ["LATENT", "LATENT"] },
  Consume: { input: { required: {} }, output: [] },
} as unknown as ObjectInfo;

function node(id: number, type: string, attrs: Partial<UiNode> = {}): UiNode {
  return { id, type, pos: [0, 0], mode: 0, inputs: [], outputs: [], ...attrs };
}

function graph() {
  const ports = Array.from({ length: 8 }, (_, index) => ({
    id: String(index),
    name: index === 0 ? "output" : index === 7 ? "LATENT" : `output_${index}`,
    type: "LATENT",
    linkIds: [100 + index],
  }));
  const sg: SubgraphDefinition = {
    id: component, name: "New Subgraph",
    inputNode: { id: -10 }, outputNode: { id: -20 },
    inputs: [], outputs: ports,
    nodes: Array.from({ length: 55 }, (_, index) =>
      node(10 + index, "Produce", {
        title: `source ${index}`,
        outputs: [0, 1].map((slot) => ({
          name: "LATENT", type: "LATENT", links: index % 2 === slot && index < 8 ? [100 + index] : [],
        })),
      }),
    ),
    links: ports.map((_, i) => ({
      id: 100 + i, origin_id: 10 + i, origin_slot: i % 2, target_id: -20, target_slot: i, type: "LATENT",
    })),
  };
  const host = node(1, component, {
    outputs: ports.map(({ name, type }, i) => ({ name, type, links: i === 7 ? null : [200 + i] })),
  });
  const sink = node(2, "Consume", {
    inputs: ports.slice(0, 7).map(({ name, type }, i) => ({ name, type, link: 200 + i })),
  });
  const ui: UiWorkflow = {
    nodes: [host, sink],
    definitions: { subgraphs: [sg] },
    links: ports.slice(0, 7).map((_, i): UiLink => [200 + i, 1, i, 2, i, "LATENT"]),
  };
  return { ui, host, sink, sg };
}

function checkSeven(ui: UiWorkflow) {
  const before = structuredClone(ui);
  const { workflow, warnings } = convertUiToApi(ui, info);
  expect(warnings).toEqual([]);
  expect(workflow["1"]).toBeUndefined(); // the wrapper is flattened
  const ins = workflow["2"].inputs;
  expect(Object.keys(ins)).toHaveLength(7);
  for (let i = 0; i < 7; i++) {
    const [producer, slot] = ins[i ? `output_${i}` : "output"] as [string, number];
    expect(workflow[producer]._meta?.title).toBe(`source ${i}`);
    expect(slot).toBe(i % 2);
  }
  const { expanded } = expandComponents(ui);
  for (const [id, source, slot, target, input] of expanded.links) {
    expect(expanded.nodes.find((n) => n.id === source)?.outputs?.[slot].links).toContain(id);
    expect(expanded.nodes.find((n) => n.id === target)?.inputs?.[input].link).toBe(id);
  }
  expect(ui).toEqual(before);
}

describe("#2896 active subgraph outputs", () => {
  it("flattens a 55-node wrapper and preserves all seven consumed latent outputs", () => {
    checkSeven(graph().ui);
  });

  it("uses actual edges when names, reverse indexes and linkIds are stale", () => {
    const { ui, sg, host } = graph();
    for (const [i, port] of sg.outputs.entries()) {
      port.linkIds = i % 2 ? [] : [101];
      host.outputs![i].name = "LATENT";
      host.outputs![i].links = i % 2 ? null : [201];
    }
    checkSeven(ui);
  });

  it("keeps the wiring through a second active wrapper", () => {
    const { ui, sg, host } = graph();
    const nested = structuredClone(sg);
    nested.id = "second-component";
    ui.definitions!.subgraphs.push(nested);
    sg.nodes = [{ ...structuredClone(host), type: nested.id, id: 12 }];
    sg.links.forEach((l, i) => {
      l.origin_id = 12;
      l.origin_slot = i;
      sg.nodes[0].outputs![i].links = [l.id];
    });
    checkSeven(ui);
  });

  it("keeps the active edge when more than one inner link targets the same port", () => {
    const { ui, sg } = graph();
    sg.links.unshift({ ...sg.links[3], id: 555, origin_id: 16 });
    sg.outputs[3].linkIds.push(555);
    checkSeven(ui);
  });

  it("resolves direct pass-through, fan-out and an omitted linkIds list", () => {
    const { ui, sg, host } = graph();
    const external = node(5, "Produce", {
      outputs: [{ name: "a", type: "LATENT", links: null }, { name: "b", type: "LATENT", links: [300] }],
    });
    const secondSink = node(6, "Consume", {
      inputs: [{ name: "copy", type: "LATENT", link: 301 }],
    });
    ui.nodes.push(external, secondSink);
    ui.links.push([300, 5, 1, 1, 0, "LATENT"], [301, 1, 0, 6, 0, "LATENT"]);
    host.inputs = [{ name: "pass", type: "LATENT", link: 300 }];
    sg.inputs = [{ id: "in", name: "pass", type: "LATENT", linkIds: [100] }];
    sg.links[0].origin_id = -10;
    Reflect.deleteProperty(sg.outputs[0], "linkIds");
    const { workflow, warnings } = convertUiToApi(ui, info);
    expect(warnings).toEqual([]);
    expect(workflow["2"].inputs.output).toEqual(["5", 1]);
    expect(workflow["6"].inputs.copy).toEqual(["5", 1]);
    const { expanded } = expandComponents(ui);
    expect(expanded.nodes.find((n) => n.id === 5)?.outputs?.[1].links).toEqual([200, 301]);
  });

  it("names the missing port and consumer when a saved index belongs to another slot", () => {
    const { ui, sg } = graph();
    sg.links.splice(1, 1);
    sg.outputs[1].linkIds = [100];
    const { workflow, warnings } = convertUiToApi(ui, info);
    expect(workflow["2"].inputs.output_1).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/New Subgraph.*output_1.*node 2.*no inner link/);
  });

  it("reports an actually muted inner source by component, slot and original ID", () => {
    const { ui, sg } = graph();
    sg.nodes[3].mode = 2;
    const { workflow, warnings } = convertUiToApi(ui, info);
    expect(workflow["2"].inputs.output_3).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/New Subgraph.*node 1\).*output_3.*inner node 13.*MUTED/);
  });

  it("does not guess when two different producers feed a slot without an active link", () => {
    const { ui, sg } = graph();
    sg.outputs[3].linkIds = [];
    sg.links.push({ ...sg.links[3], id: 500, origin_id: 14 });
    const { workflow, warnings } = convertUiToApi(ui, info);
    expect(workflow["2"].inputs.output_3).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/New Subgraph.*output_3.*multiple.*producer/i);
  });
});
