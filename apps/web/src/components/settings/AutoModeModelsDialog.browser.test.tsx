import { type AutoModeMember, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AutoModeModelsDialog } from "./AutoModeModelsDialog";
import type { AutoModelGroup } from "./autoModeModels.logic";

const group = (id: string, name: string, models: ReadonlyArray<string>): AutoModelGroup => ({
  instanceId: ProviderInstanceId.make(id),
  name,
  models: models.map((model) => ({ member: { instanceId: id, model }, name: model })),
});

describe("AutoModeModelsDialog", () => {
  it("adds a whole provider, one model and the favorites in one go", async () => {
    const onApply = vi.fn<(members: ReadonlyArray<AutoModeMember>) => void>();
    await using _screen = await render(
      <AutoModeModelsDialog
        open
        onOpenChange={() => {}}
        groups={[
          group("groq", "Groq", ["llama-4", "gpt-oss"]),
          group("cohere", "Cohere", ["command-a", "command-r"]),
          group("xai", "xAI", ["grok-5"]),
        ]}
        entries={[]}
        favorites={[{ instanceId: "xai", model: "grok-5" }]}
        members={[]}
        onApply={onApply}
      />,
    );
    await userEvent.click(page.getByRole("checkbox", { name: "All models of Groq" }));
    await userEvent.click(page.getByRole("button", { name: "Add all favorites" }));
    await userEvent.type(page.getByRole("textbox", { name: "Search models or providers" }), "-r");
    await userEvent.click(page.getByRole("checkbox", { name: "command-r" }));
    expect(onApply).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Apply" }));
    expect(onApply.mock.calls[0]?.[0].map((member) => member.model)).toEqual([
      "llama-4",
      "gpt-oss",
      "grok-5",
      "command-r",
    ]);
  });
});
