import { assert } from "chai";
import type {
  WorkflowTestApi,
  WorkflowTestFixture,
} from "../src/modules/contextPanel/workflowTestTypes";

const PREF_PREFIX = "extensions.zotero.llmforzotero";

const AGENT_MODE_PREFS = {
  enableAgentMode: true,
  enableClaudeCodeMode: false,
  enableCodexAppServerMode: false,
  conversationSystem: "upstream",
  agentLibraryWriteMode: "auto",
};

async function withPrefs<T>(
  prefs: Record<string, unknown>,
  task: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, unknown>();
  for (const [key, value] of Object.entries(prefs)) {
    const fullKey = `${PREF_PREFIX}.${key}`;
    previous.set(fullKey, Zotero.Prefs.get(fullKey, true));
    Zotero.Prefs.set(fullKey, value as string | number | boolean, true);
  }
  try {
    return await task();
  } finally {
    for (const [fullKey, value] of previous) {
      if (value === undefined) {
        Zotero.Prefs.clear?.(fullKey, true);
      } else {
        Zotero.Prefs.set(fullKey, value as string | number | boolean, true);
      }
    }
  }
}

function getWorkflowTestApi(): WorkflowTestApi {
  const api = (Zotero as any).LLMForZotero?.api?.workflowTest;
  assert.isOk(api, "workflow test API should be installed");
  return api as WorkflowTestApi;
}

