import {
  ensureAttachmentBlobFromPath,
  persistAttachmentBlob,
} from "../../services/attachmentStorage";
import { getActiveReaderForSelectedTab } from "../../services/pdf/zoteroReaderTabs";
import {
  withPdfForReading,
  type PdfSource,
} from "../../services/pdf/backgroundPdf";
import {
  getCloneInto,
  getCurrentPdfPageIndex,
  getPdfDocumentPageCount,
  getPdfRenderWindow,
  getPdfViewerApplication,
  getReaderDocument,
  unwrapWrappedJsObject,
} from "../../services/pdf/pdfPageCapture";
import { isPdfContextAttachment } from "../../services/paperContent/contextAttachmentSupport";
import { getActiveTurnPaper } from "../context/turnPaperScope";
import {
  normalizeRetrievalText,
  tokenizeRetrievalQuery,
} from "../../services/retrieval/retrievalTokenizer";
import {
  PDF_PAGE_MODEL_RENDER_SCALE,
  capturePdfPageToBytes,
  getPdfPageTextContent,
} from "../../services/pdf/pdfJsPageRenderer";
import type { PaperContextRef } from "../../shared/types";
import {
  warmPdfPageTextCache as warmPageTextCache,
  warmPdfPageTextCacheForAttachment as warmPageTextCacheForAttachment,
} from "../../services/pdf/readerTextBridge";
import type {
  PdfFigureBox,
  PdfFigureCandidateSource,
  PdfFigureRect,
} from "../../services/pdf/pdfFigureGeometry";
import {
  getPdfFigureCropImageDirForCacheDir,
  type ExtractedPdfFigure,
  type ExpectedPdfFigure,
} from "../../services/pdf/pdfFigureCropCache";
import type { AgentRuntimeRequest, AgentToolArtifact } from "../types";
import {
  PdfService,
  findScopedPaper,
  resolveContextItemFromPaperContext,
} from "./pdfService";
import { ZoteroGateway } from "./zoteroGateway";
import { findAttachment } from "../tools/shared";
import { fileUrlToPath, joinLocalPath } from "../../utils/localPath";
import {
  resolvePdfFigureExtractionRuntime,
  resolveSystemPdfFigurePdftohtmlPath as resolvePdftohtmlPath,
  resolveSystemPdfFigurePdftoppmPath as resolvePdftoppmPath,
  type PdfFigureExtractionRuntime,
} from "./pdfFigureRuntimeService";

export type PdfVisualMode = "general" | "figure" | "equation";

export type ParsedPageSelection = {
  pageIndexes: number[];
  displayValue: string;
};

export type ResolvedPdfTarget = {
  source: "library" | "upload";
  title: string;
  mimeType: string;
  storedPath: string;
  paperContext?: PaperContextRef;
  contextItemId?: number;
  itemId?: number;
  attachmentId?: string;
  attachmentName?: string;
};

export type PdfPageCandidate = {
  pageIndex: number;
  pageLabel: string;
  score: number;
  reason: string;
  excerpt?: string;
};

type ResolvePdfTargetInput = {
  paperContext?: PaperContextRef;
  itemId?: number;
  contextItemId?: number;
  attachmentId?: string;
  name?: string;
};

type SearchPdfPagesParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
  question: string;
  pages?: number[];
  mode?: PdfVisualMode;
  topK?: number;
};

type PreparePdfPagesParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
  pages: number[];
  neighborPages?: number;
};

type PreparePdfFigurePagesParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
  pages: number[];
  renderScale?: number;
};

type PreparePdfFileParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
};

/** Which figures or tables a figure read targets, resolved from the call. */
export type PdfFigureSelection = {
  labels: string[];
  includeSupplementary: boolean;
  kind: "figures" | "tables" | "both";
};

export type SourcePdfFigureExtractionParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
  paperContext?: PaperContextRef;
  figureCacheDir: string;
  mineruCacheDir?: string;
  query: string;
  selection: PdfFigureSelection;
  pages?: number[];
  dpi?: number;
};

export type SourcePdfFigureExtractionResult = {
  figures: ExtractedPdfFigure[];
  expectedFigures: ExpectedPdfFigure[];
  missingFigures: ExpectedPdfFigure[];
  warnings: string[];
};

type RenderablePdfPage = {
  getViewport: (params: { scale: number }) => {
    width: number;
    height: number;
    viewBox?: number[];
    scale?: number;
    rotation?: number;
    offsetX?: number;
    offsetY?: number;
    transform?: number[];
    rawDims?: {
      pageWidth: number;
      pageHeight: number;
      pageX: number;
      pageY: number;
    };
    userUnit?: number;
    dontFlip?: boolean;
  };
  getTextContent?: () => Promise<{
    items?: Array<{
      str?: unknown;
      transform?: unknown;
      width?: unknown;
      height?: unknown;
    }>;
  }>;
  render: (params: { canvasContext: unknown; viewport: unknown }) =>
    | Promise<unknown>
    | {
        promise?: Promise<unknown>;
      };
};

type WindowConstructors = {
  Object?: ObjectConstructor;
  Array?: ArrayConstructor;
};

export type PdfFigurePageRender = {
  pageIndex: number;
  pageLabel: string;
  width: number;
  height: number;
  pdfWidth?: number;
  pdfHeight?: number;
  textBoxes: PdfFigureBox[];
  imageBoxes: PdfFigureBox[];
  inkBoxes: PdfFigureBox[];
  cropToPngBytes: (rect: PdfFigureRect) => Promise<Uint8Array>;
};

export type PdfFigureHeadlessCropResult = {
  bytes: Uint8Array;
  rect: PdfFigureRect;
  dpi: number;
  warnings: string[];
};

type PdfFigurePageSize = {
  width: number;
  height: number;
};

type CropPdfFigureRegionParams = ResolvePdfTargetInput & {
  request: AgentRuntimeRequest;
  pageIndex: number;
  rect: PdfFigureRect;
  dpi?: number;
  sourcePageSize?: PdfFigurePageSize;
};

const HEADLESS_FIGURE_CROP_DPI = 216;

function sanitizeText(value: unknown): string {
  return `${value ?? ""}`.replace(/\s+/g, " ").trim();
}

