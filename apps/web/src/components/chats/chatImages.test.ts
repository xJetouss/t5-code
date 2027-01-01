import { describe, expect, it } from "vite-plus/test";

import { fittedSize } from "./chatImages";
import { type PlainChat, withinImageBudget } from "./plainChatsStore";

describe("fittedSize", () => {
  it("shrinks the longer edge to the limit and leaves small images alone", () => {
    expect(fittedSize(4000, 2000, 1000)).toEqual({ width: 1000, height: 500 });
    expect(fittedSize(300, 200, 1000)).toEqual({ width: 300, height: 200 });
    expect(fittedSize(9000, 1, 1000)).toEqual({ width: 1000, height: 1 });
  });
});

describe("withinImageBudget", () => {
  const chat = (id: string, images: ReadonlyArray<string>): PlainChat => ({
    id,
    title: id,
    targetKey: null,
    updatedAt: 0,
    messages: images.map((image) => ({ role: "user", content: id, images: [image] })),
  });

  it("keeps the newest images and only the text of older ones", () => {
    const [first, second] = withinImageBudget([chat("a", ["11", "22"]), chat("b", ["3"])], 3);
    expect(first?.messages.map((message) => message.images)).toEqual([[], ["22"]]);
    expect(second?.messages[0]).toEqual({ role: "user", content: "b", images: ["3"] });
  });

  it("leaves chats without images as they are", () => {
    const plain: PlainChat = { ...chat("a", []), messages: [{ role: "user", content: "hi" }] };
    expect(withinImageBudget([plain])[0]).toBe(plain);
  });
});
