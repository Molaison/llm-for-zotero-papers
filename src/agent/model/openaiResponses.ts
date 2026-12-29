import {
  providerSupportsFileUploads,
  supportsInlineResponsesPdf,
} from "../../utils/providerPresets";
import {
  buildReasoningPayload,
  buildPromptCachePayloadHints,
  postWithReasoningFallback,
  resolveRequestAuthState,
  uploadFilesForResponses,
  readInlineResponsesPdf,
  type ChatFileAttachment,
} from "../../utils/llmClient";
import { normalizeTemperature } from "../../utils/normalization";
import { resolveProviderTransportEndpoint } from "../../utils/providerTransport";
import type {
  AgentModelCapabilities,
  AgentModelContentPart,
  AgentModelStep,
  AgentRuntimeRequest,
} from "../types";
import type { AgentModelAdapter, AgentStepParams } from "./adapter";
import { buildAgentModelCapabilities } from "./contentCapabilities";
import { resolveAgentTransmittedOutputPolicy } from "./limits";
import { estimateWirePayloadTokens } from "../../utils/modelInputCap";
import {
  buildResponsesStepInput,
  finishResponsesStep,
} from "./responsesShared";
import { buildResponsesFunctionTools } from "./shared";
import { resolveRequestContentInputs } from "./messageBuilder";

async function uploadFilePart(
  part: Extract<AgentModelContentPart, { type: "file_ref" }>,
  request: AgentRuntimeRequest,
  signal?: AbortSignal,
) {
  if (
    supportsInlineResponsesPdf(
      request.apiBase,
      request.providerProtocol,
      request.authMode,
    )
  ) {
    if (request.advanced?.inputMode === "text_only") {
      throw new Error("PDF attachments require a multimodal model.");
    }
    return [await readInlineResponsesPdf(part.file_ref, signal)];
  }
  if (!providerSupportsFileUploads(request.apiBase || "")) {
    throw new Error(
      "This provider does not support file uploads; use rendered document content.",
    );
  }
  const fileIds = await uploadFilesForResponses({
    apiBase: request.apiBase || "",
    apiKey: request.apiKey || "",
    attachments: [
      {
        name: part.file_ref.name,
        mimeType: part.file_ref.mimeType,
        storedPath: part.file_ref.storedPath,
        contentHash: part.file_ref.contentHash,
      } satisfies ChatFileAttachment,
    ],
    signal,
  });
  signal?.throwIfAborted();
  if (!fileIds.length) {
    throw new Error(
      "The Responses API could not upload the attachment. Check file access and /v1/files support, or use extracted text or page images.",
    );
  }
  return fileIds.map((fileId) => ({
    type: "input_file" as const,
    file_id: fileId,
  }));
}

export class OpenAIResponsesAgentAdapter implements AgentModelAdapter {
  private conversationItems: unknown[] | null = null;

  getCapabilities(request: AgentRuntimeRequest): AgentModelCapabilities {
    const contentInputs = resolveRequestContentInputs(request);
    return buildAgentModelCapabilities({
      streaming: true,
      toolCalls: true,
      contentInputs,
      fileInputs: contentInputs.nativeFiles,
      reasoning: true,
    });
  }

  supportsTools(_request: AgentRuntimeRequest): boolean {
    return true;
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
      (part, signal) => uploadFilePart(part, request, signal),
    );
    const url = resolveProviderTransportEndpoint({
      protocol: "responses_api",
      apiBase: request.apiBase || "",
      authMode: request.authMode,
    });
    const outputPolicy = resolveAgentTransmittedOutputPolicy(
      request,
      "responses_api",
      estimateWirePayloadTokens({
        instructions,
        input: inputItems,
        tools: params.tools,
      }),
    );
    params.signal?.throwIfAborted();
    params.onProviderDispatch?.();
    const response = await postWithReasoningFallback({
      url,
      scope: { conversationKey: request.conversationKey },
      auth,
      modelName: request.model,
      initialReasoning: request.reasoning,
      buildPayload: (reasoningOverride) => {
        const reasoningPayload = buildReasoningPayload(
          reasoningOverride,
          true,
          request.model,
          request.apiBase,
          "responses_api",
          { profileOverride: request.advanced?.profileOverride },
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
          ...(outputPolicy.mode === "numeric"
            ? { max_output_tokens: outputPolicy.tokens }
            : {}),
          ...reasoningPayload.extra,
          ...(reasoningPayload.omitTemperature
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
