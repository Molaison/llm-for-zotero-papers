import { assert } from "chai";
import {
  isAnnotationPaperRead,
  type AnnotationReplyContext,
} from "../src/agent/context/annotationReply";
import { createPaperReadTool } from "../src/agent/tools/read/paperRead";
import { AgentToolRegistry } from "../src/agent/tools/registry";
import type { AgentToolContext } from "../src/agent/types";
import { resolvedAgentRequest } from "./helpers/resolvedAgentRequest";

describe("annotation agent access", function () {
  const target = { itemId: 11, contextItemId: 12 };
  const annotationReply: AnnotationReplyContext = {
    batchId: "test",
    protocol: "zotero-annotation-replies/v1",
    papers: [target],
    sources: { annotations: [], pages: [] },
  };
  it("requires every requested PDF to be explicitly selected", function () {
    assert.isTrue(
      isAnnotationPaperRead(annotationReply, "paper_read", {
        target,
        pages: [2],
      }),
    );
    assert.isTrue(
      isAnnotationPaperRead(annotationReply, "paper_read", {
        targets: [target],
        mode: "targeted",
      }),
    );
    for (const input of [
      {},
      { target: {} },
      { target: { itemId: 11 } },
      { target: { contextItemId: 12 } },
      { targets: [] },
      { target, targets: [target] },
      { target, mode: "full" },
      { target, mode: "capture" },
      { target, mode: "figures" },
      { target, mode: ["visual"] },
      { targets: [target], mode: "visual" },
      { target, figureLabels: ["Figure 1"] },
      { target, includeSupplementary: true },
      { target: { ...target, name: "another.pdf" }, mode: "visual" },
      { targets: [target, { itemId: 11, contextItemId: 13 }] },
    ])
      assert.isFalse(
        isAnnotationPaperRead(annotationReply, "paper_read", input),
      );
  });

  it("advertises only supported paper reads without changing the ordinary tool schema", function () {
    const registry = new AgentToolRegistry();
    registry.register(
      createPaperReadTool({} as never, {} as never, {} as never, {} as never),
    );
    const request = resolvedAgentRequest({
      mode: "agent",
      conversationKey: 9,
      userText: "Check",
      annotationReply,
    });
    const original = registry.listTools()[0];
    const [scoped] = registry.listToolsForRequest(request);
    assert.include(scoped.description, "itemId and contextItemId");
    assert.notInclude(scoped.description, "figures");
    const { properties } = scoped.inputSchema as {
      properties: {
        mode: { enum: string[] };
        target: { required: string[]; properties: object };
        targets: { items: object };
      };
    };
    assert.sameMembers(properties.mode.enum, [
      "overview",
      "outline",
      "targeted",
      "visual",
    ]);
    for (const mode of properties.mode.enum) {
      assert.isTrue(
        isAnnotationPaperRead(annotationReply, "paper_read", { target, mode }),
      );
    }
    assert.sameMembers(properties.target.required, ["itemId", "contextItemId"]);
    assert.hasAllKeys(properties.target.properties, [
      "itemId",
      "contextItemId",
    ]);
    assert.deepEqual(properties.targets.items, properties.target);
    assert.notProperty(properties, "includeSupplementary");
    assert.notProperty(properties, "figureLabels");
    assert.property(properties, "pages");
    assert.deepEqual(
      registry.listToolsForRequest({
        ...request,
        annotationReply: undefined,
      })[0],
      original,
    );
    assert.include(JSON.stringify(original.inputSchema), "figures");
  });

  it("blocks a fabricated write call at execution even if the tool is installed", async function () {
    const registry = new AgentToolRegistry();
    for (const name of ["paper_read", "note_write"]) {
      registry.register({
        spec: {
          name,
          description: name,
          inputSchema: { type: "object" },
          executionClass: "read",
          workCategory: "retrieval",
        },
        validate: () => {
          throw new Error("A blocked call should never reach the tool");
        },
        execute: async () => ({ ok: true }),
      });
    }
    const request = resolvedAgentRequest({
      mode: "agent",
      conversationKey: 9,
      userText: "Check",
      annotationReply,
    });
    assert.deepEqual(
      registry.listToolsForRequest(request).map((spec) => spec.name),
      ["paper_read"],
    );
    const result = await registry.prepareExecution(
      {
        id: "fake-call",
        name: "note_write",
        arguments: { target },
      },
      { request } as AgentToolContext,
    );
    assert.equal(result.kind, "result");
    if (result.kind === "result") assert.isFalse(result.execution.result.ok);
  });
});
