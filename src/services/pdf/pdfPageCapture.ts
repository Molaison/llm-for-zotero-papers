import { getActiveReaderForSelectedTab } from "./zoteroReaderTabs";

export const PDF_PAGE_MODEL_RENDER_SCALE = 2.6;
const PDF_PAGE_MODEL_RETRY_SCALE = 2.0;

export function getPdfPageRenderScaleForCount(total: number): number {
  if (!Number.isFinite(total) || total <= 0) return PDF_PAGE_MODEL_RENDER_SCALE;
  if (total >= 24) return 2.0;
  if (total >= 12) return 2.2;
  if (total >= 6) return 2.4;
  return PDF_PAGE_MODEL_RENDER_SCALE;
}

// ── Zotero reader introspection helpers ──────────────────────────────────────

export function unwrapWrappedJsObject<T>(value: T): T {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    return value;
  }
  try {
    return (value as T & { wrappedJSObject?: T }).wrappedJSObject || value;
  } catch {
    return value;
  }
}

/** Unwrap before awaiting: an Xray-wrapped Promise may hide its then method. */
async function getPdfJsPage(app: any, pageNumber: number): Promise<unknown> {
  const pdfDocument = unwrapWrappedJsObject(
    unwrapWrappedJsObject(app).pdfDocument,
  );
  if (typeof pdfDocument?.getPage !== "function") {
    throw new Error("PDF.js document.getPage is unavailable");
  }
  const pendingPage = unwrapWrappedJsObject(pdfDocument.getPage(pageNumber));
  return unwrapWrappedJsObject(await pendingPage);
}

export type PdfPageTextContent = {
  items: Array<{
    str?: string;
    width?: number;
    height?: number;
    transform?: number[];
  }>;
};

/** Shared native text boundary for page context and fixture geometry. */
export async function getPdfPageTextContent(
  app: any,
  pageNumber: number,
): Promise<PdfPageTextContent> {
  const page = await getPdfJsPage(app, pageNumber) as {
    getTextContent?: () => unknown;
    then?: unknown;
  };
  if (typeof page?.getTextContent !== "function") {
    throw new Error(`PDF.js page ${pageNumber}: getTextContent=${typeof page?.getTextContent}, then=${typeof page?.then}`);
  }
  const pendingContent = unwrapWrappedJsObject(page.getTextContent());
  const content = unwrapWrappedJsObject(await pendingContent) as PdfPageTextContent;
  return {
    items: Array.from(unwrapWrappedJsObject(content.items), wrappedItem => {
      const item = unwrapWrappedJsObject(wrappedItem);
      return {
        str: item.str,
        width: item.width,
        height: item.height,
        transform: item.transform ? Array.from(unwrapWrappedJsObject(item.transform)) : undefined,
      };
    }),
  };
}

type RenderablePdfPage = {
  view?: number[];
  rotate?: number;
  userUnit?: number;
  pageInfo?: { view?: number[] };
  _pageInfo?: { view?: number[] };
  getViewport: (...args: unknown[]) => unknown;
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: unknown;
  }) => unknown;
  cleanup?: () => void;
};

type ViewportLike = {
  viewBox?: number[];
  scale?: number;
  rotation?: number;
  offsetX?: number;
  offsetY?: number;
  transform?: number[];
  width?: number;
  height?: number;
  rawDims?: {
    pageWidth: number;
    pageHeight: number;
    pageX: number;
    pageY: number;
  };
  userUnit?: number;
  dontFlip?: boolean;
};

type CloneIntoFn = <T extends object>(
  value: T,
  targetScope: unknown,
  options?: {
    cloneFunctions?: boolean;
    wrapReflectors?: boolean;
  },
) => T;

type WindowConstructors = {
  Object?: ObjectConstructor;
  Array?: ArrayConstructor;
};

function resolveRenderablePdfPage(value: unknown): RenderablePdfPage | null {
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
      const rec = candidate as Record<string, unknown>;
      queue.push(rec.pdfPage, rec._pdfPage, rec.page, rec.pageProxy);
    }
  }
  return null;
}

export function getPdfViewerApplication(reader: any): any | null {
  const candidates = [
    reader?._internalReader?._lastView,
    reader?._internalReader?._primaryView,
    reader?._internalReader?._secondaryView,
    reader,
  ];
  for (const candidate of candidates) {
    const direct =
      candidate?._iframeWindow?.PDFViewerApplication ||
      candidate?._iframe?.contentWindow?.PDFViewerApplication ||
      candidate?._window?.PDFViewerApplication;
    if (direct?.pdfDocument) return direct;
    try {
      const wrapped =
        candidate?._iframeWindow?.wrappedJSObject?.PDFViewerApplication ||
        candidate?._iframe?.contentWindow?.wrappedJSObject
          ?.PDFViewerApplication ||
        candidate?._window?.wrappedJSObject?.PDFViewerApplication;
      if (wrapped?.pdfDocument) return wrapped;
    } catch {
      // cross-origin access may throw — ignore
    }
  }
  return null;
}

export function getReaderDocument(reader: any): Document | null {
  return (
    reader?._iframeWindow?.document ||
    reader?._iframe?.contentDocument ||
    reader?._internalReader?._lastView?._iframeWindow?.document ||
    null
  );
}

