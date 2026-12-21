import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  customApiFreeModelsOnly,
  customApiHarness,
  switchCustomApiHarness,
  withCustomApiConfig,
} from "./customApiHarness";

const instance = {
  driver: ProviderDriverKind.make("opencode"),
  config: {
    customProviderBaseUrl: "https://api.example.com/v1",
    customProviderApiKey: "redacted",
    freeModelsOnly: true,
    customModels: ["t3custom/a"],
  },
};
const id = ProviderInstanceId.make("example_api");

describe("customApiHarness", () => {
  it("reads the harness and moves between them", () => {
    expect(customApiHarness(id, instance)).toBe("opencode");
    const pi = switchCustomApiHarness(instance, "omp");
    expect(customApiHarness(id, pi)).toBe("omp");
    expect((pi.config as { customModels: string[] }).customModels).toEqual(["t5custom/a"]);
    expect(customApiFreeModelsOnly(pi)).toBe(true);
  });

  it("merges config patches", () => {
    expect(customApiFreeModelsOnly(withCustomApiConfig(instance, { freeModelsOnly: false }))).toBe(
      false,
    );
  });
});
