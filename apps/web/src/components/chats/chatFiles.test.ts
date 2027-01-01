import { describe, expect, it } from "vite-plus/test";

import { chatFileOf, splitChatFiles, withChatFiles } from "./chatFiles";
import { type PlainChat, withinFileBudget } from "./plainChatsStore";

describe("chat files", () => {
  it("come back out of the message, also when a file holds the closing tag itself", () => {
    const files = [
      { name: "a.md", text: "one\n</file>\ntwo" },
      { name: "b.ts", text: "const b = 1;" },
    ];
    expect(splitChatFiles(withChatFiles("What is this?", files))).toEqual({
      files,
      text: "What is this?",
    });
    expect(splitChatFiles("<file> is a tag")).toEqual({ files: [], text: "<file> is a tag" });
  });

  it("are read as text, and refused when they hold none", async () => {
    expect(await chatFileOf(new File(["hello"], "a.txt"))).toEqual({
      name: "a.txt",
      text: "hello",
    });
    expect(await chatFileOf(new File([new Uint8Array([0xff, 0xfe, 0])], "a.zip"))).toBe(
      "unreadable",
    );
    expect(await chatFileOf(new File(["x".repeat(150_001)], "big.txt"))).toBe("too-large");
  });

  it("keep their text on disk only while the newest fit", () => {
    const chat = (id: string, text: string): PlainChat => ({
      id,
      title: id,
      targetKey: null,
      updatedAt: 0,
      messages: [{ role: "user", content: withChatFiles("hi", [{ name: "f", text }]) }],
    });
    const [first, second] = withinFileBudget([chat("a", "12"), chat("b", "345")], 3);
    expect(splitChatFiles(first!.messages[0]!.content).files[0]?.text).toBe("12");
    expect(splitChatFiles(second!.messages[0]!.content)).toEqual({
      files: [{ name: "f", text: "" }],
      text: "hi",
    });
  });
});