function getPdfApplicationDocument(app: any, reader: any): Document | null {
  const candidates = [
    app?.pdfViewer?.container?.ownerDocument,
    app?.pdfViewer?._container?.ownerDocument,
    app?.pdfViewer?.viewer?.ownerDocument,
    app?.appConfig?.mainContainer?.ownerDocument,
    app?.appConfig?.viewerContainer?.ownerDocument,
    app?.appConfig?.viewer?.ownerDocument,
    reader?._iframeWindow?.document,
    reader?._iframe?.contentDocument,
    reader?._internalReader?._lastView?._iframeWindow?.document,
  ];

  for (const candidate of candidates) {
    const doc = unwrapWrappedJsObject(candidate) as Document | null;
    if (doc?.createElement && doc?.defaultView) return doc;
  }
  return null;
}

function isCanvasElement(value: unknown): value is HTMLCanvasElement {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as { getContext?: unknown }).getContext === "function" &&
    ((value as { nodeName?: unknown }).nodeName === "CANVAS" ||
      (value as { tagName?: unknown }).tagName === "CANVAS"),
  );
}

function pickLargestCanvas(
  canvases: HTMLCanvasElement[],
): HTMLCanvasElement | null {
  let best: HTMLCanvasElement | null = null;
  let bestArea = 0;
  for (const canvas of canvases) {
    const area = (Number(canvas?.width) || 0) * (Number(canvas?.height) || 0);
    if (area > bestArea) {
      best = canvas;
      bestArea = area;
    }
  }
  return best;
}

function getPageViewCanvas(
  app: any,
  pageIndex: number,
): HTMLCanvasElement | null {
  const pageView = unwrapWrappedJsObject(
    app?.pdfViewer?.getPageView?.(pageIndex) ||
      app?.pdfViewer?._pages?.[pageIndex] ||
      null,
  ) as { canvas?: unknown; div?: Element | null } | null;
  if (!pageView) return null;
  const directCanvas = unwrapWrappedJsObject(pageView.canvas);
  if (isCanvasElement(directCanvas)) return directCanvas;
  if (pageView.div) {
    return pickLargestCanvas(
      Array.from(
        pageView.div.querySelectorAll("canvas"),
      ) as HTMLCanvasElement[],
    );
  }
  return null;
}

function findRenderedPageCanvas(
  doc: Document,
  pageNumber: number,
): HTMLCanvasElement | null {
  for (const selector of [
    `.page[data-page-number="${pageNumber}"] canvas`,
    `.page[data-page-number="${pageNumber}"] .canvasWrapper canvas`,
    `[data-page-number="${pageNumber}"] canvas`,
  ]) {
    const match = pickLargestCanvas(
      Array.from(doc.querySelectorAll(selector)) as HTMLCanvasElement[],
    );
    if (match) return match;
  }
  return null;
}

async function waitForRenderedPageCanvas(
  app: any,

  reader: any,
  pageNumber: number,
  timeoutMs = 1800,
): Promise<HTMLCanvasElement | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const fromView = getPageViewCanvas(app, pageNumber - 1);
    if (fromView && fromView.width > 0 && fromView.height > 0) return fromView;
    const doc = getReaderDocument(reader);
    if (doc) {
      const fromDom = findRenderedPageCanvas(doc, pageNumber);
      if (fromDom && fromDom.width > 0 && fromDom.height > 0) return fromDom;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return null;
}

export function getCloneInto(): CloneIntoFn | undefined {
  const globalWithClone = globalThis as unknown as {
    cloneInto?: CloneIntoFn;
    Components?: { utils?: { cloneInto?: CloneIntoFn } };
  };
  return (
    globalWithClone.cloneInto || globalWithClone.Components?.utils?.cloneInto
  );
}

export function getPdfRenderWindow(
  canvasDoc: Document,
  reader: any,
): Window | null {
  try {
    const canvasWindow = unwrapWrappedJsObject(
      canvasDoc.defaultView || null,
    ) as Window | null;
    const iframeWindow = unwrapWrappedJsObject(
      reader?._iframeWindow || null,
    ) as Window | null;
    return canvasWindow || iframeWindow || null;
  } catch {
    return null;
  }
}

function getWindowConstructors(
  win: Window | null | undefined,
): WindowConstructors {
  return (win || null) as unknown as WindowConstructors;
}

function canvasToDataUrl(canvas: HTMLCanvasElement | null): string | null {
  if (!canvas || !canvas.width || !canvas.height) return null;
  try {
    return canvas.toDataURL("image/png");
  } catch {
    const doc = canvas.ownerDocument || document;
    const temp = doc?.createElement?.("canvas") as HTMLCanvasElement | null;
    if (!temp) return null;
    temp.width = Math.max(1, canvas.width);
    temp.height = Math.max(1, canvas.height);
    const ctx = temp.getContext("2d");
    if (!ctx) {
      temp.width = 0;
      temp.height = 0;
      return null;
    }
    ctx.drawImage(canvas, 0, 0);
    let dataUrl: string | null = null;
    try {
      dataUrl = temp.toDataURL("image/png");
    } catch {
      dataUrl = null;
    }
    temp.width = 0;
    temp.height = 0;
    return dataUrl;
  }
}

