// @effect-diagnostics globalFetch:off nodeBuiltinImport:off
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
        response.end(JSON.stringify(status < 400 ? { ok: true, usage: { total_tokens: 7 } } : {}));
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

  it("sends a failed call on to the Routing tab's fallback model with that provider's key", async () => {
    const seenA: Array<{ auth: string | undefined; model: unknown }> = [];
    const seenB: Array<{ auth: string | undefined; model: unknown }> = [];
    const apiA = await fakeApi(429, seenA);
    const apiB = await fakeApi(200, seenB);
    closers.push(apiA.close, apiB.close);
    NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, "userdata", "settings.json"),
      JSON.stringify({
        taskRouting: {
          routes: [{ task: "other", instanceId: "backup", model: "t3custom/backup-model" }],
        },
      }),
    );
    const { registerRelayRoute, relayStats } = await import("./usageRelay.ts");
    const relayA = await registerRelayRoute("primary", apiA.url, "key-a");
    await registerRelayRoute("backup", apiB.url, "key-b");

    const response = await fetch(`${relayA}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer key-a" },
      body: JSON.stringify({ model: "first-model", messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(seenA).toEqual([{ auth: "Bearer key-a", model: "first-model" }]);
    expect(seenB).toEqual([{ auth: "Bearer key-b", model: "backup-model" }]);
    expect(relayStats("backup").requestsToday).toBe(1);
    expect(relayStats("primary").requestsToday).toBe(0);
  });
});
