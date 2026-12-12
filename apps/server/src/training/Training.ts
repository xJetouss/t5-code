// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// T5 Code: fine-tuning on the user's own data, for the optional Training tab. A Python
// environment (torch, transformers, trl, peft) lives next to T5 Engine's models (E:\T5\training);
// it is set up only when the user clicks Set up. Each job runs one training script, which reports
// its steps and loss on stdout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  TrainingActionResult,
  TrainingJob,
  TrainingStartInput,
  TrainingStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { engineHardware, t5Root } from "../localModels/T5Engine.ts";
import { TRAIN_SCRIPT } from "./trainScript.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- picks the venv layout of this OS.
const IS_WINDOWS = NodeOS.platform() === "win32";

const root = () => NodePath.join(t5Root(), "training");
const venv = () => NodePath.join(root(), "venv");
const venvPython = () =>
  IS_WINDOWS
    ? NodePath.join(venv(), "Scripts", "python.exe")
    : NodePath.join(venv(), "bin", "python");
const jobsFile = () => NodePath.join(root(), "jobs.json");
const LOG_LINES = 40;

const PACKAGES = [
  "transformers>=4.56",
  "trl>=0.21",
  "peft>=0.17",
  "datasets>=4",
  "accelerate>=1.10",
  "bitsandbytes>=0.47",
];

let settingUp = false;
let setupLog: string[] = [];
let jobs: TrainingJob[] = loadJobs();
const children = new Map<string, NodeChildProcess.ChildProcess>();

function loadJobs(): TrainingJob[] {
  try {
    const saved = JSON.parse(NodeFS.readFileSync(jobsFile(), "utf8")) as TrainingJob[];
    // A job that was running when T5 stopped did not finish.
    return saved.map((job) =>
      job.status === "running" ? { ...job, status: "stopped", finishedAt: job.startedAt } : job,
    );
  } catch {
    return [];
  }
}

function saveJobs(): void {
  NodeFS.mkdirSync(root(), { recursive: true });
  NodeFS.writeFileSync(jobsFile(), `${JSON.stringify(jobs.slice(-30), null, 2)}\n`, "utf8");
}

function updateJob(id: string, change: (job: TrainingJob) => TrainingJob): void {
  jobs = jobs.map((job) => (job.id === id ? change(job) : job));
}

const appendLog = (log: string, line: string) =>
  [...log.split("\n"), line].filter(Boolean).slice(-LOG_LINES).join("\n");

function runLogged(program: string, args: ReadonlyArray<string>): Promise<number> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(program, [...args], {
      windowsHide: true,
      env: { ...NodeProcessEnv(), UV_CACHE_DIR: NodePath.join(root(), "uv-cache") },
    });
    const onData = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) setupLog = [...setupLog, line.trim()].slice(-LOG_LINES);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      setupLog = [...setupLog, error.message];
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const NodeProcessEnv = (): NodeJS.ProcessEnv => ({ ...process.env });

