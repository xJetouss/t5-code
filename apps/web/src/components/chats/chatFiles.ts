// T5 Code: text files attached to a plain chat. A chat has no tools to open a file, so its text goes
// into the message itself; the blocks carry their length, so the page can show them as chips.
export const MAX_CHAT_FILES = 6;
/** Of all files in a message together: chats live in the browser's small storage. */
export const MAX_CHAT_FILE_CHARACTERS = 150_000;

export interface ChatFile {
  readonly name: string;
  readonly text: string;
}

const HEAD = /^<file name="([^"\n]*)" length="(\d+)">\n/;
const TAIL = "\n</file>\n";

export function withChatFiles(text: string, files: ReadonlyArray<ChatFile>): string {
  const blocks = files.map(
    (file) =>
      `<file name="${file.name.replace(/["\n]/g, "_")}" length="${file.text.length}">\n${file.text}${TAIL}`,
  );
  return `${blocks.join("")}${text}`;
}

/** A message's files and what the user wrote below them. */
export function splitChatFiles(content: string): {
  readonly files: ReadonlyArray<ChatFile>;
  readonly text: string;
} {
  const files: ChatFile[] = [];
  let rest = content;
  for (let head = HEAD.exec(rest); head; head = HEAD.exec(rest)) {
    const start = head[0].length;
    const end = start + Number(head[2]);
    if (rest.slice(end, end + TAIL.length) !== TAIL) break;
    files.push({ name: head[1]!, text: rest.slice(start, end) });
    rest = rest.slice(end + TAIL.length);
  }
  return { files, text: rest };
}

/** The message with its files named but emptied, for chats too old to keep them on disk. */
export function withoutChatFileText(content: string): string {
  const { files, text } = splitChatFiles(content);
  return withChatFiles(
    text,
    files.map((file) => ({ ...file, text: "" })),
  );
}

async function pdfText(file: Blob): Promise<string> {
  // pdf.js is large and most chats never need it.
  const { openPdf } = await import("../files/pdfDocument");
  const task = openPdf(await file.arrayBuffer());
  try {
    const pdf = await task.promise;
    const pages: string[] = [];
    let length = 0;
    for (let number = 1; number <= pdf.numPages && length <= MAX_CHAT_FILE_CHARACTERS; number++) {
      const { items } = await (await pdf.getPage(number)).getTextContent();
      const page = items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("");
      pages.push(page);
      length += page.length;
    }
    return pages.join("\n\n");
  } finally {
    await task.destroy();
  }
}

export type ChatFileProblem = "unreadable" | "too-large";

/** The file's text; a problem for one that holds none (an archive, a program) or too much. */
export async function chatFileOf(file: File): Promise<ChatFile | ChatFileProblem> {
  try {
    let text: string;
    if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
      text = await pdfText(file);
    } else {
      if (file.size > MAX_CHAT_FILE_CHARACTERS * 4) return "too-large";
      text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (text.includes("\0")) return "unreadable";
    }
    if (text.trim() === "") return "unreadable";
    return text.length > MAX_CHAT_FILE_CHARACTERS ? "too-large" : { name: file.name, text };
  } catch {
    return "unreadable";
  }
}
