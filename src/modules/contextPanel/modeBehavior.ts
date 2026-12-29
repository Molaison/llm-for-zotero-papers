import type { ChatRuntimeMode, PaperContextRef } from "./types";

export type RuntimeModeResolutionInput = {
  cachedMode?: ChatRuntimeMode | null;
  isRuntimeConversationSystem?: boolean;
  runtimeConversationSystem?:
    | "upstream"
    | "claude_code"
    | "codex"
    | string
    | null;
  isWebChat?: boolean;
  /** A registered paper session and a direct web session own their own history. */
  profile?: {
    providerProtocol?: string;
    paperRegistry?: boolean;
    directWebPdf?: boolean;
  } | null;
  agentModeEnabled?: boolean;
  displayConversationKind?: "global" | "paper" | null;
  noteKind?: "standalone" | "item" | string | null;
  /** Sticky mode from the last explicit toggle; null when never chosen. */
  lastUsedRuntimeMode?: ChatRuntimeMode | null;
};

export function isSamePaperContextRef(
  left: PaperContextRef | null | undefined,
  right: PaperContextRef | null | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    Math.floor(Number(left.itemId)) === Math.floor(Number(right.itemId)) &&
    Math.floor(Number(left.contextItemId)) ===
      Math.floor(Number(right.contextItemId))
  );
}

export function filterManualPaperContextsAgainstAutoLoaded(
  paperContexts: PaperContextRef[],
  autoLoadedPaperContext: PaperContextRef | null | undefined,
): PaperContextRef[] {
  if (!autoLoadedPaperContext) return paperContexts.slice();
  return paperContexts.filter(
    (paperContext) =>
      !isSamePaperContextRef(paperContext, autoLoadedPaperContext),
  );
}

export function isChatOnlyProfile(
  profile: RuntimeModeResolutionInput["profile"],
): boolean {
  return Boolean(
    profile?.paperRegistry ||
    profile?.directWebPdf ||
    profile?.providerProtocol === "web_sync",
  );
}

export function resolveRuntimeModeForConversation(
  input: RuntimeModeResolutionInput,
): ChatRuntimeMode {
  if (input.runtimeConversationSystem === "codex") return "chat";
  if (
    input.isRuntimeConversationSystem ||
    input.runtimeConversationSystem === "claude_code"
  ) {
    return "agent";
  }
  if (input.isWebChat || isChatOnlyProfile(input.profile)) return "chat";
  if (!input.agentModeEnabled) return "chat";
  if (input.cachedMode === "agent" || input.cachedMode === "chat") {
    return input.cachedMode;
  }
  if (input.noteKind === "standalone" || input.noteKind === "item") {
    return "agent";
  }
  if (input.displayConversationKind === "global") return "agent";
  if (
    input.lastUsedRuntimeMode === "agent" ||
    input.lastUsedRuntimeMode === "chat"
  ) {
    return input.lastUsedRuntimeMode;
  }
  return input.profile?.providerProtocol === "responses_api" ? "agent" : "chat";
}
