import { describe, expect, it } from "vite-plus/test";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  isApiProvider,
  isRoutingModelInstanceId,
  lastUserText,
  newRoutingModelInstanceId,
  nextAutoMember,
  rankAutoMembers,
  routeTurn,
  routingModelMembers,
  routingModelOf,
  type RoutingTurn,
  shownModelSelection,
  withRoutingModelMembers,
} from "./autoMode.ts";
import { classifyTask } from "./taskClassifier.ts";

const groq = { instanceId: "groq", model: "t5custom/openai/gpt-oss-120b" };
const router = { instanceId: "openrouter", model: "t3custom/openai/gpt-oss-120b:free" };
const coder = { instanceId: "nvidia", model: "t5custom/qwen/qwen3-coder-480b" };
const small = { instanceId: "groq", model: "t5custom/llama-3.1-8b-instant" };

describe("rankAutoMembers", () => {
  it("puts coding models first for code and small ones first for quick questions", () => {
    const members = [small, groq, coder];
    expect(rankAutoMembers(members, classifyTask("implement a function"))[0]).toBe(coder);
    expect(rankAutoMembers(members, classifyTask("Wie spät ist es?"))[0]).toBe(small);
  });

  it("keeps the user's order between equal fits", () => {
    expect(rankAutoMembers([router, groq], "other")).toEqual([router, groq]);
  });
});

describe("nextAutoMember", () => {
  it("changes both provider and model after a failure when it can", () => {
    expect(nextAutoMember([groq, router, small, coder], [groq])).toBe(coder);
  });

  it("falls back to another provider, then to the same one, then to nothing", () => {
    expect(nextAutoMember([groq, router, small], [groq])).toBe(router);
    expect(nextAutoMember([groq, router, small], [groq, router])).toBe(small);
    expect(nextAutoMember([groq], [groq])).toBeUndefined();
  });

  it("tries members that failed lately last", () => {
    const cooling = (member: { instanceId: string }) => member.instanceId === "groq";
    expect(nextAutoMember([groq, coder], [], cooling)).toBe(coder);
    expect(nextAutoMember([groq], [], cooling)).toBe(groq);
  });
});

describe("lastUserText", () => {
  it("reads the newest user message, past tool results", () => {
    expect(
      lastUserText([
        { role: "user", content: "old" },
        { role: "user", content: [{ type: "text", text: "fix the bug" }] },
        { role: "assistant", content: "ok" },
        { role: "tool", content: "output" },
      ]),
    ).toBe("fix the bug");
  });
});

describe("routing models", () => {
  it("get ids of their own, the first one Auto's", () => {
    expect(newRoutingModelInstanceId("Fast", new Set())).toBe("t5_auto");
    const second = newRoutingModelInstanceId("Fast & free!", new Set(["t5_auto"]));
    expect(second).toBe("t5_auto_fast_free");
    expect(newRoutingModelInstanceId("Fast free", new Set(["t5_auto", second]))).toBe(
      "t5_auto_fast_free_2",
    );
    expect(newRoutingModelInstanceId("快", new Set(["t5_auto"]))).toBe("t5_auto_model");
    expect(isRoutingModelInstanceId(second)).toBe(true);
    expect(isRoutingModelInstanceId("t5_automatic")).toBe(false);
  });

  it("keep their members apart", () => {
    let settings = withRoutingModelMembers({ members: [groq], models: [] }, "t5_auto_a", [coder]);
    settings = withRoutingModelMembers(settings, "t5_auto_b", [small]);
    settings = withRoutingModelMembers(settings, "t5_auto_a", null);
    expect(routingModelMembers(settings, "t5_auto")).toEqual([groq]);
    expect(routingModelMembers(settings, "t5_auto_a")).toEqual([]);
    expect(routingModelMembers(settings, "t5_auto_b")).toEqual([small]);
  });
});

describe("routeTurn", () => {
  const routingId = ProviderInstanceId.make("t5_auto");
  const relay: ModelSelection = { instanceId: routingId, model: "auto" };
  const claude: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-6",
    routedBy: routingId,
  };
  const openCode: ModelSelection = {
    instanceId: ProviderInstanceId.make("opencode"),
    model: "some/model-mini",
    routedBy: routingId,
  };
  const agents = new Set<string>([claude.instanceId, openCode.instanceId]);
  const route = (turn: Partial<RoutingTurn>) =>
    routeTurn({
      routingId,
      members: [small, openCode, claude],
      isAgent: (member) => agents.has(member.instanceId),
      task: "coding",
      ...turn,
    });

  it("runs an agent itself and reaches every API through the relay", () => {
    expect(route({})).toEqual(claude);
    expect(route({ members: [claude, small], task: "quick" })).toEqual(relay);
  });

  it("stays on the current model unless another fits the task better", () => {
    expect(route({ current: openCode, task: "quick" })).toEqual(openCode);
    expect(route({ current: claude, task: "quick" })).toEqual(claude);
    expect(route({ current: openCode })).toEqual(claude);
  });

  it("moves on to what was not tried yet, until nothing is left", () => {
    expect(route({ tried: [claude] })).toEqual(openCode);
    expect(route({ tried: [claude, openCode] })).toEqual(relay);
    expect(route({ tried: [claude, openCode, relay] })).toBeNull();
  });

  it("avoids a provider that failed lately, even the thread's own", () => {
    const coolingDown = (selection: ModelSelection) => selection.instanceId === claude.instanceId;
    expect(route({ coolingDown })).toEqual(openCode);
    expect(route({ current: claude, coolingDown })).toEqual(openCode);
    expect(route({ members: [claude], coolingDown })).toEqual(claude);
  });

  it("shows the routing model in place of its pick", () => {
    expect(shownModelSelection(claude)).toEqual(relay);
    expect(routingModelOf(claude)).toBe(routingId);
    const own: ModelSelection = { instanceId: claude.instanceId, model: claude.model };
    expect(shownModelSelection(own)).toBe(own);
    expect(routingModelOf(own)).toBeUndefined();
  });

  it("tells an API from an agent by its address", () => {
    const instances = {
      groq: { config: { customProviderBaseUrl: "https://api.example/v1" } },
      opencode: { config: { customProviderBaseUrl: " " } },
      claudeAgent: {},
    };
    expect(isApiProvider(instances, "groq")).toBe(true);
    for (const agent of ["opencode", "claudeAgent", "missing"]) {
      expect(isApiProvider(instances, agent)).toBe(false);
    }
  });
});
