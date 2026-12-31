import { assert } from "chai";
import {
  detectReasoningProvider,
  getReasoningOptions,
} from "../src/modules/contextPanel/chat";
import { buildReasoningPayload } from "../src/utils/llmClient";
import {
  magpieCatalogEffort,
  magpieSavedEffort,
} from "../src/modelCapabilities/magpie";
const apiBase = "http://127.0.0.1:3425/v1";
describe("Magpie Responses reasoning", () => {
  for (const model of ["gpt-6.3-astra", "ywl/gpt-6-sol"]) {
    it("offers and encodes every supported effort for " + model, () => {
      const provider = detectReasoningProvider(model, apiBase);
      const levels = getReasoningOptions(
        provider,
        model,
        apiBase,
        "responses_api",
      ).map((o) => o.level);
      assert.deepEqual(levels, [
        "auto",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      for (const level of levels) {
        const { extra } = buildReasoningPayload(
          { provider, level } as any,
          true,
          model,
          apiBase,
          "responses_api",
        );
        assert.deepEqual(
          extra,
          level === "auto" ? {} : { reasoning: { effort: level } },
        );
      }
    });
  }
  it("uses advertised levels and never accepts model-supplied body fields", () => {
    for (const row of [
      { reasoning_levels: ["high", "low", "other", "high"] },
      {
        supported_reasoning_levels: [
          { effort: "high", body: { tools: [] } },
          { effort: "low" },
        ],
      },
    ]) {
      assert.deepEqual(magpieCatalogEffort(apiBase, row)?.options, [
        { id: "low", label: "low", effort: "low" },
        { id: "high", label: "high", effort: "high" },
      ]);
      assert.isUndefined(magpieCatalogEffort("https://example.org/v1", row));
    }
  });
  it("keeps the fallback scoped to known Magpie Responses aliases", () => {
    const entry = {
      apiBase,
      model: "gpt-6.3-astra",
      protocol: "responses_api",
    };
    for (const patch of [
      { model: "unknown" },
      { protocol: "openai_chat_compat" },
      { apiBase: "https://example.org:3425/v1" },
    ])
      assert.isUndefined(magpieSavedEffort({ ...entry, ...patch }));
  });
});