function decodeXmlText(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_match, code) =>
      String.fromCodePoint(Number(code) || 0),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) =>
      String.fromCodePoint(Number.parseInt(code, 16) || 0),
    )
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseXmlAttributes(value: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z_:][\w:.-]*)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function rectFromPdfXmlAttributes(
  attrs: Record<string, string>,
): PdfFigureRect | null {
  const left = Number(attrs.left);
  const top = Number(attrs.top);
  const width = Number(attrs.width);
  const height = Number(attrs.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { left, top, width, height };
}

function getWindowConstructors(windowObject: Window | null | undefined) {
  const unwrapped = unwrapWrappedJsObject(windowObject || null) as
    | (Window & WindowConstructors)
    | null;
  return {
    Object: unwrapped?.Object,
    Array: unwrapped?.Array,
  };
}

function scopeViewportForRender(
  viewport: ReturnType<RenderablePdfPage["getViewport"]>,
  canvasDoc: Document,
  reader: any,
): ReturnType<RenderablePdfPage["getViewport"]> {
  try {
    const renderWindow = getPdfRenderWindow(canvasDoc, reader);
    const cloneIntoFn = getCloneInto();
    const payload = {
      viewBox: Array.isArray(viewport.viewBox)
        ? [...viewport.viewBox]
        : viewport.viewBox,
      scale: viewport.scale,
      rotation: viewport.rotation,
      offsetX: viewport.offsetX,
      offsetY: viewport.offsetY,
      transform: Array.isArray(viewport.transform)
        ? [...viewport.transform]
        : viewport.transform,
      width: viewport.width,
      height: viewport.height,
      rawDims: viewport.rawDims
        ? {
            pageWidth: viewport.rawDims.pageWidth,
            pageHeight: viewport.rawDims.pageHeight,
            pageX: viewport.rawDims.pageX,
            pageY: viewport.rawDims.pageY,
          }
        : viewport.rawDims,
      userUnit: viewport.userUnit,
      dontFlip: viewport.dontFlip,
    };

    if (renderWindow && typeof cloneIntoFn === "function") {
      try {
        return cloneIntoFn(payload, renderWindow, {
          cloneFunctions: false,
          wrapReflectors: true,
        }) as ReturnType<RenderablePdfPage["getViewport"]>;
      } catch {
        // Fall back to manual scoping below.
      }
    }

    const renderConstructors = getWindowConstructors(renderWindow);
    const canvasConstructors = getWindowConstructors(canvasDoc.defaultView);
    const ScopedObject = renderConstructors.Object || canvasConstructors.Object;
    const ScopedArray = renderConstructors.Array || canvasConstructors.Array;
    if (
      typeof ScopedObject !== "function" ||
      typeof ScopedArray !== "function"
    ) {
      return viewport;
    }
    const scopedViewport = new ScopedObject() as ReturnType<
      RenderablePdfPage["getViewport"]
    >;
    scopedViewport.width = payload.width;
    scopedViewport.height = payload.height;
    scopedViewport.viewBox = Array.isArray(payload.viewBox)
      ? ScopedArray.from(payload.viewBox)
      : payload.viewBox;
    scopedViewport.scale = payload.scale;
    scopedViewport.rotation = payload.rotation;
    scopedViewport.offsetX = payload.offsetX;
    scopedViewport.offsetY = payload.offsetY;
    scopedViewport.transform = Array.isArray(payload.transform)
      ? ScopedArray.from(payload.transform)
      : payload.transform;
    scopedViewport.rawDims = payload.rawDims
      ? {
          pageWidth: payload.rawDims.pageWidth,
          pageHeight: payload.rawDims.pageHeight,
          pageX: payload.rawDims.pageX,
          pageY: payload.rawDims.pageY,
        }
      : payload.rawDims;
    scopedViewport.userUnit = payload.userUnit;
    scopedViewport.dontFlip = payload.dontFlip;
    return scopedViewport;
  } catch {
    return viewport;
  }
}

function buildPdfRenderParamsForCanvas(params: {
  canvasContext: CanvasRenderingContext2D;
  viewport: ReturnType<RenderablePdfPage["getViewport"]>;
  canvasDoc: Document;
  reader: any;
}) {
  const rawContext = unwrapWrappedJsObject(params.canvasContext);
  const rawViewport = unwrapWrappedJsObject(params.viewport);
  const renderViewport = scopeViewportForRender(
    rawViewport,
    params.canvasDoc,
    params.reader,
  );
  const renderParams = {
    canvasContext: rawContext,
    viewport: renderViewport,
    intent: "print",
  };
  const renderWindow = getPdfRenderWindow(params.canvasDoc, params.reader);
  const cloneIntoFn = getCloneInto();
  if (renderWindow && typeof cloneIntoFn === "function") {
    try {
      return cloneIntoFn(renderParams, renderWindow, {
        cloneFunctions: false,
        wrapReflectors: true,
      });
    } catch {
      // Fall through to unwrapped render params.
    }
  }
  return renderParams;
}

export function resolveRenderablePdfPage(
  value: unknown,
): RenderablePdfPage | null {
  const queue: unknown[] = [value];
  const seen = new Set<unknown>();
  while (queue.length) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const candidate = unwrapWrappedJsObject(current as Record<string, unknown>);
    if (
      typeof (candidate as Partial<RenderablePdfPage>).getViewport ===
        "function" &&
      typeof (candidate as Partial<RenderablePdfPage>).render === "function"
    ) {
      return candidate as RenderablePdfPage;
    }
    if (typeof candidate === "object") {
      const record = candidate as Record<string, unknown>;
      queue.push(
        record.pdfPage,
        record._pdfPage,
        record.page,
        record.pageProxy,
      );
    }
  }
  return null;
}

// Bound model-controlled range expansion before allocating page arrays or images.
export const MAX_PAGES_PER_READ = 200;

export function parsePageSelectionText(
  text: string | undefined,
): ParsedPageSelection | null {
  if (!text?.trim()) return null;
  const pages = new Set<number>();
  for (const token of text.trim().split(/\s*(?:,|，|、|\band\b)\s*/i)) {
    const match =
      /^(?:(?:pages?|pp?\.?|第)\s*)?(\d+)(?:\s*(?:[-–—]|to|至)\s*(\d+))?\s*页?$/i.exec(
        token,
      );
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      end < 1 ||
      Math.abs(end - start) >= MAX_PAGES_PER_READ
    ) {
      return null;
    }
    for (
      let page = Math.min(start, end);
      page <= Math.max(start, end);
      page++
    ) {
      pages.add(page - 1);
      if (pages.size > MAX_PAGES_PER_READ) return null;
    }
  }
  const pageIndexes = Array.from(pages).sort((a, b) => a - b);
  return { pageIndexes, displayValue: formatPageSelectionValue(pageIndexes) };
}

export function parsePageSelectionValue(
  value: unknown,
): ParsedPageSelection | null {
  if (Array.isArray(value)) {
    if (
      !value.length ||
      value.length > MAX_PAGES_PER_READ ||
      value.some(
        (page) =>
          !Number.isSafeInteger(page) &&
          !(typeof page === "string" && /^\d+$/.test(page.trim())),
      )
    )
      return null;
    return parsePageSelectionText(value.join(","));
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return parsePageSelectionText(String(value));
  }
  return typeof value === "string" ? parsePageSelectionText(value) : null;
}

export function formatPageSelectionValue(pageIndexes: number[]): string {
  const normalized = Array.from(new Set(pageIndexes))
    .filter((entry) => Number.isFinite(entry) && entry >= 0)
    .sort((left, right) => left - right);
  if (!normalized.length) return "";
  const segments: string[] = [];
  let rangeStart = normalized[0];
  let previous = normalized[0];
  const flush = () => {
    if (rangeStart === previous) {
      segments.push(`${rangeStart + 1}`);
      return;
    }
    segments.push(`${rangeStart + 1}-${previous + 1}`);
  };
  for (let index = 1; index < normalized.length; index += 1) {
    const current = normalized[index];
    if (current === previous + 1) {
      previous = current;
      continue;
    }
    flush();
    rangeStart = current;
    previous = current;
  }
  flush();
  return `p${segments.join(", p")}`;
}

function getPageLabel(pageIndex: number, pageLabel?: string): string {
  const trimmed = sanitizeText(pageLabel);
  return trimmed || `${pageIndex + 1}`;
}

async function getPdfPath(item: Zotero.Item): Promise<string> {
  // Preserve legal whitespace in linked filenames. Zotero's attachmentPath
  // can be an internal "storage:" key and is not a path to send or read.
  const path =
    typeof item.getFilePathAsync === "function"
      ? await item.getFilePathAsync()
      : item.getFilePath?.();
  if (typeof path !== "string" || !path.trim()) {
    throw new Error(
      `PDF attachment ${item.id} is unavailable locally. Sync it in Zotero and retry.`,
    );
  }
  return path;
}

function pagesWithNeighbors(
  pages: number[],
  pageCount: number,
  neighborPages = 0,
) {
  if (!pages.length) throw new Error("At least one PDF page is required");
  const selected = new Set<number>(pages);
  for (const page of pages) {
    if (!Number.isSafeInteger(page) || page < 0 || page >= pageCount) {
      throw new Error(`PDF page ${page + 1} is out of range (1–${pageCount}).`);
    }
    if (neighborPages >= 1) {
      if (page > 0) selected.add(page - 1);
      if (page + 1 < pageCount) selected.add(page + 1);
    }
  }
  return Array.from(selected).sort((a, b) => a - b);
}

