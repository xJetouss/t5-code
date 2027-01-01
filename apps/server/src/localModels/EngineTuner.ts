// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Runs engine processes and timers outside Effect, like the engine it measures.
// T5 Code: measures the fastest way to run each model with ik_llama.cpp while the computer is idle,
// and remembers the results. Results AiCore already has for the same files and engine count too.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Measured, nextWay, parseTuned, type ModelTraits, type Way } from "./EngineTuning.ts";

const STORE = NodePath.join(NodeOS.homedir(), ".t3-fork", "caches", "t5-engine-tuned.json");

function readJson(path: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function readStore(): Record<string, unknown> {
  const saved = readJson(STORE);
  return saved !== null && typeof saved === "object" ? (saved as Record<string, unknown>) : {};
}

/** What was measured for a model, by T5 or by AiCore, whose file sits beside the model. */
export function measurementsOf(modelPath: string, stamp: string): ReadonlyArray<Measured> {
  const own = parseTuned(readStore()[modelPath], stamp);
  const theirs = parseTuned(
    readJson(NodePath.join(NodePath.dirname(modelPath), "tuned.json")),
    stamp,
  );
  return own.length >= theirs.length ? own : theirs;
}

function saveMeasurements(modelPath: string, stamp: string, measured: ReadonlyArray<Measured>) {
  const next = `${STORE}.new`;
  NodeFS.mkdirSync(NodePath.dirname(STORE), { recursive: true });
  NodeFS.writeFileSync(
    next,
    JSON.stringify({ ...readStore(), [modelPath]: { of: stamp, measured } }, null, 2),
  );
  NodeFS.renameSync(next, STORE);
}

export interface EngineCommand {
  readonly exe: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

export interface TuningCandidate {
  readonly path: string;
  readonly stamp: string;
  readonly traits: ModelTraits;
  /** Whether a way fits into the RAM that is free now. */
  readonly fits: (way: Way) => boolean;
  readonly command: (way: Way, port: number) => EngineCommand;
}

const PROMPTS = [
  "Erkläre mir in einfachen Worten, warum der Himmel tagsüber blau und abends rot ist.",
  "Write a Python class for an LRU cache with get and put, with type hints and a short docstring.",
];
const TOKENS = 64;
const LIMIT_MS = 10 * 60_000;

export async function stopChild(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill();
  });
}

let current: { readonly abort: AbortController; readonly done: Promise<void> } | null = null;
const retryAt = new Map<string, number>();

/** Ends a measurement and frees its memory, because somebody wants to use a model. */
export async function pauseTuning(): Promise<void> {
  const active = current;
  if (!active) return;
  active.abort.abort();
  await active.done;
}

async function measure(command: EngineCommand, port: number, signal: AbortSignal): Promise<number> {
  const child = NodeChildProcess.spawn(command.exe, command.args, {
    windowsHide: true,
    stdio: "ignore",
    cwd: NodePath.dirname(command.exe),
    env: { ...process.env, ...command.env },
  });
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  const stopWithT5 = () => child.kill();
  process.once("exit", stopWithT5);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]);
  const origin = `http://127.0.0.1:${port}`;
  const ask = async (prompt: string, tokens: number) => {
    const reply = await fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: prompt }],
        max_tokens: tokens,
        temperature: 0,
        cache_prompt: false,
      }),
      signal: limit,
    });
    const { timings } = (await reply.json()) as {
      timings?: { predicted_n?: number; predicted_ms?: number };
    };
    if (!timings?.predicted_n || !timings.predicted_ms) throw new Error("no timings");
    return { count: timings.predicted_n, ms: timings.predicted_ms };
  };
  try {
    for (;;) {
      limit.throwIfAborted();
      if (failed || child.exitCode !== null) throw new Error("the engine stopped");
      const ready = await fetch(`${origin}/health`, { signal: limit }).catch(() => null);
      if (ready?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    // The first tokens still read weights from the disk.
    await ask("Hi", 4);
    let count = 0;
    let ms = 0;
    for (const prompt of PROMPTS) {
      const part = await ask(prompt, TOKENS);
      count += part.count;
      ms += part.ms;
    }
    return (1000 * count) / ms;
  } catch (cause) {
    if (signal.aborted) throw cause;
    // It does not run this way, or far too slowly.
    return 0;
  } finally {
    process.off("exit", stopWithT5);
    await stopChild(child);
  }
}

/** On battery a measurement would only cost charge and give the wrong numbers. */
function onBattery(): boolean {
  const root = "/sys/class/power_supply";
  try {
    return NodeFS.readdirSync(root).some((name) => {
      try {
        const status = NodeFS.readFileSync(NodePath.join(root, name, "status"), "utf8");
        return status.trim() === "Discharging";
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Other programs at work would falsify the numbers, and be slowed down. */
const cpuQuiet = () => (NodeOS.loadavg()[0] ?? 0) < NodeOS.cpus().length * 0.15;

/**
 * Measures the next model that is not fully measured, one way after the other. Does nothing while
 * the computer is in use; a request for a model ends it through {@link pauseTuning}.
 */
export async function tuneWhenIdle(
  candidates: () => ReadonlyArray<TuningCandidate>,
  port: number,
): Promise<void> {
  if (current || process.env.T5_ENGINE_TUNE === "0" || onBattery() || !cpuQuiet()) return;
  const next = (candidate: TuningCandidate) =>
    nextWay(measurementsOf(candidate.path, candidate.stamp), candidate.traits, candidate.fits);
  const found = candidates().find(
    (candidate) => (retryAt.get(candidate.path) ?? 0) < Date.now() && next(candidate) !== null,
  );
  if (!found) return;
  const abort = new AbortController();
  const run = async () => {
    for (let way = next(found); way !== null; way = next(found)) {
      const speed = await measure(found.command(way, port), port, abort.signal);
      const known = measurementsOf(found.path, found.stamp);
      saveMeasurements(found.path, found.stamp, [...known, { way, speed }]);
      if (abort.signal.aborted) return;
    }
  };
  const done = run()
    .catch(() => {
      // Paused by a request: it goes on when it is quiet again. Anything else: not again today.
      if (!abort.signal.aborted) retryAt.set(found.path, Date.now() + 24 * 60 * 60_000);
    })
    .finally(() => {
      current = null;
    });
  current = { abort, done };
  await done;
}
