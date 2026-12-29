import {
  ResponsesText,
  type ResponsesTextPosition,
} from "../../utils/responsesText";
import { groupToolContinuationMessages, stringifyUnknown } from "./shared";
import type { AgentStepParams } from "./adapter";
import {
  buildAgentRecoveryInstruction,
  resolveAgentRecoverableCompletion,
} from "./completion";
import { stringifyMessageContent } from "./messageBuilder";
import {
  normalizeProviderCompletion,
  type ReasoningEvent,
  type UsageStats,
} from "../../utils/llmClient";
import type { ModelTurnCompletion } from "../../shared/llm";
import { extractContextCacheUsage } from "../../contextCache/manager";
import type {
  AgentModelContentPart,
  AgentModelMessage,
  AgentModelStep,
  AgentToolCall,
} from "../types";

export type ResponsesInputContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail?: "low" | "high" | "auto" }
  | { type: "input_file"; file_id: string }
  | { type: "input_file"; filename: string; file_data: string };

export type ResponsesInputItem =
  | {
      type: "message";
      role: "system" | "user" | "assistant";
      content: string | ResponsesInputContentPart[];
    }
  | {
      type: "function_call_output";
      call_id: string;
      output: string;
    };

type ResponsesOutputContent = {
  type?: unknown;
  text?: unknown;
};

type ResponsesOutputItem = {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
  text?: unknown;
  content?: unknown;
};

export type ResponsesPayload = {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    total_tokens?: unknown;
    input_tokens_details?: unknown;
    prompt_tokens_details?: unknown;
  };
  incomplete_details?: { reason?: unknown } | null;
  output_text?: unknown;
  output?: unknown;
};

function logEmptyResponse(
  message: string,
  payload: Record<string, unknown>,
): void {
  const toolkit = (
    globalThis as typeof globalThis & {
      ztoolkit?: { log?: (...args: unknown[]) => void };
    }
  ).ztoolkit;
  if (typeof toolkit?.log !== "function") return;
  toolkit.log(message, payload);
}

function normalizeResponsesText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => normalizeResponsesText(entry))
      .filter(Boolean)
      .join("");
  }
  if (value && typeof value === "object") {
    const row = value as {
      text?: unknown;
      content?: unknown;
      reasoning?: unknown;
      summary?: unknown;
      delta?: unknown;
      thinking?: unknown;
      thought?: unknown;
      value?: unknown;
      output_text?: unknown;
      message?: unknown;
    };
    return (
      normalizeResponsesText(row.text) ||
      normalizeResponsesText(row.content) ||
      normalizeResponsesText(row.reasoning) ||
      normalizeResponsesText(row.summary) ||
      normalizeResponsesText(row.delta) ||
      normalizeResponsesText(row.thinking) ||
      normalizeResponsesText(row.thought) ||
      normalizeResponsesText(row.value) ||
      normalizeResponsesText(row.output_text) ||
      normalizeResponsesText(row.message)
    );
  }
  return "";
}

function normalizeReasoningText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const row = entry as { text?: unknown; summary?: unknown };
          return (
            normalizeResponsesText(row.text) ||
            normalizeResponsesText(row.summary)
          );
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value && typeof value === "object") {
    const row = value as { text?: unknown; summary?: unknown };
    return (
      normalizeResponsesText(row.text) || normalizeResponsesText(row.summary)
    );
  }
  return "";
}

function extractReasoningSummary(value: unknown): string {
  return normalizeReasoningText(value);
}

export type NormalizedResponsesStep = {
  responseId?: string;
  text: string;
  toolCalls: AgentToolCall[];
  outputItems: unknown[];
  completion: ModelTurnCompletion;
};

export type ResponsesFilePartResolver = (
  part: Extract<AgentModelContentPart, { type: "file_ref" }>,
  signal?: AbortSignal,
) => Promise<ResponsesInputContentPart[]>;