function isCanvasLikelyBlank(canvas: HTMLCanvasElement | null): boolean {
  if (!canvas || !canvas.width || !canvas.height) return true;
  try {
    const doc = canvas.ownerDocument || document;
    const sample = doc?.createElement?.("canvas") as HTMLCanvasElement | null;
    if (!sample) return false;
    sample.width = 128;
    sample.height = 128;
    const ctx = sample.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      sample.width = 0;
      sample.height = 0;
      return false;
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sample.width, sample.height);
    ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
    const imageData = ctx.getImageData(0, 0, sample.width, sample.height).data;
    let nonBlankPixels = 0;
    for (let index = 0; index < imageData.length; index += 4) {
      const alpha = imageData[index + 3];
      const red = imageData[index];
      const green = imageData[index + 1];
      const blue = imageData[index + 2];
      if (alpha > 8 && (red < 250 || green < 250 || blue < 250)) {
        nonBlankPixels += 1;
        if (nonBlankPixels > 24) break;
      }
    }
    sample.width = 0;
    sample.height = 0;
    return nonBlankPixels <= 24;
  } catch {
    return false;
  }
}

function isValidViewport(viewport: unknown): viewport is ViewportLike {
  const width = Number((viewport as ViewportLike | null)?.width);
  const height = Number((viewport as ViewportLike | null)?.height);
  return Boolean(
    viewport &&
    Number.isFinite(width) &&
    width > 0 &&
    Number.isFinite(height) &&
    height > 0,
  );
}

function getSafeViewport(
  targetLabel: string,
  pdfPage: RenderablePdfPage,
  scale: number,
  renderWindow?: Window | null,
):
  | {
      ok: true;
      viewport: ViewportLike;
      width: number;
      height: number;
      scaleUsed: number;
      mode: string;
    }
  | {
      ok: false;
    } {
  const safeScale =
    Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1.5;
  const safeRotation = Number.isFinite(Number(pdfPage?.rotate))
    ? Number(pdfPage.rotate)
    : 0;
  const cloneIntoFn = getCloneInto();
  const makeViewportOptions = (nextScale: number) => {
    let viewportOptions = {
      scale: nextScale,
      rotation: safeRotation,
      offsetX: 0,
      offsetY: 0,
      dontFlip: false,
    };
    if (renderWindow && typeof cloneIntoFn === "function") {
      try {
        viewportOptions = cloneIntoFn(viewportOptions, renderWindow, {
          cloneFunctions: false,
          wrapReflectors: true,
        });
      } catch {
        // fall back to local options
      }
    }
    return viewportOptions;
  };

  const attempts = [
    {
      scale: safeScale,
      run: (target: RenderablePdfPage, nextScale: number) =>
        target.getViewport(makeViewportOptions(nextScale)),
      suffix: "object",
    },
    {
      scale: safeScale,
      run: (target: RenderablePdfPage, nextScale: number) =>
        target.getViewport(nextScale, safeRotation, false),
      suffix: "legacy",
    },
  ];

  if (Math.abs(safeScale - 1.5) > 1e-3) {
    attempts.push(
      {
        scale: 1.5,
        run: (target: RenderablePdfPage, nextScale: number) =>
          target.getViewport(makeViewportOptions(nextScale)),
        suffix: "object-fallback",
      },
      {
        scale: 1.5,
        run: (target: RenderablePdfPage, nextScale: number) =>
          target.getViewport(nextScale, safeRotation, false),
        suffix: "legacy-fallback",
      },
    );
  }

  for (const attempt of attempts) {
    try {
      const viewport = unwrapWrappedJsObject(
        attempt.run(pdfPage, attempt.scale),
      ) as ViewportLike;
      if (isValidViewport(viewport)) {
        return {
          ok: true,
          viewport,
          width: Number(viewport.width),
          height: Number(viewport.height),
          scaleUsed: attempt.scale,
          mode: `${targetLabel}.${attempt.suffix}`,
        };
      }
    } catch {
      // fall through to the next signature
    }
  }

  return { ok: false };
}

