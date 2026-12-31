import type { ChatRuntimeMode, PaperContextRef } from "./types";
import {
  isRuntimeConversationSystem,
  type RuntimeConversationSystem,
} from "../../core/conversations/conversationSystems";

export type RuntimeModeResolutionInput = {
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
  lastUsedRuntimeMode?: ChatRuntimeMode | null;
  cachedMode?: ChatRuntimeMode;
  noteKind?: string;
  displayConversationKind?: string;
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

/** The mode each external runtime always runs in. */
const RUNTIME_CONVERSATION_MODE: Record<
  RuntimeConversationSystem,
  ChatRuntimeMode
> = {
  codex: "chat",
  claude_code: "agent",
  // Antigravity runs through the shared agent engine like Claude Code (D4).
  antigravity: "agent",
};

/**
 * The built-in runtime is always Agent while the Agent feature is on and
 * WebChat is off. Nothing chosen earlier (a cached per-conversation mode or a
 * saved last-used mode) changes that. Codex stays chat; Claude Code is agent.
 */
export function resolveRuntimeModeForConversation(
  input: RuntimeModeResolutionInput,
): ChatRuntimeMode {
  const runtimeSystem = input.runtimeConversationSystem;
  if (isRuntimeConversationSystem(runtimeSystem)) {
    return RUNTIME_CONVERSATION_MODE[runtimeSystem];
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
  return "agent";
}
