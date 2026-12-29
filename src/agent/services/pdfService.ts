import { ensurePDFTextCached } from "../../services/paperContent/pdfContext";
import { pdfTextCache } from "../../services/paperContent/contextCache";
import {
  isPdfContextAttachment,
  isSupportedContextAttachment,
} from "../../services/paperContent/contextAttachmentSupport";
import {
  formatPaperCitationLabel,
  formatPaperSourceLabel,
  resolvePaperContextRefFromAttachment,
} from "../../services/paperContent/paperAttribution";
import type { PaperContextRef } from "../../shared/types";
import type { TurnPaperScope } from "../context/turnPaperScope";
import type { PdfContext } from "../../services/paperContent/types";

function getFirstPdfChildAttachment(
  item: Zotero.Item | null | undefined,
): Zotero.Item | null {
  if (!item || item.deleted) return null;
  if (isPdfContextAttachment(item)) {
    return item;
  }
  if (!item.isRegularItem?.()) return null;
  for (const attachmentId of item.getAttachments()) {
    const attachment = Zotero.Items.get(attachmentId);
    if (
      attachment &&
      !attachment.deleted &&
      isPdfContextAttachment(attachment)
    ) {
      return attachment;
    }
  }
  return null;
}

export function resolveContextItemFromPaperContext(
  paperContext: PaperContextRef,
): Zotero.Item | null {
  const direct = Zotero.Items.get(paperContext.contextItemId);
  if (
    !direct ||
    direct.deleted ||
    (paperContext.libraryID && direct.libraryID !== paperContext.libraryID)
  )
    return null;
  if (isSupportedContextAttachment(direct)) {
    if (
      direct.parentID !== undefined &&
      (direct.parentID || direct.id) !== paperContext.itemId
    )
      return null;
    return direct;
  }
  // Only a parent-only reference may choose its first PDF. A deleted or
  // moved attachment must never be replaced by a sibling under its old ID.
  return paperContext.itemId === paperContext.contextItemId
    ? getFirstPdfChildAttachment(direct)
    : null;
}

/** Keep item-only calls on the exact file supplied for the current turn. */
export function findScopedPaper(
  scope: TurnPaperScope | undefined,
  itemId: number,
  contextItemId?: number,
): PaperContextRef | undefined {
  if (!scope) return undefined;
  const matches = scope.papers.filter(
    ({ paper }) =>
      paper.itemId === itemId &&
      (!contextItemId || paper.contextItemId === contextItemId),
  );
  if (matches.length > 1)
    throw new Error(
      "Multiple attachments match this itemId. Supply contextItemId.",
    );
  return matches[0]?.paper;
}

function canInspectZoteroItems(): boolean {
  return typeof (globalThis as any).Zotero?.Items?.get === "function";
}

export class PdfService {
  async ensurePaperContext(
    paperContext: PaperContextRef,
  ): Promise<PdfContext | undefined> {
    const contextItem = resolveContextItemFromPaperContext(paperContext);
    if (!contextItem) return undefined;
    await ensurePDFTextCached(contextItem, {
      sourceMode: paperContext.contentSourceMode,
    });
    return pdfTextCache.get(contextItem.id);
  }

  async getChunkExcerpt(params: {
    paperContext: PaperContextRef;
    chunkIndex: number;
  }): Promise<{
    text: string;
    chunkIndex: number;
    totalChunks: number;
    citationLabel: string;
    sourceLabel: string;
    paperContext: PaperContextRef;
  }> {
    const contextItem = canInspectZoteroItems()
      ? resolveContextItemFromPaperContext(params.paperContext)
      : null;
    if (canInspectZoteroItems() && !contextItem) {
      throw new Error("No PDF attachment is available for this Zotero item");
    }
    const pdfContext = await this.ensurePaperContext(params.paperContext);
    const chunkIndex = Number.isFinite(params.chunkIndex)
      ? Math.max(0, Math.floor(params.chunkIndex))
      : 0;
    if (!pdfContext || !pdfContext.chunks.length) {
      throw new Error("No extractable PDF text available for this paper");
    }
    if (chunkIndex >= pdfContext.chunks.length) {
      throw new Error("Chunk index is out of range");
    }
    return {
      text: pdfContext.chunks[chunkIndex],
      chunkIndex,
      totalChunks: pdfContext.chunks.length,
      citationLabel: formatPaperCitationLabel(params.paperContext),
      sourceLabel: formatPaperSourceLabel(params.paperContext),
      paperContext: params.paperContext,
    };
  }