function collectConsecutiveToolMessages(
  messages: AgentModelMessage[],
  startIndex: number,
): Extract<AgentModelMessage, { role: "tool" }>[] {
  const toolMessages: Extract<AgentModelMessage, { role: "tool" }>[] = [];
  for (let index = startIndex; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "tool") break;
    toolMessages.push(message);
  }
  return toolMessages;
}

function buildResponsesToolResultSummaryMessage(
  toolMessages: readonly Extract<AgentModelMessage, { role: "tool" }>[],
): ResponsesInputItem | null {
  if (!toolMessages.length) return null;
  return {
    type: "message",
    role: "user",
    content: toolMessages
      .map(
        (message) =>
          `Previous tool result (${message.name}, call_id=${message.tool_call_id}):\n${message.content}`,
      )
      .join("\n\n"),
  };
}

async function buildResponsesContentParts(
  parts: AgentModelContentPart[],
  options: {
    resolveFilePart: ResponsesFilePartResolver;
    signal?: AbortSignal;
  },
): Promise<ResponsesInputContentPart[]> {
  const contentParts: ResponsesInputContentPart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      contentParts.push({ type: "input_text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      contentParts.push({
        type: "input_image",
        image_url: part.image_url.url,
        detail: part.image_url.detail,
      });
      continue;
    }
    const resolved = await options.resolveFilePart(part, options.signal);
    contentParts.push(...resolved);
  }
  return contentParts;
}

export async function buildResponsesInitialInput(
  messages: AgentModelMessage[],
  options: {
    resolveFilePart: ResponsesFilePartResolver;
    signal?: AbortSignal;
  },
): Promise<{ instructions?: string; input: ResponsesInputItem[] }> {
  const instructionsParts: string[] = [];
  const input: ResponsesInputItem[] = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "tool") {
      const toolMessages = collectConsecutiveToolMessages(messages, index);
      index += toolMessages.length - 1;
      const summary = buildResponsesToolResultSummaryMessage(toolMessages);
      if (summary) input.push(summary);
      continue;
    }
    if (message.role === "system") {
      const text = stringifyMessageContent(message.content);
      if (!text) continue;
      // Keep paper text out of the single 1,048,576-character instructions
      // field. The host still supplies the citation and tool-use rules there.
      if (message.sourceData) {
        input.push({ type: "message", role: "user", content: text });
      } else {
        instructionsParts.push(text);
      }
      continue;
    }
    if (
      message.role === "assistant" &&
      typeof message.content === "string" &&
      !message.content.trim() &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length
    ) {
      continue;
    }
    if (typeof message.content === "string") {
      input.push({
        type: "message",
        role: message.role,
        content: message.content,
      });
      continue;
    }
    input.push({
      type: "message",
      role: message.role,
      content: await buildResponsesContentParts(message.content, options),
    });
  }

  return {
    instructions: instructionsParts.length
      ? instructionsParts.join("\n\n")
      : undefined,
    input,
  };
}

export async function buildResponsesContinuationInput(
  messages: AgentModelMessage[],
  options: {
    resolveFilePart: ResponsesFilePartResolver;
    signal?: AbortSignal;
  },
): Promise<ResponsesInputItem[]> {
  const { toolMessages, followupUserMessages } =
    groupToolContinuationMessages(messages);
  const outputs: ResponsesInputItem[] = toolMessages.map((message) => ({
    type: "function_call_output",
    call_id: message.tool_call_id,
    output: message.content,
  }));
  for (const message of followupUserMessages) {
    if (typeof message.content === "string") {
      outputs.push({
        type: "message",
        role: "user",
        content: message.content,
      });
      continue;
    }
    outputs.push({
      type: "message",
      role: "user",
      content: await buildResponsesContentParts(message.content, options),
    });
  }
  return outputs;
}

