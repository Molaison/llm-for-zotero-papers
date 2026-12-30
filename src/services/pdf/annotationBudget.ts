import type { AnnotationReplyPage, AnnotationReplyTarget } from "../../shared/types";

// Keep the first-upload slot even when a paper already has a binding.
export const PAPERS_ANNOTATION_IMAGES = 9;
export const MAX_ANNOTATION_PAGES = 9;

export function annotationImages(pages: AnnotationReplyPage[]) {
  return pages.flatMap((p) => [
    p.dataURL,
    ...(p.details ?? []).map((d) => d.dataURL),
  ]);
}

function pageKeys({ attachmentID, position }: AnnotationReplyTarget) {
  const key = (offset: number) => attachmentID + ":" + (position.pageIndex + offset);
  return position.nextPageRects ? [key(0), key(1)] : [key(0)];
}

// Group by starting page in first-selection order. Prefer whole pages,
// splitting a dense page only if it can't fit in an otherwise empty turn.
export function planAnnotationBatch(
  targets: AnnotationReplyTarget[],
  limit: number,
  screenshots: number,
) {
  const groups = new Map<string, AnnotationReplyTarget[]>();
  const pages = new Set<string>();
  let details = 0;
  for (const target of targets) {
    const keys = pageKeys(target);
    keys.forEach((key) => pages.add(key));
    details += keys.length;
    if (!groups.has(keys[0])) groups.set(keys[0], []);
    groups.get(keys[0])!.push(target);
  }
  const total = screenshots + pages.size + details;
  const summary = `已选 ${targets.length} 条，${pages.size} 页概览 + ${details} 张局部图` +
    (screenshots ? ` + ${screenshots} 张截图` : "") + `，共 ${total}/${limit} 张`;
  const fits = (n: number, d: number) =>
    n <= MAX_ANNOTATION_PAGES && n + d + screenshots <= limit;
  if (fits(pages.size, details)) return { summary, total, first: targets };

  const selected = new Set<AnnotationReplyTarget>();
  const used = new Set<string>();
  let crops = 0;
  for (const group of groups.values()) {
    const keys = group.flatMap(pageKeys);
    if (!fits(new Set([...used, ...keys]).size, crops + keys.length)) {
      if (!selected.size) {
        for (const target of group) {
          const part = pageKeys(target);
          if (!fits(new Set([...used, ...part]).size, crops + part.length)) break;
          part.forEach((key) => used.add(key));
          crops += part.length;
          selected.add(target);
        }
      }
      break;
    }
    keys.forEach((key) => used.add(key));
    crops += keys.length;
    group.forEach((target) => selected.add(target));
  }
  const first = targets.filter((target) => selected.has(target));
  const hint = first.length
    ? `，本次可发 ${first.length} 条（共 ${used.size + crops + screenshots} 张），余 ${targets.length - first.length} 条`
    : "，截图占位过多，请先减少截图";
  return { summary: summary + hint, total, first };
}
