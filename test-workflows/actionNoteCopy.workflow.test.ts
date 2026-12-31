import "./hostSurfaceBootstrap";
import { resolvedAgentRequest } from "../test/helpers/resolvedAgentRequest";
import { assert } from "chai";
import { AgentToolRegistry } from "../src/agent/tools/registry";
import { ActionContractService } from "../src/agent/contracts/actionContract";
import { ZoteroGateway } from "../src/agent/services/zoteroGateway";
import { initAgentChangeJournal } from "../src/agent/store/changeJournal";
import {
  getOriginalAgentPermissionMode,
  setOriginalAgentPermissionMode,
} from "../src/agent/originalAgentPermissionMode";
import { createAgentExecutionContext } from "../src/agent/execution/context";
import type { AgentToolContext } from "../src/agent/types";

describe("workflow: native source-note copy", function () {
  this.timeout(60000);

  it("copies native content and owns copied embedded images without a confirmation or a second header", async function () {
    const originalMode = getOriginalAgentPermissionMode();
    const source = new Zotero.Item("note");
    source.libraryID = Zotero.Libraries.userLibraryID;
    source.setNote("<h1>Original note</h1>");
    await source.saveTx();
    const destination = new Zotero.Collection();
    (destination as { libraryID: number }).libraryID = source.libraryID;
    destination.name = "Native copy destination";
    await destination.saveTx();
    let copied: Zotero.Item | undefined;
    try {
      const win = Zotero.getMainWindow() as any;
      const pixels = Uint8Array.from(
        win.atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBc8AAAAASUVORK5CYII=",
        ),
        (c: string) => c.charCodeAt(0),
      );
      const image = await Zotero.Attachments.importEmbeddedImage({
        blob: new win.Blob([pixels], { type: "image/png" }),
        parentItemID: source.id,
      });
      // Use the editor's native serialization, including the embedded PNG's
      // intrinsic size. Otherwise Zotero can normalize the fixture between
      // the snapshot and the exact comparison below.
      source.setNote(
        `<div data-schema-version="9"><p><strong>Original provenance</strong></p>
<p><strong>Model response:</strong> original-model</p>
<h1>Original note</h1>
<p>The paper's preserved paragraph: &amp;lt;literal&amp;gt; and variable_name.</p>
<p><img alt="Fixture figure" width="1" height="1" data-attachment-key="${image.key}"></p>
<hr>
<p>Written by LLM-for-Zotero.</p>
</div>`,
      );
      await source.saveTx();
      await source.reload(undefined as never, true);
      const originalHtml = source.getNote();
      await initAgentChangeJournal();
      setOriginalAgentPermissionMode("auto");
      const contracts = new ActionContractService(new ZoteroGateway());
      const registry = new AgentToolRegistry(contracts);
      registry.register(
        (Zotero as any).LLMForZotero.api.agent.getToolDefinition("note_write"),
      );
      const request = resolvedAgentRequest({
        conversationKey: source.id,
        mode: "agent",
        userText: `Create one standalone copy of note ${source.id}`,
        libraryID: source.libraryID,
      });
      // An ordinary agent turn: the in-plugin agent owns permission.
      request.executionContext = createAgentExecutionContext(
        request,
        "native-copy",
      );
      const context: AgentToolContext = {
        request,
        item: null,
        modelName: "workflow",
        currentAnswerText: "",
      };
      const execution = await registry.prepareExecution(
        {
          id: "copy",
          name: "note_write",
          arguments: {
            mode: "create",
            target: "standalone",
            sourceNoteId: source.id,
            collections: [destination.id],
          },
        },
        context,
        { callerKind: "model" },
      );
      assert.equal(
        execution.kind,
        "result",
        "copy creation must not ask for confirmation",
      );
      if (execution.kind !== "result") return;
      const result = execution.execution.result;
      assert.isTrue(result.ok, JSON.stringify(result.content));
      assert.isTrue(
        result.actionReceipts!.some((receipt) => receipt.status === "applied"),
      );
      const created = destination
        .getChildItems()
        .filter((item) => item.isNote());
      assert.lengthOf(created, 1);
      copied = created[0];
      await copied.reload(undefined as never, true);
      assert.isFalse(Boolean(copied.parentID));
      const images = copied.getAttachments().map((id) => Zotero.Items.get(id));
      assert.lengthOf(images, 1);
      assert.notEqual(images[0].key, image.key);
      assert.equal(images[0].parentID, copied.id);
      assert.isTrue(await images[0].fileExists());
      assert.equal(
        copied.getNote().replace(images[0].key, image.key),
        originalHtml,
      );
      assert.equal(source.getNote(), originalHtml);
      assert.equal(
        (copied.getNote().match(/Model response:/g) || []).length,
        1,
      );
      const copiedBefore = copied.getNote();
      const edit = await registry.prepareExecution(
        {
          id: "edit",
          name: "note_write",
          arguments: {
            mode: "edit",
            targetNoteId: copied.id,
            patches: [
              { find: "preserved paragraph", replace: "reviewed paragraph" },
            ],
          },
        },
        {
          ...context,
          request: {
            ...context.request,
            userText: `In note ${copied.id}, replace only "preserved paragraph" with "reviewed paragraph". Keep all other content.`,
          },
        },
      );
      assert.equal(
        edit.kind,
        "result",
        "Auto must emit zero routine note confirmation events",
      );
      if (edit.kind !== "result")
        throw new Error("Unexpected Auto confirmation");
      const applied = edit;
      assert.equal(applied.kind, "result");
      if (applied.kind !== "result") return;
      await copied.reload(undefined as never, true);
      assert.equal(
        copied.getNote(),
        copiedBefore.replace("preserved paragraph", "reviewed paragraph"),
      );
      assert.equal(
        applied.execution.result.actionReceipts?.[0].verification,
        "verified",
        "native encoding and a literal entity must not cause a false write failure",
      );
    } finally {
      setOriginalAgentPermissionMode(originalMode);
      if (copied) await copied.eraseTx();
      await source.eraseTx();
      await destination.eraseTx();
    }
  });
});
