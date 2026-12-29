/** Passive page reads must never move Zotero's reader, even temporarily. */
import { assert } from "chai";
import "./hostSurfaceBootstrap";
import type {
  WorkflowTestApi,
  WorkflowTestFixture,
} from "../src/modules/contextPanel/workflowTestTypes";
import { resolvedAgentRequest } from "../test/helpers/resolvedAgentRequest";
import {
  PdfPageService,
  renderAllPdfPages,
} from "../src/agent/services/pdfPageService";
import { PdfService } from "../src/agent/services/pdfService";
import { ZoteroGateway } from "../src/agent/services/zoteroGateway";
import {
  capturePdfPages,
  capturePdfPageToDataUrl,
  getPdfViewerApplication,
} from "../src/services/pdf/pdfPageCapture";

declare const Zotero: any;

describe("workflow: background PDF reads", function () {
  this.timeout(60000);
  const service = new PdfPageService(new PdfService(), new ZoteroGateway());
  let fixture: WorkflowTestFixture;
  let api: WorkflowTestApi;
  let attachment: any;
  let tabs: any;
  const target = () => ({
    contextItemId: attachment.id,
    request: resolvedAgentRequest({
      conversationKey: 0,
      mode: "agent",
      userText: "Read a page",
      libraryID: attachment.libraryID,
      model: "gpt-workflow",
    }),
  });

  before(async function () {
    assert.include(Zotero.DataDirectory.dir, ".scaffold/test/data");
    tabs = Zotero.getMainWindow().Zotero_Tabs;
    api = Zotero.LLMForZotero.api.workflowTest;
    fixture = await api.createPaperWithPdfFixture({
      title: "Passive reader fixture",
      pages: ["alpha", "bravo", "charlie"].map(
        (marker) =>
          `The unique marker on this page is ${marker}. The reader should remain at the user's chosen position. Pages can be rendered in any order.`,
      ),
    });
    attachment = Zotero.Items.get(fixture.pdfAttachmentId);
  });

  after(async function () {
    if (!fixture) return;
    for (const reader of [...Zotero.Reader._readers]) {
      if (reader.itemID === attachment.id) reader.close();
    }
    await api.cleanupFixture(fixture);
  });

  async function openAt(pageIndex: number) {
    const reader = await Zotero.Reader.open(attachment.id, { pageIndex });
    await reader._initPromise;
    await reader._internalReader._primaryView.initializedPromise;
    const pageNumber = () =>
      getPdfViewerApplication(reader)?.pdfViewer?.currentPageNumber;
    const deadline = Date.now() + 5000;
    while (pageNumber() !== pageIndex + 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(pageNumber(), pageIndex + 1);
    return reader;
  }

  it("searches and renders a closed attachment without opening a tab", async function () {
    const win = Zotero.getMainWindow();
    const frames = () =>
      win.document.querySelectorAll('browser[src*="pdf/web/viewer.html"]')
        .length;
    const initialFrames = frames();
    const selected = tabs.selectedID;
    const search = await service.searchPages({
      ...target(),
      question: "charlie",
    });
    assert.equal(search.pages[0].pageIndex, 2);
    const text = await service.readPageTexts({
      ...target(),
      pages: [2],
      neighborPages: 1,
    });
    assert.deepEqual(
      text.pages.map((page) => page.pageIndex),
      [1, 2],
    );
    assert.include(text.pages[1].text, "charlie");
    const read = await service.preparePagesForModel({
      ...target(),
      pages: [0, 2],
    });
    assert.deepEqual(
      read.pages.map((page) => page.pageIndex),
      [0, 2],
    );
    assert.notEqual(read.pages[0].contentHash, read.pages[1].contentHash);
    assert.include(read.pageTexts[2], "charlie");
    assert.equal(frames(), initialFrames);
    let error: unknown;
    try {
      await service.preparePagesForModel({ ...target(), pages: [3] });
    } catch (e) {
      error = e;
    }
    assert.instanceOf(error, Error);
    assert.equal(frames(), initialFrames);
    assert.equal(tabs.selectedID, selected);
    assert.isFalse(
      Zotero.Reader._readers.some((r: any) => r.itemID === attachment.id),
    );
  });

  it("leaves the current view alone and keeps a page change made during a batch", async function () {
    const reader = await openAt(1);
    const viewer = getPdfViewerApplication(reader).pdfViewer;
    const changes: number[] = [];
    const changed = (event: { pageNumber: number }) =>
      changes.push(event.pageNumber);
    viewer.eventBus.on("pagechanging", changed);
    try {
      const start = viewer.container.scrollTop;
      const read = await service.preparePagesForModel({
        ...target(),
        pages: [0, 2],
      });
      assert.lengthOf(read.artifacts, 2);
      assert.deepEqual(changes, []);
      assert.equal(viewer.container.scrollTop, start);
      const images = await capturePdfPages([1, 2], {
        onProgress: (current) => {
          if (current === 2) viewer.currentPageNumber = 3;
        },
      });
      assert.lengthOf(images, 2);
      assert.equal(viewer.currentPageNumber, 3);
      const view = await service.captureActiveView({
        request: target().request,
        neighborPages: 1,
      });
      assert.equal(view.capturedPage.pageIndex, 2);
      assert.deepEqual(
        view.artifacts.map((a) => (a.kind === "image" ? a.pageIndex : null)),
        [1, 2],
      );
      assert.deepEqual(changes, [3]);
    } finally {
      viewer.eventBus.off("pagechanging", changed);
    }
  });

  it("renders an open background PDF without selecting or moving it", async function () {
    const reader = await openAt(1);
    tabs.select("zotero-pane");
    const selected: string[] = [];
    const observer = Zotero.Notifier.registerObserver(
      {
        notify(event: string, _type: string, ids: string[]) {
          if (event === "select") selected.push(...ids);
        },
      },
      ["tab"],
    );
    try {
      const pages = await renderAllPdfPages(attachment.id, { maxPages: 2 });
      assert.deepEqual(selected, []);
      assert.deepEqual(
        pages.map((page) => page.pageIndex),
        [0, 1],
      );
      assert.equal(tabs.selectedID, "zotero-pane");
      assert.equal(
        getPdfViewerApplication(reader).pdfViewer.currentPageNumber,
        2,
      );
    } finally {
      Zotero.Notifier.unregisterObserver(observer);
    }
  });

  it("does not navigate to recover from a failed offscreen render", async function () {
    let jumps = 0;
    const reader = {
      navigate: () => {
        jumps++;
      },
    };
    const app = {
      pdfDocument: {
        getPage: async () => {
          throw new Error("unavailable");
        },
      },
    };
    assert.isNull(await capturePdfPageToDataUrl(app, reader, 2));
    assert.equal(jumps, 0);
  });
});
