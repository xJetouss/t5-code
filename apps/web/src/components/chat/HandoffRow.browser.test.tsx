import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { HandoffRow } from "./V2LifecycleRow";

const provider = (
  instanceId: string,
  driver: string,
  displayName: string,
  model: { slug: string; name: string },
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  displayName,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2027-01-01T00:00:00.000Z",
  models: [{ ...model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

it("shows a routing model by its own name, and what it runs on beside it", async () => {
  await using screen = await render(
    <HandoffRow
      environmentId={EnvironmentId.make("local")}
      endpoints={{
        from: [],
        to: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/deepseek-free",
          routedBy: ProviderInstanceId.make("t5_auto_fast"),
        },
      }}
      providers={[
        provider("t5_auto_fast", "pi", "My Fast", { slug: "t5custom/auto", name: "My Fast" }),
        provider("opencode", "opencode", "OpenCode", {
          slug: "opencode/deepseek-free",
          name: "DeepSeek Free",
        }),
      ]}
    />,
  );
  await expect.element(screen.getByText("My Fast", { exact: true })).toBeInTheDocument();
  await expect.element(screen.getByText("DeepSeek Free · OpenCode")).toBeInTheDocument();
});
