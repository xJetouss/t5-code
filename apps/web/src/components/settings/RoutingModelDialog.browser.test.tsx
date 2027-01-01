import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AutoModeMember } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ROUTING_SYMBOL_ICONS } from "../../routingModelIcons";
import { RoutingModelDialog } from "./RoutingModelDialog";
import type { AutoModelGroup } from "./routingModels.logic";

const group = (id: string, name: string, models: ReadonlyArray<string>): AutoModelGroup => ({
  instanceId: ProviderInstanceId.make(id),
  name,
  models: models.map((model) => ({ member: { instanceId: id, model }, name: model })),
});

describe("RoutingModelDialog", () => {
  it("saves a name with a whole provider, one model and the favorites", async () => {
    const onSave = vi.fn(
      async (_draft: { name: string; icon: string; members: ReadonlyArray<AutoModeMember> }) =>
        true,
    );
    await using _screen = await render(
      <RoutingModelDialog
        open
        isNew
        initial={{ name: "", icon: ROUTING_SYMBOL_ICONS[0]!.url, members: [] }}
        takenNames={["Auto"]}
        providerIcons={[]}
        onOpenChange={() => {}}
        groups={[
          group("groq", "Groq", ["llama-4", "gpt-oss"]),
          group("cohere", "Cohere", ["command-a", "command-r"]),
          group("xai", "xAI", ["grok-5"]),
        ]}
        entries={[]}
        favorites={[{ instanceId: "xai", model: "grok-5" }]}
        onSave={onSave}
        onDelete={null}
      />,
    );
    await userEvent.click(page.getByRole("checkbox", { name: "All models of Groq" }));
    await userEvent.click(page.getByRole("button", { name: "Add all favorites" }));
    await userEvent.type(page.getByRole("textbox", { name: "Search models or providers" }), "-r");
    await userEvent.click(page.getByRole("checkbox", { name: "command-r" }));
    const save = page.getByRole("button", { name: "Save" });
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.type(name, "auto");
    await expect.element(save).toBeDisabled();
    await userEvent.fill(name, "Fast");
    await userEvent.click(page.getByRole("button", { name: "Choose an icon" }));
    await userEvent.click(page.getByRole("button", { name: "DeepSeek" }));
    await userEvent.click(save);
    await expect.poll(() => onSave.mock.calls.length).toBe(1);
    const saved = onSave.mock.calls[0]![0];
    expect(saved.name).toBe("Fast");
    expect(saved.icon).not.toBe(ROUTING_SYMBOL_ICONS[0]!.url);
    expect(saved.members.map((member) => member.model)).toEqual([
      "llama-4",
      "gpt-oss",
      "grok-5",
      "command-r",
    ]);
  });
});