export async function buildResponsesStepInput(
  params: AgentStepParams,
  previous: unknown[] | null,
  resolveFilePart: ResponsesFilePartResolver,
) {
  const options = { resolveFilePart, signal: params.signal };
  // The previous input already contains the uploaded files and paper text.
  // Rebuild the instructions, but only resolve attachments in the new delta.
  const initial = await buildResponsesInitialInput(
    previous
      ? params.messages.filter((m) => m.role === "system" && !m.sourceData)
      : params.messages,
    options,
  );
  const inputItems = previous
    ? [
        ...previous,
        ...(await buildResponsesContinuationInput(
          params.continuationMessages || [],
          options,
        )),
      ]
    : initial.input;
  return {
    instructions:
      initial.instructions?.trim() ||
      "You are the agent runtime inside a Zotero plugin.",
    inputItems,
  };
}

function extractOutputTextFromContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => extractOutputTextFromContent(entry))
      .filter(Boolean)
      .join("");
  }
  if (!content || typeof content !== "object") return "";
  const row = content as ResponsesOutputContent & {
    delta?: unknown;
    content?: unknown;
  };
  const typeValue = typeof row.type === "string" ? row.type.toLowerCase() : "";
  if (typeValue === "reasoning" || typeValue === "reasoning_summary") {
    return "";
  }
  if (
    typeValue === "output_text" ||
    typeValue === "text" ||
    typeValue === "message" ||
    typeValue === ""
  ) {
    return (
      normalizeResponsesText(row.text) ||
      normalizeResponsesText(row.delta) ||
      extractOutputTextFromContent(row.content)
    );
  }
  return "";
}

function normalizeToolCallsInPlace(outputs: unknown[]): AgentToolCall[] {
  const calls: AgentToolCall[] = [];
  const callIds = new Set<string>();
  const itemIds = new Set<string>();
  for (let index = 0; index < outputs.length; index += 1) {
    const output = outputs[index];
    if (!output || typeof output !== "object") continue;
    const row = output as ResponsesOutputItem;
    const typeValue =
      typeof row.type === "string" ? row.type.toLowerCase() : "";
    if (typeValue !== "function_call") continue;
    const name =
      typeof row.name === "string" && row.name.trim() ? row.name.trim() : "";
    const itemId = typeof row.id === "string" ? row.id.trim() : "";
    const callId =
      typeof row.call_id === "string" && row.call_id.trim()
        ? row.call_id.trim()
        : itemId;
    if (
      !name ||
      !callId ||
      (row.status != null && row.status !== "completed")
    ) {
      throw new Error(
        "The provider returned an incomplete tool call; no tool was executed.",
      );
    }
    if (callIds.has(callId) || (itemId && itemIds.has(itemId))) {
      throw new Error(
        "The provider returned a duplicate or conflicting tool call identifier; no tool was executed.",
      );
    }
    callIds.add(callId);
    if (itemId) itemIds.add(itemId);
    let args: unknown = row.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        throw new Error(
          "The provider returned malformed tool arguments; the tool was not executed.",
        );
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error(
        "The provider returned non-object tool arguments; the tool was not executed.",
      );
    }
    // Some relays supply only the item id or already-decoded arguments.
    // Replay the same call_id as its function_call_output on the next step.
    outputs[index] = {
      ...row,
      name,
      call_id: callId,
      arguments:
        typeof row.arguments === "string"
          ? row.arguments
          : JSON.stringify(args),
    };
    calls.push({ id: callId, name, arguments: args });
  }
  return calls;
}

function extractOutputText(outputs: unknown): string {
  if (!Array.isArray(outputs)) return "";
  return outputs
    .map((output) => {
      if (!output || typeof output !== "object") return "";
      const row = output as ResponsesOutputItem;
      const typeValue =
        typeof row.type === "string" ? row.type.toLowerCase() : "";
      if (
        typeValue === "function_call" ||
        typeValue === "reasoning" ||
        typeValue === "reasoning_summary"
      )
        return "";
      return (
        extractOutputTextFromContent(row.content) ||
        normalizeResponsesText(row.text)
      );
    })
    .filter(Boolean)
    .join("");
}

