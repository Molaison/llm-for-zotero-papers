import {
  buildReasoningPayload,
  buildPromptCachePayloadHints,
  postWithReasoningFallback,
  resolveRequestAuthState,
} from "../../utils/llmClient";
import { normalizeTemperature } from "../../utils/normalization";
import { resolveProviderTransportEndpoint } from "../../utils/providerTransport";
import type {
  AgentModelCapabilities,
  AgentRuntimeRequest,
  AgentModelStep,
} from "../types";
import type { AgentModelAdapter, AgentStepParams } from "./adapter";
import { buildAgentModelCapabilities } from "./contentCapabilities";
import { resolveRequestContentInputs } from "./messageBuilder";
import {
  buildResponsesStepInput,
  finishResponsesStep,
} from "./responsesShared";
import { buildResponsesFunctionTools } from "./shared";
import { CODEX_DIRECT_RESPONSES_URL } from "../../codexAuth/auth";
import {
  assertCodexDirectModelAvailable,
  sanitizeCodexDirectReasoningConfig,
} from "../../codexAuth/modelCatalog";

function isCodexAuthRequest(request: AgentRuntimeRequest): boolean {
  return (
    request.authMode === "codex_auth" ||
    /chatgpt\.com\/backend-api\/codex\/responses/i.test(
      (request.apiBase || "").trim(),
    )
  );
}

export {
  normalizeResponsesStepFromPayload as normalizeStepFromPayload,
  parseResponsesStepStream,
} from "./responsesShared";

export class CodexResponsesAgentAdapter implements AgentModelAdapter {
  private conversationItems: unknown[] | null = null;

  getCapabilities(request: AgentRuntimeRequest): AgentModelCapabilities {
    return buildAgentModelCapabilities({
      streaming: true,
      toolCalls: isCodexAuthRequest(request),
      contentInputs: resolveRequestContentInputs(request),
      fileInputs: false,
      reasoning: true,
    });
  }

  supportsTools(request: AgentRuntimeRequest): boolean {
    return this.getCapabilities(request).toolCalls;
  }

  resetState(): void {
    this.conversationItems = null;
  }

  async runStep(params: AgentStepParams): Promise<AgentModelStep> {
    const request = params.request;
    const auth = await resolveRequestAuthState({
      authMode: request.authMode || "api_key",
      apiKey: request.apiKey || "",
      signal: params.signal,
    });
    const { instructions, inputItems } = await buildResponsesStepInput(
      params,
      this.conversationItems,
      async (part) => [
        {
          type: "input_text" as const,
          text: `[Prepared file: ${part.file_ref.name}]`,
        },
      ],
    );
    const isCodexDirect = request.authMode === "codex_auth";
    if (isCodexDirect) {
      assertCodexDirectModelAvailable(request.model || "");
    }
    const url = isCodexDirect
      ? CODEX_DIRECT_RESPONSES_URL
      : resolveProviderTransportEndpoint({
          protocol: "codex_responses",
          apiBase: request.apiBase || "",
        });
    const initialReasoning = isCodexDirect
      ? sanitizeCodexDirectReasoningConfig(
          request.model || "",
          request.reasoning,
        )
      : request.reasoning;
    const response = await postWithReasoningFallback({
      url,
      scope: { conversationKey: request.conversationKey },
      auth,
      modelName: request.model,
      initialReasoning,
      buildPayload: (reasoningOverride) => {
        const reasoningPayload = buildReasoningPayload(
          isCodexDirect
            ? sanitizeCodexDirectReasoningConfig(
                request.model || "",
                reasoningOverride,
              )
            : reasoningOverride,
          true,
          request.model,
          request.apiBase,
          "codex_responses",
          isCodexDirect
            ? undefined
            : { profileOverride: request.advanced?.profileOverride },
        );
        return {
          model: request.model,
          instructions,
          input: inputItems,
          ...buildPromptCachePayloadHints(request.contextCache),
          include: ["reasoning.encrypted_content"],
          tools: buildResponsesFunctionTools(params.tools),
          tool_choice: "auto",
          store: false,
          stream: true,
          ...reasoningPayload.extra,
          ...(isCodexDirect || reasoningPayload.omitTemperature
            ? {}
            : {
                temperature: normalizeTemperature(
                  request.advanced?.temperature,
                ),
              }),
        };
      },
      signal: params.signal,
    });
    const result = await finishResponsesStep(response, params, inputItems);
    this.conversationItems = result.conversationItems;
    return result.step;
  }
}
