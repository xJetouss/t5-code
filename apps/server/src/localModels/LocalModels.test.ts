// oxlint-disable-next-line effecttsgo/node-builtin-import -- A throwaway OpenAI-compatible server for the chat test.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { LocalModels, planTiers } from "./LocalModels.ts";

const hardware = {
  gpuName: "GPU",
  vramGb: 12,
  ramGb: 32,
  freeRamGb: 16,
  freeDiskGb: 500,
  cpuName: "CPU",
  cpuCores: 16,
};

describe("planTiers", () => {
  it("keeps a small model in VRAM", () => {
    const plan = planTiers(5, hardware, "qwen3:8b");
    expect(plan).toMatchObject({ vramGb: 5, ramGb: 0, ssdGb: 0, slowest: "vram" });
    expect(plan.tokensPerSecond).toBeGreaterThan(50);
  });

  it("spills a large model over RAM and SSD and slows down", () => {
    const plan = planTiers(65, hardware, "llama:70b");
    expect(plan.vramGb).toBe(10.5);
    expect(plan.ramGb).toBeCloseTo(19.2);
    expect(plan.ssdGb).toBeGreaterThan(30);
    expect(plan.slowest).toBe("ssd");
    expect(plan.tokensPerSecond).toBeLessThan(1);
  });

  it("counts only the active experts of a mixture-of-experts model", () => {
    const dense = planTiers(19, hardware, "qwen3:32b");
    const moe = planTiers(19, hardware, "qwen3:30b-a3b");
    expect(moe.tokensPerSecond).toBeGreaterThan(dense.tokensPerSecond * 5);
  });
});

describe("plain chat", () => {
  it.live("sends the API key and the bare model id, and reads the streamed answer", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string | undefined; auth: string | undefined }> = [];
      const models: Array<unknown> = [];
      const port = yield* Effect.acquireRelease(
        Effect.callback<{ server: NodeHttp.Server; port: number }>((resume) => {
          const server = NodeHttp.createServer((request, response) => {
            seen.push({ url: request.url, auth: request.headers.authorization });
            let body = "";
            request.on("data", (chunk: Buffer) => {
              body += chunk.toString("utf8");
            });
            request.on("end", () => models.push((JSON.parse(body) as { model?: unknown }).model));
            if (request.headers.authorization !== "Bearer sk-test") {
              response.writeHead(401, { "content-type": "application/json" });
              response.end(JSON.stringify({ error: { message: "Missing API key" } }));
              return;
            }
            response.writeHead(200, { "content-type": "text/event-stream" });
            for (const piece of ["Hel", "lo"]) {
              const chunk = { choices: [{ delta: { content: piece } }] };
              response.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
            response.end("data: [DONE]\n\n");
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resume(
              Effect.succeed({
                server,
                port: typeof address === "object" && address ? address.port : 0,
              }),
            );
          });
        }),
        ({ server }) => Effect.sync(() => server.close()),
      ).pipe(Effect.map(({ port }) => port));
      const { jobId } = yield* LocalModels.chatStart({
        target: { baseUrl: `http://127.0.0.1:${port}/v1/`, model: "t5custom/nvidia/echo:free" },
        messages: [{ role: "user", content: "Hi" }],
        apiKey: "sk-test",
      });
      const result = yield* LocalModels.chatPoll({ jobId }).pipe(
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the chat job only exposes polling, which the UI uses too, over a real socket.
        Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (poll) => poll.done }),
      );
      expect(result).toMatchObject({ text: "Hello", done: true });
      expect(result.error).toBeUndefined();
      expect(seen[0]).toEqual({ url: "/v1/chat/completions", auth: "Bearer sk-test" });
      // The API knows its own model id, without the harness prefix.
      expect(models[0]).toBe("nvidia/echo:free");
    }).pipe(Effect.scoped),
  );
});
