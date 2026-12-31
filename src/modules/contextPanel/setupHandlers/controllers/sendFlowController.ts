import { MAX_WEBCHAT_PDF_COUNT } from "../../../../webchat/types";
import { buildAnnotationReplyContext } from "../../../../agent/context/annotationReply";
import { isChatOnlyProfile } from "../../modeBehavior";
import type { AnnotationReplyBatch, AnnotationReplyPage, AnnotationReplyTarget } from "../../../../shared/types";
import { annotationImages, PAPERS_ANNOTATION_IMAGES, planAnnotationBatch } from "../../../../services/pdf/annotationBudget";
import { validateCprPaperImages } from "../../../../utils/cprPapers";
import {
  annotationReplyPrompt,
  ANNOTATION_BATCH_MARKER,
  completeAnnotationReplyBatch,
  settleAnnotationReplyBatch,
} from "../../../../services/pdf/annotationReplyService";
import { preparingStatus } from "../../footerStatus";
import { PENDING_RESET_REFUSAL } from "../../runtimeSessionReset";
import { isAutoCompactCommandText } from "../../autoCompactCommand";
import { appLogger } from "../../../../core/logging";
import {
  usesExternalTurnHost,
  type RuntimeConversationSystem,
} from "../../../../core/conversations/conversationSystems";
import { MAX_SELECTED_IMAGES } from "../../constants";
import type {
  LocalDocumentResource,
  ModelInputMode,
} from "../../../../shared/types";
import type { ProviderProtocol } from "../../../../utils/providerProtocol";
import type { PdfSupport } from "../../../../providers";
import type {
  AdvancedModelParams,
  ChatAttachment,
  ChatRuntimeMode,
  CollectionContextRef,
  PaperContextRef,
  PaperContextSendMode,
  ResolvedSelectedTextAnchor,
  ResolvedContextSource,
  SelectedTextContext,
  TagContextRef,
  AttachedConversationRef,
} from "../../types";
import type { SelectedTextSource } from "../../types";
import type { EditLatestTurnMarker, EditLatestTurnResult } from "../../chat";
import type { ReasoningConfig as LLMReasoningConfig } from "../../../../utils/llmClient";
import {
  buildCodexAppServerNativeAttachmentBlockMessage,
  getBlockedCodexAppServerNativeAttachments,
  shouldApplyCodexAppServerNativeAttachmentPolicy,
} from "../../codexAppServerAttachmentPolicy";
import { resolvePdfModeModelInputs } from "./pdfPaperModelInputController";
import {
  getAllSkills,
  prependNativeSkillMention,
  resolveSkillDirectiveText,
} from "../../../../agent/skills";

type StatusLevel = "ready" | "warning" | "error";

type SelectedProfile = {
  entryId: string;
  model: string;
  apiBase: string;
  apiKey: string;
  providerLabel: string;
  authMode?:
    | "api_key"
    | "codex_auth"
    | "codex_app_server"
    | "copilot_auth"
    | "webchat";
  providerProtocol?: ProviderProtocol;
  paperRegistry?: boolean;
  directWebPdf?: boolean;
};

type LatestEditablePair = {
  conversationKey: number;
  pair: {
    userMessage: {
      timestamp: number;
    };
    assistantMessage: {
      timestamp: number;
      streaming?: boolean;
    };
  };
};

export type SendFlowOptions =
  | {
      overrideText?: string;
      preserveInputDraft?: false;
      restoreQueuedInput?: never;
    }
  | {
      overrideText: string;
      preserveInputDraft: true;
      restoreQueuedInput: () => void;
    };

