import { isMagpieBase } from "../utils/providerPresets";
import type {
  ModelCapabilityIdentity,
  ModelReasoningCapability,
} from "./types";

const levels = ["low", "medium", "high", "xhigh", "max"];

function effortOptions(values: string[]): ModelReasoningCapability {
  return {
    kind: "select",
    options: values.map((id) => ({ id, label: id, effort: id })),
  };
}

// The local /models catalog can describe choices either as strings or as
// {effort} records. Never apply provider-supplied request patches here.
export function magpieCatalogEffort(
  apiBase: string | undefined,
  row: Record<string, unknown>,
): ModelReasoningCapability | undefined {
  if (!isMagpieBase(apiBase)) return;
  for (const entries of [
    row.reasoning_levels,
    row.supported_reasoning_levels,
  ]) {
    if (!Array.isArray(entries)) continue;
    const advertised = new Set(
      entries.map((v) => (typeof v === "string" ? v : v?.effort)),
    );
    const supported = ["none", "minimal", ...levels].filter((id) =>
      advertised.has(id),
    );
    if (supported.length) return effortOptions(supported);
  }
  return;
}

// Saved routes may use the short model name while discovery lists the
// provider-qualified alias. Keep existing choices usable before discovery.
export function magpieSavedEffort(
  identity: ModelCapabilityIdentity,
): ModelReasoningCapability | undefined {
  if (
    !isMagpieBase(identity.apiBase) ||
    (identity.protocol && identity.protocol !== "responses_api")
  )
    return;
  if (!/(?:^|\/)gpt-6(?:\.\d+)?-(?:sol|astra)$/i.test(identity.model.trim()))
    return;
  return effortOptions(levels);
}