function getResponseOutputItemKeys(item: unknown): string[] {
  if (!item || typeof item !== "object") return [];
  const row = item as ResponsesOutputItem;
  const keys: string[] = [];
  if (typeof row.id === "string" && row.id.trim()) {
    keys.push(`id:${row.id.trim()}`);
  }
  if (typeof row.call_id === "string" && row.call_id.trim()) {
    keys.push(`call:${row.call_id.trim()}`);
  }
  return keys;
}

function getResponseOutputItemKey(item: unknown): string | null {
  return getResponseOutputItemKeys(item)[0] ?? null;
}

function mergeResponseOutputItems(
  payloadItems: unknown[],
  streamedItems: ResponsesOutputItem[],
  finalOutputProvided: boolean,
): unknown[] {
  if (!streamedItems.length) return payloadItems;
  const merged = [...payloadItems];
  const indexByKey = new Map<string, number>();
  for (let index = 0; index < merged.length; index += 1) {
    for (const key of getResponseOutputItemKeys(merged[index])) {
      indexByKey.set(key, index);
    }
  }
  for (const item of streamedItems) {
    const keys = getResponseOutputItemKeys(item);
    const matches = new Set(
      keys
        .map((key) => indexByKey.get(key))
        .filter((index) => index !== undefined),
    );
    if (matches.size > 1) {
      throw new Error(
        "Responses output item identifiers refer to conflicting final items.",
      );
    }
    const existingIndex = matches.values().next().value;
    if (typeof existingIndex === "number") {
      merged[existingIndex] = {
        ...item,
        ...(merged[existingIndex] as ResponsesOutputItem),
      };
      continue;
    }
    if (finalOutputProvided) continue;
    for (const key of keys) indexByKey.set(key, merged.length);
    merged.push(item);
  }
  return merged;
}

export function normalizeResponsesStepFromPayload(
  data: ResponsesPayload,
): NormalizedResponsesStep {
  const outputs = Array.isArray(data.output) ? [...data.output] : [];
  const responseId =
    typeof data.id === "string" && data.id.trim() ? data.id.trim() : undefined;
  const status =
    data.error != null
      ? "failed"
      : typeof data.status === "string"
        ? data.status.trim().toLowerCase()
        : "";
  let completion = normalizeProviderCompletion(
    !status || status === "incomplete"
      ? data.incomplete_details?.reason
      : undefined,
    {
      responseStatus: status,
    },
  );
  if (status === "incomplete" && completion.status === "complete") {
    completion = {
      status: "blocked",
      reason: "other",
      providerReason: "incomplete",
    };
  }
  const toolCalls =
    completion.status === "complete" ? normalizeToolCallsInPlace(outputs) : [];
  const text =
    stringifyUnknown(data.output_text).trim() ||
    extractOutputText(outputs).trim();
  return {
    responseId,
    text,
    toolCalls,
    outputItems: outputs,
    completion,
  };
}

async function reportResponsesUsage(
  usage: ResponsesPayload["usage"],
  onUsage: AgentStepParams["onUsage"],
) {
  if (!onUsage || !usage) return;
  const promptTokens =
    typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const completionTokens =
    typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  const totalTokens =
    typeof usage.total_tokens === "number"
      ? usage.total_tokens
      : promptTokens + completionTokens;
  if (totalTokens > 0) {
    await onUsage({
      promptTokens,
      completionTokens,
      totalTokens,
      ...extractContextCacheUsage(usage),
      ...(typeof usage.input_tokens === "number"
        ? { contextTokens: promptTokens, contextWindowIsAuthoritative: true }
        : {}),
    });
  }
}

/** A relay can return a single JSON response even when streaming was requested. */
async function readResponsesStep(
  response: Response,
  params: AgentStepParams,
): Promise<NormalizedResponsesStep> {
  const contentType = response.headers?.get?.("content-type") || "";
  if (response.body && !/[/+]json(?:\s*;|$)/i.test(contentType)) {
    return parseResponsesStepStream(
      response.body,
      params.onTextDelta,
      params.onReasoning,
      params.onUsage,
    );
  }
  const data = (await response.json()) as ResponsesPayload;
  await reportResponsesUsage(data.usage, params.onUsage);
  return normalizeResponsesStepFromPayload(data);
}