type SendFlowControllerDeps = {
  annotationReplies?: {
    hasSelection: () => boolean;
    selectionKey: () => string;
    targets: () => AnnotationReplyTarget[];
    prepare: (
      conversationKey: number,
      targets: AnnotationReplyTarget[],
      validate: (pages: AnnotationReplyPage[]) => void,
    ) => Promise<AnnotationReplyBatch | undefined>;
    settled: () => Promise<void>;
  };
  body: Element;
  inputBox: HTMLTextAreaElement;
  getItem: () => Zotero.Item | null;
  requireCurrentOwnership?: (item: Zotero.Item, operation: string) => boolean;
  beginRequest: (
    body: Element,
    item: Zotero.Item,
    statusText?: string,
  ) => {
    conversationKey: number;
    requestId: number;
    signal: AbortSignal;
  } | null;
  isRequestOwner: (conversationKey: number, requestId: number) => boolean;
  finishRequest: (
    body: Element,
    item: Zotero.Item,
    conversationKey: number,
    requestId: number,
  ) => boolean;
  /**
   * Queues `text` as a follow-up. Returns false when nothing was queued. With
   * preserveInputDraft the text did not come from the composer, so the queue
   * must leave the composer draft alone.
   */
  queueFollowUpInput: (
    text: string,
    options: { preserveInputDraft: boolean },
  ) => boolean;
  resolveContextSource: () => Promise<ResolvedContextSource | null>;
  closeSlashMenu: () => void;
  closePaperPicker: () => void;
  getSelectedTextContextEntries: (itemId: number) => SelectedTextContext[];
  resolveSelectedTextAnchors?: (params: {
    selectedTextContexts: SelectedTextContext[];
    paperContexts?: PaperContextRef[];
  }) => Promise<ResolvedSelectedTextAnchor[]>;
  getSelectedPaperContexts: (itemId: number) => PaperContextRef[];
  getSelectedCollectionContexts: (itemId: number) => CollectionContextRef[];
  getSelectedTagContexts: (itemId: number) => TagContextRef[];
  getAttachedConversations: (itemId: number) => AttachedConversationRef[];
  /** Past chats are one-shot: the composer drops them once a message is sent. */
  clearAttachedConversations: (itemId: number) => void;
  getFullTextPaperContexts: (
    item: Zotero.Item,
    paperContexts: PaperContextRef[],
  ) => PaperContextRef[];
  getPdfModePaperContexts: (
    item: Zotero.Item,
    paperContexts: PaperContextRef[],
  ) => PaperContextRef[];
  resolvePdfPaperAttachments: (
    paperContexts: PaperContextRef[],
  ) => Promise<ChatAttachment[]>;
  resolveLocalPdfResources: (
    paperContexts: PaperContextRef[],
  ) => Promise<readonly LocalDocumentResource[]>;
  preflightLocalPdfCapability?: () => Promise<void>;
  renderPdfPagesAsImages: (
    paperContexts: PaperContextRef[],
    maxImages?: number,
  ) => Promise<string[]>;
  getModelPdfSupport: (
    modelName: string,
    providerProtocol?: string,
    authMode?: string,
    apiBase?: string,
    inputMode?: ModelInputMode,
  ) => PdfSupport;
  uploadPdfForProvider: (params: {
    apiBase: string;
    apiKey: string;
    pdfBytes: Uint8Array<ArrayBufferLike>;
    fileName: string;
  }) => Promise<{ systemMessageContent: string; label: string } | null>;
  resolvePdfBytes: (
    paperContext: PaperContextRef,
  ) => Promise<Uint8Array<ArrayBufferLike>>;
  getSelectedFiles: (itemId: number) => ChatAttachment[];
  getSelectedImages: (itemId: number) => string[];
  resolvePromptText: (
    text: string,
    selectedText: string,
    hasAttachmentContext: boolean,
    selectedTextContexts?: readonly SelectedTextContext[],
  ) => string;
  buildQuestionWithSelectedTextContexts: (
    selectedTexts: string[],
    selectedTextSources: SelectedTextSource[],
    promptText: string,
    options?: {
      selectedTextPaperContexts?: (PaperContextRef | undefined)[];
      selectedTextContexts?: SelectedTextContext[];
      resolvedSelectedTextAnchors?: ResolvedSelectedTextAnchor[];
      includeAnchorContext?: boolean;
      includePaperAttribution?: boolean;
    },
  ) => string;
  buildModelPromptWithFileContext: (
    question: string,
    attachments: ChatAttachment[],
  ) => string;
  isAgentMode: () => boolean;
  isGlobalMode: () => boolean;
  isClaudeConversationSystem: () => boolean;
  isCodexConversationSystem: () => boolean;
  /** The panel's runtime, or null for the plugin's own systems. */
  getRuntimeConversationSystem: () => RuntimeConversationSystem | null;
  /**
   * Finishes a reset an earlier Retry or Edit of the chat could not complete
   * (runtimeSessionReset.finishPendingRuntimeSessionResets); false when the
   * runtime still cannot be reached, and the send must not start.
   */
  finishPendingRuntimeSessionResets?: (
    conversationKey: number,
    system: RuntimeConversationSystem,
  ) => Promise<boolean>;
  getConversationKey: (item: Zotero.Item) => number;
  getSelectedProfile: () => SelectedProfile | null;
  getCurrentModelName: () => string;
  isScreenshotUnsupportedModel: (
    modelName: string,
    providerProtocol?: string,
    authMode?: string,
    apiBase?: string,
    inputMode?: ModelInputMode,
  ) => boolean;
  getSelectedReasoning: () => LLMReasoningConfig | undefined;
  getAdvancedModelParams: (
    entryId: string | undefined,
  ) => AdvancedModelParams | undefined;
  getActiveEditSession: () => EditLatestTurnMarker | null;
  setActiveEditSession: (value: EditLatestTurnMarker | null) => void;
  getLatestEditablePair: () => Promise<LatestEditablePair | null>;
  editLatestUserMessageAndRetry: (
    opts: import("../../types").EditRetryOptions,
  ) => Promise<EditLatestTurnResult>;
  sendQuestion: (
    opts: import("../../types").SendQuestionOptions,
  ) => Promise<void>;
  /** Runs `/autocompact …` for the chat; no turn starts. */
  runAutoCompactCommand?: (params: {
    item: Zotero.Item;
    text: string;
    profile: SelectedProfile | null;
    advanced: AdvancedModelParams | undefined;
  }) => Promise<void>;
  retainClaudeRuntime?: (body: Element, item: Zotero.Item) => Promise<void>;
  retainPinnedImageState: (itemId: number) => void;
  retainPaperState: (itemId: number) => void;
  consumePaperModeState: (
    itemId: number,
    options?: { webchatGreyOut?: boolean },
  ) => void;
  retainPinnedFileState: (itemId: number) => void;
  retainPinnedTextState: (conversationKey: number) => void;
  updatePaperPreviewPreservingScroll: () => void;
  updateFilePreviewPreservingScroll: () => void;
  updateImagePreviewPreservingScroll: () => void;
  updateSelectedTextPreviewPreservingScroll: () => void;
  scheduleAttachmentGc: () => void;
  refreshGlobalHistoryHeader: () => void;
  persistDraftInput: () => void;
  autoLockGlobalChat: () => void;
  autoUnlockGlobalChat: () => void;
  onSendSettled?: () => void;
  setStatusMessage?: (message: string, level: StatusLevel) => void;
  editStaleStatusText: string;
  onComposerDraftCleared?: () => void;
  onComposerDraftRestored?: () => void;
  /** Consume forced skill IDs from slash menu selection. Returns the IDs and clears state. */
  consumeForcedSkillIds?: () => string[] | undefined;
  // [webchat]
  hasActivePdfFullTextPapers?: (
    item: Zotero.Item,
    paperContexts?: any[],
  ) => boolean;
  getActiveWebChatPdfPaperContexts?: (
    item: Zotero.Item,
    paperContexts?: PaperContextRef[],
  ) => PaperContextRef[];
  resolvePaperContextNextSendMode: (
    itemId: number,
    paperContext: PaperContextRef,
  ) => PaperContextSendMode;
  setPaperModeOverride: (
    itemId: number,
    paperContext: PaperContextRef,
    mode: PaperContextSendMode,
  ) => void;
  consumeWebChatForceNewChatIntent?: () => boolean;
  markWebChatForceNewChatIntent?: () => void;
};

