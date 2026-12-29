import type { AgentRuntimeRequest, AgentToolDefinition } from "../../types";
import type { PdfPageService } from "../../services/pdfPageService";
import type { ZoteroGateway } from "../../services/zoteroGateway";
import { AttachmentReadService } from "../../services/attachmentReadService";
import {
  fail,
  findAttachment,
  normalizePositiveInt,
  ok,
  validateObject,
} from "../shared";
import { normalizeTarget } from "./pdfToolUtils";
import type { PdfTarget } from "./pdfToolUtils";
import { readOnlyInvocationPlan } from "../../authorization/invocationPlan";

type ReadAttachmentInput = {
  target?: PdfTarget;
  maxChars?: number;
  attachFile?: boolean;
};

/** Resolve the review and execution against the same exact uploaded file. */
function resolveUpload(request: AgentRuntimeRequest, target?: PdfTarget) {
  if (target && !target.attachmentId && !target.name) return null;
  const files = (request.attachments || []).filter(
    (entry) => entry.category !== "image",
  );
  if (!target && !files.length) return null;
  const upload = target
    ? findAttachment(request.attachments, target)
    : files.length === 1
      ? files[0]
      : null;
  if (!upload?.storedPath || upload.category === "image") {
    throw new Error(
      "Could not identify the attached file. Use its exact attachmentId.",
    );
  }
  return upload;
}

