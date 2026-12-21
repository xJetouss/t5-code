import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type LocalModelsSnapshot,
  type ServerConfig,
} from "@t3tools/contracts";

import {
  buildPlainChatModelOptions,
  decodePlainChats,
  resolvePlainChatModel,
  upsertPlainChat,
  type PlainChat,
} from "./plainChats";

const environmentId = EnvironmentId.make("env-1");
const plan = { vramGb: 4, ramGb: 0, ssdGb: 0, slowest: "vram", tokensPerSecond: 40 } as const;

function provider(id: string, enabled: boolean): ServerConfig["providers"][number] {
  return {
    instanceId: ProviderInstanceId.make(id),
    displayName: id,
    enabled,
    models: [{ slug: `t3custom/${id}-model`, name: `${id} model`, isCustom: true }],
  } as unknown as ServerConfig["providers"][number];
}

function settings(...ids: ReadonlyArray<string>): ServerConfig["settings"] {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          driver: ProviderDriverKind.make("opencode"),
          enabled: true,
          config: { customProviderBaseUrl: `https://${id}.example/v1/` },
        },
      ]),
    ),
  } as unknown as ServerConfig["settings"];
}

describe("plain chat models", () => {
  it("offers running local runtimes, then enabled API providers, and hides disabled ones", () => {
    const local = {
      runtimes: [
        { id: "ollama", name: "Ollama", running: true, baseUrl: "http://127.0.0.1:11434/v1" },
        { id: "jan", name: "Jan", running: false, baseUrl: "http://127.0.0.1:1337/v1" },
      ],
      models: [
        { id: "qwen3:8b", name: "Qwen3 8B", runtime: "ollama", plan },
        { id: "llama", name: "Llama", runtime: "jan", plan },
      ],
    } as unknown as LocalModelsSnapshot;
    const options = buildPlainChatModelOptions({
      environmentId,
      local,
      providers: [provider("groq", true), provider("off", false)],
      settings: settings("groq", "off"),
    });
    expect(options.map((option) => [option.group, option.label, option.local])).toEqual([
      ["Ollama", "Qwen3 8B", true],
      ["groq", "groq model", false],
    ]);
    expect(options[1]?.target).toEqual({
      baseUrl: "https://groq.example/v1",
      model: "groq-model",
      providerInstanceId: "groq",
    });
  });

  it("keeps the chat's model and falls back to the environment's first", () => {
    const options = buildPlainChatModelOptions({
      environmentId,
      local: null,
      providers: [provider("groq", true)],
      settings: settings("groq"),
    });
    expect(resolvePlainChatModel(options, "gone", environmentId)?.label).toBe("groq model");
    expect(resolvePlainChatModel(options, null, EnvironmentId.make("other"))).toBeNull();
  });
});

describe("plain chat list", () => {
  const chat = (id: string): PlainChat => ({
    id,
    title: id,
    environmentId,
    targetKey: null,
    messages: [{ role: "user", content: "hi" }],
    updatedAt: 1,
  });

  it("moves an updated chat to the top and restores only valid saved chats", () => {
    expect(upsertPlainChat([chat("a"), chat("b")], chat("b")).map((entry) => entry.id)).toEqual([
      "b",
      "a",
    ]);
    expect(decodePlainChats({ chats: [chat("a"), { id: 1 }, null] })).toEqual([chat("a")]);
    expect(decodePlainChats("broken")).toEqual([]);
  });
});
