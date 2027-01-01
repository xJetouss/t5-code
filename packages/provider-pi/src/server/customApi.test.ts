import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Schema from "effect/Schema";

import { PiSettings } from "../settings.ts";

const decodePiSettings = Schema.decodeSync(PiSettings);

import { piModelCapabilities } from "./modelCapabilities.ts";
import {
  normalizeCustomApiBaseUrl,
  CUSTOM_API_KEY_ENV,
  CUSTOM_API_PROVIDER,
  customApiModelEntry,
  customApiModelId,
  customApiModelsFile,
  ensureCustomApiModel,
  isLoopbackBaseUrl,
  isOhMyPiBinary,
  parseModelDetails,
  parseModelIds,
  syncCustomApiModels,
  withCustomApiEnvironment,
} from "./customApi.ts";

describe("Pi custom API", () => {
  it("points Cloudflare's native /ai/run path at its OpenAI-compatible /ai/v1", () => {
    assert.strictEqual(
      normalizeCustomApiBaseUrl("https://api.cloudflare.com/client/v4/accounts/abc123/ai/run/"),
      "https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1",
    );
    assert.strictEqual(
      normalizeCustomApiBaseUrl("https://generativelanguage.googleapis.com/v1beta/"),
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    assert.strictEqual(
      normalizeCustomApiBaseUrl(" https://api.groq.com/openai/v1 "),
      "https://api.groq.com/openai/v1",
    );
  });
  it.effect("offers only the Cloudflare Workers AI models the account can call", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const base = "https://api.cloudflare.com/client/v4/accounts/acc123/ai";
      const config = decodePiSettings({
        customProviderBaseUrl: `${base}/v1`,
        customProviderApiKey: "cf-key",
      });
      const statuses: Record<string, number> = {
        "@cf/openai/gpt-oss-120b": 200,
        "@cf/zai-org/glm-5.3": 403,
        "@cf/cloudflare/clef": 400,
        "@cf/openai/gpt-oss-20b": 429,
      };
      const listings: Array<string> = [];
      const tested: Array<string> = [];
      const client = HttpClient.make((request) => {
        assert.equal(request.headers.authorization, "Bearer cf-key");
        const answer = (body: unknown, status: number) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
          );
        if (request.method === "GET") {
          listings.push(request.url);
          const result = Object.keys(statuses).map((name) => ({
            name,
            properties: [{ property_id: "context_window", value: 128000 }],
          }));
          return answer({ success: true, result }, 200);
        }
        assert.equal(request.url, `${base}/v1/chat/completions`);
        assert.equal(request.body._tag, "Uint8Array");
        const body = JSON.parse(
          new TextDecoder().decode((request.body as { readonly body: Uint8Array }).body),
        );
        assert.lengthOf(body.tools, 1);
        tested.push(body.model);
        return answer({}, statuses[body.model]!);
      });
      const sync = Effect.gen(function* () {
        const failure = yield* syncCustomApiModels({ agentDir, config }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        assert.isUndefined(failure);
        const written = JSON.parse(
          yield* fileSystem.readFileString(path.join(agentDir, "models.json")),
        );
        return written.providers[CUSTOM_API_PROVIDER].models.map(
          (model: { readonly id: string }) => model.id,
        );
      });

      // Refused models go; one that is only rate limited stays.
      const usable = ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"];
      assert.deepEqual(yield* sync, usable);
      assert.equal(listings[0], `${base}/models/search?task=Text%20Generation&per_page=500`);
      assert.sameMembers(tested, Object.keys(statuses));

      // The same day only the model without a clear answer is tried again.
      tested.length = 0;
      assert.deepEqual(yield* sync, usable);
      assert.deepEqual(tested, ["@cf/openai/gpt-oss-20b"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("writes the key reference each CLI resolves from the environment", () => {
    const pi = customApiModelsFile({
      ohMyPi: false,
      baseUrl: "https://api.example.com/v1/",
      hasKey: true,
      modelIds: ["a"],
    });
    const omp = customApiModelsFile({
      ohMyPi: true,
      baseUrl: "https://api.example.com/v1",
      hasKey: true,
      modelIds: ["a"],
    });
    assert.equal(pi.fileName, "models.json");
    assert.equal(omp.fileName, "models.yml");
    const piProvider = JSON.parse(pi.content).providers[CUSTOM_API_PROVIDER];
    assert.deepEqual(piProvider, {
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
      apiKey: `$${CUSTOM_API_KEY_ENV}`,
      compat: { supportsStore: false },
      models: [{ id: "a" }],
    });
    assert.equal(JSON.parse(omp.content).providers[CUSTOM_API_PROVIDER].apiKey, CUSTOM_API_KEY_ENV);
  });

  it("recognizes Oh My Pi binaries", () => {
    assert.isTrue(isOhMyPiBinary("omp"));
    assert.isTrue(isOhMyPiBinary("C:\\Users\\me\\AppData\\Local\\omp\\omp.exe"));
    assert.isFalse(isOhMyPiBinary("pi"));
    assert.isFalse(isOhMyPiBinary("/usr/bin/romp"));
  });

  it("marks reasoning models and their context window from the listing", () => {
    const details = parseModelDetails(
      {
        data: [
          { id: "models/gemini-2.5-flash", context_length: 1048576 },
          { id: "llama-3.1-8b", supported_parameters: ["tools"] },
          { id: "glm", supported_parameters: ["reasoning"], max_model_len: 32768 },
        ],
      },
      (id) => id.replace(/^models\//, ""),
    );
    assert.deepEqual(details.get("gemini-2.5-flash")?.contextWindow, 1048576);
    assert.deepEqual(details.get("llama-3.1-8b"), { reasoning: false });
    assert.deepEqual(customApiModelEntry("glm", details.get("glm")), {
      id: "glm",
      reasoning: true,
      contextWindow: 32768,
    });
    assert.deepEqual(customApiModelEntry("deepseek-r1"), { id: "deepseek-r1", reasoning: true });
  });

  it("offers image input only where the listing names it", () => {
    const details = parseModelDetails({
      data: [
        { id: "sees", architecture: { input_modalities: ["text", "image"] } },
        { id: "blind", architecture: { input_modalities: ["text"] } },
      ],
    });
    assert.deepEqual(customApiModelEntry("sees", details.get("sees")).input, ["text", "image"]);
    assert.isUndefined(customApiModelEntry("blind", details.get("blind")).input);
  });

  it("gives Pi a local model's own thinking levels, a plain switch as off and on", () => {
    const details = parseModelDetails({
      data: [
        {
          id: "levels",
          reasoning_levels: ["off", "low", "high", "xhigh"],
          reasoning_default: "high",
        },
        { id: "switch", reasoning_levels: ["off", "on"], reasoning_default: "off" },
        { id: "none", reasoning_levels: [] },
      ],
    });
    assert.deepEqual(customApiModelEntry("levels", details.get("levels")).thinkingLevelMap, {
      off: "off",
      minimal: null,
      low: "low",
      medium: null,
      high: "default:high",
      xhigh: "xhigh",
      max: null,
    });
    const onOff = customApiModelEntry("switch", details.get("switch"));
    assert.deepEqual(
      Object.entries(onOff.thinkingLevelMap ?? {}).filter(([, value]) => value !== null),
      [
        ["off", "default:off"],
        ["high", "on"],
      ],
    );
    assert.deepEqual(
      piModelCapabilities({ provider: "t5custom", ...onOff }, "medium")
        .optionDescriptors?.flatMap((option) => (option.type === "select" ? option.options : []))
        .map((choice) => [choice.label, choice.isDefault]),
      [
        ["Off", true],
        ["On", undefined],
      ],
    );
    assert.deepEqual(customApiModelEntry("none", details.get("none")), { id: "none" });
  });

  it("reads OpenAI-style and bare model listings", () => {
    assert.deepEqual(parseModelIds({ data: [{ id: "x" }, { id: "x" }, { name: "no id" }] }), ["x"]);
    assert.deepEqual(parseModelIds({ models: [{ id: "y" }] }), ["y"]);
    assert.deepEqual(parseModelIds("nope"), []);
  });

  it("offers only free models when the listing marks some free", () => {
    const listing = {
      data: [{ id: "a:free" }, { id: "b", pricing: { prompt: "0.1" } }, { id: "c" }],
    };
    assert.deepEqual(parseModelIds(listing, true), ["a:free"]);
    assert.deepEqual(parseModelIds(listing, false), ["a:free", "b", "c"]);
    assert.deepEqual(parseModelIds({ data: [{ id: "b" }, { id: "c" }] }, true), ["b", "c"]);
  });

  it("drops models the API refused for want of payment from free lists", () => {
    const listing = { data: [{ id: "free/opus" }, { id: "free/flash" }, { id: "c" }] };
    assert.deepEqual(parseModelIds(listing, true, new Set(["free/opus"])), ["free/flash"]);
    assert.deepEqual(parseModelIds(listing, false, new Set(["free/opus"])), [
      "free/opus",
      "free/flash",
      "c",
    ]);
  });

  it("reads model ids from this provider's picker slugs", () => {
    assert.equal(customApiModelId("t5custom/org/model:free"), "org/model:free");
    assert.equal(customApiModelId("t3custom/x"), "x");
    assert.isUndefined(customApiModelId("openai/gpt-5"));
  });

  it.effect("adds a thread's model to a models file that lacks it, once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const file = customApiModelsFile({
        ohMyPi: true,
        baseUrl: "http://127.0.0.1:1/x",
        hasKey: true,
        modelIds: [],
      });
      const filePath = path.join(agentDir, file.fileName);
      yield* fileSystem.writeFileString(filePath, file.content);
      const ensure = (modelSlug: string) =>
        ensureCustomApiModel({ agentDir, ohMyPi: true, modelSlug });
      assert.isTrue(yield* ensure("t5custom/command-a"));
      assert.isFalse(yield* ensure("t5custom/command-a"));
      assert.isFalse(yield* ensure("anthropic/claude"));
      const written = JSON.parse(yield* fileSystem.readFileString(filePath));
      assert.deepEqual(written.providers[CUSTOM_API_PROVIDER].models, [{ id: "command-a" }]);
      assert.equal(written.providers[CUSTOM_API_PROVIDER].apiKey, CUSTOM_API_KEY_ENV);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the saved models when the listing is refused", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const config = decodePiSettings({
        customProviderBaseUrl: "https://rate-limited.invalid/v1",
        binaryPath: "omp",
        customModels: ["t5custom/command-a"],
      });
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 429 }))),
      );
      yield* syncCustomApiModels({ agentDir, config }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const written = JSON.parse(
        yield* fileSystem.readFileString(path.join(agentDir, "models.yml")),
      );
      assert.deepEqual(written.providers[CUSTOM_API_PROVIDER].models, [{ id: "command-a" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lists with the next key when the first is out of quota, and spares the quota", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const config = decodePiSettings({
        customProviderBaseUrl: "https://metered.invalid/v1",
        customProviderApiKey: "spent\nfresh",
      });
      const used: string[] = [];
      const client = HttpClient.make((request) => {
        const key = request.headers.authorization ?? "";
        used.push(key);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            key === "Bearer fresh"
              ? new Response(JSON.stringify({ data: [{ id: "command-a" }] }), {
                  headers: { "x-endpoint-monthly-call-limit": "1000" },
                })
              : new Response("{}", { status: 429 }),
          ),
        );
      });
      const sync = syncCustomApiModels({ agentDir, config }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.isUndefined(yield* sync);
      yield* sync;
      const written = JSON.parse(
        yield* fileSystem.readFileString(path.join(agentDir, "models.json")),
      );
      assert.deepEqual(written.providers[CUSTOM_API_PROVIDER].models, [{ id: "command-a" }]);
      assert.deepEqual(used, ["Bearer spent", "Bearer fresh", "Bearer spent"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says when the service itself is down", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const config = decodePiSettings({ customProviderBaseUrl: "https://suspended.invalid/v1" });
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 503 }))),
      );
      const failure = yield* syncCustomApiModels({ agentDir, config }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.include(failure ?? "", "HTTP 503");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("replaces the instance's own agent dir and keeps the key out when there is none", () => {
    const environment = withCustomApiEnvironment(
      [
        { name: "PI_CODING_AGENT_DIR", value: "/elsewhere", sensitive: false },
        { name: "OTHER", value: "1", sensitive: false },
      ],
      "/state/pi-custom-api/x",
      "",
    );
    assert.deepEqual(
      environment.map((variable) => [variable.name, variable.value]),
      [
        ["OTHER", "1"],
        ["PI_CODING_AGENT_DIR", "/state/pi-custom-api/x"],
      ],
    );
  });

  it("treats only loopback URLs as local engines", () => {
    assert.isTrue(isLoopbackBaseUrl("http://127.0.0.1:11435/v1"));
    assert.isTrue(isLoopbackBaseUrl("http://localhost:11434/v1"));
    assert.isFalse(isLoopbackBaseUrl("https://api.groq.com/openai/v1"));
  });

  it.effect("replaces an empty local models file once the engine lists models", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const agentDir = yield* fileSystem.makeTempDirectoryScoped();
      const config = decodePiSettings({ customProviderBaseUrl: "http://127.0.0.1:11435/v1" });
      const empty = customApiModelsFile({
        ohMyPi: false,
        baseUrl: config.customProviderBaseUrl,
        hasKey: false,
        modelIds: [],
      });
      yield* fileSystem.writeFileString(path.join(agentDir, empty.fileName), empty.content);
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data: [{ id: "qwen3-8b" }] }), { status: 200 }),
          ),
        ),
      );
      yield* syncCustomApiModels({ agentDir, config }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const written = JSON.parse(
        yield* fileSystem.readFileString(path.join(agentDir, "models.json")),
      );
      assert.deepEqual(written.providers[CUSTOM_API_PROVIDER].models, [
        { id: "qwen3-8b", reasoning: true },
      ]);
      assert.equal(written.providers[CUSTOM_API_PROVIDER].apiKey, "none");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
