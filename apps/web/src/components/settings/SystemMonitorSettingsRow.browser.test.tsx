import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import type { SystemMonitorState } from "../../systemMonitor";
import { render } from "../../../test/render";
import { SystemMonitorSettingsRow } from "./SystemMonitorSettingsRow";

const btop = { path: "/usr/share/applications/btop.desktop", name: "btop++" };
const picked = { path: "/opt/monitor", name: "monitor" };

function installBridge(selected: SystemMonitorState["selected"]) {
  const state = { selected, command: null, apps: [btop] };
  const bridge = {
    open: vi.fn(async () => true),
    getState: vi.fn(async () => state),
    select: vi.fn(async (path: string | null) => ({ ...state, selected: path ? btop : null })),
    setCommand: vi.fn(async (command: string) => ({ ...state, command: command || null })),
    pick: vi.fn(async () => ({ ...state, selected: picked })),
  };
  vi.stubGlobal("t5SystemMonitor", bridge);
  return { ...bridge, [Symbol.dispose]: () => void vi.unstubAllGlobals() };
}

describe("SystemMonitorSettingsRow", () => {
  it("chooses a found app, one picked by hand, and automatic again", async () => {
    using bridge = installBridge(null);
    await using screen = await render(<SystemMonitorSettingsRow />);
    const trigger = screen.getByRole("combobox", { name: "Task manager" });
    await expect.element(trigger).toHaveTextContent("Automatic");

    await trigger.click();
    await screen.getByRole("option", { name: "btop++" }).click();
    expect(bridge.select).toHaveBeenLastCalledWith(btop.path);
    await expect.element(trigger).toHaveTextContent("btop++");

    await trigger.click();
    await screen.getByRole("option", { name: "Other app…" }).click();
    await expect.element(trigger).toHaveTextContent("monitor");

    await screen.getByRole("button", { name: "Reset task manager to default" }).click();
    expect(bridge.select).toHaveBeenLastCalledWith(null);
    await expect.element(trigger).toHaveTextContent("Automatic");
  });

  it("saves a command and goes back to automatic on reset", async () => {
    using bridge = installBridge(null);
    await using screen = await render(<SystemMonitorSettingsRow />);
    const trigger = screen.getByRole("combobox", { name: "Task manager" });
    await trigger.click();
    await screen.getByRole("option", { name: "Command…" }).click();

    const input = screen.getByRole("textbox", { name: "Task manager command" });
    await input.fill("kitty -e htop");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => bridge.setCommand.mock.calls).toEqual([["kitty -e htop"]]);
    await expect.element(input).toHaveValue("kitty -e htop");
    await expect.element(trigger).toHaveTextContent("Command…");

    await screen.getByRole("button", { name: "Reset task manager to default" }).click();
    expect(bridge.select).toHaveBeenLastCalledWith(null);
    await expect.element(trigger).toHaveTextContent("Automatic");
    await expect.element(input).not.toBeInTheDocument();
  });
});
