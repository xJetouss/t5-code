import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { MachineLoadItemsRow } from "./MachineLoadItemsRow";

it("switches rows with a check mark and reorders them by dragging or with the keyboard", async () => {
  using stack = new DisposableStack();
  const previous = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  await using screen = await render(<MachineLoadItemsRow />);
  await screen.getByRole("button", { name: "Machine load: 4 of 8 on" }).click();

  await screen.getByText("CPU temperature").click();
  await expect.element(screen.getByRole("checkbox", { name: "CPU temperature" })).toBeChecked();
  expect(getClientSettings().machineLoadItems).toEqual({ cpuTemperature: true });

  await userEvent.dragAndDrop(
    screen.getByRole("button", { name: "Move Disk", exact: true }),
    screen.getByRole("button", { name: "Move CPU", exact: true }),
    { steps: 8 },
  );
  await expect
    .poll(() => getClientSettings().machineLoadOrder.slice(0, 2))
    .toEqual(["disk", "cpu"]);

  (screen.getByRole("button", { name: "Move Disk", exact: true }).element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await expect.element(page.getByText("Disk is back in its place.")).toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByText("Disk is over CPU.")).toBeInTheDocument();
  await userEvent.keyboard(" ");
  await expect
    .poll(() => getClientSettings().machineLoadOrder.slice(0, 2))
    .toEqual(["cpu", "disk"]);
});