function buildManualViewport(
  pageLike: RenderablePdfPage,
  scale: number,
):
  | {
      ok: true;
      viewport: ViewportLike;
      width: number;
      height: number;
      scaleUsed: number;
      mode: string;
    }
  | {
      ok: false;
    } {
  const sourceView = Array.isArray(pageLike?.view)
    ? pageLike.view
    : Array.isArray(pageLike?._pageInfo?.view)
      ? pageLike._pageInfo.view
      : Array.isArray(pageLike?.pageInfo?.view)
        ? pageLike.pageInfo.view
        : null;
  if (!Array.isArray(sourceView) || sourceView.length !== 4) {
    return { ok: false };
  }
  const viewBox = sourceView.map((value) => Number(value));
  if (viewBox.some((value) => !Number.isFinite(value))) {
    return { ok: false };
  }
  const safeScale =
    Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1.5;
  const safeRotation = Number.isFinite(Number(pageLike?.rotate))
    ? Number(pageLike.rotate)
    : 0;
  const safeUserUnit =
    Number.isFinite(Number(pageLike?.userUnit)) && Number(pageLike.userUnit) > 0
      ? Number(pageLike.userUnit)
      : 1;
  const [x1, y1, x2, y2] = viewBox;
  const pageWidth = x2 - x1;
  const pageHeight = y2 - y1;
  if (
    !Number.isFinite(pageWidth) ||
    pageWidth <= 0 ||
    !Number.isFinite(pageHeight) ||
    pageHeight <= 0
  ) {
    return { ok: false };
  }

  const normalizedRotation = ((safeRotation % 360) + 360) % 360;
  let rotateA = 1;
  let rotateB = 0;
  let rotateC = 0;
  let rotateD = -1;
  switch (normalizedRotation) {
    case 0:
      break;
    case 90:
      rotateA = 0;
      rotateB = 1;
      rotateC = 1;
      rotateD = 0;
      break;
    case 180:
      rotateA = -1;
      rotateB = 0;
      rotateC = 0;
      rotateD = 1;
      break;
    case 270:
      rotateA = 0;
      rotateB = -1;
      rotateC = -1;
      rotateD = 0;
      break;
    default:
      return { ok: false };
  }

  const totalScale = safeScale * safeUserUnit;
  const centerX = (x2 + x1) / 2;
  const centerY = (y2 + y1) / 2;
  let width = pageWidth * totalScale;
  let height = pageHeight * totalScale;
  let offsetCanvasX: number;
  let offsetCanvasY: number;
  if (rotateA === 0) {
    offsetCanvasX = Math.abs(centerY - y1) * totalScale;
    offsetCanvasY = Math.abs(centerX - x1) * totalScale;
    width = pageHeight * totalScale;
    height = pageWidth * totalScale;
  } else {
    offsetCanvasX = Math.abs(centerX - x1) * totalScale;
    offsetCanvasY = Math.abs(centerY - y1) * totalScale;
  }

  const viewport: ViewportLike = {
    viewBox,
    scale: totalScale,
    rotation: normalizedRotation,
    offsetX: 0,
    offsetY: 0,
    transform: [
      rotateA * totalScale,
      rotateB * totalScale,
      rotateC * totalScale,
      rotateD * totalScale,
      offsetCanvasX -
        rotateA * totalScale * centerX -
        rotateC * totalScale * centerY,
      offsetCanvasY -
        rotateB * totalScale * centerX -
        rotateD * totalScale * centerY,
    ],
    width,
    height,
    rawDims: {
      pageWidth,
      pageHeight,
      pageX: x1,
      pageY: y1,
    },
    userUnit: safeUserUnit,
    dontFlip: false,
  };

  return {
    ok: true,
    viewport,
    width,
    height,
    scaleUsed: safeScale,
    mode: "manual.viewbox",
  };
}

function scopeViewportForRender(
  viewport: ViewportLike,
  canvasDoc: Document,

  reader: any,
): ViewportLike {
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
        }) as unknown as ViewportLike;
      } catch {
        // fall through to manual scoping below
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
    const scopedViewport = new ScopedObject() as ViewportLike;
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
    scopedViewport.width = payload.width;
    scopedViewport.height = payload.height;
    scopedViewport.rawDims = payload.rawDims
      ? ({
          pageWidth: payload.rawDims.pageWidth,
          pageHeight: payload.rawDims.pageHeight,
          pageX: payload.rawDims.pageX,
          pageY: payload.rawDims.pageY,
        } as ViewportLike["rawDims"])
      : payload.rawDims;
    scopedViewport.userUnit = payload.userUnit;
    scopedViewport.dontFlip = payload.dontFlip;
    return scopedViewport;
  } catch {
    return viewport;
  }
}

function resolvePdfViewport(
  rawPage: unknown,
  pdfPage: RenderablePdfPage,
  scale: number,
  renderWindow?: Window | null,
): {
  viewport: ViewportLike;
  width: number;
  height: number;
  scaleUsed: number;
  mode: string;
} | null {
  const candidates: Array<[string, RenderablePdfPage]> = [];
  const addCandidate = (label: string, value: unknown) => {
    const candidate = resolveRenderablePdfPage(value);
    if (!candidate) return;
    if (candidates.some((entry) => entry[1] === candidate)) return;
    candidates.push([label, candidate]);
  };

  addCandidate("resolved", pdfPage);
  addCandidate("raw", rawPage);
  if (rawPage && typeof rawPage === "object") {
    const rec = rawPage as Record<string, unknown>;
    addCandidate("raw.pdfPage", rec.pdfPage);
    addCandidate("raw._pdfPage", rec._pdfPage);
    addCandidate("raw.page", rec.page);
    addCandidate("raw.pageProxy", rec.pageProxy);
  }

  for (const [label, candidate] of candidates) {
    const safeViewport = getSafeViewport(label, candidate, scale, renderWindow);
    if (safeViewport.ok) {
      return safeViewport;
    }
  }

  const manualViewport = buildManualViewport(pdfPage, scale);
  return manualViewport.ok ? manualViewport : null;
}

