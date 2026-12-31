import "./hostSurfaceBootstrap";
import { assert } from "chai";
import { setModelProviderGroups } from "../src/utils/modelProviders";
import {
  loadAnnotationReplyBatches,
  listAnnotationReplyCandidates,
  saveAnnotationReplyNote,
} from "../src/services/pdf/annotationReplyService";
import type { WorkflowTestApi } from "../src/modules/contextPanel/workflowTestTypes";

// Only the HTTP provider is scripted. The renderer, tool loop, annotation
// transaction and note binding all run inside the scaffold Zotero library.
describe("workflow: answer an annotation with a second PDF page", function () {
  this.timeout(90000);

  it("reads the selected PDF via Responses and links a single native note", async function () {
    assert.isTrue(Zotero.DataDirectory.dir.endsWith("/.scaffold/test/data"));
    const addon = (Zotero as any).LLMForZotero;
    const api = addon.api.workflowTest as WorkflowTestApi;
    const toolkit = addon.data.ztoolkit;
    const original = toolkit.getGlobal;
    const prefix = "extensions.zotero.llmforzotero.";
    const keys = [
      "enableAgentMode",
      "lastUsedRuntimeMode",
      "modelProviderGroups",
      "modelProviderGroupsMigrationVersion",
      "lastUsedModelEntryId",
      "outputTokenAutoMigrationNoticePending",
    ];
    const previous = new Map(
      keys.map((key) => [key, Zotero.Prefs.get(prefix + key, true)]),
    );
    const apiBase = "http://127.0.0.1:3425/v1";
    await api.reset();
    const fixture = await api.createPaperWithPdfFixture({
      title: "Annotation agent fixture",
      pages: ["Which material was used?", "The material was titanium."],
    });
    try {
      Zotero.Prefs.clear(prefix + "lastUsedRuntimeMode", true);
      const model = {
        id: "annotation-fixture-model",
        model: "gpt-6.3-astra",
        temperature: 0.3,
        outputTokenLimit: { mode: "auto" as const },
      };
      setModelProviderGroups([
        {
          id: "annotation-fixture",
          authMode: "api_key",
          apiBase,
          apiKey: "",
          providerProtocol: "openai_chat_compat",
          models: [model],
        },
      ]);
      Zotero.Prefs.set(prefix + "lastUsedModelEntryId", model.id, true);
      const pdf = Zotero.Items.get(fixture.pdfAttachmentId);
      const paper = Zotero.Items.get(fixture.parentItemId);
      const question = new Zotero.Item("annotation");
      question.libraryID = pdf.libraryID;
      question.parentID = pdf.id;
      question.annotationType = "note";
      question.annotationComment = "What material? Check the next page.";
      question.annotationPageLabel = "1";
      question.annotationPosition = JSON.stringify({
        pageIndex: 0,
        rects: [[30, 530, 52, 552]],
      });
      question.annotationColor = "#ffd400";
      // Zotero stores this as a fixed-width string despite the numeric type declaration.
      Object.assign(question, { annotationSortIndex: "00000|000000|00000" });
      await question.saveTx();
      const [candidate] = await listAnnotationReplyCandidates([pdf.id]);
      assert.isDefined(candidate?.target, candidate?.blocked);
      const target = candidate.target!;
      const panel = await api.renderPanelForItem(paper.id);
      const diagnostics = await api.getDiagnostics(panel.panelId);
      assert.equal(
        diagnostics.runtimeMode,
        "agent",
        "Responses defaults to Agent",
      );
      const root = Zotero.getMainWindow().document.querySelector<HTMLElement>(
        `[data-workflow-panel-id="${panel.panelId}"]`,
      )!;
      const toggle = root.querySelector<HTMLButtonElement>(
        "#llm-annotation-toggle",
      )!;
      const pdfChoice = () =>
        root.querySelector<HTMLButtonElement>(
          '#llm-pdf-modes [data-mode="pdf"]',
        );
      const ready = Date.now() + 5000;
      while (!pdfChoice() && Date.now() < ready) await Zotero.Promise.delay(50);
      assert.isOk(
        pdfChoice(),
        "original PDF is a visible option for local Magpie",
      );
      assert.equal(pdfChoice()!.getAttribute("aria-pressed"), "false");
      assert.include(toggle.textContent, "批注");
      pdfChoice()!.click();
      assert.equal(pdfChoice()!.getAttribute("aria-pressed"), "true");
      toggle.click();
      const checkbox = () =>
        root.querySelector<HTMLInputElement>(".llm-annotation-row input");
      const deadline = Date.now() + 5000;
      while (!checkbox() && Date.now() < deadline)
        await Zotero.Promise.delay(50);
      assert.isOk(checkbox(), "the sticky note appears in the drawer");
      checkbox()!.click();
      root.querySelector<HTMLButtonElement>("#llm-annotation-preview")!.click();
      const preview = () =>
        root.querySelector<HTMLSelectElement>("#llm-annotation-images select");
      const waitUntil = Date.now() + 30000;
      while (!preview() && Date.now() < waitUntil)
        await Zotero.Promise.delay(80);
      assert.equal(
        preview()?.options.length,
        2,
        "one overview, one native detail " + root.querySelector("#llm-annotation-status")?.textContent,
      );
      const previewImage = () =>
        root.querySelector<HTMLImageElement>("#llm-annotation-images img")!.src;
      const overview = previewImage();
      preview()!.selectedIndex = 1;
      preview()!.dispatchEvent(
        new (root.ownerDocument!.defaultView as any).Event("change"),
      );
      const detail = previewImage();
      assert.notEqual(detail, overview);
      toggle.click();
      const selector = { itemId: paper.id, contextItemId: pdf.id };
      let batchId = "";
      const answer = () =>
        JSON.stringify({
          protocol: "zotero-annotation-replies/v1",
          batchId,
          replies: [
            {
              identity: target.identity,
              version: "v1",
              answer: "Titanium (page 2).",
            },
          ],
        });
      const sent: any[] = [];
      toolkit.getGlobal = function (name: string) {
        if (name !== "fetch") return original.call(this, name);
        return async (url: string, init: RequestInit) => {
          if (String(url) !== apiBase + "/responses" || sent.length >= 2)
            throw new Error("Unexpected provider request");
          sent.push(JSON.parse(String(init.body)));
          batchId =
            sent[0].instructions.match(/"batchId":"([^"]+)"/)?.[1] || "";
          await Zotero.Promise.delay(200);
          const body =
            sent.length === 1
              ? {
                  status: "completed",
                  output: [
                    {
                      type: "function_call",
                      call_id: "call_1",
                      name: "paper_read",
                      arguments: JSON.stringify({
                        mode: "targeted",
                        target: selector,
                        pages: [2],
                      }),
                    },
                  ],
                }
              : { status: "completed", output_text: answer() };
          return {
            ok: true,
            status: 200,
            body: null,
            headers: { get: () => "application/json" },
            json: async () => body,
            text: async () => JSON.stringify(body),
          };
        };
      };
      const outcome = await api.sendLiveChatTurn(panel.panelId, "", 30000);
      assert.include(outcome.answerText, "Titanium");
      assert.lengthOf(sent, 2);
      assert.deepEqual(
        sent[0].tools.map((tool: any) => tool.name),
        ["paper_read"],
      );
      assert.notInclude(sent[0].instructions, target.comment);
      assert.include(JSON.stringify(sent[0].input), target.comment);
      assert.include(JSON.stringify(sent[0].input), "v1");
      assert.notInclude(JSON.stringify(sent[0].input), target.version);
      const parts = sent[0].input.flatMap((m: any) => m.content || []);
      const images = parts.filter((p: any) => p.type === "input_image");
      assert.deepEqual(
        images.map((p: any) => p.image_url),
        [overview, detail],
      );
      assert.isTrue(images.every((p: any) => p.detail === "high"));
      assert.include(parts[parts.indexOf(images[1]) - 1].text, "Q1");
      assert.equal(sent[0].model, "gpt-6.3-astra");
      assert.notInclude(
        JSON.stringify(sent[0].input),
        "input_file",
        "no PDF upload on annotation turns",
      );
      assert.notInclude(JSON.stringify(sent[0].input), "titanium");
      const result = sent[1].input.find(
        (i: any) => i.type === "function_call_output" && i.call_id === "call_1",
      );
      assert.include(JSON.stringify(result?.output), "titanium");
      const writtenBy = Date.now() + 5000;
      while (
        !question.annotationComment.includes("Titanium") &&
        Date.now() < writtenBy
      )
        await Zotero.Promise.delay(50);
      const batch = (await loadAnnotationReplyBatches()).find(
        (b) => b.id === batchId,
      )!;
      assert.equal(
        batch?.status,
        "applied",
        root.querySelector("#llm-status")?.textContent || "reply status",
      );
      assert.include(question.annotationComment, "Titanium");
      const saved = await saveAnnotationReplyNote(batch.id, target.identity);
      const reopened = await saveAnnotationReplyNote(batch.id, target.identity);
      assert.equal(reopened.noteID, saved.noteID);
      assert.isFalse(reopened.created);
      const note = Zotero.Items.get(saved.noteID);
      assert.equal(note.parentID, paper.id);
      assert.include(note.getNote(), "annotation=" + question.key);
      assert.include(note.getNote(), "Titanium");
      assert.equal(pdfChoice()?.getAttribute("aria-pressed"), "true");
      let delivered = "";
      toolkit.getGlobal = function (name: string) {
        if (name !== "fetch") return original.call(this, name);
        return async (url: string, init: RequestInit) => {
          assert.equal(String(url), apiBase + "/responses");
          const input = JSON.parse(String(init.body)).input;
          const parts = input.flatMap((msg: any) => msg.content || []);
          const files = parts.filter((part: any) => part.type === "input_file");
          assert.lengthOf(files, 1);
          delivered = files[0].file_data;
          const body = {
            status: "completed",
            output_text: "Read the original PDF.",
          };
          return {
            ok: true,
            status: 200,
            body: null,
            headers: { get: () => "application/json" },
            json: async () => body,
            text: async () => JSON.stringify(body),
          };
        };
      };
      const sentPdf = await api.sendLiveChatTurn(
        panel.panelId,
        "Read this original PDF",
        30000,
      );
      assert.match(
        delivered,
        /^data:application\/pdf;base64,JVBER/,
        sentPdf.answerText,
      );
      root
        .querySelector<HTMLButtonElement>('#llm-pdf-modes [data-mode="text"]')!
        .click();
      assert.equal(pdfChoice()!.getAttribute("aria-pressed"), "false");
    } finally {
      toolkit.getGlobal = original;
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(prefix + key, true);
        else Zotero.Prefs.set(prefix + key, value, true);
      }
      await api.reset();
      await api.cleanupFixture(fixture);
    }
  });
});
