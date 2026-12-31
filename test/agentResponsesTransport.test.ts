import { assert } from "chai";
import { rejects } from "node:assert/strict";
import {
  parseResponsesStepStream,
  normalizeResponsesStepFromPayload,
} from "../src/agent/model/strictResponses";
const call = {
  type: "function_call",
  id: "fc_read",
  name: "paper_read",
  arguments: { itemId: 22 },
};
describe("strict Responses tool events", function () {
  it("uses the final argument snapshot only after the tool and response are complete", async function () {
    const events = [
      {
        type: "response.output_item.added",
        item: { ...call, status: "in_progress", arguments: "" },
      },
      {
        type: "response.function_call_arguments.done",
        item_id: call.id,
        arguments: JSON.stringify(call.arguments),
      },
    ];
    for (const done of [false, true]) {
      const stream = new Response(
        [
          ...events,
          ...(done
            ? [
                {
                  type: "response.output_item.done",
                  item: { type: "function_call", id: call.id },
                },
              ]
            : []),
          { type: "response.completed", response: { status: "completed" } },
        ]
          .map((event) => "data: " + JSON.stringify(event))
          .join("\n"),
      ).body!;
      const step = await parseResponsesStepStream(stream);
      assert.lengthOf(step.toolCalls, done ? 1 : 0);
      if (done) assert.deepEqual(step.toolCalls[0].arguments, call.arguments);
    }
  });

  it("rejects a revision to an already completed tool", async function () {
    const stream = new Response(
      [
        { type: "response.output_item.done", item: call },
        {
          type: "response.output_item.delta",
          item: { ...call, arguments: { itemId: 88 } },
        },
        { type: "response.completed", response: { status: "completed" } },
      ]
        .map((event) => "data: " + JSON.stringify(event))
        .join("\n"),
    ).body!;
    await rejects(parseResponsesStepStream(stream), /changed a completed tool/);
  });

  it("rejects missing identities, unfinished calls", async function () {
    for (const item of [
      { ...call, id: "" },
      { ...call, name: "" },
      { ...call, status: "in_progress" },
    ]) {
      assert.throws(
        () => normalizeResponsesStepFromPayload({ output: [item] }),
        /incomplete tool/,
      );
    }
  });
});
import { resolveProviderCapabilities } from "../src/providers";
import { callLLM } from "../src/utils/llmClient";
import type { AgentStepParams } from "../src/agent/model/adapter";
import { createAgentModelAdapter } from "../src/agent/model/factory";
import { resolvedAgentRequest } from "./helpers/resolvedAgentRequest";

const file = {
  type: "file_ref" as const,
  file_ref: {
    name: "source.pdf",
    mimeType: "application/pdf",
    storedPath: "/fixture/source.pdf",
  },
};

function params(apiBase = "https://relay.example/v1"): AgentStepParams {
  const request = resolvedAgentRequest({
    conversationKey: 249,
    mode: "agent",
    userText: "Explain the selected passage",
    model: "gpt-4.1",
    apiBase,
    apiKey: "fixture",
    authMode: "api_key",
    providerProtocol: "responses_api",
  });
  return {
    request,
    messages: [{ role: "user", content: request.userText }],
    tools: [
      {
        name: "paper_read",
        description: "Read a paper",
        inputSchema: { type: "object" },
        executionClass: "read",
        requiresConfirmation: false,
      },
    ],
  };
}

function mockTransport(
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  bytes = new Uint8Array([1]),
) {
  (globalThis as { ztoolkit?: unknown }).ztoolkit = {
    log: () => {},
    getGlobal: (key: string) => {
      if (key === "fetch") return fetch;
      if (key === "IOUtils") return { read: async () => bytes };
    },
  };
}

describe("Responses agent transport", function () {
  const originalToolkit = (globalThis as { ztoolkit?: unknown }).ztoolkit;
  afterEach(function () {
    (globalThis as { ztoolkit?: unknown }).ztoolkit = originalToolkit;
  });

  it("sends an explicit PDF inline to Magpie in Agent and Chat without enabling arbitrary file uploads", async function () {
    const step = params("http://127.0.0.1:3425/v1");
    const target = {
      apiBase: step.request.apiBase!,
      model: "ywl/gpt-6-sol",
      protocol: "responses_api",
    };
    assert.equal(resolveProviderCapabilities(target).pdf, "native");
    for (const override of [
      { inputMode: "text_only" },
      { protocol: "openai_chat_compat" },
      { apiBase: "https://relay.example:3425/v1" },
      { apiBase: "http://127.0.0.1:3425/v1/other" },
    ]) {
      assert.equal(
        resolveProviderCapabilities({ ...target, ...override }).pdf,
        "none",
      );
    }
    const sent: any[] = [];
    mockTransport(async (url, init) => {
      assert.equal(url, target.apiBase + "/responses");
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ status: "completed", output_text: "OK" });
    }, new TextEncoder().encode("%PDF-test"));
    step.messages = [{ role: "user", content: [file] }];
    const adapter = createAgentModelAdapter(step.request);
    assert.isTrue(
      adapter.getCapabilities(step.request).contentInputs?.pdfDocuments,
    );
    assert.isFalse(adapter.getCapabilities(step.request).fileInputs);
    await adapter.runStep(step);
    const zotero = globalThis.Zotero;
    try {
      globalThis.Zotero = {
        Prefs: { get: () => "", set: () => {} },
      } as unknown as typeof Zotero;
      await callLLM({
        ...target,
        providerProtocol: "responses_api",
        apiKey: "fixture",
        prompt: "Read this",
        attachments: [file.file_ref],
      });
    } finally {
      globalThis.Zotero = zotero;
    }
    assert.lengthOf(sent, 2);
    for (const body of sent) {
      assert.deepInclude(body.input.at(-1).content, {
        type: "input_file",
        filename: "source.pdf",
        file_data: "data:application/pdf;base64," + btoa("%PDF-test"),
      });
      assert.notInclude(JSON.stringify(body), "/fixture/");
    }
  });

  it("never sends a model request with a silently missing PDF", async function () {
    const urls: string[] = [];
    mockTransport(async (url) => {
      urls.push(url);
      return new Response("file rejected", { status: 400 });
    });
    for (const base of [
      "https://relay.example/v1",
      "https://api.openai.com/v1",
    ]) {
      const step = params(base);
      step.onProviderDispatch = () =>
        assert.fail("model request was never sent");
      step.messages = [{ role: "user", content: [file] }];
      await rejects(
        createAgentModelAdapter(step.request).runStep(step),
        /upload/,
      );
    }
    assert.deepEqual(urls, ["https://api.openai.com/v1/files"]);
  });
});