function getReaderItemId(reader: any): number {
  const raw = Number(reader?._item?.id || reader?.itemID || 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

async function waitForPdfDocument(
  reader: any,
  timeoutMs = 2200,
): Promise<any | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const app = getPdfViewerApplication(reader);
    if (app?.pdfDocument) return app;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return null;
}

async function canvasToBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((value) => resolve(value), "image/png");
    });
    if (blob) {
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.split(",")[1] || "";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function extractTextBoxesFromPdfTextContent(params: {
  textContent: Awaited<
    ReturnType<NonNullable<RenderablePdfPage["getTextContent"]>>
  >;
  scale: number;
  scaleX?: number;
  scaleY?: number;
  pageHeight: number;
}): PdfFigureBox[] {
  const boxes: PdfFigureBox[] = [];
  const scaleX = Number.isFinite(params.scaleX) ? params.scaleX! : params.scale;
  const scaleY = Number.isFinite(params.scaleY) ? params.scaleY! : params.scale;
  for (const item of params.textContent.items || []) {
    const transform = Array.isArray(item.transform) ? item.transform : [];
    const text = sanitizeText(item.str);
    if (!text || transform.length < 6) continue;
    const rawX = Number(transform[4]);
    const rawY = Number(transform[5]);
    const rawWidth = Number(item.width);
    const rawHeight = Number(item.height);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const width = Math.max(
      1,
      Number.isFinite(rawWidth) ? rawWidth * scaleX : text.length * 4,
    );
    const height = Math.max(
      1,
      Number.isFinite(rawHeight) ? rawHeight * scaleY : 10,
    );
    boxes.push({
      left: rawX * scaleX,
      top: params.pageHeight - rawY * scaleY - height,
      width,
      height,
      role: "text",
      text,
    });
  }
  return boxes;
}

function detectInkBoxesFromCanvas(canvas: HTMLCanvasElement): PdfFigureBox[] {
  const context = canvas.getContext("2d");
  if (!context || !canvas.width || !canvas.height) return [];
  let imageData: ImageData;
  try {
    imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    return [];
  }
  const step = Math.max(
    1,
    Math.ceil(Math.max(canvas.width, canvas.height) / 900),
  );
  const minRun = Math.max(3, Math.ceil(18 / step));
  const rowHasInk: boolean[] = [];
  const colHasInk: boolean[] = [];
  for (let y = 0; y < canvas.height; y += step) {
    let rowInk = false;
    for (let x = 0; x < canvas.width; x += step) {
      const offset = (y * canvas.width + x) * 4;
      const r = imageData.data[offset] || 255;
      const g = imageData.data[offset + 1] || 255;
      const b = imageData.data[offset + 2] || 255;
      const a = imageData.data[offset + 3] || 255;
      const darkness = 255 - Math.max(r, g, b);
      const colorfulness = Math.max(r, g, b) - Math.min(r, g, b);
      if (a > 12 && (darkness > 28 || colorfulness > 24)) {
        rowInk = true;
        colHasInk[Math.floor(x / step)] = true;
      }
    }
    rowHasInk[Math.floor(y / step)] = rowInk;
  }

  const ranges = (values: boolean[], max: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    let start = -1;
    for (let index = 0; index <= values.length; index += 1) {
      if (values[index]) {
        if (start < 0) start = index;
        continue;
      }
      if (start >= 0 && index - start >= minRun) {
        out.push([start * step, Math.min(max, index * step)]);
      }
      start = -1;
    }
    return out;
  };
  const yRanges = ranges(rowHasInk, canvas.height);
  const xRanges = ranges(colHasInk, canvas.width);
  if (!xRanges.length || !yRanges.length) return [];
  const left = Math.min(...xRanges.map((range) => range[0]));
  const right = Math.max(...xRanges.map((range) => range[1]));
  const top = Math.min(...yRanges.map((range) => range[0]));
  const bottom = Math.max(...yRanges.map((range) => range[1]));
  if (right - left < 18 || bottom - top < 18) return [];
  return [
    {
      left,
      top,
      width: right - left,
      height: bottom - top,
      role: "ink",
    },
  ];
}

function cropCanvasToBytes(
  sourceCanvas: HTMLCanvasElement,
  rect: PdfFigureRect,
): Promise<Uint8Array> {
  const doc = sourceCanvas.ownerDocument || Zotero.getMainWindow?.()?.document;
  if (!doc) throw new Error("No document is available for figure cropping");
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(sourceCanvas.width, Math.ceil(rect.left + rect.width));
  const bottom = Math.min(
    sourceCanvas.height,
    Math.ceil(rect.top + rect.height),
  );
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  const canvas = doc.createElement("canvas") as HTMLCanvasElement;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context)
    throw new Error("Could not create a canvas for figure cropping");
  context.drawImage(
    sourceCanvas,
    left,
    top,
    width,
    height,
    0,
    0,
    width,
    height,
  );
  return canvasToBytes(canvas);
}

function normalizeCropRectForPdf(rect: PdfFigureRect): PdfFigureRect | null {
  const left = Number(rect.left);
  const top = Number(rect.top);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
    width,
    height,
  };
}

export function buildPdftoppmCropArguments(params: {
  pdfPath: string;
  outputPrefix: string;
  pageIndex: number;
  rect: PdfFigureRect;
  dpi?: number;
  sourcePageSize?: PdfFigurePageSize;
  renderedPageSize?: PdfFigurePageSize;
}): { dpi: number; args: string[]; rect: PdfFigureRect } {
  const rect = normalizeCropRectForPdf(params.rect);
  if (!rect) throw new Error("Invalid PDF figure crop rectangle");
  const dpi = Number.isFinite(params.dpi)
    ? Math.max(72, Math.min(600, Math.floor(params.dpi as number)))
    : HEADLESS_FIGURE_CROP_DPI;
  const sourceWidth = Number(params.sourcePageSize?.width);
  const sourceHeight = Number(params.sourcePageSize?.height);
  const renderedWidth = Number(params.renderedPageSize?.width);
  const renderedHeight = Number(params.renderedPageSize?.height);
  const scaleX =
    Number.isFinite(sourceWidth) &&
    sourceWidth > 0 &&
    Number.isFinite(renderedWidth) &&
    renderedWidth > 0
      ? renderedWidth / sourceWidth
      : dpi / 72;
  const scaleY =
    Number.isFinite(sourceHeight) &&
    sourceHeight > 0 &&
    Number.isFinite(renderedHeight) &&
    renderedHeight > 0
      ? renderedHeight / sourceHeight
      : dpi / 72;
  const x = Math.max(0, Math.floor(rect.left * scaleX));
  const y = Math.max(0, Math.floor(rect.top * scaleY));
  const width = Math.max(1, Math.ceil(rect.width * scaleX));
  const height = Math.max(1, Math.ceil(rect.height * scaleY));
  const pageNumber = Math.max(1, Math.floor(params.pageIndex) + 1);
  return {
    dpi,
    rect,
    args: [
      "-png",
      "-r",
      `${dpi}`,
      "-f",
      `${pageNumber}`,
      "-l",
      `${pageNumber}`,
      "-x",
      `${x}`,
      "-y",
      `${y}`,
      "-W",
      `${width}`,
      "-H",
      `${height}`,
      params.pdfPath,
      params.outputPrefix,
    ],
  };
}