function replayableOutputItems(step: NormalizedResponsesStep): unknown[] {
  const items =
    step.completion.status === "complete"
      ? [...step.outputItems]
      : step.outputItems.filter((item) => {
          const type = String(
            (item as ResponsesOutputItem | null)?.type || "",
          ).toLowerCase();
          return type !== "function_call" && type !== "tool_call";
        });
  // Responses rejects an orphan reasoning item immediately before a user
  // message. A truncated tool call must never be replayed during recovery.
  while (
    (items.at(-1) as ResponsesOutputItem | undefined)?.type === "reasoning"
  ) {
    items.pop();
  }
  if (step.text && !step.toolCalls.length && !extractOutputText(items)) {
    items.push({ type: "message", role: "assistant", content: step.text });
  }
  return items;
}

export async function finishResponsesStep(
  response: Response,
  params: AgentStepParams,
  inputItems: unknown[],
): Promise<{ step: AgentModelStep; conversationItems: unknown[] }> {
  const normalized = await readResponsesStep(response, params);
  params.signal?.throwIfAborted();
  const { text, toolCalls, completion } = normalized;
  const reason = resolveAgentRecoverableCompletion(completion);
  const conversationItems = [
    ...inputItems,
    ...replayableOutputItems(normalized),
  ];
  const assistantMessage = { role: "assistant" as const, content: text };
  if (reason) {
    return {
      conversationItems,
      step: {
        kind: "incomplete",
        reason,
        providerReason: completion.providerReason,
        text,
        recoveryInstruction: buildAgentRecoveryInstruction(reason, "tool call"),
        assistantMessage,
      },
    };
  }
  if (toolCalls.length) {
    const ids = new Set(toolCalls.map((call) => call.id));
    for (const item of inputItems) {
      const previous = item as ResponsesOutputItem | null;
      if (
        previous?.type === "function_call_output" &&
        ids.has(String(previous.call_id))
      ) {
        throw new Error(
          "The provider repeated a completed tool call identifier; no tool was executed.",
        );
      }
    }
    return {
      conversationItems,
      step: {
        kind: "tool_calls",
        calls: toolCalls,
        assistantMessage: { ...assistantMessage, tool_calls: toolCalls },
      },
    };
  }
  if (!text)
    throw new Error("The Responses API returned no answer or tool calls.");
  return { conversationItems, step: { kind: "final", text, assistantMessage } };
}