  async getFrontMatterExcerpt(params: {
    paperContext: PaperContextRef;
    maxChunks?: number;
    maxChars?: number;
  }): Promise<{
    text: string;
    chunkIndexes: number[];
    totalChunks: number;
    citationLabel: string;
    sourceLabel: string;
    paperContext: PaperContextRef;
  }> {
    const contextItem = canInspectZoteroItems()
      ? resolveContextItemFromPaperContext(params.paperContext)
      : null;
    if (canInspectZoteroItems() && !contextItem) {
      throw new Error("No PDF attachment is available for this Zotero item");
    }
    const pdfContext = await this.ensurePaperContext(params.paperContext);
    if (!pdfContext || !pdfContext.chunks.length) {
      throw new Error("No extractable PDF text available for this paper");
    }
    const maxChunks = Number.isFinite(params.maxChunks)
      ? Math.max(1, Math.min(4, Math.floor(params.maxChunks as number)))
      : 2;
    const maxChars = Number.isFinite(params.maxChars)
      ? Math.max(200, Math.min(4000, Math.floor(params.maxChars as number)))
      : 2000;
    const selectedChunks = pdfContext.chunks.slice(0, maxChunks);
    const text = selectedChunks.join("\n\n").slice(0, maxChars).trim();
    return {
      text,
      chunkIndexes: selectedChunks.map((_, index) => index),
      totalChunks: pdfContext.chunks.length,
      citationLabel: formatPaperCitationLabel(params.paperContext),
      sourceLabel: formatPaperSourceLabel(params.paperContext),
      paperContext: params.paperContext,
    };
  }

  async getOverviewExcerpt(params: {
    paperContext: PaperContextRef;
    maxChars?: number;
  }): Promise<{
    text: string;
    chunkIndexes: number[];
    totalChunks: number;
    citationLabel: string;
    sourceLabel: string;
    paperContext: PaperContextRef;
    backend: "raw_pdf_text";
  }> {
    const contextItem = canInspectZoteroItems()
      ? resolveContextItemFromPaperContext(params.paperContext)
      : null;
    if (canInspectZoteroItems() && !contextItem) {
      throw new Error("No PDF attachment is available for this Zotero item");
    }
    const pdfContext = await this.ensurePaperContext(params.paperContext);
    if (!pdfContext || !pdfContext.chunks.length) {
      throw new Error("No extractable PDF text available for this paper");
    }
    const maxChars = Number.isFinite(params.maxChars)
      ? Math.max(800, Math.floor(params.maxChars as number))
      : 6000;
    const completeText = pdfContext.chunks
      .map((chunk, index) => `[chunk ${index}]\n${chunk.trim()}`)
      .join("\n\n")
      .trim();
    if (completeText.length <= maxChars) {
      return {
        text: completeText,
        chunkIndexes: pdfContext.chunks.map((_, index) => index),
        totalChunks: pdfContext.chunks.length,
        citationLabel: formatPaperCitationLabel(params.paperContext),
        sourceLabel: formatPaperSourceLabel(params.paperContext),
        paperContext: params.paperContext,
        backend: "raw_pdf_text",
      };
    }
    const selected = new Map<number, string>();
    pdfContext.chunks.slice(0, 3).forEach((chunk, index) => {
      selected.set(index, chunk);
    });
    const conclusionIndex = pdfContext.chunks.findIndex((chunk) =>
      /\b(discussion|conclusion|conclusions|summary|general discussion)\b/i.test(
        chunk.slice(0, 1200),
      ),
    );
    if (conclusionIndex >= 0) {
      selected.set(conclusionIndex, pdfContext.chunks[conclusionIndex]);
      const next = conclusionIndex + 1;
      if (next < pdfContext.chunks.length) {
        selected.set(next, pdfContext.chunks[next]);
      }
    } else if (pdfContext.chunks.length > 4) {
      selected.set(
        pdfContext.chunks.length - 1,
        pdfContext.chunks[pdfContext.chunks.length - 1],
      );
    }
    const ordered = Array.from(selected.entries()).sort(
      (left, right) => left[0] - right[0],
    );
    const text = ordered
      .map(([index, chunk]) => `[chunk ${index}]\n${chunk.trim()}`)
      .join("\n\n")
      .slice(0, maxChars)
      .trim();
    return {
      text,
      chunkIndexes: ordered.map(([index]) => index),
      totalChunks: pdfContext.chunks.length,
      citationLabel: formatPaperCitationLabel(params.paperContext),
      sourceLabel: formatPaperSourceLabel(params.paperContext),
      paperContext: params.paperContext,
      backend: "raw_pdf_text",
    };
  }

  getPaperContextForItem(
    item: Zotero.Item | null | undefined,
  ): PaperContextRef | null {
    const attachment = getFirstPdfChildAttachment(item);
    return resolvePaperContextRefFromAttachment(attachment);
  }
}
