import { assert } from "chai";
import type { AnnotationReplyBatch } from "../src/shared/types";
import {
  annotationReplySourceData,
  completeAnnotationReplyBatch,
  listAnnotationReplyCandidates,
  prepareAnnotationReplyBatch,
  resolveAnnotationReplyLocation,
  saveAnnotationReplyNote,
  settleAnnotationReplyBatch,
} from "../src/services/pdf/annotationReplyService";
import {
  getAnnotationReplyClaims,
  getAnnotationReplyClaimsByIdentity,
  loadAnnotationReplyBatch,
} from "../src/utils/annotationReplyStore";
import { installAnnotationReplyTestDB } from "./helpers/annotationReplyDb";

const page = {
  attachmentID: 1,
  pageIndex: 0,
  dataURL: "data:image/png;base64,AA==",
  context: "Context from the first page",
};

function response(
  batch: AnnotationReplyBatch,
  answer = "x < y & z > 0\n第二行",
) {
  return JSON.stringify({
    batchId: batch.id,
    protocol: batch.protocol,
    replies: batch.targets.map(({ identity, version }) => ({
      identity,
      version,
      answer,
    })),
  });
}

async function rejects(task: Promise<unknown>, message: string) {
  try {
    await task;
  } catch (error) {
    assert.include(String(error), message);
    return;
  }
  assert.fail(`Expected rejection containing ${message}`);
}

