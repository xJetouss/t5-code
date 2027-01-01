import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const openCode = ProviderInstanceId.make("opencode");
const kilo = ProviderInstanceId.make("kilo");
const local = ProviderInstanceId.make("local");

function snapshot(
  instanceId: ProviderInstanceId,
  driver: string,
  displayName: string,
  models: ReadonlyArray<string>,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  } as ServerProvider;
}

const openCodeModels = ["Big Pickle", "DeepSeek", "Flint", "Hy4"];
const kiloModels = [
  "Kilo Gateway",
  "AionLabs: One",
  "AionLabs: Two",
  ...Array.from({ length: 250 }, (_, i) => `Kilo ${i}`),
];

let setLocalModels: (models: ReadonlyArray<string>) => void = () => {};

function Picker(props: { readonly docked?: boolean }) {
  const [model, setModel] = useState("Big Pickle");
  const [localModels, setLocal] = useState<ReadonlyArray<string>>([]);
  useEffect(() => {
    setLocalModels = setLocal;
  }, []);
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={openCode}
      model={model}
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([
        snapshot(openCode, "opencode", "OpenCode", openCodeModels),
        snapshot(kilo, "kilo", "Kilo", kiloModels),
        snapshot(local, "pi", "Local models", localModels),
      ])}
      modelOptionsByInstance={
        new Map([
          [openCode, openCodeModels.map((slug) => ({ slug, name: slug }))],
          [kilo, kiloModels.map((slug) => ({ slug, name: slug }))],
          [local, localModels.map((slug) => ({ slug, name: slug }))],
        ])
      }
      triggerAriaLabel="Choose model"
      {...(props.docked
        ? {
            effortColumn: <div>effort</div>,
            selectedModels: [{ instanceId: openCode, model }],
            onToggleModel: () => {},
          }
        : {})}
      onInstanceModelChange={(_, selected) => setModel(selected)}
    />
  );
}

it("shows one model list after switching to a provider without models", async () => {
  await using _screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Big Pickle/ })).toBeVisible();
  await page.getByRole("button", { name: "Kilo", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /AionLabs: One/ })).toBeVisible();
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  await vi.waitFor(() => {
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);
  });
  await expect
    .element(page.getByRole("button", { name: "Download one or choose the folder yours are in" }))
    .toBeVisible();
});

/** At most one list is mounted, and the rows on screen are exactly `models`, in order. */
async function expectOneListOf(models: ReadonlyArray<string>) {
  await vi.waitFor(() => {
    expect(document.querySelectorAll('[data-slot="combobox-list"]').length).toBeLessThanOrEqual(1);
    const visible = [...document.querySelectorAll<HTMLElement>('[role="option"]')].filter(
      (node) => node.getBoundingClientRect().height > 0,
    );
    expect(
      visible.map((node) => models.find((model) => node.textContent?.includes(model))),
    ).toEqual(models);
  });
}

it("drops the rows of a provider whose models disappear while it is shown", async () => {
  await using _screen = await render(<Picker />);
  await act(() => setLocalModels(["local-a", "local-b"]));
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("button", { name: "Kilo", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /AionLabs: One/ })).toBeVisible();
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /local-a/ })).toBeVisible();
  await act(() => setLocalModels([]));
  await expectOneListOf([]);
});

it("shows one list in the docked multi-select picker", async () => {
  await using _screen = await render(<Picker docked />);
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Big Pickle/ })).toBeInTheDocument();
  await act(() =>
    (page.getByRole("button", { name: "Kilo", exact: true }).element() as HTMLElement).click(),
  );
  await expect.element(page.getByRole("option", { name: /AionLabs: One/ })).toBeInTheDocument();
  await act(() =>
    (
      page.getByRole("button", { name: "Local models", exact: true }).element() as HTMLElement
    ).click(),
  );
  await expectOneListOf([]);
});

it("replaces a long list with a short one", async () => {
  await using _screen = await render(<Picker />);
  await act(() => setLocalModels(["local-a", "local-b", "local-c", "local-d"]));
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("button", { name: "Kilo", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /AionLabs: One/ })).toBeVisible();
  await page.getByRole("button", { name: "Local models", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /local-a/ })).toBeVisible();
  await expectOneListOf(["local-a", "local-b", "local-c", "local-d"]);
});

it("shows no favorite star on a routing model", async () => {
  const auto = ProviderInstanceId.make("t5_auto");
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={auto}
      model="auto"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([
        snapshot(auto, "pi", "Auto", ["auto"]),
        snapshot(openCode, "opencode", "OpenCode", openCodeModels),
      ])}
      modelOptionsByInstance={
        new Map([
          [auto, [{ slug: "auto", name: "Auto" }]],
          [openCode, openCodeModels.map((slug) => ({ slug, name: slug }))],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  const star = page.getByRole("button", { name: /favorites$/, includeHidden: true });
  await page.getByRole("button", { name: "Choose model" }).click();
  const autoRow = page.getByRole("option", { name: /Auto/ });
  await expect.element(autoRow).toBeVisible();
  expect(autoRow.getByRole("button", { includeHidden: true }).elements()).toEqual([]);
  await page.getByRole("button", { name: "OpenCode", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /Big Pickle/ })).toBeVisible();
  expect(star.elements()).toHaveLength(openCodeModels.length);
});
