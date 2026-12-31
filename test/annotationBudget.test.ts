import { assert } from "chai";
import {
  planAnnotationBatch,
  annotationImages,
} from "../src/services/pdf/annotationBudget";
import type { AnnotationReplyTarget } from "../src/shared/types";

describe("Papers image budget", () => {
  const target = (attachmentID: number, pageIndex: number, next = false) =>
    ({
      attachmentID,
      position: {
        pageIndex,
        ...(next ? { nextPageRects: [[1, 2, 3, 4]] } : {}),
      },
    }) as AnnotationReplyTarget;
  it("counts each page once per attachment and every target crop including continuation pages", () => {
    const batch = [target(1, 0, true), target(1, 1), target(2, 0)];
    assert.equal(planAnnotationBatch(batch, 9, 2).total, 9);
    assert.deepEqual(planAnnotationBatch(batch, 9, 3).first, batch.slice(0, 2));
    assert.deepEqual(planAnnotationBatch(batch, 9, 6).first, []);
  });
  it("splits dense pages in order and never sends over budget", () => {
    const batch = Array.from({ length: 10 }, () => target(1, 0));
    assert.deepEqual(planAnnotationBatch(batch, 9, 1).first, batch.slice(0, 7));
  });
  it("keeps each overview next to its detail crops", () => {
    assert.deepEqual(
      annotationImages([
        {
          dataURL: "page",
          details: [{ dataURL: "crop1" }, { dataURL: "crop2" }],
        },
        { dataURL: "next" },
      ] as any),
      ["page", "crop1", "crop2", "next"],
    );
  });
});