export function createReadAttachmentTool(
  zoteroGateway: ZoteroGateway,
  pdfPageService: PdfPageService,
): AgentToolDefinition<ReadAttachmentInput, unknown> {
  const attachmentReadService = new AttachmentReadService(zoteroGateway);

  return {
    spec: {
      name: "read_attachment",
      description:
        "Read a non-PDF attachment by target; attachFile:true sends the whole file after user review. For PDFs use paper_read.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "object",
            description: "Target attachment.",
            properties: {
              contextItemId: {
                type: "number",
                description: "Zotero attachment item ID",
              },
              itemId: {
                type: "number",
                description: "Zotero parent item ID",
              },
              attachmentId: {
                type: "string",
                description: "Uploaded attachment ID",
              },
              name: {
                type: "string",
                description: "Uploaded attachment name",
              },
            },
            additionalProperties: false,
          },
          maxChars: {
            type: "number",
            description: "Text truncation limit. Omit to read full content.",
          },
          attachFile: {
            type: "boolean",
            description:
              "If true, prepare the whole file as a model-readable artifact " +
              "instead of reading content inline.",
          },
        },
      },
      executionClass: "read",
      workCategory: "retrieval",
    },
    presentation: {
      label: "Read Attachment",
      summaries: {
        onCall: ({ args }) => {
          const a = args as Record<string, unknown> | null;
          return a?.attachFile
            ? "Preparing file for model"
            : "Reading attachment content";
        },
        onDenied: "Attachment reading cancelled",
        onSuccess: ({ content }) => {
          const c = content as Record<string, unknown> | null;
          if (c?.result) return "Prepared the file for direct reading";
          return "Read attachment content";
        },
      },
    },
    validate: (args) => {
      if (!validateObject<Record<string, unknown>>(args)) {
        return fail("Expected an object");
      }
      const input: ReadAttachmentInput = {
        target: normalizeTarget(args.target),
        maxChars: normalizePositiveInt(args.maxChars),
        attachFile: args.attachFile === true,
      };
      const rawTarget = args.target;
      if (
        rawTarget !== undefined &&
        (!input.target ||
          !validateObject<Record<string, unknown>>(rawTarget) ||
          Object.entries(rawTarget).some(([key, value]) => {
            if (key === "itemId" || key === "contextItemId")
              return !Number.isSafeInteger(value) || Number(value) < 1;
            if (key === "name" || key === "attachmentId")
              return typeof value !== "string" || !value.trim();
            return true;
          }))
      ) {
        return fail(
          "Use a valid attachment target with positive Zotero IDs or a non-empty upload name or ID.",
        );
      }
      if (
        (input.target?.attachmentId || input.target?.name) &&
        (input.target?.itemId || input.target?.contextItemId)
      ) {
        return fail("Choose either an uploaded file or a Zotero attachment.");
      }
      if (!input.attachFile && !input.target?.contextItemId) {
        return fail(
          "read_attachment requires target.contextItemId — the Zotero attachment item ID to read",
        );
      }
      return ok(input);
    },
    createPendingAction: async (input, context) => {
      if (!input.attachFile) return null as never;

      const explicitTarget = input.target;
      const attachment = resolveUpload(context.request, explicitTarget);
      const libraryPdf = attachment
        ? null
        : await pdfPageService.resolveTarget({
            request: context.request,
            ...explicitTarget,
          });
      const attachmentName =
        attachment?.name ||
        libraryPdf?.attachmentName ||
        libraryPdf?.title ||
        "Attached file";
      const mimeType =
        attachment?.mimeType || libraryPdf?.mimeType || "application/pdf";
      return {
        toolName: "read_attachment",
        title: attachmentName,
        description:
          'Review the file details below. Click "Send to model" to let the model inspect this attachment.',
        confirmLabel: "Send to model",
        cancelLabel: "Cancel",
        fields: [
          {
            type: "review_table",
            id: "fileReview",
            rows: [
              {
                key: "file",
                label: "File",
                before: attachment?.category || "attachment",
                after: attachmentName,
              },
              {
                key: "mimeType",
                label: "Type",
                before: attachment?.category || "attachment",
                after: mimeType,
              },
            ],
          },
        ],
      };
    },
    planInvocation: (input) =>
      readOnlyInvocationPlan({
        domains: input.attachFile ? ["filesystem", "network"] : ["filesystem"],
        effects: input.attachFile ? ["read", "egress"] : ["read"],
        reason: input.attachFile
          ? "The host reads the attachment and sends the reviewed artifact to the model."
          : "The host-owned attachment reader returns extracted text without changing the file.",
      }),
    execute: async (input, context) => {
      if (input.attachFile) {
        // Attach file mode — prepare file for model
        const explicitTarget = input.target;
        const uploadedAttachment = resolveUpload(
          context.request,
          explicitTarget,
        );

        if (uploadedAttachment) {
          if (uploadedAttachment.category === "pdf") {
            const prepared = await pdfPageService.preparePdfFileForModel({
              request: context.request,
              attachmentId: uploadedAttachment.id,
              name: uploadedAttachment.name,
            });
            return {
              content: {
                result: {
                  attachmentId: uploadedAttachment.id,
                  name: uploadedAttachment.name,
                  mimeType: uploadedAttachment.mimeType,
                },
              },
              artifacts: [prepared.artifact],
            };
          }
          return {
            results: [
              {
                id: uploadedAttachment.id,
                name: uploadedAttachment.name,
                mimeType: uploadedAttachment.mimeType,
                textContent: uploadedAttachment.textContent || "",
              },
            ],
          };
        }

        // Fall back to library PDF
        const prepared = await pdfPageService.preparePdfFileForModel({
          request: context.request,
          paperContext: explicitTarget?.paperContext,
          itemId: explicitTarget?.itemId,
          contextItemId: explicitTarget?.contextItemId,
          attachmentId: explicitTarget?.attachmentId,
          name: explicitTarget?.name,
        });
        return {
          content: {
            result: {
              title: prepared.target.title,
              mimeType: prepared.target.mimeType,
            },
          },
          artifacts: [prepared.artifact],
        };
      }

      // Read attachment content inline
      const contextItemId = input.target?.contextItemId;
      if (!contextItemId) {
        throw new Error(
          "read_attachment requires target.contextItemId — the Zotero attachment item ID to read",
        );
      }
      return attachmentReadService.readAttachmentContent({
        attachmentId: contextItemId,
        itemId: input.target?.itemId,
        maxChars: input.maxChars,
      });
    },
  };
}