async function pathExists(path: string): Promise<boolean> {
  const io = (globalThis as any).IOUtils;
  if (io?.exists) {
    try {
      return Boolean(await io.exists(path));
    } catch {
      return false;
    }
  }
  if (io?.stat) {
    try {
      await io.stat(path);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function loadSubprocessModule(): Promise<any | null> {
  const CU = (globalThis as any).ChromeUtils;
  if (CU?.importESModule) {
    try {
      const mod = CU.importESModule(
        "resource://gre/modules/Subprocess.sys.mjs",
      );
      return mod.Subprocess || mod.default || mod;
    } catch {
      // Try the legacy module next.
    }
  }
  if (CU?.import) {
    try {
      const mod = CU.import("resource://gre/modules/Subprocess.jsm");
      return mod.Subprocess || mod;
    } catch {
      return null;
    }
  }
  return null;
}

async function drainSubprocessPipe(pipe: any): Promise<string> {
  if (!pipe?.readString) return "";
  let result = "";
  try {
    while (true) {
      const chunk = await pipe.readString();
      if (!chunk) break;
      result += chunk;
    }
  } catch {
    // Pipe closed.
  }
  return result;
}

function getTempRoot(): string {
  const pathUtils = (globalThis as any).PathUtils;
  const fromPathUtils = sanitizeText(pathUtils?.tempDir);
  if (fromPathUtils) return fromPathUtils;
  const components = (globalThis as any).Components;
  try {
    const tempDir = (globalThis as any).Services?.dirsvc?.get(
      "TmpD",
      components?.interfaces?.nsIFile,
    )?.path;
    const normalized = sanitizeText(tempDir);
    if (normalized) return normalized;
  } catch {
    // Fall through to POSIX temp.
  }
  return "/tmp";
}

async function makeTempDirectory(prefix: string): Promise<string> {
  const io = (globalThis as any).IOUtils;
  if (!io?.makeDirectory) {
    throw new Error("IOUtils.makeDirectory is not available");
  }
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = joinLocalPath(getTempRoot(), `${prefix}-${suffix}`);
  await io.makeDirectory(dir, {
    createAncestors: true,
    ignoreExisting: false,
  });
  return dir;
}

async function readHeadlessCropOutput(
  tempDir: string,
  outputPrefix: string,
): Promise<Uint8Array> {
  const io = (globalThis as any).IOUtils;
  if (!io?.getChildren || !io?.read) {
    throw new Error("IOUtils file reading is not available");
  }
  const children = await io.getChildren(tempDir);
  const pngPath = (children as string[])
    .filter(
      (path) =>
        sanitizeText(path).startsWith(outputPrefix) && /\.png$/i.test(path),
    )
    .sort()[0];
  if (!pngPath) {
    throw new Error("pdftoppm did not produce a PNG crop");
  }
  const data = await io.read(pngPath);
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function readPngDimensions(bytes: Uint8Array): PdfFigurePageSize | null {
  if (bytes.length < 24) return null;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return null;
  }
  const width =
    bytes[16] * 0x1000000 + bytes[17] * 0x10000 + bytes[18] * 0x100 + bytes[19];
  const height =
    bytes[20] * 0x1000000 + bytes[21] * 0x10000 + bytes[22] * 0x100 + bytes[23];
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

async function readUtf8File(path: string): Promise<string> {
  const io = (globalThis as any).IOUtils;
  if (!io?.read) {
    throw new Error("IOUtils file reading is not available");
  }
  const data = await io.read(path);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return new TextDecoder("utf-8").decode(bytes);
}

async function writeUtf8File(path: string, text: string): Promise<void> {
  const io = (globalThis as any).IOUtils;
  if (!io?.write) {
    throw new Error("IOUtils file writing is not available");
  }
  await io.write(path, new TextEncoder().encode(text));
}

export function resolveAddonRootUri(): string {
  const direct = sanitizeText((globalThis as any).rootURI);
  if (direct) return direct;
  const sandboxObject = sanitizeText((globalThis as any)._globalThis?.rootURI);
  if (sandboxObject) return sandboxObject;
  try {
    if (typeof _globalThis !== "undefined") {
      const sandboxGlobal = sanitizeText(_globalThis?.rootURI);
      if (sandboxGlobal) return sandboxGlobal;
    }
  } catch {
    // Fall through to the rootURI global.
  }
  try {
    if (typeof rootURI !== "undefined") {
      const rootGlobal = sanitizeText(rootURI);
      if (rootGlobal) return rootGlobal;
    }
  } catch {
    // The rootURI global is only present in Zotero's plugin sandbox.
  }
  return "";
}

function getAddonRootUri(): string {
  return resolveAddonRootUri();
}

async function materializePackagedFigureExtractorScript(): Promise<{
  scriptPath: string;
  cleanupDir?: string;
}> {
  const rootUri = getAddonRootUri();
  if (rootUri && /^file:/i.test(rootUri)) {
    const rootPath = fileUrlToPath(rootUri);
    if (rootPath) {
      const scriptPath = joinLocalPath(
        rootPath,
        "scripts",
        "pdf_figure_extract.py",
      );
      if (await pathExists(scriptPath)) {
        return { scriptPath };
      }
    }
  }
  if (!rootUri) {
    throw new Error("Could not locate the addon root URI");
  }
  const resourceUri = `${rootUri.replace(/\/?$/, "/")}scripts/pdf_figure_extract.py`;
  const fetcher = (globalThis as any).fetch;
  if (typeof fetcher !== "function") {
    throw new Error("fetch is not available to load the packaged extractor");
  }
  const response = await fetcher(resourceUri);
  if (!response?.ok) {
    throw new Error(`Could not read packaged extractor from ${resourceUri}`);
  }
  const scriptText = await response.text();
  const cleanupDir = await makeTempDirectory("llm-for-zotero-figure-extractor");
  const scriptPath = joinLocalPath(cleanupDir, "pdf_figure_extract.py");
  await writeUtf8File(scriptPath, scriptText);
  return { scriptPath, cleanupDir };
}

function isPdfFigureCandidateSource(
  value: unknown,
): value is PdfFigureCandidateSource {
  return (
    value === "pdf-image-object" ||
    value === "caption-bounded-region" ||
    value === "rendered-ink" ||
    value === "pdf-vector-object"
  );
}

function rectFromRawFigure(value: unknown): PdfFigureRect {
  const record =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const left = Number(record.left);
  const top = Number(record.top);
  const width = Number(record.width);
  const height = Number(record.height);
  return {
    left: Number.isFinite(left) ? left : 0,
    top: Number.isFinite(top) ? top : 0,
    width: Number.isFinite(width) ? width : 0,
    height: Number.isFinite(height) ? height : 0,
  };
}

function normalizeRawExpectedFigures(value: unknown): ExpectedPdfFigure[] {
  const rawFigures = Array.isArray(value) ? value : [];
  const figures: ExpectedPdfFigure[] = [];
  for (const raw of rawFigures) {
    if (!raw || typeof raw !== "object") continue;
    const figure = raw as Record<string, unknown>;
    const label = sanitizeText(figure.label);
    if (!label) continue;
    const pageNumber = Math.floor(Number(figure.pageNumber));
    const captionPageNumber = Math.floor(Number(figure.captionPageNumber));
    const confidence = Number(figure.confidence);
    figures.push({
      label,
      baseLabel: sanitizeText(figure.baseLabel) || label,
      pageNumber: Number.isFinite(pageNumber) ? pageNumber : undefined,
      captionPageNumber: Number.isFinite(captionPageNumber)
        ? captionPageNumber
        : undefined,
      status: sanitizeText(figure.status) || undefined,
      cropPath: sanitizeText(figure.cropPath) || undefined,
      source: sanitizeText(figure.source) || undefined,
      confidence: Number.isFinite(confidence) ? confidence : undefined,
    });
  }
  return figures;
}

function normalizeRawFigureExtractionResult(
  value: unknown,
): SourcePdfFigureExtractionResult {
  const record =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const rawFigures = Array.isArray(record.figures) ? record.figures : [];
  const figures: ExtractedPdfFigure[] = [];
  for (const raw of rawFigures) {
    if (!raw || typeof raw !== "object") continue;
    const figure = raw as Record<string, unknown>;
    const id = sanitizeText(figure.id);
    const label = sanitizeText(figure.label);
    const cropPath = sanitizeText(figure.cropPath);
    const pageNumber = Math.floor(Number(figure.pageNumber));
    const confidence = Number(figure.confidence);
    if (!id || !label || !cropPath || !Number.isFinite(pageNumber)) continue;
    const source = isPdfFigureCandidateSource(figure.source)
      ? figure.source
      : "rendered-ink";
    figures.push({
      id,
      label,
      baseLabel: sanitizeText(figure.baseLabel) || label,
      pageNumber,
      captionPageNumber:
        Math.floor(Number(figure.captionPageNumber)) || undefined,
      cropPath,
      captionText: sanitizeText(figure.captionText) || undefined,
      panelHint: sanitizeText(figure.panelHint) || undefined,
      rect: rectFromRawFigure(figure.rect),
      confidence: Number.isFinite(confidence) ? confidence : 0,
      source,
      warnings: Array.isArray(figure.warnings)
        ? figure.warnings
            .map((warning) => sanitizeText(warning))
            .filter(Boolean)
        : [],
      mineruImagePaths: [],
    });
  }
  return {
    figures,
    expectedFigures: normalizeRawExpectedFigures(record.expectedFigures),
    missingFigures: normalizeRawExpectedFigures(record.missingFigures),
    warnings: Array.isArray(record.warnings)
      ? record.warnings.map((warning) => sanitizeText(warning)).filter(Boolean)
      : [],
  };
}

function buildFigureExtractorEnvironment(params: {
  runtime: PdfFigureExtractionRuntime;
  workDir: string;
}): Record<string, string> {
  const environment: Record<string, string> = {
    PATH: [
      params.runtime.popplerBinDir,
      ...(params.runtime.pathListSeparator === ":"
        ? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
        : []),
    ].join(params.runtime.pathListSeparator),
    XDG_CACHE_HOME: params.workDir,
  };
  return environment;
}

async function removeTempDirectory(path: string): Promise<void> {
  const io = (globalThis as any).IOUtils;
  try {
    await io?.remove?.(path, {
      recursive: true,
      ignoreAbsent: true,
    });
  } catch {
    // Temporary cleanup failure should not invalidate the crop.
  }
}

async function cropPdfRegionWithPdftoppm(params: {
  pdfPath: string;
  pageIndex: number;
  rect: PdfFigureRect;
  dpi?: number;
  sourcePageSize?: PdfFigurePageSize;
}): Promise<PdfFigureHeadlessCropResult | null> {
  const command = await resolvePdftoppmPath();
  if (!command) return null;
  const Subprocess = await loadSubprocessModule();
  if (!Subprocess?.call) return null;
  const tempDir = await makeTempDirectory("llm-for-zotero-figure-crop");
  try {
    const dpi = Number.isFinite(params.dpi)
      ? Math.max(72, Math.min(600, Math.floor(params.dpi as number)))
      : HEADLESS_FIGURE_CROP_DPI;
    let renderedPageSize: PdfFigurePageSize | undefined;
    if (params.sourcePageSize) {
      const pageNumber = Math.max(1, Math.floor(params.pageIndex) + 1);
      const pagePrefix = joinLocalPath(tempDir, "page-size");
      const pageProc = await Subprocess.call({
        command,
        arguments: [
          "-png",
          "-r",
          `${dpi}`,
          "-f",
          `${pageNumber}`,
          "-l",
          `${pageNumber}`,
          params.pdfPath,
          pagePrefix,
        ],
        stdout: "pipe",
        stderr: "pipe",
        environment: {
          XDG_CACHE_HOME: tempDir,
        },
        environmentAppend: true,
      });
      const [pageStdout, pageStderr] = await Promise.all([
        drainSubprocessPipe(pageProc.stdout),
        drainSubprocessPipe(pageProc.stderr),
      ]);
      const { exitCode: pageExitCode } = await pageProc.wait();
      if (pageExitCode !== 0) {
        const message =
          sanitizeText(pageStderr || pageStdout) || `exit code ${pageExitCode}`;
        throw new Error(`pdftoppm page-size render failed: ${message}`);
      }
      renderedPageSize =
        readPngDimensions(await readHeadlessCropOutput(tempDir, pagePrefix)) ||
        undefined;
    }
    const outputPrefix = joinLocalPath(tempDir, "figure");
    const built = buildPdftoppmCropArguments({
      pdfPath: params.pdfPath,
      outputPrefix,
      pageIndex: params.pageIndex,
      rect: params.rect,
      dpi,
      sourcePageSize: params.sourcePageSize,
      renderedPageSize,
    });
    const proc = await Subprocess.call({
      command,
      arguments: built.args,
      stdout: "pipe",
      stderr: "pipe",
      environment: {
        XDG_CACHE_HOME: tempDir,
      },
      environmentAppend: true,
    });
    const [stdout, stderr] = await Promise.all([
      drainSubprocessPipe(proc.stdout),
      drainSubprocessPipe(proc.stderr),
    ]);
    const { exitCode } = await proc.wait();
    if (exitCode !== 0) {
      const message = sanitizeText(stderr || stdout) || `exit code ${exitCode}`;
      throw new Error(`pdftoppm crop failed: ${message}`);
    }
    const bytes = await readHeadlessCropOutput(tempDir, outputPrefix);
    return {
      bytes,
      rect: built.rect,
      dpi: built.dpi,
      warnings: [],
    };
  } finally {
    await removeTempDirectory(tempDir);
  }
}

function parsePdfToHtmlXmlPages(
  xmlText: string,
  requestedPages: Set<number>,
  cropper: (
    pageIndex: number,
    rect: PdfFigureRect,
    sourcePageSize: PdfFigurePageSize,
  ) => Promise<Uint8Array>,
): PdfFigurePageRender[] {
  const pages: PdfFigurePageRender[] = [];
  const pagePattern = /<page\b([^>]*)>([\s\S]*?)<\/page>/g;
  let pageMatch: RegExpExecArray | null;
  while ((pageMatch = pagePattern.exec(xmlText)) !== null) {
    const attrs = parseXmlAttributes(pageMatch[1]);
    const pageNumber = Number(attrs.number);
    const pageIndex = pageNumber - 1;
    if (!Number.isFinite(pageNumber) || !requestedPages.has(pageIndex)) {
      continue;
    }
    const width = Number(attrs.width);
    const height = Number(attrs.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
    const body = pageMatch[2];
    const textBoxes: PdfFigureBox[] = [];
    const textPattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textPattern.exec(body)) !== null) {
      const rect = rectFromPdfXmlAttributes(parseXmlAttributes(textMatch[1]));
      const text = decodeXmlText(textMatch[2]);
      if (!rect || !text) continue;
      textBoxes.push({
        ...rect,
        role: "text",
        text,
      });
    }
    const imageBoxes: PdfFigureBox[] = [];
    const imagePattern = /<image\b([^>]*?)(?:\/>|>[\s\S]*?<\/image>)/g;
    let imageMatch: RegExpExecArray | null;
    while ((imageMatch = imagePattern.exec(body)) !== null) {
      const rect = rectFromPdfXmlAttributes(parseXmlAttributes(imageMatch[1]));
      if (!rect) continue;
      imageBoxes.push({
        ...rect,
        role: "image",
      });
    }
    pages.push({
      pageIndex,
      pageLabel: `${pageNumber}`,
      width,
      height,
      pdfWidth: width,
      pdfHeight: height,
      textBoxes,
      imageBoxes,
      inkBoxes: [],
      cropToPngBytes: (rect) => cropper(pageIndex, rect, { width, height }),
    });
  }
  return pages;
}

async function extractPdfFigureGeometryWithPdftohtml(params: {
  pdfPath: string;
  pages: number[];
}): Promise<PdfFigurePageRender[] | null> {
  const command = await resolvePdftohtmlPath();
  if (!command) return null;
  const Subprocess = await loadSubprocessModule();
  if (!Subprocess?.call) return null;
  const requestedPages = Array.from(new Set(params.pages))
    .filter((page) => Number.isFinite(page) && page >= 0)
    .map((page) => Math.floor(page))
    .sort((left, right) => left - right);
  if (!requestedPages.length) return [];
  const tempDir = await makeTempDirectory("llm-for-zotero-figure-xml");
  try {
    const outputPrefix = joinLocalPath(tempDir, "out");
    const proc = await Subprocess.call({
      command,
      arguments: [
        "-xml",
        "-hidden",
        "-f",
        `${requestedPages[0] + 1}`,
        "-l",
        `${requestedPages[requestedPages.length - 1] + 1}`,
        params.pdfPath,
        outputPrefix,
      ],
      stdout: "pipe",
      stderr: "pipe",
      environment: {
        XDG_CACHE_HOME: tempDir,
      },
      environmentAppend: true,
    });
    const [stdout, stderr] = await Promise.all([
      drainSubprocessPipe(proc.stdout),
      drainSubprocessPipe(proc.stderr),
    ]);
    const { exitCode } = await proc.wait();
    if (exitCode !== 0) {
      const message = sanitizeText(stderr || stdout) || `exit code ${exitCode}`;
      throw new Error(`pdftohtml XML extraction failed: ${message}`);
    }
    const xmlText = await readUtf8File(`${outputPrefix}.xml`);
    const requested = new Set(requestedPages);
    return parsePdfToHtmlXmlPages(
      xmlText,
      requested,
      async (pageIndex, rect, sourcePageSize) => {
        const crop = await cropPdfRegionWithPdftoppm({
          pdfPath: params.pdfPath,
          pageIndex,
          rect,
          sourcePageSize,
        });
        if (!crop?.bytes?.length) {
          throw new Error("pdftoppm did not produce a PNG crop");
        }
        return crop.bytes;
      },
    );
  } finally {
    await removeTempDirectory(tempDir);
  }
}

async function awaitPdfRenderTask(renderTask: unknown): Promise<void> {
  if (
    renderTask &&
    typeof renderTask === "object" &&
    "promise" in renderTask &&
    (renderTask as { promise?: Promise<unknown> }).promise
  ) {
    await (renderTask as { promise: Promise<unknown> }).promise;
    return;
  }
  if (
    renderTask &&
    (typeof renderTask === "object" || typeof renderTask === "function") &&
    "then" in renderTask &&
    typeof (renderTask as Promise<unknown>).then === "function"
  ) {
    await renderTask;
  }
}

function viewportDimension(
  viewport: ReturnType<RenderablePdfPage["getViewport"]>,
  key: "width" | "height",
): number | undefined {
  const value = Number(viewport?.[key]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export async function renderPdfFigurePageToCanvas(params: {
  pdfPage: RenderablePdfPage;
  canvasDoc: Document;
  reader?: any;
  pageIndex: number;
  pageLabel: string;
  scale: number;
}): Promise<PdfFigurePageRender> {
  const pdfViewport = params.pdfPage.getViewport({ scale: 1 });
  const viewport = params.pdfPage.getViewport({ scale: params.scale });
  const canvas = params.canvasDoc.createElement("canvas") as HTMLCanvasElement;
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not create a canvas for PDF figure extraction");
  }
  const renderParams = buildPdfRenderParamsForCanvas({
    canvasContext: context,
    viewport,
    canvasDoc: params.canvasDoc,
    reader: params.reader,
  });
  await awaitPdfRenderTask(params.pdfPage.render(renderParams));
  const textContent =
    typeof params.pdfPage.getTextContent === "function"
      ? await params.pdfPage.getTextContent()
      : { items: [] };
  const textBoxes = extractTextBoxesFromPdfTextContent({
    textContent,
    scale: params.scale,
    pageHeight: canvas.height,
  });
  const inkBoxes = detectInkBoxesFromCanvas(canvas);
  return {
    pageIndex: params.pageIndex,
    pageLabel: params.pageLabel,
    width: canvas.width,
    height: canvas.height,
    pdfWidth: viewportDimension(pdfViewport, "width"),
    pdfHeight: viewportDimension(pdfViewport, "height"),
    textBoxes,
    imageBoxes: [],
    inkBoxes,
    cropToPngBytes: (rect) => cropCanvasToBytes(canvas, rect),
  };
}

export class PdfPageService {
  constructor(
    private readonly pdfService: PdfService,
    private readonly zoteroGateway: ZoteroGateway,
  ) {}

  async extractFiguresFromSourcePdf(
    params: SourcePdfFigureExtractionParams,
  ): Promise<SourcePdfFigureExtractionResult> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Figure extraction is currently supported for Zotero library PDFs.",
      );
    }
    if (!target.storedPath) {
      throw new Error("Could not resolve the source PDF file path");
    }
    const Subprocess = await loadSubprocessModule();
    if (!Subprocess?.call) {
      throw new Error("Subprocess is not available for figure extraction");
    }
    const materialized = await materializePackagedFigureExtractorScript();
    const cropDir = getPdfFigureCropImageDirForCacheDir(params.figureCacheDir);
    const pages = Array.isArray(params.pages)
      ? params.pages
          .filter((page) => Number.isFinite(page) && page >= 0)
          .map((page) => `${Math.floor(page) + 1}`)
          .join(",")
      : "";
    const runExtractor = async (
      runtime: PdfFigureExtractionRuntime,
    ): Promise<SourcePdfFigureExtractionResult> => {
      const workDir = await makeTempDirectory("llm-for-zotero-raw-figures");
      const jsonOut = joinLocalPath(workDir, "figures.json");
      try {
        const args = [
          materialized.scriptPath,
          "--pdf",
          target.storedPath,
          "--selection",
          JSON.stringify(params.selection),
          "--crop-dir",
          cropDir,
          "--out",
          joinLocalPath(workDir, "work"),
          "--json-out",
          jsonOut,
          "--dpi",
          `${Math.max(72, Math.min(600, Math.floor(params.dpi || 216)))}`,
          "--attachment-id",
          `${target.contextItemId}`,
          "--source-filename",
          target.attachmentName || target.title || "paper.pdf",
          "--poppler-bin",
          runtime.popplerBinDir,
          "--clean-out",
        ];
        if (params.mineruCacheDir) {
          args.push("--mineru-dir", params.mineruCacheDir);
        }
        if (pages) {
          args.push("--pages", pages);
        }
        const proc = await Subprocess.call({
          command: runtime.pythonPath,
          arguments: args,
          stdout: "pipe",
          stderr: "pipe",
          environment: buildFigureExtractorEnvironment({ runtime, workDir }),
          environmentAppend: true,
        });
        const [stdout, stderr] = await Promise.all([
          drainSubprocessPipe(proc.stdout),
          drainSubprocessPipe(proc.stderr),
        ]);
        const { exitCode } = await proc.wait();
        if (exitCode !== 0) {
          const message =
            sanitizeText(stderr || stdout) || `exit code ${exitCode}`;
          throw new Error(
            `raw source-PDF figure extraction failed: ${message}`,
          );
        }
        const jsonText = await readUtf8File(jsonOut);
        return normalizeRawFigureExtractionResult(JSON.parse(jsonText));
      } finally {
        await removeTempDirectory(workDir);
      }
    };

    try {
      const runtime = await resolvePdfFigureExtractionRuntime();
      return await runExtractor(runtime);
    } finally {
      if (materialized.cleanupDir) {
        await removeTempDirectory(materialized.cleanupDir);
      }
    }
  }

  async cropFigureRegionFromPdf(
    params: CropPdfFigureRegionParams,
  ): Promise<PdfFigureHeadlessCropResult | null> {
    const target = await this.resolveTarget(params);
    if (!target.storedPath) {
      throw new Error("Could not resolve the source PDF file path");
    }
    return cropPdfRegionWithPdftoppm({
      pdfPath: target.storedPath,
      pageIndex: params.pageIndex,
      rect: params.rect,
      dpi: params.dpi,
    });
  }

  async prepareSourcePdfPagesForFigureExtraction(
    params: PreparePdfFigurePagesParams,
  ): Promise<{
    target: ResolvedPdfTarget;
    pages: PdfFigurePageRender[];
  }> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Figure extraction is currently supported for Zotero library PDFs.",
      );
    }
    if (!target.storedPath) {
      throw new Error("Could not resolve the source PDF file path");
    }
    const pages = await extractPdfFigureGeometryWithPdftohtml({
      pdfPath: target.storedPath,
      pages: params.pages,
    });
    if (!pages) {
      throw new Error("pdftohtml is not available for source-PDF geometry");
    }
    return { target, pages };
  }

  getActivePageIndex(): number | null {
    const reader = getActiveReaderForSelectedTab();
    if (!reader) return null;
    const app = getPdfViewerApplication(reader);
    if (!app?.pdfDocument) return null;
    return getCurrentPdfPageIndex(app);
  }

  async resolveTarget(
    params: ResolvePdfTargetInput & { request: AgentRuntimeRequest },
  ): Promise<ResolvedPdfTarget> {
    if (params.attachmentId || params.name) {
      if (params.paperContext || params.contextItemId || params.itemId) {
        throw new Error(
          "Choose either an uploaded attachment or a Zotero paper.",
        );
      }
      const upload = findAttachment(params.request.attachments, params);
      if (!upload?.storedPath || upload.category !== "pdf") {
        throw new Error(
          "Could not identify the uploaded PDF. Use its exact attachmentId.",
        );
      }
      return {
        source: "upload",
        title: upload.name,
        mimeType: upload.mimeType || "application/pdf",
        storedPath: upload.storedPath,
        attachmentId: upload.id,
        attachmentName: upload.name,
      };
    }

    // A paper can have several files. Respect the attachment chosen for this
    // turn before considering a parent item's default PDF.
    let paperContext = params.paperContext;
    if (!paperContext) {
      const scope = params.request.turnPaperScope;
      if (params.itemId) {
        paperContext = findScopedPaper(
          scope,
          params.itemId,
          params.contextItemId,
        );
      } else if (!params.contextItemId) {
        paperContext = getActiveTurnPaper(scope);
        if (!paperContext)
          throw new Error("No active paper. Provide itemId and contextItemId.");
      }
    }
    const item = paperContext
      ? resolveContextItemFromPaperContext(paperContext)
      : this.zoteroGateway.getItem(params.contextItemId ?? params.itemId);
    if (!item || item.deleted)
      throw new Error("Could not resolve the requested Zotero PDF attachment.");
    if (!paperContext || paperContext.contextItemId !== item.id) {
      paperContext = this.pdfService.getPaperContextForItem(item) ?? undefined;
    }
    if (
      !paperContext ||
      (params.itemId && params.itemId !== paperContext.itemId) ||
      (params.contextItemId &&
        params.contextItemId !== paperContext.contextItemId)
    ) {
      throw new Error(
        "The requested Zotero item and PDF attachment do not match.",
      );
    }
    const attachment =
      item.id === paperContext.contextItemId
        ? item
        : this.zoteroGateway.getItem(paperContext.contextItemId);
    if (
      !attachment ||
      attachment.deleted ||
      !isPdfContextAttachment(attachment)
    ) {
      throw new Error("The selected attachment is not an available PDF.");
    }
    return {
      source: "library",
      title:
        paperContext.attachmentTitle ||
        sanitizeText(attachment.getField?.("title")) ||
        paperContext.title,
      mimeType: "application/pdf",
      storedPath: await getPdfPath(attachment),
      paperContext,
      contextItemId: attachment.id,
      itemId: paperContext.itemId,
      attachmentName: attachment.attachmentFilename || undefined,
    };
  }

  async searchPages(params: SearchPdfPagesParams): Promise<{
    target: ResolvedPdfTarget;
    pages: PdfPageCandidate[];
    explicitSelection: boolean;
  }> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Page search requires a Zotero library PDF. To send an upload as a whole file, use read_attachment with attachFile:true and its attachmentId.",
      );
    }
    if (params.pages?.length) {
      const count = await withPdfForReading(
        target.contextItemId,
        async ({ app }) => getPdfDocumentPageCount(app),
      );
      const explicitPages = pagesWithNeighbors(params.pages, count);
      return {
        target,
        pages: explicitPages.map((pageIndex) => ({
          pageIndex,
          pageLabel: `${pageIndex + 1}`,
          score: 1,
          reason: "User requested this page explicitly.",
        })),
        explicitSelection: true,
      };
    }
    const cache =
      (await warmPageTextCacheForAttachment(target.contextItemId)) ??
      (await withPdfForReading(target.contextItemId, ({ reader }) =>
        warmPageTextCache(reader),
      ));
    const pages = cache?.pages || [];
    if (!pages.length) {
      throw new Error("Could not read page text from this PDF");
    }
    const tokens = tokenizeRetrievalQuery(params.question);
    const mode = params.mode || "general";
    const scored = pages
      .map((page) => {
        const text = normalizeRetrievalText(sanitizeText(page.text));
        let score = 0;
        for (const token of tokens) {
          if (!token) continue;
          if (text.includes(token)) score += 2;
        }
        if (
          mode === "figure" &&
          /\b(fig|figure|panel|diagram|plot|chart)\b/.test(text)
        ) {
          score += 3;
        }
        if (
          mode === "equation" &&
          /\b(eq|equation|theorem|proof|formula)\b/.test(text)
        ) {
          score += 3;
        }
        return {
          pageIndex: page.pageIndex,
          pageLabel: getPageLabel(page.pageIndex, page.pageLabel),
          score,
          reason:
            score > 0
              ? "Matched the requested terms or page type."
              : "Fallback page because no strong match was found.",
          excerpt: sanitizeText(page.text).slice(0, 220),
        };
      })
      .sort(
        (left, right) =>
          right.score - left.score || left.pageIndex - right.pageIndex,
      );
    const topK = Math.max(1, Math.min(6, Math.floor(params.topK || 3)));
    return {
      target,
      pages: scored.slice(0, topK),
      explicitSelection: false,
    };
  }

  async readPageTexts(params: PreparePdfPagesParams): Promise<{
    target: ResolvedPdfTarget;
    pages: Array<{
      pageIndex: number;
      pageLabel: string;
      text: string;
    }>;
  }> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Text-only page reads are currently supported for Zotero library PDFs.",
      );
    }
    const textCache = await warmPageTextCacheForAttachment(
      target.contextItemId,
    );
    const textPages = textCache?.pages ?? [];
    const count = textCache?.pageCount;
    const cached = new Map(textPages.map((page) => [page.pageIndex, page]));
    if (count && textCache?.coverage !== "partial-dom") {
      const selected = pagesWithNeighbors(
        params.pages,
        count,
        params.neighborPages,
      );
      if (selected.every((index) => cached.get(index)?.text.trim())) {
        return {
          target,
          pages: selected.map((pageIndex) => {
            const page = cached.get(pageIndex)!;
            return {
              pageIndex,
              pageLabel: getPageLabel(pageIndex, page.pageLabel),
              text: sanitizeText(page.text),
            };
          }),
        };
      }
    }
    // A PDFWorker cache can omit pages, and the DOM cache only includes
    // visible pages. Read the requested pages directly before giving up.
    return withPdfForReading(target.contextItemId, async ({ app }) => {
      const selected = pagesWithNeighbors(
        params.pages,
        getPdfDocumentPageCount(app),
        params.neighborPages,
      );
      const pages = [];
      for (const pageIndex of selected) {
        const entry = cached.get(pageIndex);
        const text =
          sanitizeText(entry?.text) ||
          sanitizeText(
            (await getPdfPageTextContent(app, pageIndex + 1)).items
              .map((item) => item.str)
              .join(" "),
          );
        if (!text && params.pages.includes(pageIndex)) {
          throw new Error(
            `PDF page ${pageIndex + 1} has no extractable text. Use paper_read mode:'visual' with this page.`,
          );
        }
        if (text)
          pages.push({
            pageIndex,
            pageLabel: getPageLabel(pageIndex, entry?.pageLabel),
            text,
          });
      }
      return { target, pages };
    });
  }

  async preparePagesForFigureExtraction(
    params: PreparePdfFigurePagesParams,
  ): Promise<{
    target: ResolvedPdfTarget;
    pages: PdfFigurePageRender[];
  }> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Figure extraction is currently supported for Zotero library PDFs.",
      );
    }
    return withPdfForReading(target.contextItemId, async ({ reader, app }) => {
      const pages = pagesWithNeighbors(
        params.pages,
        getPdfDocumentPageCount(app),
      );
      const canvasDoc =
        getReaderDocument(reader) || Zotero.getMainWindow?.()?.document;
      if (!canvasDoc) {
        throw new Error("No document is available for PDF figure extraction");
      }
      const pdfDocument = unwrapWrappedJsObject(
        app.pdfDocument as {
          getPage?: (pageNumber: number) => Promise<unknown>;
        },
      );
      if (typeof pdfDocument?.getPage !== "function") {
        throw new Error("Could not access the PDF document page loader");
      }
      const scale = Number.isFinite(params.renderScale)
        ? Math.max(0.5, Math.min(3, params.renderScale as number))
        : 1.8;
      const renderedPages: PdfFigurePageRender[] = [];
      for (const pageIndex of pages) {
        const pageLabel = `${pageIndex + 1}`;
        const pdfPage = resolveRenderablePdfPage(
          await pdfDocument.getPage(pageIndex + 1),
        );
        if (!pdfPage) {
          throw new Error(
            `Could not access a renderable PDF.js page for page ${pageIndex + 1}`,
          );
        }
        let renderedPage: PdfFigurePageRender | null = null;
        let renderError = "";
        try {
          renderedPage = await renderPdfFigurePageToCanvas({
            pdfPage,
            canvasDoc,
            reader,
            pageIndex,
            pageLabel,
            scale,
          });
        } catch (error) {
          renderError = error instanceof Error ? error.message : String(error);
        }
        if (!renderedPage) {
          throw new Error(
            `Could not render page ${pageIndex + 1} for figure extraction${
              renderError ? `: ${renderError}` : ""
            }`,
          );
        }
        renderedPages.push(renderedPage);
      }
      return { target, pages: renderedPages };
    });
  }

  async preparePagesForModel(params: PreparePdfPagesParams): Promise<{
    target: ResolvedPdfTarget;
    pages: Array<{
      pageIndex: number;
      pageLabel: string;
      imagePath: string;
      contentHash: string;
    }>;
    artifacts: AgentToolArtifact[];
    pageTexts: Record<number, string>;
  }> {
    const target = await this.resolveTarget(params);
    if (target.source !== "library" || !target.contextItemId) {
      throw new Error(
        "Rendering PDF pages is currently supported for Zotero library PDFs. Uploaded PDFs can be sent as whole files on supported models instead.",
      );
    }
    return withPdfForReading(target.contextItemId, (source) =>
      this.capturePages(target, source, params.pages, params.neighborPages),
    );
  }

  private async capturePages(
    target: ResolvedPdfTarget,
    { reader, app }: PdfSource,
    basePages: number[],
    neighborPages = 0,
  ) {
    const orderedPages = pagesWithNeighbors(
      basePages,
      getPdfDocumentPageCount(app),
      neighborPages,
    );
    const preparedPages: Array<{
      pageIndex: number;
      pageLabel: string;
      imagePath: string;
      contentHash: string;
    }> = [];
    const artifacts: AgentToolArtifact[] = [];

    for (const pageIndex of orderedPages) {
      const pageLabel = `${pageIndex + 1}`;
      const bytes = await capturePdfPageToBytes(app, reader, pageIndex + 1, {
        scale: PDF_PAGE_MODEL_RENDER_SCALE,
      });
      if (!bytes) {
        throw new Error(`Could not render PDF page ${pageIndex + 1}`);
      }
      const persisted = await persistAttachmentBlob(
        `${sanitizeText(target.attachmentName || target.title || "pdf")}-page-${pageIndex + 1}.png`,
        bytes,
      );
      preparedPages.push({
        pageIndex,
        pageLabel,
        imagePath: persisted.storedPath,
        contentHash: persisted.contentHash,
      });
      artifacts.push({
        kind: "image",
        mimeType: "image/png",
        storedPath: persisted.storedPath,
        contentHash: persisted.contentHash,
        title: `${target.title} — page ${pageLabel}`,
        pageIndex,
        pageLabel,
        paperContext: target.paperContext,
      });
    }

    const pageTexts: Record<number, string> = {};
    try {
      const textCache = await warmPageTextCache(reader);
      const textPages = textCache?.pages || [];
      for (const pageIndex of orderedPages) {
        const entry = textPages.find(
          (p: { pageIndex: number; text: string }) => p.pageIndex === pageIndex,
        );
        if (entry?.text) {
          pageTexts[pageIndex] = sanitizeText(entry.text);
        }
      }
    } catch {
      // non-fatal — images are the primary source
    }

    return {
      target,
      pages: preparedPages,
      artifacts,
      pageTexts,
    };
  }

  async captureActiveView(params: {
    request: AgentRuntimeRequest;
    target?: ResolvePdfTargetInput;
    neighborPages?: number;
  }): Promise<{
    target: ResolvedPdfTarget;
    capturedPage: {
      pageIndex: number;
      pageLabel: string;
      imagePath: string;
      contentHash: string;
    };
    artifacts: AgentToolArtifact[];
    pageText: string;
  }> {
    const reader = getActiveReaderForSelectedTab();
    if (!reader) {
      throw new Error(
        "No active PDF reader is open. Please open a PDF in the Zotero reader first.",
      );
    }
    const app = await waitForPdfDocument(reader, 1500);
    if (!app?.pdfDocument) {
      throw new Error(
        "Could not access the PDF document in the active reader.",
      );
    }

    const activePage = getCurrentPdfPageIndex(app);
    if (activePage === null)
      throw new Error("Could not identify the visible PDF page.");
    const readerItemId = getReaderItemId(reader);
    if (!readerItemId) {
      throw new Error(
        "Could not identify the active PDF item from the reader.",
      );
    }
    const target = await this.resolveTarget({
      request: params.request,
      contextItemId: readerItemId,
    });

    const expected = params.target;
    const expectedItemId = expected?.itemId ?? expected?.paperContext?.itemId;
    const expectedAttachmentId =
      expected?.contextItemId ??
      expected?.paperContext?.contextItemId ??
      (expectedItemId &&
        findScopedPaper(params.request.turnPaperScope, expectedItemId)
          ?.contextItemId);
    if (
      expected?.attachmentId ||
      expected?.name ||
      (expectedItemId && expectedItemId !== target.itemId) ||
      (expectedAttachmentId && expectedAttachmentId !== readerItemId)
    ) {
      throw new Error(
        "The selected PDF is not the active reader. Use mode:'visual' with explicit pages.",
      );
    }
    const { pages, artifacts, pageTexts } = await this.capturePages(
      target,
      { reader, app },
      [activePage],
      params.neighborPages,
    );
    const capturedPage =
      pages.find((page) => page.pageIndex === activePage) || pages[0];
    return {
      target,
      capturedPage,
      artifacts,
      pageText: pageTexts[activePage] || "",
    };
  }

  async preparePdfFileForModel(params: PreparePdfFileParams): Promise<{
    target: ResolvedPdfTarget;
    artifact: AgentToolArtifact;
  }> {
    const target = await this.resolveTarget(params);
    const stored = await ensureAttachmentBlobFromPath(
      target.storedPath,
      target.attachmentName || `${target.title}.pdf`,
    );
    return {
      target: {
        ...target,
        storedPath: stored.storedPath,
      },
      artifact: {
        kind: "file_ref",
        mimeType: target.mimeType || "application/pdf",
        storedPath: stored.storedPath,
        contentHash: stored.contentHash,
        name: target.attachmentName || `${target.title}.pdf`,
        title: target.title,
        paperContext: target.paperContext,
      },
    };
  }
}

/**
 * Render up to maxPages of a Zotero attachment as PNG images without
 * changing the selected tab or page.
 */
export async function renderAllPdfPages(
  contextItemId: number,
  opts?: { maxPages?: number },
): Promise<{ storedPath: string; contentHash: string; pageIndex: number }[]> {
  const maxPages = opts?.maxPages ?? 200;
  return withPdfForReading(contextItemId, async ({ reader, app }) => {
    const numPages = Math.min(maxPages, getPdfDocumentPageCount(app));
    if (numPages <= 0) throw new Error("PDF has no pages");

    const results: {
      storedPath: string;
      contentHash: string;
      pageIndex: number;
    }[] = [];
    for (let i = 0; i < numPages; i++) {
      const bytes = await capturePdfPageToBytes(app, reader, i + 1, {
        scale: PDF_PAGE_MODEL_RENDER_SCALE,
      });
      if (!bytes) throw new Error(`Could not render PDF page ${i + 1}`);
      const persisted = await persistAttachmentBlob(`page-${i + 1}.png`, bytes);
      results.push({
        storedPath: persisted.storedPath,
        contentHash: persisted.contentHash,
        pageIndex: i,
      });
    }
    return results;
  });
}