export async function parseResponsesStepStream(
  stream: ReadableStream<Uint8Array>,
  onTextDelta?: (delta: string) => void | Promise<void>,
  onReasoning?: (event: ReasoningEvent) => void | Promise<void>,
  onUsage?: (usage: UsageStats) => void | Promise<void>,
): Promise<NormalizedResponsesStep> {
  const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let buffer = "";
  let responseId: string | undefined;
  let latestPayload: ResponsesPayload | null = null;
  const answer = new ResponsesText();
  const streamedOutputs: ResponsesOutputItem[] = [];
  const completedOutputKeys = new Set<string>();
  const eventTypesSeen = new Set<string>();

  let sawSummaryDelta = false;
  let sawSummaryFinal = false;
  let sawDetailsDelta = false;
  let sawDetailsFinal = false;

  const mergeOutputItem = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const normalizedItem = item as ResponsesOutputItem;
    const key = getResponseOutputItemKey(normalizedItem);
    if (!key) {
      streamedOutputs.push(normalizedItem);
      return;
    }
    const existingIndex = streamedOutputs.findIndex(
      (entry) => getResponseOutputItemKey(entry) === key,
    );
    if (existingIndex >= 0) {
      if (
        completedOutputKeys.has(key) &&
        streamedOutputs[existingIndex].type === "function_call"
      ) {
        throw new Error(
          "The provider changed a completed tool call; no tool was executed.",
        );
      }
      streamedOutputs[existingIndex] = {
        ...streamedOutputs[existingIndex],
        ...normalizedItem,
      };
      return;
    }
    streamedOutputs.push(normalizedItem);
  };

  const emitReasoning = async (event: ReasoningEvent) => {
    if (!onReasoning) return;
    const summary =
      typeof event.summary === "string" && event.summary.length > 0
        ? event.summary
        : undefined;
    const details =
      typeof event.details === "string" && event.details.length > 0
        ? event.details
        : undefined;
    if (!summary && !details) return;
    await onReasoning({ summary, details });
  };

  const emitAnswer = async (
    value: unknown,
    mode: "delta" | "snapshot" | "final",
    position: ResponsesTextPosition = {},
  ): Promise<void> => {
    if (value === undefined || value === null) return;
    const text =
      extractOutputTextFromContent(value) || normalizeResponsesText(value);
    const delta = answer.update(text, mode, position);
    if (delta && onTextDelta) await onTextDelta(delta);
  };

  const emitOutputItem = async (
    value: unknown,
    position: ResponsesTextPosition = {},
    mode: "delta" | "snapshot" | "final" = "final",
  ) => {
    if (!value || typeof value !== "object") return;
    const item = value as ResponsesOutputItem;
    if (
      item.type !== "message" &&
      item.type !== "output_text" &&
      item.type !== "text"
    )
      return;
    const base = { ...position, item_id: item.id ?? position.item_id };
    if (Array.isArray(item.content)) {
      for (const [content_index, part] of item.content.entries()) {
        await emitAnswer(extractOutputTextFromContent(part), mode, {
          ...base,
          content_index,
        });
      }
    } else {
      await emitAnswer(item.content ?? item.text, mode, base);
    }
  };

  const emitReasoningFromOutputItem = async (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const row = value as {
      type?: unknown;
      summary?: unknown;
      content?: unknown;
      text?: unknown;
      reasoning?: unknown;
    };
    const typeValue =
      typeof row.type === "string" ? row.type.toLowerCase() : "";
    if (typeValue !== "reasoning") return;
    if (!sawSummaryDelta && !sawSummaryFinal) {
      await emitReasoning({ summary: extractReasoningSummary(row.summary) });
    }
    if (!sawDetailsDelta && !sawDetailsFinal) {
      await emitReasoning({
        details:
          normalizeReasoningText(row.content) ||
          normalizeReasoningText(row.reasoning) ||
          normalizeReasoningText(row.text),
      });
    }
  };

  try {
    readStream: while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      // Some relays close immediately after the terminal JSON, without LF.
      buffer = done ? "" : lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") break readStream;
        const parsed = JSON.parse(data) as {
          type?: unknown;
          item_id?: unknown;
          arguments?: unknown;
          output_index?: unknown;
          content_index?: unknown;
          delta?: unknown;
          text?: unknown;
          summary?: unknown;
          reasoning?: unknown;
          item?: unknown;
          message?: { content?: unknown };
          part?: {
            type?: unknown;
            summary?: unknown;
            content?: unknown;
            text?: unknown;
          };
          response?: ResponsesPayload;
        };
        const eventType =
          typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
        if (eventType) eventTypesSeen.add(eventType);
        if (eventType === "response.output_text.delta") {
          await emitAnswer(parsed.delta, "delta", parsed);
          continue;
        }
        if (eventType === "response.output_text.done") {
          await emitAnswer(parsed.text ?? parsed.delta, "final", parsed);
          continue;
        }
        if (
          eventType === "response.content_part.added" ||
          eventType === "response.content_part.delta"
        ) {
          const partType =
            typeof parsed.part?.type === "string"
              ? parsed.part.type.toLowerCase()
              : "";
          if (!partType || partType === "output_text" || partType === "text") {
            await emitAnswer(
              parsed.delta ??
                parsed.text ??
                parsed.part?.text ??
                parsed.part?.content,
              eventType === "response.content_part.added"
                ? "snapshot"
                : "delta",
              parsed,
            );
          }
          continue;
        }
        if (eventType === "response.content_part.done") {
          const partType =
            typeof parsed.part?.type === "string"
              ? parsed.part.type.toLowerCase()
              : "";
          if (!partType || partType === "output_text" || partType === "text") {
            await emitAnswer(
              parsed.text ??
                parsed.delta ??
                parsed.part?.text ??
                parsed.part?.content,
              "final",
              parsed,
            );
          }
          continue;
        }
        if (
          eventType === "response.message.delta" ||
          eventType === "response.message.added"
        ) {
          await emitOutputItem(
            { type: "message", ...parsed.message },
            parsed,
            eventType === "response.message.added" ? "snapshot" : "delta",
          );
          continue;
        }
        if (eventType === "response.message.done") {
          await emitOutputItem({ type: "message", ...parsed.message }, parsed);
          continue;
        }
        if (
          (eventType === "response.reasoning_summary.delta" ||
            eventType === "response.reasoning_summary_text.delta") &&
          parsed.delta
        ) {
          sawSummaryDelta = true;
          await emitReasoning({
            summary: normalizeResponsesText(parsed.delta),
          });
          continue;
        }
        if (
          (eventType === "response.reasoning_summary.done" ||
            eventType === "response.reasoning_summary_text.done") &&
          (parsed.text || parsed.delta)
        ) {
          sawSummaryFinal = true;
          if (!sawSummaryDelta) {
            await emitReasoning({
              summary: normalizeResponsesText(parsed.text ?? parsed.delta),
            });
          }
          continue;
        }
        if (
          (eventType === "response.reasoning_summary_part.added" ||
            eventType === "response.reasoning_summary_part.done") &&
          parsed.part
        ) {
          const partType =
            typeof parsed.part.type === "string"
              ? parsed.part.type.toLowerCase()
              : "";
          if (
            !partType ||
            partType === "summary_text" ||
            partType === "reasoning_summary"
          ) {
            // Skip if we already streamed this content via delta events
            if (!sawSummaryDelta) {
              const partSummary = normalizeResponsesText(
                parsed.part.text ?? parsed.part.content ?? parsed.part.summary,
              );
              if (partSummary) {
                sawSummaryFinal = true;
                await emitReasoning({ summary: partSummary });
              }
            }
          }
          continue;
        }
        if (
          (eventType === "response.reasoning.delta" ||
            eventType === "response.reasoning_text.delta") &&
          parsed.delta
        ) {
          sawDetailsDelta = true;
          await emitReasoning({
            details: normalizeResponsesText(parsed.delta),
          });
          continue;
        }
        if (
          (eventType === "response.reasoning.done" ||
            eventType === "response.reasoning_text.done") &&
          (parsed.text || parsed.delta)
        ) {
          sawDetailsFinal = true;
          if (!sawDetailsDelta) {
            await emitReasoning({
              details: normalizeResponsesText(parsed.text ?? parsed.delta),
            });
          }
          continue;
        }
        if (eventType === "response.reasoning" && parsed.reasoning) {
          sawDetailsFinal = true;
          if (!sawDetailsDelta) {
            await emitReasoning({
              details: normalizeReasoningText(parsed.reasoning),
            });
          }
          continue;
        }
        if (eventType === "response.function_call_arguments.done") {
          // A relay may keep arguments only on this event. It is never
          // sufficient to authorize a call without a completed output item.
          const item = streamedOutputs.find(
            (entry) =>
              entry.type === "function_call" &&
              typeof parsed.item_id === "string" &&
              entry.id === parsed.item_id,
          );
          if (
            item &&
            typeof parsed.arguments === "string" &&
            !completedOutputKeys.has(getResponseOutputItemKey(item) ?? "")
          ) {
            item.arguments = parsed.arguments;
          }
          continue;
        }
        if (
          eventType === "response.output_item.added" ||
          eventType === "response.output_item.delta" ||
          eventType === "response.output_item.done"
        ) {
          const item = parsed.item as ResponsesOutputItem | undefined;
          mergeOutputItem(
            eventType === "response.output_item.done" &&
              item?.type === "function_call" &&
              item.status == null
              ? { ...item, status: "completed" }
              : item,
          );
          await emitReasoningFromOutputItem(parsed.item);
          const itemKey = getResponseOutputItemKey(parsed.item);
          if (eventType === "response.output_item.done" && itemKey)
            completedOutputKeys.add(itemKey);
          await emitOutputItem(
            parsed.item,
            parsed,
            eventType === "response.output_item.done" ? "final" : "snapshot",
          );
          continue;
        }
        if (
          eventType === "response.completed" ||
          eventType === "response.incomplete" ||
          eventType === "response.failed" ||
          eventType === "error"
        ) {
          const status =
            eventType === "response.completed"
              ? "completed"
              : eventType === "response.incomplete"
                ? "incomplete"
                : "failed";
          if (
            status !== "failed" &&
            (!parsed.response ||
              (parsed.response.status && parsed.response.status !== status))
          ) {
            throw new Error(
              "Responses terminal event has an invalid response status.",
            );
          }
          latestPayload = { ...parsed.response, status };
          if (
            typeof parsed.response?.id === "string" &&
            parsed.response.id.trim()
          ) {
            responseId = parsed.response.id.trim();
          }
          const outputs = Array.isArray(parsed.response?.output)
            ? parsed.response.output
            : [];
          for (const output of outputs) {
            await emitReasoningFromOutputItem(output);
          }
          const finalText =
            normalizeResponsesText(parsed.response?.output_text) ||
            extractOutputText(outputs);
          if (
            parsed.response?.output_text !== undefined ||
            Array.isArray(parsed.response?.output)
          ) {
            const delta = answer.finish(finalText);
            if (delta && onTextDelta) await onTextDelta(delta);
          }
          await reportResponsesUsage(parsed.response?.usage, onUsage);
          break readStream;
        }
      }
      if (done) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (latestPayload) {
    const outputItems = mergeResponseOutputItems(
      Array.isArray(latestPayload.output) ? latestPayload.output : [],
      streamedOutputs.filter(
        (item) =>
          item.type !== "function_call" ||
          completedOutputKeys.has(getResponseOutputItemKey(item) ?? ""),
      ),
      Array.isArray(latestPayload.output),
    );
    const normalized = normalizeResponsesStepFromPayload({
      ...latestPayload,
      output: outputItems,
    });
    const finalText = answer.text.trim();
    if (
      !finalText &&
      !normalized.toolCalls.length &&
      (outputItems.length || eventTypesSeen.size > 0)
    ) {
      logEmptyResponse(
        "LLM Agent: Empty responses step after completed payload",
        {
          responseId: normalized.responseId || responseId,
          eventTypes: Array.from(eventTypesSeen),
          outputItemTypes: outputItems
            .map((item) =>
              item && typeof item === "object"
                ? (item as { type?: unknown }).type
                : undefined,
            )
            .filter(Boolean),
          hasOutputText:
            Boolean(
              latestPayload.output_text &&
              normalizeResponsesText(latestPayload.output_text),
            ) || false,
        },
      );
    }
    return {
      responseId: normalized.responseId || responseId,
      text: finalText,
      toolCalls: normalized.toolCalls,
      outputItems: normalized.outputItems,
      completion: normalized.completion,
    };
  }

  const toolCalls: AgentToolCall[] = [];
  const finalText =
    answer.text.trim() || extractOutputText(streamedOutputs).trim();
  if (!finalText && (streamedOutputs.length || eventTypesSeen.size > 0)) {
    logEmptyResponse(
      "LLM Agent: Empty responses step without completed payload",
      {
        responseId,
        eventTypes: Array.from(eventTypesSeen),
        outputItemTypes: streamedOutputs
          .map((item) => item.type)
          .filter(Boolean),
      },
    );
  }
  return {
    responseId,
    text: finalText,
    toolCalls,
    outputItems: streamedOutputs,
    completion: {
      status: "blocked",
      reason: "other",
      providerReason: "stream_interrupted",
    },
  };
}
