import { prepareChatRequest } from "../src/utils/llmClient";
import { assert } from "chai";
import {
  getRuntimeModelEntries,
  setModelProviderGroups,
  type StandardModelProviderGroup,
} from "../src/utils/modelProviders";
import { resolveProviderTransportEndpoint } from "../src/utils/providerTransport";
function localGroup(): StandardModelProviderGroup {
  return {
    id: "issue433-provider",
    authMode: "api_key",
    apiBase: "http://localhost:11434/v1",
    apiKey: "",
    presetIdOverride: "local_openai",
    providerProtocol: "openai_chat_compat",
    models: [
      {
        id: "issue433-model",
        model: "local-model",
        temperature: 0.3,
        outputTokenLimit: { mode: "auto" },
      },
    ],
  };
}

describe("explicit provider selection persistence", function () {
  let originalZotero: typeof Zotero;

  beforeEach(function () {
    originalZotero = globalThis.Zotero;
    const prefs = new Map<string, unknown>();
    globalThis.Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
      },
    } as unknown as typeof Zotero;
  });

  afterEach(function () {
    globalThis.Zotero = originalZotero;
  });

  it("recognizes keyless Magpie after saving a generic local server and keeps Chat as an explicit override", function () {
    const apiBase = "http://127.0.0.1:3425/v1";
    for (const presetIdOverride of [
      undefined,
      "local_openai",
      "magpie",
    ] as const) {
      const group = { ...localGroup(), apiBase, presetIdOverride };
      setModelProviderGroups([group]);
      const [runtime] = getRuntimeModelEntries();
      assert.equal(runtime.providerLabel, "Magpie");
      assert.equal(runtime.providerProtocol, "responses_api");
      assert.equal(
        resolveProviderTransportEndpoint({
          apiBase,
          protocol: runtime.providerProtocol,
        }),
        apiBase + "/responses",
      );
      group.models[0].providerProtocol = "openai_chat_compat";
      setModelProviderGroups([group]);
      assert.equal(
        getRuntimeModelEntries()[0].providerProtocol,
        "openai_chat_compat",
      );
    }
  });

  it("does not attach the first provider's key to keyless Magpie requests", function () {
    setModelProviderGroups([
      { ...localGroup(), apiKey: "test-first-provider" },
    ]);
    const apiBase = "http://127.0.0.1:3425/v1";
    const request = { apiBase, prompt: "ping", model: "gpt-6.3-astra" };
    for (const apiKey of [undefined, ""]) {
      const prepared = prepareChatRequest({ ...request, apiKey });
      assert.equal(prepared.apiBase, apiBase);
      assert.equal(prepared.apiKey, "");
      assert.equal(prepared.providerProtocol, "responses_api");
    }
  });
});
