import assert from "node:assert/strict";
import {
  PdfPageService,
  parsePageSelectionValue,
} from "../src/agent/services/pdfPageService";
import {
  PdfService,
  resolveContextItemFromPaperContext,
} from "../src/agent/services/pdfService";
import { ZoteroGateway } from "../src/agent/services/zoteroGateway";
import { createPaperReadTool } from "../src/agent/tools/read/paperRead";
import { createReadAttachmentTool } from "../src/agent/tools/read/readAttachment";
import { configurePdfReaderTextBridge } from "../src/services/pdf/readerTextBridge";
import { resolvedAgentRequest } from "./helpers/resolvedAgentRequest";

describe("Agent PDF access", function () {
  const paper = {
    itemId: 10,
    contextItemId: 12,
    libraryID: 1,
    title: "Methods",
    contentSourceMode: "pdf" as const,
  };
  const parent = {
    id: 10,
    libraryID: 1,
    isRegularItem: () => true,
    isAttachment: () => false,
    getField: (field: string) => (field === "title" ? paper.title : ""),
    getAttachments: () => [11, 12],
  };
  const pdf = (id: number) => ({
    id,
    libraryID: 1,
    parentID: 10,
    attachmentContentType: "application/pdf",
    isAttachment: () => true,
    isRegularItem: () => false,
    isPDFAttachment: () => true,
    getField: (field: string) => (field === "title" ? `File ${id}` : ""),
    getFilePathAsync: async () => `/library/linked  file ${id}.pdf`,
  });
  const request = () =>
    resolvedAgentRequest({
      conversationKey: 10,
      conversationKind: "paper",
      userText: "Read a page",
      mode: "agent",
      model: "test",
      activeItemId: 10,
      libraryID: 1,
      selectedPaperContexts: [paper],
      attachments: ["upload-1", "upload-2"].map((id) => ({
        id,
        name: "same.pdf",
        mimeType: "application/pdf",
        category: "pdf",
        storedPath: `/uploads/${id}.pdf`,
      })),
    });
  const context = () => ({
    request: request(),
    item: null,
    modelName: "test",
    currentAnswerText: "",
  });
  const gateway = new ZoteroGateway();
  const service = new PdfPageService(new PdfService(), gateway);
  const read = createPaperReadTool(
    new PdfService(),
    {} as never,
    service,
    gateway,
  );
  const root = globalThis as unknown as { Zotero?: unknown };
  let previous: unknown;
  let dispose: () => void;
  let fetched: number[];
  let cacheRequests: number[];
  beforeEach(function () {
    previous = root.Zotero;
    fetched = [];
    cacheRequests = [];
    const reader = (itemID: number) => ({
      itemID,
      _iframeWindow: {
        PDFViewerApplication: {
          pdfViewer: { currentPageNumber: 2, currentPageLabel: "iv" },
          pdfDocument: {
            numPages: 4,
            getPage: async (page: number) => {
              assert.equal(itemID, 12);
              fetched.push(page);
              return {
                getTextContent: async () => ({
                  items:
                    page === 4 ? [] : [{ str: `Page ${page} from ${itemID}` }],
                }),
              };
            },
          },
        },
      },
    });
    root.Zotero = {
      Items: {
        get: (id: number) =>
          id === 10 ? parent : id === 11 || id === 12 ? pdf(id) : null,
      },
      Tabs: { selectedID: "other" },
      Reader: {
        getByTabID: () => reader(11),
        _readers: [reader(11), reader(12)],
      },
    };
    dispose = configurePdfReaderTextBridge({
      warmPageTextCacheForAttachment: async (id) => {
        cacheRequests.push(id);
        return {
          pageCount: 4,
          coverage: "full-pdfworker",
          normalised: [],
          pages: [
            { pageIndex: 0, pageLabel: "i", text: "Introduction" },
            { pageIndex: 1, pageLabel: "ii", text: "多变量回归的具体方法" },
          ],
        };
      },
      warmPageTextCache: async () => null,
      verifyCompleteQuote: async () => ({ status: "defer", reason: "test" }),
    });
  });
  afterEach(function () {
    dispose();
    if (previous === undefined) delete root.Zotero;
    else root.Zotero = previous;
  });

  it("understands physical page lists and ranges without truncating at twelve", function () {
    for (const value of [
      "4-5, 7",
      "pp. 4–5 and p7",
      "第4至5页，7",
      [7, 4, 5, 4],
    ]) {
      assert.deepEqual(parsePageSelectionValue(value)?.pageIndexes, [3, 4, 6]);
    }
    assert.equal(parsePageSelectionValue("5–21")?.pageIndexes.length, 17);
    for (const pages of [
      0,
      1.5,
      -1,
      [2, 0],
      "pp. 0",
      "p2, x",
      "1-100000000000000000000",
    ]) {
      assert.equal(
        read.validate({ mode: "targeted", query: "fallback", pages }).ok,
        false,
      );
      assert.equal(
        read.validate({ mode: "visual", query: "fallback", pages }).ok,
        false,
      );
    }
    assert.equal(read.validate({ mode: "capture", pages: [3] }).ok, false);
  });

  it("reads one selected sibling by itemId, fills a cache gap and preserves the page label", async function () {
    const parsed = read.validate({ target: { itemId: 10 }, pages: "2–3" });
    assert.ok(parsed.ok);
    const result = (await read.execute(parsed.value, context())) as {
      results: Array<{
        paperContext: typeof paper;
        pageIndex: number;
        pageLabel: string;
        text: string;
      }>;
    };
    assert.deepEqual(cacheRequests, [12]);
    assert.deepEqual(fetched, [3]);
    assert.deepEqual(
      result.results.map((p) => p.pageLabel),
      ["ii", "3"],
    );
    assert.equal(result.results[1].text, "Page 3 from 12");
    assert.equal(result.results[1].paperContext.contextItemId, 12);
    assert.equal(result.results[1].paperContext.contentSourceMode, "pdf");
    assert.equal(
      (await service.resolveTarget({ request: request() })).storedPath,
      "/library/linked  file 12.pdf",
    );
  });

  it("uses the exact upload and fails closed on stale, conflicting and ambiguous selectors", async function () {
    const args = { request: request() };
    const upload = await service.resolveTarget({
      ...args,
      attachmentId: "upload-2",
    });
    assert.equal(upload.storedPath, "/uploads/upload-2.pdf");
    for (const target of [
      { name: "same.pdf" },
      { attachmentId: "missing", name: "same.pdf" },
      { attachmentId: "upload-2", name: "another.pdf" },
      { contextItemId: 99 },
      { itemId: 27, contextItemId: 11 },
      { itemId: 10, attachmentId: "upload-1" },
    ]) {
      await assert.rejects(service.resolveTarget({ ...args, ...target }));
    }
    for (const ref of [
      { ...paper, contextItemId: 99 },
      { ...paper, itemId: 23 },
      { ...paper, libraryID: 2 },
    ]) {
      assert.equal(resolveContextItemFromPaperContext(ref), null);
    }
    const tool = createReadAttachmentTool(gateway, service);
    await assert.rejects(
      tool.execute({ attachFile: true }, context()),
      /exact attachmentId/,
    );
    const input = {
      attachFile: true,
      target: { itemId: 10, contextItemId: 12 },
    };
    const pending = await tool.createPendingAction?.(input, context());
    assert.equal(pending?.title, "File 12");
    const redirect = (await tool.execute(
      { target: { contextItemId: 12 } },
      context(),
    )) as { note: string };
    assert.match(redirect.note, /itemId:10,contextItemId:12/);
    await assert.rejects(
      tool.execute({ target: { itemId: 22, contextItemId: 12 } }, context()),
      /do not match/,
    );
    await assert.rejects(
      tool.execute(
        { attachFile: true, target: { attachmentId: "gone" } },
        context(),
      ),
      /exact attachmentId/,
    );
    assert.equal(
      tool.validate({
        attachFile: true,
        target: { itemId: 10, name: "same.pdf" },
      }).ok,
      false,
    );
    assert.equal(
      tool.validate({ attachFile: true, target: { contextItemId: 12.5 } }).ok,
      false,
    );
  });

  it("rejects wrong-reader capture, out-of-range pages and image-only text reads", async function () {
    for (const target of [{ itemId: 10 }, { itemId: 10, contextItemId: 12 }]) {
      const capture = read.validate({ mode: "capture", target });
      assert.ok(capture.ok);
      await assert.rejects(
        read.execute(capture.value, context()),
        /not the active reader/,
      );
    }
    await assert.rejects(
      service.searchPages({ request: request(), question: "page", pages: [4] }),
      /page 5 is out of range/,
    );
    await assert.rejects(
      service.readPageTexts({ request: request(), pages: [4] }),
      /page 5 is out of range/,
    );
    assert.deepEqual(fetched, []);
    await assert.rejects(
      service.readPageTexts({ request: request(), pages: [3] }),
      /page 4 has no extractable text.*visual/,
    );
    assert.deepEqual(fetched, [4]);
  });

  it("matches Chinese queries against the requested file without opening the reader", async function () {
    const result = await service.searchPages({
      request: request(),
      question: "多变量回归",
    });
    assert.equal(result.pages[0].pageIndex, 1);
    assert.deepEqual(cacheRequests, [12]);
    assert.deepEqual(fetched, []);
  });
});