describe("Zotero sticky notes and linked reply notes", function () {
  let env: ReturnType<typeof installAnnotationReplyTestDB>;
  let saves = 0;
  beforeEach(function () {
    env = installAnnotationReplyTestDB();
    saves = 0;
    Object.assign(Zotero, {
      Libraries: { userLibraryID: 1 },
      Groups: {
        getGroupIDFromLibraryID: (libraryID: number) =>
          libraryID === 3 ? 456 : false,
      },
      Item: class {
        key = "";
        id = 0;
        html = "";
        deleted = false;
        constructor(type: string) {
          assert.equal(type, "note");
        }
        isNote() {
          return true;
        }
        setNote(html: string) {
          this.html = html;
        }
        async save() {
          this.id = 100 + ++saves;
          this.key = `NOTE${this.id}`;
          env.items.set(this.id, this);
          return this.id;
        }
      },
    });
    Object.assign(Zotero.Items, {
      getByLibraryAndKeyAsync: async (libraryID: number, key: string) =>
        [...env.items.values()].find(
          (item) => item.libraryID === libraryID && item.key === key,
        ) || false,
    });
  });
  afterEach(function () {
    return env.restore();
  });

  async function prepare() {
    const targets = (await listAnnotationReplyCandidates([1])).map(
      (c) => c.target!,
    );
    return prepareAnnotationReplyBatch(targets, 7, [page]);
  }

  it("looks up large annotation sets in bounded groups without duplicating claims", async function () {
    env.attachment(1);
    env.annotation(12, 1, "Question");
    const batch = await prepare();
    const identity = batch.targets[0].identity;
    const many = Array.from({ length: 1050 }, (_, i) => `1:PDF1:EXTRA${i}`);
    const claims = await getAnnotationReplyClaimsByIdentity([
      ...many,
      identity,
      identity,
    ]);
    assert.equal(claims.size, 1);
    assert.deepEqual(
      claims.get(identity),
      await getAnnotationReplyClaims(identity),
    );
  });

  it("uses a native sticky note's comment and pin, with no assumed highlight text", async function () {
    env.attachment(1);
    const sticky = env.annotation(12, 1, "How does this work?");
    Object.assign(sticky, { annotationType: "note" });
    Object.defineProperty(sticky, "annotationText", {
      get: () => assert.fail("A sticky note has no selected text"),
    });
    const batch = await prepare();
    const data = annotationReplySourceData(batch);
    assert.include(data.annotations[0], {
      annotationType: "note",
      quotedText: "",
      userComment: sticky.annotationComment,
      attachmentID: 1,
    });
    assert.deepEqual(data.pages, [
      { attachmentID: 1, pageIndex: 0, text: page.context },
    ]);
    const target = batch.targets[0];
    assert.deepEqual(await resolveAnnotationReplyLocation(target), {
      annotationID: sticky.key,
      pageIndex: 0,
      position: target.position,
    });
    await completeAnnotationReplyBatch(batch.id, response(batch));
    assert.include(sticky.annotationComment, "How does this work?");
    assert.include(sticky.annotationComment, "第二行");
    assert.equal(
      saves,
      0,
      "writing a reply never creates a library note implicitly",
    );
    sticky.annotationPosition = JSON.stringify({
      pageIndex: 2,
      rects: [[10, 20, 30, 40]],
    });
    await rejects(resolveAnnotationReplyLocation(target), "已编辑");
    await rejects(saveAnnotationReplyNote(batch.id, target.identity), "已编辑");
    assert.equal(saves, 0);
  });

  it("creates one group child note on demand, escapes source data and reopens user edits", async function () {
    Object.assign(env.attachment(1, 3), {
      parentID: 8,
      getField: () => "A & B",
    });
    const parent = {
      libraryID: 3,
      isEditable: () => true,
      isRegularItem: () => true,
    };
    env.items.set(8, parent);
    const item = env.annotation(12, 1, "<i>Why</i> <img src=x>?");
    item.annotationText = 'Quote <script>alert("x")</script>';
    const batch = await prepare();
    const { identity } = batch.targets[0];
    const save = () => saveAnnotationReplyNote(batch.id, identity);
    await rejects(save(), "仅可");
    await completeAnnotationReplyBatch(batch.id, response(batch));
    parent.libraryID = 2;
    await rejects(save(), "所属条目");
    parent.libraryID = 3;
    const [first, second] = await Promise.all([save(), save()]);
    assert.isTrue(first.created);
    assert.isFalse(second.created);
    assert.equal(first.noteID, second.noteID);
    assert.equal(saves, 1);
    const note = env.items.get(first.noteID);
    assert.include(note, { parentID: 8, libraryID: 3 });
    assert.include(
      note.html,
      "zotero://open-pdf/groups/456/items/PDF1?page=1&amp;annotation=ANN12",
    );
    assert.include(note.html, "Why &lt;img src=x&gt;?");
    assert.include(note.html, "Quote &lt;script&gt;");
    assert.include(note.html, "x &lt; y &amp; z &gt; 0<br/>第二行");
    assert.notInclude(note.html, "<script>");
    const candidate = (await listAnnotationReplyCandidates([1]))[0];
    assert.equal(candidate.noteKey, first.noteKey);
    assert.include(candidate.answer!, "第二行");
    note.html = "My manual edits";
    assert.equal((await save()).noteID, note.id);
    assert.equal(note.html, "My manual edits");
    note.deleted = true;
    await rejects(save(), "已删除");
    assert.equal(saves, 1);
  });

  it("keeps standalone PDF answers separate across questions without leaking past answers", async function () {
    Object.assign(env.attachment(1), { isEditable: () => true });
    const item = env.annotation(12, 1, "Question");
    const a = await prepare();
    await completeAnnotationReplyBatch(a.id, response(a, "Answer"));
    const first = await saveAnnotationReplyNote(a.id, a.targets[0].identity);
    const note = env.items.get(first.noteID);
    assert.isUndefined(note.parentID);
    assert.include(
      note.html,
      "zotero://open-pdf/library/items/PDF1?page=1&amp;annotation=ANN12",
    );
    item.annotationComment += "\nFollow up";
    const b = await prepare();
    assert.equal(b.targets[0].comment, "Question\nFollow up");
    await completeAnnotationReplyBatch(b.id, response(b, "Answer\nMore"));
    const second = await saveAnnotationReplyNote(b.id, b.targets[0].identity);
    assert.notEqual(first.noteID, second.noteID);
    assert.notInclude(note.html, "Follow up");
    assert.equal(
      (await listAnnotationReplyCandidates([1]))[0].target?.comment,
      "Question\nFollow up",
    );
    item.annotationComment = item.annotationComment.replace(
      "More",
      "Manually edited reply",
    );
    const candidate = (await listAnnotationReplyCandidates([1]))[0];
    assert.include(candidate.blocked!, "已编辑");
    assert.isUndefined(candidate.target);
  });

  it("rejects stale, missing, extra and duplicate cached page images before reserving a batch", async function () {
    env.attachment(1);
    env.annotation(12, 1, "Question").annotationPosition = JSON.stringify({
      pageIndex: 0,
      rects: [[1, 2, 3, 4]],
      nextPageRects: [[4, 5, 6, 7]],
    });
    const target = (await listAnnotationReplyCandidates([1]))[0].target!;
    const next = { ...page, pageIndex: 1 };
    for (const pages of [
      [page],
      [page, page],
      [page, { ...next, attachmentID: 2 }],
      [page, next, page],
    ]) {
      await rejects(prepareAnnotationReplyBatch([target], 7, pages), "不匹配");
    }
    assert.isEmpty(await getAnnotationReplyClaims(target.identity));
    assert.lengthOf(
      (await prepareAnnotationReplyBatch([target], 7, [page, next])).pages,
      2,
    );
  });

  it("blocks read-only annotations before they can be dispatched", async function () {
    env.attachment(1);
    const item = env.annotation(12, 1, "Question");
    item.isEditable = () => false;
    assert.include(
      (await listAnnotationReplyCandidates([1]))[0].blocked!,
      "只读",
    );
    await rejects(prepare(), "只读");
    item.isEditable = () => true;
    Object.assign(item, { annotationIsExternal: true });
    await rejects(prepare(), "只读");
    assert.isEmpty(await getAnnotationReplyClaims("1:PDF1:ANN12"));
  });

  it("does not let a cancelled batch reclaim another request's answer or modify the annotation", async function () {
    env.attachment(1);
    const item = env.annotation(12, 1, "Question");
    const old = await prepare();
    await settleAnnotationReplyBatch(old.id, false);
    const fresh = await prepare();
    await rejects(
      completeAnnotationReplyBatch(old.id, response(old)),
      "已取消",
    );
    assert.equal(item.annotationComment, "Question");
    assert.equal((await loadAnnotationReplyBatch(old.id)).status, "not-sent");
    const [claim] = await getAnnotationReplyClaims(fresh.targets[0].identity);
    assert.equal(claim.batch_id, fresh.id);
    assert.isNull(claim.generated_block);
    const raw = response(fresh);
    await Promise.all([
      completeAnnotationReplyBatch(fresh.id, raw),
      settleAnnotationReplyBatch(fresh.id, false),
      rejects(
        completeAnnotationReplyBatch(
          fresh.id,
          response(fresh, "Late replacement"),
        ),
        "已有完整答案",
      ),
    ]);
    const stored = await loadAnnotationReplyBatch(fresh.id);
    assert.equal(stored.rawAnswer, raw);
    assert.equal(stored.status, "applied");
    assert.equal(env.saves(), 1);
  });

  it("detects a sibling moved after validation during a native save", async function () {
    env.attachment(1);
    const first = env.annotation(12, 1, "Question");
    const second = env.annotation(13, 1, "Question 2");
    const batch = await prepare();
    const moved = JSON.stringify({ pageIndex: 4, rects: [[2, 3, 4, 5]] });
    first.save = async () => {
      second.annotationPosition = moved;
    };
    await rejects(
      completeAnnotationReplyBatch(batch.id, response(batch)),
      "批注在回写前再次变化",
    );
    assert.equal(first.annotationComment, "Question");
    assert.equal(second.annotationComment, "Question 2");
    assert.equal(second.annotationPosition, moved);
    assert.equal((await loadAnnotationReplyBatch(batch.id)).status, "invalid");
  });

  it("checks every owner before a write and does not roll back newer edits in memory", async function () {
    env.attachment(1);
    const first = env.annotation(12, 1, "Question");
    const second = env.annotation(13, 1, "Question 2");
    const batch = await prepare();
    const setOwner = (id: string) =>
      Zotero.DB.queryAsync(
        "UPDATE llm_for_zotero_annotation_claims SET batch_id = ? WHERE identity = ?",
        [id, batch.targets[1].identity],
      );
    await setOwner("another-batch");
    await rejects(
      completeAnnotationReplyBatch(batch.id, response(batch)),
      "未由本批次预留",
    );
    assert.equal(env.saves(), 0);
    await setOwner(batch.id);
    second.save = async () => {
      first.annotationComment = "Newer user edit";
      throw new Error("save failed");
    };
    await rejects(
      completeAnnotationReplyBatch(batch.id, response(batch)),
      "save failed",
    );
    assert.equal(first.annotationComment, "Newer user edit");
    assert.equal(second.annotationComment, "Question 2");
    assert.isNull(
      (await getAnnotationReplyClaims(batch.targets[0].identity))[0]
        .generated_block,
    );
  });
});
