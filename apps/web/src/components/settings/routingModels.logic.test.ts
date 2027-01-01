import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  addAutoMembers,
  type AutoModelGroup,
  filterAutoModelGroups,
  removeAutoMembers,
} from "./routingModels.logic";

const group = (id: string, name: string, models: ReadonlyArray<string>): AutoModelGroup => ({
  instanceId: ProviderInstanceId.make(id),
  name,
  models: models.map((model) => ({ member: { instanceId: id, model }, name: model })),
});
const groups = [
  group("groq", "Groq", ["llama-4", "t5custom/kimi-k3"]),
  group("cohere", "Cohere", ["command-a"]),
];

describe("A routing model's model selection", () => {
  it("finds models by name and whole providers by theirs", () => {
    expect(filterAutoModelGroups(groups, "kimi").map((g) => g.models.length)).toEqual([1]);
    expect(filterAutoModelGroups(groups, "groq")[0]?.models).toHaveLength(2);
    expect(filterAutoModelGroups(groups, "groq command")).toEqual([]);
    expect(filterAutoModelGroups(groups, " ")).toHaveLength(2);
  });

  it("adds many at once without doubles and keeps the order", () => {
    const start = [{ instanceId: "groq", model: "t3custom/kimi-k3" }];
    const all = groups.flatMap((g) => g.models.map((model) => model.member));
    const added = addAutoMembers(start, all);
    expect(added.map((member) => member.model)).toEqual([
      "t3custom/kimi-k3",
      "llama-4",
      "command-a",
    ]);
    expect(removeAutoMembers(added, all)).toEqual([]);
  });
});