function getFontFaceSetStatus(renderDoc: Document): string {
  try {
    const status = renderDoc.fonts?.status;
    return typeof status === "string" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

async function waitForRenderFontsReady(
  renderDoc: Document,
  timeoutMs = 1600,
): Promise<{ waited: boolean; timedOut: boolean; status: string }> {
  try {
    const ready = renderDoc.fonts?.ready;
    if (!ready || typeof ready.then !== "function") {
      return { waited: false, timedOut: false, status: "unsupported" };
    }

    const beforeStatus = getFontFaceSetStatus(renderDoc);
    if (beforeStatus !== "loading") {
      return { waited: false, timedOut: false, status: beforeStatus };
    }

    // A hidden browser may never paint another animation frame. Keep the
    // timeout in force until the font wait and the optional paint both finish.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    const view = renderDoc.defaultView;
    let timedOut = false;
    try {
      await Promise.race([
        (async () => {
          await ready;
          if (!timedOut && !renderDoc.hidden && view?.requestAnimationFrame) {
            await new Promise<void>((resolve) => {
              frame = view.requestAnimationFrame(() => resolve());
            });
          }
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
    }

    return { waited: true, timedOut, status: getFontFaceSetStatus(renderDoc) };
  } catch {
    return { waited: false, timedOut: false, status: "unknown" };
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
  } else if (
    renderTask &&
    (typeof renderTask === "object" || typeof renderTask === "function") &&
    "then" in renderTask &&
    typeof (renderTask as { then?: unknown }).then === "function"
  ) {
    await renderTask;
  }
}

function clearRenderCanvas(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  try {
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, width, height);
    context.restore();
  } catch {
    // A failed clear should not block the existing fallback path.
  }
}

export type PdfJsPageRenderOptions = {
  scale?: number;
  allowVisibleCanvasFallback?: boolean;
  intent?: "display" | "print";
  /** Only these frozen comment-bearing annotations are painted, never reader overlays. */
  annotationLabels?: PdfQuestionLabel[];
  annotationDetails?: Array<{ marker: string; dataURL: string }>;

};

/** PDF.js viewport transform incorporates page crop, userUnit and rotation. */
export function transformAnnotationRect(rect: number[], transform: number[]): number[] {
  if (rect.length !== 4 || transform.length !== 6 || [...rect, ...transform].some(n => !Number.isFinite(n))) {
    throw new Error("批注没有有效 PDF 坐标；未生成示意位置。");
  }
  const [a, b, c, d, e, f] = transform;
  const corners = [[rect[0], rect[1]], [rect[0], rect[3]], [rect[2], rect[1]], [rect[2], rect[3]]]
    .map(([x, y]) => [a*x + c*y + e, b*x + d*y + f]);
  return [Math.min(...corners.map(p => p[0])), Math.min(...corners.map(p => p[1])),
    Math.max(...corners.map(p => p[0])), Math.max(...corners.map(p => p[1]))];
}
export type PdfQuestionLabel = {
  identity: string;
  rects: number[][];
  marker?: string;
  comment?: string;
};
type LabelViewport = { transform?: number[]; width?: number; height?: number };

export function annotationCropBounds(
  rects: number[][],
  width: number,
  height: number,
) {
  const left = Math.min(...rects.map((r) => r[0]));
  const top = Math.min(...rects.map((r) => r[1]));
  const right = Math.max(...rects.map((r) => r[2]));
  const bottom = Math.max(...rects.map((r) => r[3]));
  if (
    ![left, top, right, bottom].every(Number.isFinite) ||
    left < -1 ||
    top < -1 ||
    right > width + 1 ||
    bottom > height + 1 ||
    rects.some(([x, y, x2, y2]) => x2 <= x || y2 <= y)
  ) {
    throw new Error("位置超出 PDF 裁剪区域，不能准确标记。");
  }
  // A pin has little area. Keep enough of the surrounding column to identify
  // the figure or passage, shifting the window inward at page edges.
  const w = Math.min(width, Math.max(1080, Math.ceil(right - left + 192)));
  const h = Math.min(height, Math.max(680, Math.ceil(bottom - top + 216)));
  return {
    x: Math.max(0, Math.min(width - w, Math.floor((left + right - w) / 2))),
    y: Math.max(0, Math.min(height - h, Math.floor((top + bottom - h) / 2))),
    w,
    h,
  };
}

function paintQuestionRegion(
  ctx: CanvasRenderingContext2D,
  rects: number[][],
  stroke: number,
) {
  ctx.fillStyle = "rgba(255,190,0,0.19)";
  ctx.strokeStyle = "#bb4800";
  ctx.lineWidth = stroke;
  for (const [x, y, right, bottom] of rects) {
    ctx.fillRect(x, y, right - x, bottom - y);
    ctx.strokeRect(x, y, right - x, bottom - y);
  }
}

export function drawPdfAnnotationLabels(
  ctx: CanvasRenderingContext2D,
  viewport: LabelViewport,
  labels: PdfQuestionLabel[],
): void {
  if (!viewport.transform || !viewport.width || !viewport.height)
    throw new Error("缺少 PDF viewport，不能定位批注。");
  const { width, height, transform } = viewport;
  const unit = Math.max(14, Math.round(Math.min(width, height) / 42));
  const occupied: number[][] = [];
  const regions = labels.map((label) =>
    label.rects.map((r) => transformAnnotationRect(r, transform)),
  );
  const avoid = regions.flat();
  ctx.save();
  try {
    for (const [i, rects] of regions.entries()) {
      annotationCropBounds(rects, width, height);
      paintQuestionRegion(ctx, rects, Math.max(2, unit / 10));
      const [x, y, right, bottom] = rects[0];
      const marker = labels[i].marker || labels[i].identity;
      const w = Math.min(width, unit * (marker.length * 0.7 + 0.55)),
        h = unit * 1.35;
      // Try the nearest clear margin first. Never run a leader across the page.
      const candidates = [
        [x - w - 6, y],
        [right + 6, y],
        [x, y - h - 6],
        [x, bottom + 6],
      ];
      for (let dy = h; dy < height; dy += h) {
        candidates.push([x - w - 6, y - dy], [right + 6, y + dy]);
      }
      const [mx, my] = candidates.find(
        ([a, b]) =>
          a >= 0 &&
          b >= 0 &&
          a + w <= width &&
          b + h <= height &&
          ![...avoid, ...occupied].some(
            ([l, t, r, d]) => a < r && a + w > l && b < d && b + h > t,
          ),
      ) || [
        Math.max(0, Math.min(width - w, x)),
        Math.max(0, Math.min(height - h, y - h - 4)),
      ];
      occupied.push([mx, my, mx + w, my + h]);
      ctx.fillStyle = "#123865";
      ctx.fillRect(mx, my, w, h);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold " + unit + "px sans-serif";
      ctx.fillText(marker, mx + unit * 0.23, my + unit, w - unit * 0.45);
    }
  } finally {
    ctx.restore();
  }
}

// Sample directly from the clean, high-resolution PDF.js canvas. No other
// selected annotation (or reader overlay) is painted into this question's crop.
function renderQuestionDetail(
  canvas: HTMLCanvasElement,
  viewport: LabelViewport,
  label: PdfQuestionLabel,
  pageNumber: number,
): string {
  const rects = label.rects.map((rect) =>
    transformAnnotationRect(rect, viewport.transform!),
  );
  const { x, y, w, h } = annotationCropBounds(
    rects,
    canvas.width,
    canvas.height,
  );
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const crop = canvas.ownerDocument.createElement(
    "canvas",
  ) as HTMLCanvasElement;
  const header = 68;
  crop.width = Math.ceil(w * scale);
  crop.height = Math.ceil(h * scale) + header;
  try {
    const ctx = crop.getContext("2d");
    if (!ctx) throw new Error("无法创建批注局部图");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, crop.width, crop.height);
    ctx.drawImage(canvas, x, y, w, h, 0, header, w * scale, h * scale);
    paintQuestionRegion(
      ctx,
      rects.map(([a, b, c, d]) => [
        (a - x) * scale,
        (b - y) * scale + header,
        (c - x) * scale,
        (d - y) * scale + header,
      ]),
      3,
    );
    ctx.fillStyle = "#123865";
    ctx.fillRect(0, 0, crop.width, header);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 26px sans-serif";
    ctx.fillText(label.marker + "  /  p." + pageNumber, 14, 42, 155);
    ctx.font = "22px sans-serif";
    const comment = (label.comment || "")
      .replace(/<\/?(?:b|i|sub|sup)>/g, "")
      .replace(/\s+/g, " ");
    const chars = Array.from(comment);
    const limit = Math.max(0, Math.floor((crop.width - 200) / 22));
    if (limit)
      ctx.fillText(
        chars.slice(0, limit).join("") + (chars.length > limit ? "…" : ""),
        182,
        41,
        crop.width - 192,
      );
    const url = canvasToDataUrl(crop);
    if (!url?.startsWith("data:image/png;base64,"))
      throw new Error("无法生成批注局部图");
    return url;
  } finally {
    crop.width = crop.height = 0;
  }
}

function exportOverview(canvas: HTMLCanvasElement): string | null {
  const factor = Math.min(1, 1536 / Math.max(canvas.width, canvas.height));
  if (factor === 1) return canvasToDataUrl(canvas);
  const small = canvas.ownerDocument.createElement(
    "canvas",
  ) as HTMLCanvasElement;
  small.width = Math.ceil(canvas.width * factor);
  small.height = Math.ceil(canvas.height * factor);
  try {
    const ctx = small.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, small.width, small.height);
    return canvasToDataUrl(small);
  } finally {
    small.width = small.height = 0;
  }
}

function dataUrlToBytes(dataUrl: string): Uint8Array | null {
  const base64 = dataUrl.split(",")[1] || "";
  if (!base64) return null;
  const atobFn = (globalThis as unknown as { atob?: (value: string) => string })
    .atob;
  if (typeof atobFn === "function") {
    const binary = atobFn(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }
  const bufferCtor = (
    globalThis as unknown as {
      Buffer?: { from?: (value: string, encoding: "base64") => Uint8Array };
    }
  ).Buffer;
  if (typeof bufferCtor?.from === "function") {
    return new Uint8Array(bufferCtor.from(base64, "base64"));
  }
  return null;
}

export async function renderPdfPageToDataUrl(
  app: any,

  reader: any,
  pageNumber: number,
  options: PdfJsPageRenderOptions = {},
): Promise<string | null> {
  const canvasDoc =
    getPdfApplicationDocument(app, reader) ||
    Zotero.getMainWindow?.()?.document;
  if (!canvasDoc) return null;

  try {
    const rawPage = await getPdfJsPage(app, pageNumber);
    const pdfPage = resolveRenderablePdfPage(rawPage);
    if (!pdfPage) return null;

    const requestedScale = Number(options.scale);
    const preferredScale =
      Number.isFinite(requestedScale) && requestedScale > 0
        ? requestedScale
        : PDF_PAGE_MODEL_RENDER_SCALE;
    const renderWindow = getPdfRenderWindow(canvasDoc, reader);
    let viewportResult = resolvePdfViewport(
      rawPage,
      pdfPage,
      preferredScale,
      renderWindow,
    );
    if (!viewportResult) return null;

    if (options.annotationLabels?.length) {
      const longest = Math.max(viewportResult.width,viewportResult.height);
      if (longest > 3600) {
        viewportResult = resolvePdfViewport(rawPage,pdfPage,preferredScale*3600/longest,renderWindow);
        if (!viewportResult || Math.max(viewportResult.width,viewportResult.height)>3601) return null;
      }
    }
    const renderDoc = renderWindow?.document || canvasDoc;
    const offscreen = renderDoc.createElement("canvas") as HTMLCanvasElement;
    offscreen.width = Math.max(1, Math.ceil(viewportResult.width));
    offscreen.height = Math.max(1, Math.ceil(viewportResult.height));
    offscreen.style.width = `${offscreen.width}px`;
    offscreen.style.height = `${offscreen.height}px`;

    let dataUrl: string | null = null;
    try {
      const context = offscreen.getContext(
        "2d",
      ) as CanvasRenderingContext2D | null;
      if (!context) return null;

      const rawContext = unwrapWrappedJsObject(
        context,
      ) as CanvasRenderingContext2D;
      const rawViewport = unwrapWrappedJsObject(
        viewportResult.viewport,
      ) as ViewportLike;
      const renderViewport = scopeViewportForRender(
        rawViewport,
        canvasDoc,
        reader,
      );

      let renderArgs = {
        canvasContext: rawContext,
        viewport: renderViewport,
        intent: options.intent ?? (options.annotationLabels ? "print" : "display"),
        ...(options.annotationLabels ? { annotationMode: 0 } : {}),
      };
      const cloneIntoFn = getCloneInto();
      if (renderWindow && typeof cloneIntoFn === "function") {
        try {
          renderArgs = cloneIntoFn(renderArgs, renderWindow, {
            cloneFunctions: false,
            wrapReflectors: true,
          });
        } catch {
          // fall back to plain params
        }
      }

      const fontStatusBeforeRender = getFontFaceSetStatus(renderDoc);
      await awaitPdfRenderTask(pdfPage.render(renderArgs));

      const fontWait = await waitForRenderFontsReady(renderDoc);
      if (fontWait.timedOut && fontWait.status === "loading") {
        return null;
      }

      if (
        (fontStatusBeforeRender === "loading" || fontWait.waited) &&
        fontWait.status !== "loading"
      ) {
        clearRenderCanvas(rawContext, offscreen.width, offscreen.height);
        await awaitPdfRenderTask(pdfPage.render(renderArgs));
      }

      if (options.annotationLabels?.length) {
        if (options.annotationDetails) {
          for (const label of options.annotationLabels) {
            options.annotationDetails.push({
              marker: label.marker || label.identity,
              dataURL: renderQuestionDetail(offscreen,rawViewport,label,pageNumber),
            });
          }
        }
        drawPdfAnnotationLabels(rawContext, rawViewport, options.annotationLabels);
      }
      const exported = options.annotationLabels?.length ? exportOverview(offscreen) : canvasToDataUrl(offscreen);
      dataUrl = exported && !isCanvasLikelyBlank(offscreen) ? exported : null;
    } finally {
      try {
        pdfPage.cleanup?.();
      } catch {
        // cleanup is best-effort
      }
      offscreen.width = 0;
      offscreen.height = 0;
    }

    return dataUrl;
  } catch {
    return null;
  }
}

export async function renderPdfPageToBytes(
  app: any,

  reader: any,
  pageNumber: number,
  options: PdfJsPageRenderOptions = {},
): Promise<Uint8Array | null> {
  const dataUrl = await renderPdfPageToDataUrl(
    app,
    reader,
    pageNumber,
    options,
  );
  return dataUrl ? dataUrlToBytes(dataUrl) : null;
}

export function getCurrentPdfPageIndex(app: {
  pdfViewer?: { currentPageNumber?: number };
  page?: number;
}): number | null {
  // PDF labels are printed folios (e.g. "iv") and can differ from page numbers.
  const page = Number(app.pdfViewer?.currentPageNumber ?? app.page);
  return Number.isSafeInteger(page) && page >= 1 ? page - 1 : null;
}

/**
 * Captures the currently visible PDF page in the active Zotero reader as a
 * PNG data URL, or returns null if no PDF is open / rendering fails.
 *
 * The result is the same format as screenshots and can be pushed directly into
 * `selectedImageCache` to be sent with the next message.
 */
export async function captureCurrentPdfPage(): Promise<string | null> {
  const reader = getActiveReaderForSelectedTab();
  if (!reader) return null;

  const app = getPdfViewerApplication(reader);
  if (!app?.pdfDocument) return null;

  const pageIndex = getCurrentPdfPageIndex(app);
  if (pageIndex === null) return null;
  const pageNumber = pageIndex + 1;

  const renderedOffscreen = await renderPdfPageToDataUrl(
    app,
    reader,
    pageNumber,
    { scale: PDF_PAGE_MODEL_RENDER_SCALE, intent: "print" },
  );
  if (renderedOffscreen) return renderedOffscreen;

  // Fallback: grab the already-rendered canvas from the reader.
  const rendered = await waitForRenderedPageCanvas(app, reader, pageNumber);
  if (rendered && !isCanvasLikelyBlank(rendered)) {
    return canvasToDataUrl(rendered);
  }
  return null;
}

/**
 * Returns the total number of pages in the active PDF, or 0 if no PDF is open.
 */
export function getPdfPageCount(): number {
  const reader = getActiveReaderForSelectedTab();
  if (!reader) return 0;

  return getPdfDocumentPageCount(getPdfViewerApplication(reader));
}

export function getPdfDocumentPageCount(
  app: { pdfDocument?: { numPages?: number } } | null,
): number {
  if (!app?.pdfDocument) return 0;
  const pdfDocument = unwrapWrappedJsObject(app.pdfDocument);
  const rawCount = Number(
    pdfDocument.numPages ?? app.pdfDocument.numPages ?? 0,
  );
  return Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
}

/**
 * Parses a page range string like "1-5, 8, 12-15" into a sorted, deduplicated
 * array of 1-indexed page numbers, clamped to [1, maxPage].
 */
export function parsePageRanges(input: string, maxPage: number): number[] {
  const pages = new Set<number>();
  for (const part of input.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const rangeParts = trimmed.split("-").map((s) => s.trim());
    if (rangeParts.length === 2) {
      const start = parseInt(rangeParts[0], 10);
      const end = parseInt(rangeParts[1], 10);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const lo = Math.max(1, Math.min(start, end));
      const hi = Math.min(maxPage, Math.max(start, end));
      for (let i = lo; i <= hi; i++) pages.add(i);
    } else {
      const num = parseInt(trimmed, 10);
      if (Number.isFinite(num) && num >= 1 && num <= maxPage) pages.add(num);
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

/**
 * Captures the rendered canvas for a given page (1-indexed) as a PNG data URL.
 * Prefers off-screen PDF.js rendering and only falls back to the visible reader
 * canvas after off-screen attempts fail.
 */
export async function capturePdfPageToDataUrl(
  app: any,
  reader: any,
  pageNumber: number,
  options: PdfJsPageRenderOptions = {},
): Promise<string | null> {
  // PDF.js uses requestAnimationFrame for display renders, which stalls
  // when the user switches tabs or the document lives in a hidden browser.
  const primary = await renderPdfPageToDataUrl(app, reader, pageNumber, {
    ...options,
    intent: "print",
  });
  if (primary) return primary;

  await new Promise((resolve) => setTimeout(resolve, 120));
  const retryScale =
    Number.isFinite(options.scale) && (options.scale as number) > 1
      ? Math.max(PDF_PAGE_MODEL_RETRY_SCALE, (options.scale as number) - 0.6)
      : PDF_PAGE_MODEL_RETRY_SCALE;
  const retry = await renderPdfPageToDataUrl(app, reader, pageNumber, {
    ...options,
    scale: retryScale,
    intent: "print",
  });
  if (retry) return retry;

  if (options.allowVisibleCanvasFallback === false || options.annotationLabels)
    return null;

  // Only use a canvas already present for this exact page. Never move the
  // reader to make a missing page visible.
  const doc = getReaderDocument(reader);
  const rendered =
    getPageViewCanvas(app, pageNumber - 1) ||
    (doc && findRenderedPageCanvas(doc, pageNumber));
  if (rendered && rendered.width > 0 && rendered.height > 0) {
    const visibleUrl = canvasToDataUrl(rendered);
    if (visibleUrl && !isCanvasLikelyBlank(rendered)) {
      return visibleUrl;
    }
  }

  return null;
}

export async function capturePdfPageToBytes(
  app: any,
  reader: any,
  pageNumber: number,
  options: PdfJsPageRenderOptions = {},
): Promise<Uint8Array | null> {
  const dataUrl = await capturePdfPageToDataUrl(
    app,
    reader,
    pageNumber,
    options,
  );
  return dataUrl ? dataUrlToBytes(dataUrl) : null;
}

/**
 * Captures specific PDF pages (1-indexed) as high-quality PNG data URLs.
 * Leaves page changes made by the user during the batch alone.
 */
export async function capturePdfPages(
  pageNumbers: number[],
  opts?: { onProgress?: (current: number, total: number) => void },
): Promise<string[]> {
  if (!pageNumbers.length) return [];

  const reader = getActiveReaderForSelectedTab();
  if (!reader) return [];

  const app = getPdfViewerApplication(reader);
  if (!app?.pdfDocument) return [];

  const results: string[] = [];
  const total = pageNumbers.length;
  const renderScale = getPdfPageRenderScaleForCount(total);
  for (let idx = 0; idx < total; idx++) {
    opts?.onProgress?.(idx + 1, total);
    const dataUrl = await capturePdfPageToDataUrl(
      app,
      reader,
      pageNumbers[idx],
      { scale: renderScale },
    );
    if (dataUrl) {
      results.push(dataUrl);
    }
    await new Promise((resolve) => setTimeout(resolve, total >= 10 ? 25 : 0));
  }
  return results;
}