export function createSendFlowController(deps: SendFlowControllerDeps): {
  doSend: (options?: SendFlowOptions) => Promise<void>;
} {
  const doSend = async (options?: SendFlowOptions) => {
    const item = deps.getItem();
    if (
      !item ||
      (deps.requireCurrentOwnership &&
        !deps.requireCurrentOwnership(item, "send"))
    ) {
      // The composer arm leaves its draft in place; the preserve arm's text
      // lives nowhere else, so hand it back.
      if (options?.preserveInputDraft && options.overrideText.trim()) {
        options.restoreQueuedInput();
      }
      return;
    }

    // Queued text never authorizes another annotation request.
    if (options?.preserveInputDraft && deps.annotationReplies?.hasSelection()) {
      options.restoreQueuedInput();
      return;
    }
    const textContextConversationKey = deps.getConversationKey(item);
    const capturedDraft = deps.inputBox.value;
    const draftText = capturedDraft.trim();
    const rawSubmittedText = (options?.overrideText ?? draftText).trim();
    const request = deps.beginRequest(deps.body, item, preparingStatus());
    if (!request) {
      const preserveInputDraft = Boolean(options?.preserveInputDraft);
      const queued = rawSubmittedText
        ? deps.queueFollowUpInput(rawSubmittedText, { preserveInputDraft })
        : false;
      // A refused queue (no thread key) drops the text; hand it back.
      if (!queued && rawSubmittedText && options?.preserveInputDraft) {
        options.restoreQueuedInput();
      }
      return;
    }
    // Only a user cancel (or a superseding request) stops preparation.
    // Switching the panel to another conversation must not: `item` and
    // `request.conversationKey` are captured above, so the send continues for
    // the conversation it was issued in, and rendering stays keyed by that
    // conversation.
    const requestIsActive = (key = request.conversationKey) =>
      deps.isRequestOwner(key, request.requestId) && !request.signal.aborted;
    // Panel-level getters follow whatever conversation the panel shows, so
    // read them once, before the first await. A switch during preparation
    // must not change the runtime, profile, or model of this send.
    const panelSelectedProfile = deps.getSelectedProfile();
    const panel = {
      isAgentMode: deps.isAgentMode(),
      hasAnnotationReplies: deps.annotationReplies?.hasSelection() || false,
      annotationSelectionKey: deps.annotationReplies?.selectionKey(),
      isGlobalMode: deps.isGlobalMode(),
      isClaudeConversationSystem: deps.isClaudeConversationSystem(),
      isCodexConversationSystem: deps.isCodexConversationSystem(),
      runtimeSystem: deps.getRuntimeConversationSystem(),
      selectedProfile: panelSelectedProfile,
      currentModelName: deps.getCurrentModelName(),
      selectedReasoning: deps.getSelectedReasoning(),
      advancedModelParams: deps.getAdvancedModelParams(
        panelSelectedProfile?.entryId,
      ),
      // A queued drain is always a new turn, never an edit.
      activeEditSession: options?.preserveInputDraft
        ? null
        : deps.getActiveEditSession(),
    };
    const shouldClearDraft = !options?.preserveInputDraft;
    let submittedInputRestored = false;
    let providerDispatchStarted = false;
    let annotationBatch: AnnotationReplyBatch | undefined;
    // A command the panel ran itself: its text is used, not given back.
    let commandRan = false;
    const restoreSubmittedInput = () => {
      if (providerDispatchStarted || submittedInputRestored || commandRan)
        return;
      submittedInputRestored = true;
      if (options?.preserveInputDraft) {
        options.restoreQueuedInput();
        return;
      }
      deps.inputBox.value = capturedDraft;
      deps.persistDraftInput();
      deps.onComposerDraftRestored?.();
    };
    try {
      // The runtime may still hold a session a failed reset should have
      // dropped, with the turns it replaced. The send waits for that reset,
      // before it clears the draft or takes the composer's one-shot state, so
      // a refused send leaves all of it in place.
      if (panel.runtimeSystem && deps.finishPendingRuntimeSessionResets) {
        const ready = await deps
          .finishPendingRuntimeSessionResets(
            request.conversationKey,
            panel.runtimeSystem,
          )
          .catch(() => false);
        // Any exit here comes before the send used the composer: its draft
        // is untouched, so nothing is written back into it (the panel may
        // show another chat by now), and a queued follow-up goes back to the
        // queue it came from (restoreQueuedInput keeps its thread).
        const leaveComposer = () => {
          submittedInputRestored = true;
          if (options?.preserveInputDraft) options.restoreQueuedInput();
        };
        if (!requestIsActive()) {
          leaveComposer();
          return;
        }
        const shownItem = deps.getItem() || item;
        if (deps.getConversationKey(shownItem) !== request.conversationKey) {
          leaveComposer();
          return;
        }
        if (!ready) {
          leaveComposer();
          deps.setStatusMessage?.(PENDING_RESET_REFUSAL, "error");
          return;
        }
      }
      if (shouldClearDraft) {
        deps.inputBox.value = "";
        deps.onComposerDraftCleared?.();
        deps.persistDraftInput();
      }
      deps.closeSlashMenu();
      deps.closePaperPicker();
      deps.autoLockGlobalChat();
      // A setting, not a turn: the composer's chips and files stay for the
      // next message.
      if (
        deps.runAutoCompactCommand &&
        isAutoCompactCommandText(rawSubmittedText)
      ) {
        commandRan = true;
        await deps.runAutoCompactCommand({
          item,
          text: rawSubmittedText,
          profile: panel.selectedProfile,
          advanced: panel.advancedModelParams,
        });
        return;
      }

      const earlyProfile = panel.selectedProfile;
      const codexNativeSkillText =
        earlyProfile?.authMode === "codex_app_server"
          ? resolveSkillDirectiveText(rawSubmittedText, getAllSkills())
          : { text: rawSubmittedText };
      const text = codexNativeSkillText.text;
      const selectedContexts = deps.getSelectedTextContextEntries(
        textContextConversationKey,
      );
      const selectedTexts = selectedContexts.map((entry) => entry.text);
      const selectedTextSources = selectedContexts.map((entry) => entry.source);
      const selectedTextPaperContexts = selectedContexts.map(
        (entry) => entry.paperContext,
      );
      const selectedTextNoteContexts = selectedContexts.map(
        (entry) => entry.noteContext,
      );
      const primarySelectedText = selectedTexts[0] || "";
      const contextSource = await deps.resolveContextSource();
      if (!requestIsActive()) return;
      const allSelectedPaperContexts = panel.hasAnnotationReplies
        ? []
        : deps.getSelectedPaperContexts(item.id);
      const selectedCollectionContexts = deps.getSelectedCollectionContexts(
        item.id,
      );
      const selectedTagContexts = deps.getSelectedTagContexts(item.id);
      const attachedConversations = deps.getAttachedConversations(item.id);
      const usesPluginAgentMode =
        ((panel.isAgentMode && !isChatOnlyProfile(earlyProfile)) || usesExternalTurnHost(panel.runtimeSystem)) &&
        !panel.isCodexConversationSystem;
      // Plugin Agent mode uses text/MinerU pipeline by default, but if the user
      // explicitly forced PDF mode on a paper, honour that choice.
      const pdfModePaperContexts = deps.getPdfModePaperContexts(
        item,
        allSelectedPaperContexts,
      );
      // Papers in PDF mode are sent as file attachments, not through the text pipeline
      const pdfModeKeySet = new Set(
        pdfModePaperContexts.map((p) => `${p.itemId}:${p.contextItemId}`),
      );
      const selectedPaperContexts = allSelectedPaperContexts.filter(
        (p) => !pdfModeKeySet.has(`${p.itemId}:${p.contextItemId}`),
      );
      const fullTextPaperContexts = deps.getFullTextPaperContexts(
        item,
        selectedPaperContexts,
      );
      const resolvedSelectedTextAnchors = deps.resolveSelectedTextAnchors
        ? await deps.resolveSelectedTextAnchors({
            selectedTextContexts: selectedContexts,
            paperContexts: allSelectedPaperContexts,
          })
        : [];
      if (!requestIsActive()) return;
      // Resolve PDFs based on model capability. The visible chip/attachment state
      // stays unchanged; these variables are the provider-specific model inputs.
      const isWebChat = earlyProfile?.authMode === "webchat";
      const activeWebChatPdfPaperContexts = isWebChat
        ? (deps.getActiveWebChatPdfPaperContexts?.(
            item,
            allSelectedPaperContexts,
          ) ??
          (deps.hasActivePdfFullTextPapers?.(item, allSelectedPaperContexts)
            ? pdfModePaperContexts
            : []))
        : [];
      const webChatPdfModeSnapshot = activeWebChatPdfPaperContexts.map(
        (paperContext) => ({
          paperContext,
          mode: deps.resolvePaperContextNextSendMode(item.id, paperContext),
        }),
      );
      let webChatPdfModeRestored = false;
      const restoreWebChatPdfModeAfterUnverifiedSend = () => {
        if (webChatPdfModeRestored || !webChatPdfModeSnapshot.length) return;
        webChatPdfModeRestored = true;
        for (const { paperContext, mode } of webChatPdfModeSnapshot) {
          deps.setPaperModeOverride(item.id, paperContext, mode);
        }
        deps.updatePaperPreviewPreservingScroll();
      };
      if (
        isWebChat &&
        activeWebChatPdfPaperContexts.length > MAX_WEBCHAT_PDF_COUNT
      ) {
        deps.setStatusMessage?.(
          `WebChat supports at most ${MAX_WEBCHAT_PDF_COUNT} PDF attachments per send.`,
          "error",
        );
        return;
      }
      const runtimeMode: ChatRuntimeMode = usesPluginAgentMode
        ? "agent"
        : "chat";
      const useCodexAttachmentPolicy =
        shouldApplyCodexAppServerNativeAttachmentPolicy({
          authMode: earlyProfile?.authMode,
        });
      const earlyModelName = (
        earlyProfile?.model ||
        panel.currentModelName ||
        ""
      ).trim();
      const papersOwnsPdfUpload =
        earlyProfile?.paperRegistry === true && pdfModePaperContexts.length > 0;
      const earlyAdvancedParams = panel.advancedModelParams;
      const { hasAnnotationReplies } = panel;
      const annotationAgent = hasAnnotationReplies && usesPluginAgentMode;
      if (
        hasAnnotationReplies &&
        ((annotationAgent &&
          earlyProfile?.providerProtocol !== "responses_api") ||
          panel.isClaudeConversationSystem ||
          panel.isCodexConversationSystem ||
          isWebChat ||
          panel.activeEditSession ||
          earlyProfile?.authMode === "codex_app_server" ||
          deps.isScreenshotUnsupportedModel(
            earlyModelName,
            earlyProfile?.providerProtocol,
            earlyProfile?.authMode,
            earlyProfile?.apiBase,
            earlyAdvancedParams?.inputMode,
          ))
      ) {
        deps.setStatusMessage?.(
          "批注回写请使用支持图片的 Responses API Agent 或 Chat / Papers 模型；不支持网页、原生代理或编辑重试。",
          "error",
        );
        return;
      }

      const selectedBaseFiles = deps.getSelectedFiles(item.id);
      if (
        (annotationAgent && selectedBaseFiles.length) ||
        (hasAnnotationReplies && selectedBaseFiles.some(file => file.category === "pdf"))
      ) {
        deps.setStatusMessage?.(
          "批注问答只发送所选页面和局部图。请移除额外文件，或另开一轮提问。",
          "error",
        );
        return;
      }
      if (useCodexAttachmentPolicy) {
        const blockedAttachments =
          getBlockedCodexAppServerNativeAttachments(selectedBaseFiles);
        if (blockedAttachments.length) {
          deps.setStatusMessage?.(
            buildCodexAppServerNativeAttachmentBlockMessage(blockedAttachments),
            "error",
          );
          return;
        }
      }
      const selectedImages = deps
        .getSelectedImages(item.id)
        .slice(0, MAX_SELECTED_IMAGES);
      const selectedImageCountForBudget = deps.isScreenshotUnsupportedModel(
        earlyModelName,
        earlyProfile?.providerProtocol,
        earlyProfile?.authMode,
        earlyProfile?.apiBase,
        earlyAdvancedParams?.inputMode,
      )
        ? 0
        : selectedImages.length;
      const limit = earlyProfile?.paperRegistry ? PAPERS_ANNOTATION_IMAGES : MAX_SELECTED_IMAGES;
      let plannedTargets: AnnotationReplyTarget[] = [];
      if (hasAnnotationReplies) {
        if (panel.annotationSelectionKey !== deps.annotationReplies?.selectionKey()) {
          deps.setStatusMessage?.("批注选择已变化，请检查后重新发送。", "error");
          return;
        }
        const targets = deps.annotationReplies!.targets();
        const plan = planAnnotationBatch(targets, limit, selectedImageCountForBudget);
        if (!plan.first.length) {
          deps.setStatusMessage?.(plan.summary + "。未发送。", "error");
          return;
        }
        if (plan.first.length < targets.length) {
          const labels = plan.first.map((t) => {
            const start = t.position.pageIndex + 1;
            const page = t.position.nextPageRects ? start + "–" + (start + 1) : start;
            return t.identity + "，第 " + page + " 页";
          });
          if (!deps.body.ownerDocument?.defaultView?.confirm(
            plan.summary + "。只发送下列批注？\n" + labels.join("\n") +
            "\n其余保持勾选，需再次点击发送。当前输入和附件只随本次提交，固定项除外。",
          )) return;
        }
        plannedTargets = plan.first;
      }
      const pdfInputs = await resolvePdfModeModelInputs({
        deps: {
          setInputDisabled: (disabled) => {
            deps.inputBox.disabled = disabled;
          },
          setStatusMessage: deps.setStatusMessage,
          logError: (message, ...args) => {
            appLogger.debug(message, ...args);
          },
          isScreenshotUnsupportedModel: deps.isScreenshotUnsupportedModel,
          getModelPdfSupport: deps.getModelPdfSupport,
          resolvePdfPaperAttachments: deps.resolvePdfPaperAttachments,
          resolveLocalPdfResources: deps.resolveLocalPdfResources,
          renderPdfPagesAsImages: deps.renderPdfPagesAsImages,
          uploadPdfForProvider: deps.uploadPdfForProvider,
          resolvePdfBytes: deps.resolvePdfBytes,
        },
        // The annotation agent receives labelled pages and reads the original
        // Zotero attachment on demand. Never upload an additional PDF copy.
        paperContexts: hasAnnotationReplies ? [] : pdfModePaperContexts,
        selectedBaseFiles,
        selectedImageCountForBudget,
        profile: earlyProfile
          ? { ...earlyProfile, inputMode: earlyAdvancedParams?.inputMode }
          : null,
        currentModelName: earlyModelName,
        isWebChat,
        useCodexAttachmentPolicy,
      });
      if (!requestIsActive()) return;
      if (!pdfInputs.ok) return;
      const {
        selectedFiles,
        modelFiles,
        pdfPageImageDataUrls,
        pdfUploadSystemMessages,
        localDocuments,
      } = pdfInputs;
      if (localDocuments.length && panel.isClaudeConversationSystem) {
        try {
          await deps.preflightLocalPdfCapability?.();
          if (!requestIsActive()) return;
        } catch (error) {
          deps.setStatusMessage?.(
            error instanceof Error && error.message.trim()
              ? error.message
              : "Claude bridge does not support raw local PDF paths.",
            "error",
          );
          return;
        }
      }
      const hasImageInputs =
        selectedImages.length > 0 || pdfPageImageDataUrls.length > 0;
      if (
        isWebChat &&
        (selectedCollectionContexts.length || selectedTagContexts.length)
      ) {
        deps.setStatusMessage?.(
          "Web chat does not support Zotero collection or tag context. Remove the scope chip and try again.",
          "error",
        );
        return;
      }
      if (isWebChat && attachedConversations.length) {
        deps.setStatusMessage?.(
          "Web chat does not support past chats as context. Remove the past chat chip and try again.",
          "error",
        );
        return;
      }
      const hasPaperComposeState =
        allSelectedPaperContexts.length > 0 ||
        selectedCollectionContexts.length > 0 ||
        selectedTagContexts.length > 0 ||
        !panel.isGlobalMode;

      if (
        !text &&
        !primarySelectedText &&
        !selectedPaperContexts.length &&
        !selectedCollectionContexts.length &&
        !selectedTagContexts.length &&
        !papersOwnsPdfUpload &&
        !attachedConversations.length &&
        !selectedFiles.length &&
        !localDocuments.length &&
        !hasImageInputs &&
        !hasAnnotationReplies
      ) {
        return;
      }

      const hasNonImageAttachments =
        selectedFiles.length > 0 ||
        localDocuments.length > 0 ||
        selectedPaperContexts.length > 0 ||
        papersOwnsPdfUpload ||
        selectedCollectionContexts.length > 0 ||
        selectedTagContexts.length > 0 ||
        attachedConversations.length > 0;

      let resolvedPromptText =
        !text && !primarySelectedText && localDocuments.length
          ? localDocuments.length === 1
            ? "Please analyze the selected raw PDF."
            : "Please analyze the selected raw PDFs."
          : deps.resolvePromptText(
              text,
              primarySelectedText,
              hasNonImageAttachments,
              selectedContexts,
            );
      if (!resolvedPromptText && hasImageInputs) {
        resolvedPromptText = "Please analyze the attached images.";
      }
      if (hasAnnotationReplies && !text && !primarySelectedText)
        resolvedPromptText = "请逐条回答所选 PDF 文字批注。";
      if (!resolvedPromptText) return;

      const selectedScopeContextCount =
        selectedPaperContexts.length +
        (papersOwnsPdfUpload ? pdfModePaperContexts.length : 0) +
        selectedCollectionContexts.length +
        selectedTagContexts.length +
        attachedConversations.length;
      if (
        !text &&
        !primarySelectedText &&
        !hasAnnotationReplies &&
        selectedScopeContextCount > 0 &&
        !selectedFiles.length &&
        !localDocuments.length &&
        !hasImageInputs
      ) {
        resolvedPromptText =
          selectedPaperContexts.length || papersOwnsPdfUpload
            ? "Please analyze selected papers."
            : selectedCollectionContexts.length
              ? "Please analyze selected collection."
              : "Please analyze selected tag.";
      }

      const composedQuestionBase = primarySelectedText
        ? deps.buildQuestionWithSelectedTextContexts(
            selectedTexts,
            selectedTextSources,
            resolvedPromptText,
            {
              selectedTextContexts: selectedContexts,
              selectedTextPaperContexts,
              resolvedSelectedTextAnchors,
              includeAnchorContext: isWebChat,
              includePaperAttribution: panel.isGlobalMode,
            },
          )
        : resolvedPromptText;

      const composedQuestion = usesPluginAgentMode
        ? resolvedPromptText
        : deps.buildModelPromptWithFileContext(
            composedQuestionBase,
            selectedFiles,
          );

      // Check for command action metadata (set by handleInlineCommand for /command display)
      const dataset = deps.inputBox.dataset;
      const commandAction = dataset?.commandAction;
      const commandParams = dataset?.commandParams ?? "";
      if (commandAction && dataset) {
        delete dataset.commandAction;
        delete dataset.commandParams;
      }
      const displayQuestion = commandAction
        ? commandParams
          ? `/${commandAction} ${commandParams}`
          : `/${commandAction}`
        : primarySelectedText
          ? resolvedPromptText
          : rawSubmittedText || resolvedPromptText;

      const selectedProfile = panel.selectedProfile;
      const shouldRetainClaudeRuntime =
        panel.isClaudeConversationSystem ||
        selectedProfile?.providerLabel === "Claude Code";
      const activeModelName = (
        selectedProfile?.model ||
        panel.currentModelName ||
        ""
      ).trim();
      const selectedReasoning = panel.selectedReasoning;
      const advancedParams = panel.advancedModelParams;
      const images = [
        ...(deps.isScreenshotUnsupportedModel(
          activeModelName,
          selectedProfile?.providerProtocol,
          selectedProfile?.authMode,
          selectedProfile?.apiBase,
          advancedParams?.inputMode,
        )
          ? []
          : selectedImages),
        ...pdfPageImageDataUrls,
      ];

      const activeEditSession = panel.activeEditSession;
      if (activeEditSession) {
        const latest = await deps.getLatestEditablePair();
        if (!requestIsActive()) return;
        if (!latest) {
          deps.setActiveEditSession(null);
          deps.setStatusMessage?.("No editable latest prompt", "error");
          return;
        }
        const { conversationKey: latestKey, pair } = latest;
        if (
          pair.assistantMessage.streaming ||
          activeEditSession.conversationKey !== latestKey ||
          activeEditSession.userTimestamp !== pair.userMessage.timestamp ||
          activeEditSession.assistantTimestamp !==
            pair.assistantMessage.timestamp
        ) {
          deps.setActiveEditSession(null);
          deps.setStatusMessage?.(deps.editStaleStatusText, "error");
          return;
        }

        const editResult = await deps.editLatestUserMessageAndRetry({
          body: deps.body,
          item,
          requestId: request.requestId,
          onProviderDispatch: () => {
            providerDispatchStarted = true;
          },
          contextSource,
          displayQuestion,
          selectedTextContexts: selectedContexts.length
            ? selectedContexts
            : undefined,
          resolvedSelectedTextAnchors: resolvedSelectedTextAnchors.length
            ? resolvedSelectedTextAnchors
            : undefined,
          selectedTexts: selectedTexts.length ? selectedTexts : undefined,
          selectedTextSources: selectedTexts.length
            ? selectedTextSources
            : undefined,
          selectedTextPaperContexts: selectedTexts.length
            ? selectedTextPaperContexts
            : undefined,
          selectedTextNoteContexts: selectedTexts.length
            ? selectedTextNoteContexts
            : undefined,
          screenshotImages: images,
          paperContexts: selectedPaperContexts,
          pdfPaperContexts: pdfModePaperContexts,
          fullTextPaperContexts,
          selectedCollectionContexts,
          selectedTagContexts,
          attachedConversations,
          attachments: selectedFiles.length ? selectedFiles : undefined,
          modelAttachments: selectedFiles.length ? modelFiles : undefined,
          localDocuments: localDocuments.length ? localDocuments : undefined,
          pdfUploadSystemMessages: pdfUploadSystemMessages.length
            ? pdfUploadSystemMessages
            : undefined,
          targetRuntimeMode: runtimeMode,
          expected: activeEditSession,
          model: selectedProfile?.model,
          apiBase: selectedProfile?.apiBase,
          apiKey: selectedProfile?.apiKey,
          authMode: selectedProfile?.authMode,
          providerProtocol: selectedProfile?.providerProtocol,
          modelEntryId: selectedProfile?.entryId,
          modelProviderLabel: selectedProfile?.providerLabel,
          reasoning: selectedReasoning,
          advanced: advancedParams,
        });
        if (editResult !== "ok") {
          restoreSubmittedInput();
          if (editResult === "stale") {
            deps.setActiveEditSession(null);
            deps.setStatusMessage?.(deps.editStaleStatusText, "error");
            return;
          }
          if (editResult === "missing") {
            deps.setActiveEditSession(null);
            deps.setStatusMessage?.("No editable latest prompt", "error");
            return;
          }
          if (editResult === "cancelled") {
            // The user stopped the retry; the cancel handler already showed
            // "Cancelled". The saved edit is not a failure.
            return;
          }
          deps.setStatusMessage?.("Failed to save edited prompt", "error");
          return;
        }
        if (!providerDispatchStarted) restoreSubmittedInput();

        deps.retainPinnedImageState(item.id);
        if (hasPaperComposeState) {
          deps.consumePaperModeState(item.id, {
            webchatGreyOut: isWebChat,
          });
          deps.retainPaperState(item.id);
          deps.updatePaperPreviewPreservingScroll();
        }
        if (selectedFiles.length) {
          deps.retainPinnedFileState(item.id);
          deps.updateFilePreviewPreservingScroll();
        }
        deps.updateImagePreviewPreservingScroll();
        if (attachedConversations.length) {
          deps.clearAttachedConversations(item.id);
          deps.updatePaperPreviewPreservingScroll();
        }
        if (primarySelectedText) {
          deps.retainPinnedTextState(textContextConversationKey);
          deps.updateSelectedTextPreviewPreservingScroll();
        }
        deps.setActiveEditSession(null);
        deps.scheduleAttachmentGc();
        deps.refreshGlobalHistoryHeader();
        return;
      }

      const consumeAttachments = () => {
        deps.retainPinnedImageState(item.id);
        if (selectedFiles.length) {
          deps.retainPinnedFileState(item.id);
          deps.updateFilePreviewPreservingScroll();
        }
        deps.updateImagePreviewPreservingScroll();
        if (primarySelectedText) {
          deps.retainPinnedTextState(textContextConversationKey);
          deps.updateSelectedTextPreviewPreservingScroll();
        }
      };
      if (!hasAnnotationReplies) consumeAttachments();

      // [webchat] Determine whether to send PDF and/or force a new chat
      // (isWebChat already computed early from earlyProfile)
      const webchatForceNewChat = isWebChat
        ? (deps.consumeWebChatForceNewChatIntent?.() ?? false)
        : false;
      const webchatSendPdf = isWebChat
        ? activeWebChatPdfPaperContexts.length > 0
        : false;

      const consumedForcedSkillIds = deps.consumeForcedSkillIds?.() || [];
      const forcedSkillIds = Array.from(
        new Set([
          ...consumedForcedSkillIds,
          ...(codexNativeSkillText.forcedSkillId
            ? [codexNativeSkillText.forcedSkillId]
            : []),
        ]),
      );
      let questionForSend =
        selectedProfile?.authMode === "codex_app_server" && forcedSkillIds[0]
          ? prependNativeSkillMention(composedQuestion, forcedSkillIds[0])
          : composedQuestion;
      if (shouldRetainClaudeRuntime) {
        await deps.retainClaudeRuntime?.(deps.body, item);
        if (!requestIsActive()) return;
      }
      if (!requestIsActive()) return;
      if (hasAnnotationReplies) {
        if (
          panel.annotationSelectionKey !==
          deps.annotationReplies?.selectionKey()
        ) {
          deps.setStatusMessage?.(
            "批注选择已变化，请检查后重新发送。",
            "error",
          );
          return;
        }
        annotationBatch = await deps.annotationReplies!.prepare(
          textContextConversationKey,
          plannedTargets,
          (pages) => {
            const actual = [...images, ...annotationImages(pages)];
            if (actual.length > limit) throw new Error("图片数量超限，未发送。");
            if (selectedProfile?.paperRegistry) validateCprPaperImages(actual);
          },
        );
        if (!requestIsActive()) return;
        if (!annotationBatch) throw new Error("批注选择已变化，请重新选择。");
        images.push(...annotationImages(annotationBatch.pages));
        if (images.length > PAPERS_ANNOTATION_IMAGES && selectedProfile?.paperRegistry === true) {
          throw new Error(
            "Papers 批注批次最多 9 张图片（为首次 PDF 留一个附件位）；请缩小选择。没有发送模型。",
          );
        }
        if (images.length > MAX_SELECTED_IMAGES) {
          throw new Error("图片数量超限，请减少截图或批注页后重试。");
        }
        consumeAttachments();
        if (!annotationAgent)
          questionForSend += "\n\n" + annotationReplyPrompt(annotationBatch);
      }
      let webchatSendOutcome: "success" | "failed" | "cancelled" | null = null;
      const sendTask = deps.sendQuestion({
        body: deps.body,
        item,
        requestId: request.requestId,
        onProviderDispatch: () => {
          providerDispatchStarted = true;
        },
        contextSource,
        question: questionForSend,
        annotationReplyBatchId: annotationBatch?.id,
        annotationReply:
          annotationAgent && annotationBatch
            ? buildAnnotationReplyContext(annotationBatch)
            : undefined,
        onAnnotationReplyComplete: annotationBatch
          ? async (raw, complete) => {
              // Chat may transfer the same request to a durable conversation
              // key while loading history. Check ownership after persistence.
              if (
                !requestIsActive() &&
                !requestIsActive(deps.getConversationKey(item))
              )
                throw new Error("请求已取消或被替换，未回写批注。");
              if (!complete)
                throw new Error(
                  "批注回答未完整结束；不回写、不自动重发。请查看批次状态。",
                );
              await completeAnnotationReplyBatch(annotationBatch!.id, raw);
            }
          : undefined,
        images,
        model: selectedProfile?.model,
        apiBase: selectedProfile?.apiBase,
        apiKey: selectedProfile?.apiKey,
        authMode: selectedProfile?.authMode,
        providerProtocol: selectedProfile?.providerProtocol,
        modelEntryId: selectedProfile?.entryId,
        modelProviderLabel: selectedProfile?.providerLabel,
        reasoning: selectedReasoning,
        advanced: advancedParams,
        displayQuestion: annotationBatch
          ? `${displayQuestion}\n${ANNOTATION_BATCH_MARKER}${annotationBatch.id}]`
          : displayQuestion,
        selectedTextContexts: selectedContexts.length
          ? selectedContexts
          : undefined,
        resolvedSelectedTextAnchors: resolvedSelectedTextAnchors.length
          ? resolvedSelectedTextAnchors
          : undefined,
        selectedTexts: selectedTexts.length ? selectedTexts : undefined,
        selectedTextSources: selectedTexts.length
          ? selectedTextSources
          : undefined,
        selectedTextPaperContexts: selectedTexts.length
          ? selectedTextPaperContexts
          : undefined,
        selectedTextNoteContexts: selectedTexts.length
          ? selectedTextNoteContexts
          : undefined,
        conversationKey: textContextConversationKey,
        paperContexts: selectedPaperContexts,
        pdfPaperContexts: hasAnnotationReplies ? [] : pdfModePaperContexts,
        fullTextPaperContexts: hasAnnotationReplies ? [] : fullTextPaperContexts,
        selectedCollectionContexts,
        selectedTagContexts,
        attachedConversations: attachedConversations.length
          ? attachedConversations
          : undefined,
        attachments: selectedFiles.length ? selectedFiles : undefined,
        modelAttachments: selectedFiles.length ? modelFiles : undefined,
        localDocuments: localDocuments.length ? localDocuments : undefined,
        runtimeMode,
        forcedSkillIds: forcedSkillIds.length ? forcedSkillIds : undefined,
        pdfUploadSystemMessages: pdfUploadSystemMessages.length
          ? pdfUploadSystemMessages
          : undefined,
        webchatSendPdf,
        webchatPdfPaperContexts: activeWebChatPdfPaperContexts,
        webchatForceNewChat,
        onWebChatSendOutcome: (outcome) => {
          webchatSendOutcome = outcome;
        },
      });
      if (hasPaperComposeState && !isWebChat) {
        deps.consumePaperModeState(item.id);
        deps.retainPaperState(item.id);
        deps.updatePaperPreviewPreservingScroll();
      }
      const win = deps.body.ownerDocument?.defaultView;
      if (win) {
        win.setTimeout(() => {
          deps.refreshGlobalHistoryHeader();
        }, 120);
      }
      try {
        await sendTask;
        if (!providerDispatchStarted && !requestIsActive()) {
          restoreSubmittedInput();
        }
      } catch (err) {
        if (!providerDispatchStarted) restoreSubmittedInput();
        restoreWebChatPdfModeAfterUnverifiedSend();
        if (isWebChat && webchatForceNewChat) {
          deps.markWebChatForceNewChatIntent?.();
        }
        throw err;
      }
      if (isWebChat) {
        const webchatSendSucceeded = webchatSendOutcome === "success";
        if (webchatSendSucceeded && hasPaperComposeState) {
          deps.consumePaperModeState(item.id, { webchatGreyOut: true });
          deps.retainPaperState(item.id);
          deps.updatePaperPreviewPreservingScroll();
        }
        if (!webchatSendSucceeded) {
          restoreWebChatPdfModeAfterUnverifiedSend();
        }
        if (!webchatSendSucceeded && webchatForceNewChat) {
          deps.markWebChatForceNewChatIntent?.();
        }
      }
      deps.refreshGlobalHistoryHeader();
    } finally {
      if (annotationBatch) {
        try {
          await settleAnnotationReplyBatch(
            annotationBatch.id,
            providerDispatchStarted,
          );
          await deps.annotationReplies?.settled();
        } catch (error) {
          deps.setStatusMessage?.(
            `批注状态保存失败：${String(error)}；不要重发本批。`,
            "error",
          );
        }
      }
      if (request.signal.aborted && !providerDispatchStarted) {
        restoreSubmittedInput();
      }
      const currentConversationKey = deps.getConversationKey(item);
      let finished = deps.finishRequest(
        deps.body,
        item,
        currentConversationKey,
        request.requestId,
      );
      if (!finished && currentConversationKey !== request.conversationKey) {
        finished = deps.finishRequest(
          deps.body,
          item,
          request.conversationKey,
          request.requestId,
        );
      }
      if (finished && !providerDispatchStarted) {
        restoreSubmittedInput();
      }
      deps.autoUnlockGlobalChat();
      deps.onSendSettled?.();
    }
  };

  return { doSend };
}
