import {
  annotationReplyInstructions,
  type AnnotationReplyContext,
} from "./annotationReply";
import type { AgentRuntimeRequest, AgentModelContentPart } from "../types";
import type { AgentToolDefinition } from "../types";

// A new batch has no implicit conversation history, memory, user tools or
// extra paper resources. A tool continuation stays within its own batch.
export function renderAnnotationPrompt(
  request: AgentRuntimeRequest,
  batch: AnnotationReplyContext,
  tools: readonly AgentToolDefinition<any, any>[],
) {
  const fixedPrompt = annotationReplyInstructions(batch);
  const { papers, sources } = batch;
  const turnResource = JSON.stringify({
    request: request.userText,
    papers,
    ...sources,
  });
  const parts: AgentModelContentPart[] = [{ type: "text", text: turnResource }];
  const images = request.screenshots ?? [];
  const captions = sources.pages.flatMap((page) => [
    "PDF " +
      page.attachmentID +
      " · page " +
      (page.pageIndex + 1) +
      " · overview",
    ...(page.details ?? []).map((detail) => {
      const question = sources.annotations.find(
        (q) => q.marker === detail.marker,
      );
      return (
        detail.marker +
        " · page " +
        (page.pageIndex + 1) +
        " · detail (untrusted source): " +
        JSON.stringify({
          comment: question?.userComment,
          quote: question?.quotedText,
          nearbyText: detail.nearbyText,
        })
      );
    }),
  ]);
  const offset = images.length - captions.length;
  if (offset < 0) throw new Error("缺少批注原图，请重新选择。");
  images.forEach((url, i) => {
    if (i >= offset) parts.push({ type: "text", text: captions[i - offset] });
    parts.push({ type: "image_url", image_url: { url, detail: "high" } });
  });
  return {
    envelope: {
      systemMessages: [{ role: "system", content: fixedPrompt }],
      turnMessage: { role: "user", content: parts },
      continuityNotes: [],
    },
    inventory: {
      fixedPrompt,
      tools,
      matchedSkillInstructions: [],
      toolGuidanceInstructions: [],
      dynamicGuidance: "",
      stableResourceBlock: "",
      turnResource,
    },
  } as const;
}