describe("workflow: agent mode persistence", function () {
  this.timeout(30000);

  let api: WorkflowTestApi;
  const fixtures: WorkflowTestFixture[] = [];

  beforeEach(async function () {
    api = getWorkflowTestApi();
    await api.reset();
    Zotero.Prefs.clear?.(`${PREF_PREFIX}.lastUsedRuntimeMode`, true);
  });

  afterEach(async function () {
    while (fixtures.length) {
      await api.cleanupFixture(fixtures.pop()!);
    }
    await api.reset();
    Zotero.Prefs.clear?.(`${PREF_PREFIX}.lastUsedRuntimeMode`, true);
  });

  async function createPaper(title: string): Promise<WorkflowTestFixture> {
    const fixture = await api.createPaperWithPdfFixture({
      title,
      pdfTitle: `${title} PDF`,
    });
    fixtures.push(fixture);
    return fixture;
  }

  it("keeps the composer and hollow context gauge visible while the status strip wraps", async function () {
    await withPrefs(AGENT_MODE_PREFS, async () => {
      const paper = await createPaper("Agent Blank Footer Paper");
      const panel = await api.renderPanelForItem(paper.parentItemId);
      const win = Zotero.getMainWindow();
      const body = win.document.querySelector<HTMLElement>(
        `[data-workflow-panel-id="${panel.panelId}"]`,
      )!;
      const tools = body.querySelector<HTMLDetailsElement>(
        "#llm-conversation-tools",
      )!;
      const summary = tools.querySelector<HTMLElement>("summary")!;
      const status = body.querySelector<HTMLElement>(".llm-run-status-strip")!;
      const gauge = body.querySelector<HTMLElement>(
        "#llm-model-controls #llm-context-gauge",
      )!;
      const send = body.querySelector<HTMLElement>(".llm-actions #llm-send")!;
      const permission = tools.querySelector<HTMLElement>(
        "#llm-permission-toggle",
      )!;

      // The fork puts the gauge next to Send, permissions in More, and the
      // live status in a separate row that takes no space when idle.
      const assertToolbar = (
        state: Awaited<ReturnType<typeof api.getDiagnostics>>,
      ) => {
        const circle = gauge.getBoundingClientRect();
        const button = send.getBoundingClientRect();
        assert.isAbove(button.width, 0);
        assert.isAbove(circle.width, 0);
        assert.equal(circle.height, circle.width);
        assert.closeTo(
          circle.width,
          Number.parseFloat(state.statusFontSize!),
          0.01,
        );
        assert.isAtMost(circle.right, button.left);
        assert.closeTo(
          circle.top + circle.height / 2,
          button.top + button.height / 2,
          0.5,
        );
        assert.isAbove(state.contextGaugeInnerWidth!, 0);
        assert.isBelow(state.contextGaugeInnerWidth!, circle.width);
        // Resolve the theme token through Gecko so both color schemes work.
        const reference = body.ownerDocument.createElement("span");
        reference.style.backgroundColor = "var(--llm-slate3)";
        gauge.append(reference);
        try {
          assert.equal(
            state.contextGaugeInnerBackground,
            win.getComputedStyle(reference)!.backgroundColor,
          );
          assert.notEqual(
            state.contextGaugeInnerBackground,
            win.getComputedStyle(gauge)!.backgroundColor,
          );
        } finally {
          reference.remove();
        }
      };

      const blankChat = await api.getDiagnostics(panel.panelId);
      assert.equal(blankChat.runtimeMode, "chat");
      assert.isTrue(blankChat.startPageActive);
      assert.isFalse(blankChat.statusBarVisible);
      assert.equal(status.getAttribute("aria-hidden"), "true");
      assert.equal(status.getBoundingClientRect().height, 0);
      assert.isFalse(blankChat.permissionControlVisible);
      assertToolbar(blankChat);

      const blankAgent = await api.clickPanelRuntimeModeToggle(panel.panelId);
      assert.equal(blankAgent.runtimeMode, "agent");
      assert.isTrue(blankAgent.startPageActive);
      assert.isTrue(blankAgent.statusBarVisible);
      assert.isAbove(status.getBoundingClientRect().height, 0);
      assert.isFalse(status.hasAttribute("aria-hidden"));
      assert.isTrue(blankAgent.permissionControlVisible);
      assert.equal(blankAgent.permissionModeText, "auto");
      assertToolbar(blankAgent);

      summary.click();
      assert.isTrue(tools.open);
      assert.isAbove(permission.getBoundingClientRect().width, 0);
      assert.equal(
        blankAgent.permissionModeFontSize,
        win.getComputedStyle(tools)!.fontSize,
      );

      const width = 220;
      const single = await api.measurePanelFooterLayout(panel.panelId, {
        width,
        statusText: "Ready",
      });
      const wrapped = await api.measurePanelFooterLayout(panel.panelId, {
        width,
        statusText:
          "This intentionally long status message must wrap onto additional lines without moving the permission and context controls.",
      });
      assert.isFalse(single.statusWrapped);
      assert.isTrue(wrapped.statusWrapped);
      assert.isAbove(wrapped.statusHeight, single.statusHeight);
      assert.closeTo(
        wrapped.statusTop + wrapped.statusHeight,
        single.statusTop + single.statusHeight,
        0.5,
      );
      assert.closeTo(wrapped.permissionTextTop, single.permissionTextTop, 0.5);
      assert.closeTo(
        wrapped.permissionTextBottom,
        single.permissionTextBottom,
        0.5,
      );
    });
  });

  it("carries an enabled agent mode to another paper and across a restart", async function () {
    await withPrefs(AGENT_MODE_PREFS, async () => {
      const firstPaper = await createPaper("Agent Persistence Paper One");
      const secondPaper = await createPaper("Agent Persistence Paper Two");

      const firstPanel = await api.renderPanelForItem(firstPaper.parentItemId);
      const initial = await api.getDiagnostics(firstPanel.panelId);
      assert.equal(
        initial.runtimeMode,
        "chat",
        "paper conversations still open in chat before any toggle",
      );

      const afterToggle = await api.clickPanelRuntimeModeToggle(
        firstPanel.panelId,
      );
      assert.equal(afterToggle.runtimeMode, "agent");

      const secondPanel = await api.renderPanelForItem(
        secondPaper.parentItemId,
      );
      const onSecondPaper = await api.getDiagnostics(secondPanel.panelId);
      assert.equal(
        onSecondPaper.runtimeMode,
        "agent",
        "switching papers keeps the agent mode the user turned on",
      );

      // reset() drops every in-memory per-conversation choice, which is what a
      // Zotero restart does to the panel state.
      await api.reset();

      const afterRestart = await api.renderPanelForItem(
        firstPaper.parentItemId,
      );
      const restarted = await api.getDiagnostics(afterRestart.panelId);
      assert.equal(
        restarted.runtimeMode,
        "agent",
        "agent mode survives a restart",
      );
    });
  });

  it("carries a disabled agent mode across a restart without touching library chat", async function () {
    await withPrefs(AGENT_MODE_PREFS, async () => {
      const paper = await createPaper("Agent Persistence Paper Three");

      const panel = await api.renderPanelForItem(paper.parentItemId);
      assert.equal(
        (await api.clickPanelRuntimeModeToggle(panel.panelId)).runtimeMode,
        "agent",
      );
      assert.equal(
        (await api.clickPanelRuntimeModeToggle(panel.panelId)).runtimeMode,
        "chat",
      );

      await api.reset();

      const afterRestart = await api.renderPanelForItem(paper.parentItemId);
      assert.equal(
        (await api.getDiagnostics(afterRestart.panelId)).runtimeMode,
        "chat",
        "turning agent mode off also sticks",
      );
    });
  });
});