function which(program: string): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      IS_WINDOWS ? "where" : "which",
      [program],
      { windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

function hasCudaGpu(): boolean {
  try {
    return /nvidia/i.test(engineHardware().gpuName ?? "");
  } catch {
    return false;
  }
}

async function isReady(): Promise<boolean> {
  return NodeFS.existsSync(NodePath.join(venv(), ".t5-ready"));
}

async function setup(): Promise<TrainingActionResult> {
  if (settingUp) return { ok: true, message: "Setup is already running." };
  settingUp = true;
  setupLog = [];
  void (async () => {
    try {
      await NodeFSP.mkdir(root(), { recursive: true });
      const torchIndex = hasCudaGpu()
        ? "https://download.pytorch.org/whl/cu128"
        : "https://download.pytorch.org/whl/cpu";
      let code: number;
      if (await which("uv")) {
        // uv brings its own Python, so nothing else has to be installed first.
        code = await runLogged("uv", ["venv", venv(), "--python", "3.12", "--seed"]);
        if (code === 0)
          code = await runLogged("uv", [
            "pip",
            "install",
            "--python",
            venvPython(),
            "torch",
            "--index-url",
            torchIndex,
          ]);
        if (code === 0)
          code = await runLogged("uv", ["pip", "install", "--python", venvPython(), ...PACKAGES]);
      } else {
        const python = IS_WINDOWS ? "py" : "python3";
        code = await runLogged(python, [...(IS_WINDOWS ? ["-3"] : []), "-m", "venv", venv()]);
        if (code === 0)
          code = await runLogged(venvPython(), [
            "-m",
            "pip",
            "install",
            "torch",
            "--index-url",
            torchIndex,
          ]);
        if (code === 0) code = await runLogged(venvPython(), ["-m", "pip", "install", ...PACKAGES]);
      }
      if (code === 0) {
        await NodeFSP.writeFile(NodePath.join(venv(), ".t5-ready"), new Date().toISOString());
        setupLog = [...setupLog, "Training environment is ready."];
      } else {
        setupLog = [
          ...setupLog,
          "Setup failed. Install uv (https://docs.astral.sh/uv/) or Python 3.11+, then try again.",
        ];
      }
    } finally {
      settingUp = false;
    }
  })();
  return { ok: true, message: "Setting up the training environment." };
}

const SAFE_NAME = /^[\w.-]{1,64}$/;

async function start(input: TrainingStartInput): Promise<TrainingActionResult> {
  if (!(await isReady())) return { ok: false, message: "Set up the training environment first." };
  if (!SAFE_NAME.test(input.outputName))
    return { ok: false, message: "Use letters, digits, dots and dashes for the name." };
  if (!/^[\w.-]+\/[\w.-]+$/.test(input.baseModel) && !NodeFS.existsSync(input.baseModel))
    return {
      ok: false,
      message: "Base model: a Hugging Face id like Qwen/Qwen3-0.6B or a folder.",
    };
  if (!NodeFS.existsSync(input.datasetPath))
    return { ok: false, message: "The dataset file was not found." };
  const id = `train-${Date.now().toString(36)}`;
  const outputDir = NodePath.join(root(), "outputs", input.outputName);
  await NodeFSP.mkdir(outputDir, { recursive: true });
  const scriptPath = NodePath.join(root(), "t5_train.py");
  await NodeFSP.writeFile(scriptPath, TRAIN_SCRIPT, "utf8");
  const configPath = NodePath.join(outputDir, "t5-config.json");
  await NodeFSP.writeFile(
    configPath,
    JSON.stringify({ ...input, outputDir, cuda: hasCudaGpu() }, null, 2),
    "utf8",
  );
  const job: TrainingJob = {
    id,
    method: input.method,
    baseModel: input.baseModel,
    outputName: input.outputName,
    status: "running",
    progress: 0,
    loss: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    outputDir,
    log: "",
  };
  jobs = [...jobs, job];
  saveJobs();
  const child = NodeChildProcess.spawn(venvPython(), ["-u", scriptPath, configPath], {
    windowsHide: true,
    cwd: root(),
    env: {
      ...NodeProcessEnv(),
      HF_HOME: NodePath.join(root(), "hf-cache"),
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8",
      TOKENIZERS_PARALLELISM: "false",
    },
  });
  children.set(id, child);
  const onData = (chunk: Buffer) => {
    for (const raw of chunk.toString("utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const progress = /^T5PROGRESS (.*)$/.exec(line);
      if (progress?.[1]) {
        try {
          const data = JSON.parse(progress[1]) as { step: number; total: number; loss?: number };
          updateJob(id, (current) => ({
            ...current,
            progress: data.total > 0 ? Math.min(1, data.step / data.total) : current.progress,
            loss: typeof data.loss === "number" ? data.loss : current.loss,
          }));
        } catch {
          // A broken progress line is only skipped.
        }
        continue;
      }
      updateJob(id, (current) => ({ ...current, log: appendLog(current.log, line) }));
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", (code) => {
    children.delete(id);
    updateJob(id, (current) => ({
      ...current,
      status: current.status === "stopped" ? "stopped" : code === 0 ? "done" : "failed",
      progress: code === 0 ? 1 : current.progress,
      finishedAt: new Date().toISOString(),
    }));
    saveJobs();
  });
  return { ok: true, message: `Training ${input.outputName} started.` };
}

function stop(id: string): TrainingActionResult {
  const child = children.get(id);
  if (!child) return { ok: false, message: "That job is not running." };
  updateJob(id, (job) => ({ ...job, status: "stopped" }));
  child.kill();
  return { ok: true, message: "Stopping." };
}

async function status(): Promise<TrainingStatus> {
  let gpu: string | null = null;
  let vramGb: number | null = null;
  try {
    const hardware = engineHardware();
    gpu = hardware.gpuName;
    vramGb = hardware.vramGb;
  } catch {
    // Hardware is read once the local models module has loaded.
  }
  return {
    ready: await isReady(),
    settingUp,
    setupLog: setupLog.join("\n"),
    python: NodeFS.existsSync(venvPython()) ? venvPython() : null,
    root: root(),
    gpu,
    vramGb,
    jobs: [...jobs].reverse(),
  };
}

export const Training = {
  status: Effect.promise(status),
  setup: Effect.promise(setup),
  start: (input: TrainingStartInput) => Effect.promise(() => start(input)),
  stop: (input: { readonly id: string }) => Effect.sync(() => stop(input.id)),
};
