/* oxlint-disable effecttsgo/global-fetch, effecttsgo/node-builtin-import -- plain node test of the relay */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

function fakeApi(
  status: number,
  seen: Array<{ auth: string | undefined; model: unknown }>,
): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      request.on("end", () => {
        seen.push({
          auth: request.headers.authorization,
          model: (JSON.parse(body) as { model?: unknown }).model,
        });
        response.writeHead(status, { "content-type": "application/json" });
        const id = `answer-${seen.at(-1)?.model}`;
        response.end(JSON.stringify(status < 400 ? { id, usage: { total_tokens: 7 } } : {}));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/v1`, close: () => server.close() });
    });
  });
}

describe("usage relay", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-relay-"));
  process.env.T3CODE_HOME = home;
  const closers: Array<() => void> = [];
  afterAll(() => {
    for (const close of closers) close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("tries the route's next key when one is refused, and counts usage per key", async () => {
    const seen: Array<string | undefined> = [];
    const server = NodeHttp.createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        seen.push(request.headers.authorization);
        const ok = request.headers.authorization === "Bearer sk-second-key-5678";
        response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
        response.end(JSON.stringify(ok ? { usage: { total_tokens: 9 } } : {}));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const { registerRelayRoute, relayKeyStats } = await import("./usageRelay.ts");
    const relay = await registerRelayRoute(
      "multi",
      `http://127.0.0.1:${port}/v1`,
      "sk-first-key-1234\nsk-second-key-5678",
    );
    const response = await fetch(`${relay}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual(["Bearer sk-first-key-1234", "Bearer sk-second-key-5678"]);
    const perKey = relayKeyStats("multi");
    expect(perKey.map((entry) => [entry.label, entry.stats.tokensToday])).toEqual([
      ["Key 1 · sk-…1234", 0],
      ["Key 2 · sk-…5678", 9],
    ]);
  });

  it("ends the provider's call when the client stops waiting", async () => {
    let started = () => {};
    const start = new Promise<void>((resolve) => (started = resolve));
    let ended = () => {};
    const end = new Promise<void>((resolve) => (ended = resolve));
    const server = NodeHttp.createServer((request, response) => {
      request.resume();
      response.on("close", ended);
      request.on("end", started);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const { registerRelayRoute } = await import("./usageRelay.ts");
    const relay = await registerRelayRoute("slow", `http://127.0.0.1:${port}/v1`);
    const stop = new AbortController();
    const call = fetch(`${relay}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
      signal: stop.signal,
    });
    await start;
    stop.abort();
    await expect(call).rejects.toThrow();
    await end;
  });

  it("Auto picks the model that fits and moves to another provider when it fails", async () => {
    const seenA: Array<{ auth: string | undefined; model: unknown }> = [];
    const seenB: Array<{ auth: string | undefined; model: unknown }> = [];
    const apiA = await fakeApi(404, seenA);
    const apiB = await fakeApi(200, seenB);
    closers.push(apiA.close, apiB.close);
    const settingsFile = NodePath.join(home, "userdata", "settings.json");
    NodeFS.mkdirSync(NodePath.dirname(settingsFile), { recursive: true });
    const writeMembers = (members: ReadonlyArray<object>, models: ReadonlyArray<object> = []) => {
      NodeFS.writeFileSync(
        settingsFile,
        JSON.stringify({
          autoMode: { members, models },
          providerInstances: { "auto-off": { enabled: false } },
        }),
      );
    };
    writeMembers([
      { instanceId: "auto-off", model: "t5custom/qwen3-coder-480b" },
      { instanceId: "auto-b", model: "t5custom/llama-3.1-8b-instant" },
      { instanceId: "auto-a", model: "t3custom/qwen/qwen3-coder-480b" },
    ]);
    const { registerAutoOnlyRoute, registerRelayRoute, servedMember } =
      await import("./usageRelay.ts");
    await registerRelayRoute("auto-off", apiA.url, "key-off");
    await registerRelayRoute("auto-a", apiA.url, "key-a");
    registerAutoOnlyRoute("auto-b", apiB.url, "key-b");
    const auto = await registerRelayRoute("t5_auto", "http://auto.t5code.invalid/v1");

    const listing = (await (await fetch(`${auto}/models`)).json()) as { data: unknown[] };
    expect(listing.data).toHaveLength(1);

    const ask = () =>
      fetch(`${auto}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer other" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "implement a function" }],
        }),
      });
    expect((await ask()).status).toBe(200);
    expect(seenA).toEqual([{ auth: "Bearer key-a", model: "qwen/qwen3-coder-480b" }]);
    expect(seenB).toEqual([{ auth: "Bearer key-b", model: "llama-3.1-8b-instant" }]);
    // The failed model rests, so the next call goes straight to the one that works.
    expect((await ask()).status).toBe(200);
    expect(seenA).toHaveLength(1);

    const servedBy = { instanceId: "auto-b", model: "t5custom/llama-3.1-8b-instant" };
    expect(servedMember("t5_auto", "answer-llama-3.1-8b-instant")).toEqual(servedBy);
    // An answer without a known id counts as the newest one's.
    expect(servedMember("t5_auto")).toEqual(servedBy);
    expect(servedMember("t5_auto_fast")).toBeUndefined();

    // A second routing model has its own name and its own members.
    writeMembers(
      [],
      [
        {
          instanceId: "t5_auto_fast",
          members: [{ instanceId: "auto-b", model: "t5custom/fast-model" }],
        },
      ],
    );
    NodeFS.utimesSync(settingsFile, 0, 0);
    expect((await ask()).status).toBe(502);
    const fast = await registerRelayRoute(
      "t5_auto_fast",
      "http://auto.t5code.invalid/v1",
      undefined,
      "Fast",
    );
    expect(await (await fetch(`${fast}/models`)).json()).toMatchObject({
      data: [{ name: "Fast" }],
    });
    const answer = await fetch(`${fast}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(answer.status).toBe(200);
    expect(seenB.at(-1)?.model).toBe("fast-model");
  });

  it("drops OpenAI's store field, which Google AI Studio rejects", async () => {
    const { bodyWithoutStore } = await import("./usageRelay.ts");
    const sent = Buffer.from(JSON.stringify({ model: "gemini-2.5-flash", store: false, n: 1 }));
    expect(JSON.parse(bodyWithoutStore(sent).toString("utf8"))).toEqual({
      model: "gemini-2.5-flash",
      n: 1,
    });
    const plain = Buffer.from('{"model":"m"}');
    expect(bodyWithoutStore(plain)).toBe(plain);
    expect(bodyWithoutStore(Buffer.from("not json")).toString("utf8")).toBe("not json");
  });
});
