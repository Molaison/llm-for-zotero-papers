import {
  describeCprPapersHttpFailure,
  encodeCprPapersRequestBody,
  prepareCprPaperRequest,
} from "../cprPapers";
import {
  prepareCprDirectWebRequest,
  CPR_DIRECT_WEB_UNCERTAIN_MESSAGE,
} from "../cprDirectWeb";
import { appLogger } from "../../core/logging";
import type {
  ReasoningEvent,
  UsageStats,
  ModelTurnOutcome,
} from "../../shared/llm";
import { resolveEndpoint } from "../apiHelpers";
import {
  sendProviderRequest,
  createProviderRequestScope,
} from "../providerTransport";
import type { ProviderRequestScope } from "../providerTransport";
import type { ReasoningConfig } from "../../shared/llm";
import type { PaperContextRef } from "../../shared/types";
import type { ModelProfileOverride } from "../../modelCapabilities";
type PapersRequest = {
  apiBase?: string;
  apiKey?: string;
  cprPaperItemId?: number;
  cprPaperSessionId?: string;
  cprPaperContexts?: readonly PaperContextRef[];
  prompt: string;
  model?: string;
  signal?: AbortSignal;
  requestScope?: ProviderRequestScope;
  reasoning?: ReasoningConfig;
  profileOverride?: ModelProfileOverride;
  images?: string[];
};
export function createPapersTransport<ChatParams extends PapersRequest>({
  resolveChatRouteCapabilities,
  parseResponsesStream,
  readLocalFileBytes,
  getFetch,
}: {
  resolveChatRouteCapabilities: (params: ChatParams) => {
    paperRegistry: boolean;
    directWebPdf: boolean;
  };
  parseResponsesStream: (
    body: ReadableStream<Uint8Array>,
    delta: (text: string) => void,
    reasoning: ((event: ReasoningEvent) => void) | undefined,
    usage: ((usage: UsageStats) => void) | undefined,
    options: { requireCompleted: boolean; collectRichWidgets: boolean },
  ) => Promise<ModelTurnOutcome>;
  readLocalFileBytes: (path: string) => Promise<Uint8Array>;
  getFetch: () => typeof fetch;
}) {
  async function callCprDirectWebStream(
    params: ChatParams,
    onDelta: (delta: string) => void,
    onReasoning?: (event: ReasoningEvent) => void,
    onUsage?: (usage: UsageStats) => void,
  ): Promise<ModelTurnOutcome> {
    if (!params.apiBase || !params.apiKey) {
      throw new Error("请配置 CPR API 地址和密钥。");
    }
    const requestScope = params.requestScope ?? createProviderRequestScope();
    const prepared = await prepareCprDirectWebRequest({
      model: params.model || "",
      apiBase: params.apiBase,
      reasoning: params.reasoning,
      profileOverride: params.profileOverride,
      prompt: params.prompt,
      refs: [...(params.cprPaperContexts || [])],
      requestScope,
      signal: params.signal,
      readBytes: readLocalFileBytes,
    });
    if (prepared.uncertain.length) {
      const warning = prepared.uncertain
        .map(
          (entry) => `${CPR_DIRECT_WEB_UNCERTAIN_MESSAGE} (${entry.filename})`,
        )
        .join("\n");
      const lastMessage =
        prepared.payload.input[prepared.payload.input.length - 1];
      const lastText = lastMessage?.content[lastMessage.content.length - 1];
      if (lastText?.type === "input_text") {
        lastText.text = `${warning}\n\n${lastText.text}`;
      }
    }
    let response: Response;
    try {
      const fetchFn = getFetch();
      const endpoint = resolveEndpoint(params.apiBase, "/v1/responses");
      const body = JSON.stringify(prepared.payload);
      params.signal?.throwIfAborted();
      prepared.markDispatched();
      response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body,
        signal: params.signal,
      });
      if (!response.ok) {
        throw new Error(
          `CPR ChatGPT Web HTTP ${response.status}: ${(await response.text()).slice(0, 600)}`,
        );
      }
      if (!response.body)
        throw new Error("CPR ChatGPT Web 未返回事件流；未自动重发。");
      const outcome = await parseResponsesStream(
        response.body,
        onDelta,
        onReasoning,
        onUsage,
        {
          requireCompleted: true,
          collectRichWidgets: true,
        },
      );
      if (outcome.completion.status === "complete") {
        prepared.accept();
      } else {
        prepared.markUncertain();
      }
      return outcome;
    } catch (error) {
      prepared.releaseUnsent();
      prepared.markUncertain();
      throw error;
    }
  }

  return async function callPapers(
    params: ChatParams,
    onDelta: (delta: string) => void,
    onReasoning?: (event: ReasoningEvent) => void,
    onUsage?: (usage: UsageStats) => void,
  ): Promise<ModelTurnOutcome | undefined> {
    const routeCapabilities = resolveChatRouteCapabilities(params);
    if (routeCapabilities.paperRegistry) {
      if (!params.apiBase || !params.apiKey)
        throw new Error("请配置 CPR API 地址和密钥。");
      const paperRequest = await prepareCprPaperRequest({
        itemId: params.cprPaperItemId,
        apiBase: params.apiBase,
        apiKey: params.apiKey,
        paperSessionId: params.cprPaperSessionId,
        model: params.model,
        reasoning: params.reasoning,
        profileOverride: params.profileOverride,
        fetchFn: getFetch(),
        signal: params.signal,
        prompt: params.prompt,
        images: params.images,
        readBytes: readLocalFileBytes,
      });
      const encodedRequest = encodeCprPapersRequestBody(paperRequest.payload);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      };
      if (encodedRequest.contentEncoding === "gzip") {
        headers["Content-Encoding"] = "gzip";
      }
      const response = await sendProviderRequest({
        url: resolveEndpoint(params.apiBase, "/v1/responses"),
        scope: params.requestScope ?? createProviderRequestScope(),
        fetchFn: getFetch(),
        init: {
          method: "POST",
          headers,
          body: encodedRequest.body,
          signal: params.signal,
        },
      });
      if (!response.ok) {
        const failure = describeCprPapersHttpFailure({
          status: response.status,
          bodyText: await response.text(),
          cfRay: response.headers.get("cf-ray"),
          requestId: response.headers.get("x-request-id"),
          wireBytes: encodedRequest.wireBytes,
          contentEncoding: encodedRequest.contentEncoding,
        });
        appLogger.warn("CPR papers request failed", {
          status: failure.status,
          wireBytes: failure.wireBytes,
          encoding: failure.contentEncoding,
          cfRay: failure.cfRay || "",
          requestId: failure.requestId || "",
          model: params.model || "",
          message: failure.responseMessage || "",
        });
        throw new Error(failure.error);
      }
      if (!response.body) {
        throw new Error(
          `CPR papers 未返回事件流（HTTP ${response.status}；wire=${encodedRequest.wireBytes} bytes；encoding=${encodedRequest.contentEncoding}）；未自动重发。`,
        );
      }
      const outcome = await parseResponsesStream(
        response.body,
        onDelta,
        onReasoning,
        onUsage,
        { requireCompleted: true, collectRichWidgets: true },
      );
      if (outcome.completion.status === "complete") paperRequest.accept();
      return outcome;
    }
    if (routeCapabilities.directWebPdf && params.cprPaperContexts?.length) {
      return callCprDirectWebStream(params, onDelta, onReasoning, onUsage);
    }
    return undefined;
  };
}
