import { resolveProviderCapabilities } from "../src/providers";
import { callLLM } from "../src/utils/llmClient";
import { assert } from "chai";
import { rejects } from "node:assert/strict";
import { buildAgentResourceContextPlan } from "../src/agent/context/resourceContextPlan";
import type { AgentStepParams } from "../src/agent/model/adapter";
import { createAgentModelAdapter } from "../src/agent/model/factory";
import { buildAgentInitialMessages } from "../src/agent/model/messageBuilder";
import {
  buildResponsesStepInput,
  finishResponsesStep,
  normalizeResponsesStepFromPayload,
  parseResponsesStepStream,
} from "../src/agent/model/responsesShared";
import { resolvedAgentRequest } from "./helpers/resolvedAgentRequest";

const call = {
  type: "function_call",
  id: "fc_read",
  name: "paper_read",
  arguments: { itemId: 22 },
};
const result = {
  role: "tool" as const,
  name: "paper_read",
  tool_call_id: "fc_read",
  content: '{"page":3,"text":"Evidence"}',
};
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

  it("keeps unrelated history, note content and library context out of annotation turns", async function () {
    const step = params();
    step.request.annotationReply = {
      batchId: "batch-one",
      protocol: "zotero-annotation-replies/v1",
      papers: [{ itemId: 22, contextItemId: 31 }],
      sources: { annotations: [], pages: [] },
    };
    step.request.history = [
      { role: "user", content: "unrelated previous turn" },
    ];
    const plan = buildAgentResourceContextPlan(step.request);
    plan.stableContextBlock = "unrelated metadata";
    plan.priorReadBlock = "unrelated evidence";
    plan.paperContext = { blocks: ["unrelated full text"], quoteCitations: [] };
    step.messages = await buildAgentInitialMessages(step.request, [], [], plan);
    const wire = JSON.stringify(
      await buildResponsesStepInput(step, null, async () => []),
    );
    assert.notInclude(wire, "unrelated");
    assert.include(wire, "batch-one");
    assert.include(wire, "contextItemId");
  });

  it("keeps paper text out of instructions and pairs a JSON tool call with its result and image across a streamed continuation", async function () {
    const step = params();
    const source = "Paper source data: passage about spectral analysis";
    const plan = buildAgentResourceContextPlan(step.request);
    plan.paperContext = { blocks: [source], quoteCitations: [] };
    step.messages = await buildAgentInitialMessages(step.request, [], [], plan);
    const requests: Array<{ instructions: string; input: unknown[] }> = [];
    let dispatches = 0;
    step.onProviderDispatch = () => dispatches++;
    const usage: number[] = [];
    step.onUsage = (event) => {
      usage.push(event.totalTokens);
    };
    mockTransport(async (url, init) => {
      assert.equal(url, "https://relay.example/v1/responses");
      requests.push(JSON.parse(String(init.body)));
      if (requests.length === 1) {
        return Response.json({
          status: "completed",
          output: [{ type: "reasoning", encrypted_content: "opaque" }, call],
          usage: { input_tokens: 12, output_tokens: 2 },
        });
      }
      return new Response(
        'data: {"type":"response.completed","response":{"output_text":"见第 3 页。","usage":{"total_tokens":18}}}',
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    });
    const adapter = createAgentModelAdapter(step.request);
    assert.isFalse(adapter.getCapabilities(step.request).fileInputs);
    const first = await adapter.runStep(step);
    assert.equal(first.kind, "tool_calls");
    if (first.kind !== "tool_calls") return;
    assert.deepEqual(first.calls, [
      { id: call.id, name: call.name, arguments: call.arguments },
    ]);
    const second = await adapter.runStep({
      ...step,
      continuationMessages: [
        result,
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AA==", detail: "high" },
            },
          ],
        },
      ],
    });
    assert.equal(second.kind, "final");
    if (second.kind === "final") assert.equal(second.text, "见第 3 页。");
    assert.equal(dispatches, 2);
    assert.deepEqual(usage, [14, 18]);
    for (const body of requests) {
      assert.notInclude(body.instructions, source);
      assert.include(body.instructions, "Direct agent workflow");
      assert.deepEqual(body.input[0], {
        type: "message",
        role: "user",
        content: source,
      });
    }
    assert.deepEqual(requests[1].input.slice(-4), [
      { type: "reasoning", encrypted_content: "opaque" },
      { ...call, call_id: call.id, arguments: JSON.stringify(call.arguments) },
      {
        type: "function_call_output",
        call_id: call.id,
        output: result.content,
      },
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: "data:image/png;base64,AA==",
            detail: "high",
          },
        ],
      },
    ]);
  });

  it("resolves an initial PDF once and only processes new attachments on subsequent steps", async function () {
    const step = params("https://api.openai.com/v1");
    step.messages = [{ role: "user", content: [file] }];
    const first = await buildResponsesStepInput(step, null, async () => [
      { type: "input_file", file_id: "uploaded" },
    ]);
    const next = await buildResponsesStepInput(
      { ...step, continuationMessages: [result] },
      [...first.inputItems, call],
      async () => {
        throw new Error("unexpected second PDF resolution");
      },
    );
    assert.deepEqual(next.inputItems[0], {
      type: "message",
      role: "user",
      content: [{ type: "input_file", file_id: "uploaded" }],
    });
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

  it("retains prior evidence and drops a truncated call and its orphan reasoning during recovery", async function () {
    const previous = [
      {
        type: "function_call_output",
        call_id: call.id,
        output: result.content,
      },
    ];
    const recovered = await finishResponsesStep(
      Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          { type: "reasoning", encrypted_content: "pending" },
          { ...call, arguments: '{"itemId":' },
        ],
      }),
      params(),
      previous,
    );
    assert.equal(recovered.step.kind, "incomplete");
    assert.deepEqual(recovered.conversationItems, previous);
  });

  it("rejects missing identities, unfinished calls, stale output on errors and repeated tool IDs", async function () {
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
    await rejects(
      finishResponsesStep(
        Response.json({ error: { code: "failed" }, output: [call] }),
        params(),
        [],
      ),
      /blocked/,
    );
    await rejects(
      finishResponsesStep(Response.json({ output: [call] }), params(), [
        { type: "function_call_output", call_id: call.id },
      ]),
      /repeated/,
    );
    await rejects(
      finishResponsesStep(
        Response.json({
          status: "completed",
          output: [{ type: "reasoning", text: "draft" }],
        }),
        params(),
        [],
      ),
      /no answer/,
    );
  });

  it("withholds tools when the turn is aborted while reading the final event", async function () {
    const abort = new AbortController();
    const step = params();
    step.signal = abort.signal;
    step.onUsage = () => abort.abort();
    await rejects(
      finishResponsesStep(
        Response.json({ output: [call], usage: { total_tokens: 1 } }),
        step,
        [],
      ),
      { name: "AbortError" },
    );
  });
});
