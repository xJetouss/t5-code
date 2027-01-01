import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerEffortModeMenu, describeComposerEffort } from "./ComposerModelEffort";
import { markOpenToEffort, markOpenToPermissions } from "./composerEventScope";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";
import type { TraitsSelectionInput } from "./TraitsPicker";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

const modeOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

function EffortModeMenu(props: { planModeSupported?: boolean; withTraits?: boolean }) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("approval-required");
  const [interactionMode, setInteractionMode] = useState<ProviderInteractionMode>("default");
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <ComposerEffortModeMenu
        traits={props.withTraits === false ? null : traits}
        effortDisplay="label"
        size="sm"
        runtimeMode={runtimeMode}
        runtimeModeOptions={modeOptions}
        defaultRuntimeMode="approval-required"
        onRuntimeModeChange={setRuntimeMode}
        interactionMode={interactionMode}
        planModeSupported={props.planModeSupported ?? true}
        onInteractionModeChange={setInteractionMode}
      />
      <p role="status">{`${runtimeMode} ${interactionMode}`}</p>
      <p data-testid="suffix">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars in the trigger suffix", async () => {
  await using screen = await render(<EffortModeMenu />, { router: false }); // no routes involved
  const suffix = screen.getByTestId("suffix");
  expect(suffix.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
});

it("lists the model's levels and options, and keeps the agent's mode out of the levels", async () => {
  await using screen = await render(<EffortModeMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: /Mode: Supervised/ });
  await expect.poll(() => trigger.element().textContent).toContain("Medium");
  await userEvent.click(trigger);

  // The levels are one slider with a stop per level, not a list of rows.
  const levels = page.getByRole("group", { name: "Thinking" });
  await expect.element(levels.getByRole("menuitemradio")).toHaveLength(0);
  const slider = levels.getByRole("slider", { name: "Thinking" });
  await expect.element(slider).toHaveAttribute("aria-valuemax", "2");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  (slider.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await expect.poll(() => trigger.element().textContent).toContain("High");
  await userEvent.keyboard("{Home}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Low");

  // Other selects open beside the menu; a pick there applies it.
  await userEvent.click(page.getByRole("menuitem", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Code" }));
  await userEvent.click(trigger);
  await expect
    .element(page.getByRole("menuitem", { name: "Session Mode: Code" }))
    .toBeInTheDocument();

  await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Auto-approve tools" }));
  await expect
    .element(page.getByRole("menuitemcheckbox", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");
});

it("switches between Plan and the permission modes", async () => {
  await using screen = await render(<EffortModeMenu />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  await userEvent.click(screen.getByRole("button", { name: /Mode: Supervised/ }));
  await userEvent.click(page.getByRole("menuitemradio", { name: /^Plan/ }));
  await expect.element(status).toHaveTextContent("approval-required plan");
  const trigger = screen.getByRole("button", { name: /Mode: Plan/ });
  await expect.poll(() => trigger.element().textContent).toContain("Plan");

  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("menuitemradio", { name: /^Full access/ }));
  await expect.element(status).toHaveTextContent("full-access default");
});

it("leaves Plan out for providers without a plan turn and shows only the mode without traits", async () => {
  await using screen = await render(
    <EffortModeMenu planModeSupported={false} withTraits={false} />,
    { router: false }, // no routes involved
  );
  const trigger = screen.getByRole("button", { name: "Mode: Supervised" });
  await expect.poll(() => trigger.element().textContent).toContain("Supervised");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("menuitemradio", { name: /^Supervised/ })).toBeVisible();
  await expect.element(page.getByRole("menuitemradio", { name: /^Plan/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("group", { name: "Thinking" })).not.toBeInTheDocument();
});

it("opens on the effort slider for composer.effort and the checked mode for composer.mode", async () => {
  await using screen = await render(<EffortModeMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: /Mode: Supervised/ });
  markOpenToEffort(trigger.element() as HTMLElement);
  await userEvent.click(trigger);
  await expect.element(page.getByRole("slider", { name: "Thinking" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");

  markOpenToPermissions(trigger.element() as HTMLElement);
  await userEvent.click(trigger);
  await expect.element(page.getByRole("menuitemradio", { name: /^Supervised/ })).toHaveFocus();
});
