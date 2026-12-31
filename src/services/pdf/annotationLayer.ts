export function canvasToDataUrl(
  canvas: HTMLCanvasElement | null,
): string | null {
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

/** PDF.js viewport transform incorporates page crop, userUnit and rotation. */
export function transformAnnotationRect(
  rect: number[],
  transform: number[],
): number[] {
  if (
    rect.length !== 4 ||
    transform.length !== 6 ||
    [...rect, ...transform].some((n) => !Number.isFinite(n))
  ) {
    throw new Error("批注没有有效 PDF 坐标；未生成示意位置。");
  }
  const [a, b, c, d, e, f] = transform;
  const corners = [
    [rect[0], rect[1]],
    [rect[0], rect[3]],
    [rect[2], rect[1]],
    [rect[2], rect[3]],
  ].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
  return [
    Math.min(...corners.map((p) => p[0])),
    Math.min(...corners.map((p) => p[1])),
    Math.max(...corners.map((p) => p[0])),
    Math.max(...corners.map((p) => p[1])),
  ];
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
export function renderQuestionDetail(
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

export function exportOverview(canvas: HTMLCanvasElement): string | null {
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
