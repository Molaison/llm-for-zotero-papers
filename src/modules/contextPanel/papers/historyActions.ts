import type { ConversationSystem } from "../../../core/conversations/conversationSystems";
import { getConversationWriteGeneration } from "../../../shared/conversationWriteFence";
import { appLogger } from "../../../core/logging";
import { t } from "../../../utils/i18n";
import { isRequestPending } from "../state";
import { setStatus } from "../textUtils";
import {
  createCprPaperHistoryController,
  shouldOfferCprPaperHistory,
  type CprPaperHistoryRequest,
} from "../cprPaperHistoryDialog";
import {
  createCprLocalHistoryRecoveryController,
  shouldOfferCprLocalHistoryRecovery,
} from "../cprLocalHistoryRecovery";
import { hasConversationRestorePoint } from "../../../utils/chatStore";
import {
  replaceCurrentPaperChat,
  restoreCurrentPaperChat,
  getConversationKey,
  beginPanelRequest,
  finishPanelRequest,
} from "../chat";
import {
  capturePanelOperationLease,
  isPanelOperationLeaseCurrent,
} from "../panelHostOwnership";
import { loadCprPaperHistory } from "../../../utils/llmClient";
import { resolveCprPaperSessionId } from "../../../utils/cprPapers";
import { resolveConversationBaseItem } from "../portalScope";
import type { RuntimeModelEntry } from "../../../utils/modelProviders";
export function createPaperHistoryActions({
  body,
  status,
  remoteHistoryBtn,
  restoreHistoryBtn,
  getItem,
  getSelectedProfile,
  getSelectedModelInfo,
  getCurrentRuntimeMode,
  getConversationSystem,
}: {
  body: Element;
  status: HTMLElement | null;
  remoteHistoryBtn: HTMLButtonElement | null;
  restoreHistoryBtn: HTMLButtonElement | null;
  getItem: () => Zotero.Item | null | undefined;
  getSelectedProfile: () => RuntimeModelEntry | null | undefined;
  getSelectedModelInfo: () => { currentModel?: string };
  getCurrentRuntimeMode: () => string;
  getConversationSystem: () => ConversationSystem;
}) {
  let remoteHistoryBusy = false;
  let localHistoryRecoveryBusy = false;
  const resolveRemoteHistoryContext = (): {
    visible: boolean;
    request: CprPaperHistoryRequest | null;
  } => {
    try {
      const target = getItem();
      const profile = target ? getSelectedProfile() : null;
      const model = (
        profile?.model ||
        getSelectedModelInfo().currentModel ||
        ""
      ).trim();
      const paperItemId = target
        ? (resolveConversationBaseItem(target)?.id ?? null)
        : null;
      const paperSessionId = target
        ? resolveCprPaperSessionId(getConversationKey(target), false)
        : undefined;
      const visible =
        Boolean(target) &&
        !target?.isNote?.() &&
        getCurrentRuntimeMode() === "chat" &&
        shouldOfferCprPaperHistory({
          conversationSystem: getConversationSystem(),
          paperRegistry: profile?.paperRegistry === true,
          paperItemId,
        });
      return {
        visible,
        request:
          visible && profile?.apiBase
            ? {
                itemId: paperItemId as number,
                apiBase: profile.apiBase,
                apiKey: profile.apiKey || "",
                model,
                ...(paperSessionId ? { paperSessionId } : {}),
              }
            : null,
      };
    } catch {
      // Model selection can still be resolving during the first sync.
      return { visible: false, request: null };
    }
  };

  const isLocalHistoryRecoveryAvailable = (): boolean => {
    const item = getItem();
    try {
      return shouldOfferCprLocalHistoryRecovery({
        conversationSystem: getConversationSystem(),
        paperItemId: item ? resolveConversationBaseItem(item)?.id : null,
        isNoteSession: Boolean(item && item.isNote?.()),
      });
    } catch {
      // Initial panel setup can run before its conversation system is resolved.
      return false;
    }
  };

  const syncRemoteHistoryButton = () => {
    const { visible } = resolveRemoteHistoryContext();
    const restoreVisible = isLocalHistoryRecoveryAvailable();
    const item = getItem();
    const activeKey = item ? getConversationKey(item) : null;
    const busy =
      remoteHistoryBusy ||
      localHistoryRecoveryBusy ||
      (activeKey !== null && isRequestPending(activeKey));
    for (const [button, offered] of [
      [remoteHistoryBtn, visible],
      [restoreHistoryBtn, restoreVisible],
    ] as const) {
      if (!button) continue;
      const display = offered ? "" : "none";
      if (button.style.display !== display) {
        button.style.display = display;
      }
      button.disabled = !offered || busy;
    }
  };

  const remoteHistoryController = createCprPaperHistoryController({
    begin: () => {
      const { request } = resolveRemoteHistoryContext();
      const targetItem = getItem();
      if (!request || !targetItem) return null;
      const started = beginPanelRequest(
        body,
        targetItem,
        t("Syncing remote conversation…"),
      );
      if (!started) return null;
      const lease = capturePanelOperationLease(body);
      const targetPaperId = request.itemId;
      const expectedGeneration = getConversationWriteGeneration(
        started.conversationKey,
      );
      const isCurrent = () => {
        const current = resolveRemoteHistoryContext().request;
        return (
          !started.signal.aborted &&
          isPanelOperationLeaseCurrent(lease) &&
          getConversationKey(targetItem) === started.conversationKey &&
          current?.itemId === targetPaperId &&
          current.model === request.model &&
          current.apiBase === request.apiBase &&
          current.apiKey === request.apiKey &&
          current.paperSessionId === request.paperSessionId
        );
      };
      return {
        request,
        signal: started.signal,
        isCurrent,
        applyHistory: (history) =>
          replaceCurrentPaperChat({
            body,
            item: targetItem,
            conversationKey: started.conversationKey,
            expectedGeneration,
            messages: history.messages,
            isCurrent,
          }),
        finish: () =>
          finishPanelRequest(
            body,
            targetItem,
            started.conversationKey,
            started.requestId,
          ),
      };
    },
    loadHistory: (params) => loadCprPaperHistory(params),
    setBusy: (busy) => {
      remoteHistoryBusy = busy;
      syncRemoteHistoryButton();
    },
    setStatusMessage: (message, level, conversationUrl) => {
      if (!status) return;
      setStatus(status, message, level);
      if (level !== "ready" || !conversationUrl) return;
      const link = status.ownerDocument.createElement("a");
      link.href = conversationUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = t("View original ChatGPT conversation");
      link.addEventListener("click", (event) => {
        event.preventDefault();
        Zotero.launchURL(conversationUrl);
      });
      status.append("，", link);
    },
    logError: (message, error) => {
      appLogger.debug(message, error);
    },
  });
  const openRemotePaperHistory = () => remoteHistoryController.open();

  const localHistoryRecoveryController =
    createCprLocalHistoryRecoveryController({
      begin: () => {
        const targetItem = getItem();
        if (!targetItem || !isLocalHistoryRecoveryAvailable()) return null;
        const started = beginPanelRequest(
          body,
          targetItem,
          t("Restoring local history…"),
        );
        if (!started) return null;
        const lease = capturePanelOperationLease(body);
        const expectedGeneration = getConversationWriteGeneration(
          started.conversationKey,
        );
        const isCurrent = () =>
          !started.signal.aborted &&
          isPanelOperationLeaseCurrent(lease) &&
          getItem() === targetItem &&
          getConversationKey(targetItem) === started.conversationKey &&
          isLocalHistoryRecoveryAvailable();
        return {
          signal: started.signal,
          isCurrent,
          hasRestorePoint: () =>
            hasConversationRestorePoint(started.conversationKey),
          restoreHistory: () =>
            restoreCurrentPaperChat({
              body,
              item: targetItem,
              conversationKey: started.conversationKey,
              expectedGeneration,
              isCurrent,
            }),
          finish: () =>
            finishPanelRequest(
              body,
              targetItem,
              started.conversationKey,
              started.requestId,
            ),
        };
      },
      confirmRestore: () => {
        const win = body.ownerDocument?.defaultView;
        if (!win) return false;
        const title = t("Restore local history");
        const message = t(
          "Replace the currently displayed local messages with the saved pre-sync history? This consumes the restore point and replaces any messages added since that point. The server conversation is unchanged.",
        );
        const prompt = (
          globalThis as {
            Services?: {
              prompt?: {
                confirm?: (win: Window, title: string, text: string) => boolean;
              };
            };
          }
        ).Services?.prompt;
        return prompt?.confirm
          ? prompt.confirm(win, title, message)
          : win.confirm(message);
      },
      setBusy: (busy) => {
        localHistoryRecoveryBusy = busy;
        syncRemoteHistoryButton();
      },
      setStatusMessage: (message, level) => {
        if (status) setStatus(status, message, level);
      },
      logError: (message, error) => appLogger.debug(message, error),
    });
  const restoreLocalPaperHistory = () => localHistoryRecoveryController.open();

  return {
    syncRemoteHistoryButton,
    openRemotePaperHistory,
    restoreLocalPaperHistory,
  };
}
