// T5 Code: the optional Training tab. Fine-tune a model on your own data with SFT, LoRA, QLoRA,
// DPO, ORPO, KTO, GRPO or continued pretraining; every method explains what it is for, which data
// it needs and what it costs. Python and the packages are set up only on the user's click.
import type { TrainingMethod, TrainingStatus } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CircleStopIcon,
  DownloadIcon,
  FolderOpenIcon,
  GraduationCapIcon,
  PlayIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { WorkspaceFullPage } from "../WorkspaceFullPage";

interface MethodInfo {
  readonly id: TrainingMethod;
  readonly name: string;
  readonly stage: string;
  readonly summary: string;
  readonly details: ReadonlyArray<string>;
  readonly data: string;
  readonly example: string;
  readonly memory: string;
  readonly learningRate: number;
}

function useMethods(): ReadonlyArray<MethodInfo> {
  const gt = useGT();
  return [
    {
      id: "sft",
      name: gt`SFT (Supervised Fine-Tuning)`,
      stage: gt`Stage 1: teach behaviour`,
      summary: gt`Trains every weight of the model on example conversations: question in, the answer you want out.`,
      details: [
        gt`The model learns your style, format and domain from demonstrations. This is how base models become chat assistants.`,
        gt`Full fine-tuning changes all weights: the strongest effect, but it needs the most memory (about 16 bytes per parameter with Adam) and can make the model forget general skills if the data is narrow.`,
        gt`Use it for small models (up to about 1B on 8 GB VRAM). For bigger ones use LoRA or QLoRA.`,
        gt`Good data: a few hundred to a few thousand high-quality examples beat many noisy ones.`,
      ],
      data: gt`JSONL with "messages" (chat turns) or "prompt" and "completion", or "text".`,
      example: `{"messages":[{"role":"user","content":"…"},{"role":"assistant","content":"…"}]}`,
      memory: gt`High`,
      learningRate: 2e-5,
    },
    {
      id: "lora",
      name: gt`LoRA (Low-Rank Adaptation)`,
      stage: gt`Stage 1: teach behaviour, cheaply`,
      summary: gt`SFT, but only small adapter matrices are trained; the base weights stay frozen.`,
      details: [
        gt`Each weight matrix W gets a low-rank update B×A (rank r, often 8 to 64). Only A and B are trained: usually under 1% of the parameters.`,
        gt`Needs far less memory, trains faster, and the adapter is a few megabytes. Several adapters can share one base model.`,
        gt`Quality is close to full fine-tuning for style, format and domain knowledge. Raise the rank for harder tasks.`,
        gt`T5 also saves a merged model, ready to load like any other.`,
      ],
      data: gt`Same as SFT.`,
      example: `{"prompt":"Summarize: …","completion":"…"}`,
      memory: gt`Medium`,
      learningRate: 2e-4,
    },
    {
      id: "qlora",
      name: gt`QLoRA (Quantized LoRA)`,
      stage: gt`Stage 1: bigger models on small GPUs`,
      summary: gt`LoRA on a base model loaded in 4-bit (NF4), so 7B to 14B models fit on an 8 to 12 GB GPU.`,
      details: [
        gt`The frozen base weights are stored in 4-bit NormalFloat with double quantization; the adapters train in 16-bit.`,
        gt`About 4× less memory than LoRA for the base model, at a small cost in speed and a very small cost in quality.`,
        gt`The best choice on this kind of PC for anything above about 3B parameters.`,
        gt`Needs an NVIDIA GPU (bitsandbytes).`,
      ],
      data: gt`Same as SFT.`,
      example: `{"text":"…"}`,
      memory: gt`Low`,
      learningRate: 2e-4,
    },
    {
      id: "dpo",
      name: gt`DPO (Direct Preference Optimization)`,
      stage: gt`Stage 2: prefer better answers`,
      summary: gt`Learns from pairs: for the same prompt, a chosen answer and a rejected one.`,
      details: [
        gt`Pushes the probability of the chosen answer up and the rejected one down, relative to the starting model, without a separate reward model or reinforcement learning.`,
        gt`Use it after SFT to fix tone, safety, verbosity or to prefer one style over another.`,
        gt`Beta (0.1 here) controls how far the model may move away from where it started.`,
        gt`Pairs can come from you, from comparing two model outputs, or from user feedback (thumbs up and down).`,
      ],
      data: gt`JSONL with "prompt", "chosen" and "rejected".`,
      example: `{"prompt":"…","chosen":"good answer","rejected":"worse answer"}`,
      memory: gt`Medium (LoRA)`,
      learningRate: 5e-6,
    },
    {
      id: "orpo",
      name: gt`ORPO (Odds Ratio Preference Optimization)`,
      stage: gt`Stage 1 and 2 in one`,
      summary: gt`SFT and preference learning in a single pass, without a reference model.`,
      details: [
        gt`Adds an odds-ratio penalty to the normal SFT loss, so the model learns the chosen answers and away from the rejected ones at the same time.`,
        gt`Saves a training stage and memory compared with SFT followed by DPO.`,
      ],
      data: gt`Same as DPO: "prompt", "chosen", "rejected".`,
      example: `{"prompt":"…","chosen":"…","rejected":"…"}`,
      memory: gt`Medium (LoRA)`,
      learningRate: 8e-6,
    },
    {
      id: "kto",
      name: gt`KTO (Kahneman-Tversky Optimization)`,
      stage: gt`Stage 2: learn from thumbs up and down`,
      summary: gt`Preference learning from single answers marked good or bad; no pairs needed.`,
      details: [
        gt`Uses a loss inspired by prospect theory: losses weigh more than gains, like for people.`,
        gt`Ideal when you have feedback on individual answers (a like or dislike button) instead of side-by-side comparisons.`,
      ],
      data: gt`JSONL with "prompt", "completion" and "label" (true or false).`,
      example: `{"prompt":"…","completion":"…","label":true}`,
      memory: gt`Medium (LoRA)`,
      learningRate: 5e-6,
    },
    {
      id: "grpo",
      name: gt`GRPO (Group Relative Policy Optimization)`,
      stage: gt`Stage 3: reinforcement learning on checkable problems`,
      summary: gt`The model answers each prompt several times; answers that score better than the group average are reinforced.`,
      details: [
        gt`Reinforcement learning with verifiable rewards (RLVR), as used for reasoning models like DeepSeek-R1. No critic model: the group of answers is its own baseline.`,
        gt`T5 rewards an answer that contains the expected solution (1 point) and a clear "Answer:" line (0.2 points). Works for maths, code output, classification and anything with a checkable result.`,
        gt`Improves reasoning and problem solving rather than style. Start from a model that already follows instructions (after SFT).`,
        gt`Slow: every step generates 4 answers per prompt. Use a small model and a few hundred problems first.`,
      ],
      data: gt`JSONL with "prompt" and "answer".`,
      example: `{"prompt":"What is 17 × 23? End with Answer: …","answer":"391"}`,
      memory: gt`Medium to high`,
      learningRate: 1e-6,
    },
    {
      id: "cpt",
      name: gt`Continued pretraining`,
      stage: gt`Stage 0: new knowledge`,
      summary: gt`Keeps training on plain text (books, docs, code) so the model learns a domain or a language.`,
      details: [
        gt`Next-token prediction on raw text, packed into full-length sequences.`,
        gt`Teaches facts and vocabulary, not behaviour: follow it with SFT so the model can talk about what it learned.`,
        gt`Needs much more data (millions of tokens) than the other methods.`,
      ],
      data: gt`A .txt file, or JSONL with "text".`,
      example: `{"text":"A long passage from your documents…"}`,
      memory: gt`High`,
      learningRate: 5e-5,
    },
  ];
}

export function TrainingPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const methods = useMethods();
  const [status, setStatus] = useState<TrainingStatus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [method, setMethod] = useState<TrainingMethod>("qlora");
  const [baseModel, setBaseModel] = useState("Qwen/Qwen3-1.7B");
  const [datasetPath, setDatasetPath] = useState("");
  const [outputName, setOutputName] = useState("my-model");
  const [epochs, setEpochs] = useState("2");
  const [loraRank, setLoraRank] = useState("16");
  const [maxSeqLength, setMaxSeqLength] = useState("2048");
  const [batchSize, setBatchSize] = useState("2");
  const fetchStatus = useAtomCommand(serverEnvironment.trainingStatus, { reportFailure: false });
  const runSetup = useAtomCommand(serverEnvironment.trainingSetup, { reportFailure: false });
  const runStart = useAtomCommand(serverEnvironment.trainingStart, { reportFailure: false });
  const runStop = useAtomCommand(serverEnvironment.trainingStop, { reportFailure: false });
  const info = methods.find((entry) => entry.id === method) ?? methods[0];
  const [learningRate, setLearningRate] = useState(String(info?.learningRate ?? 2e-4));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's training status while the page is open.
  useEffect(() => {
    if (environmentId === null) return;
    let alive = true;
    const poll = () =>
      void fetchStatus({ environmentId, input: {} })
        .then((result) => {
          if (alive && result._tag === "Success") setStatus(result.value);
        })
        .catch(() => undefined);
    poll();
    const timer = window.setInterval(poll, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [environmentId, fetchStatus]);
  const act = (
    promise: Promise<
      | { readonly _tag: "Success"; readonly value: { readonly message: string } }
      | { readonly _tag: "Failure" }
    >,
  ) =>
    void promise
      .then((result) =>
        setMessage(
          result._tag === "Success" ? result.value.message : gt`Could not reach the server.`,
        ),
      )
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : String(error));
      });
  return (
    <WorkspaceFullPage
      icon={<GraduationCapIcon className="size-4" aria-hidden />}
      title={gt`Training`}
    >
      <p className="max-w-3xl text-sm text-muted-foreground">
        {gt`Fine-tune an open model on your own data, on this PC. Pick a method, point to a dataset file, and start. Results are saved under ${{ root: status?.root ?? "T5\\training" }}; LoRA methods also save a merged model you can load in LM Studio or convert to GGUF for T5 Engine.`}
      </p>

      <section className="grid gap-2 rounded-xl border p-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {status?.ready ? (
            <Badge variant="success">
              <CheckCircle2Icon aria-hidden />
              {gt`Training environment ready`}
            </Badge>
          ) : (
            <Badge variant="outline">{gt`Not set up`}</Badge>
          )}
          {status?.gpu ? (
            <span className="text-muted-foreground">
              {gt`${{ gpu: status.gpu }}, ${{ vram: status.vramGb ?? "?" }} GB VRAM`}
            </span>
          ) : null}
          <span className="flex-1" />
          {!status?.ready ? (
            <Button
              size="sm"
              disabled={environmentId === null || status?.settingUp === true}
              onClick={() => {
                if (environmentId === null) return;
                act(runSetup({ environmentId, input: {} }));
              }}
            >
              <DownloadIcon className="size-4" aria-hidden />
              {status?.settingUp ? gt`Setting up…` : gt`Set up (downloads about 4 GB)`}
            </Button>
          ) : null}
        </div>
        {!status?.ready ? (
          <p className="text-xs text-muted-foreground">
            {gt`Set up downloads Python (through uv if it is installed), PyTorch with CUDA, transformers, TRL, PEFT, datasets and bitsandbytes into the training folder. Nothing is installed system-wide.`}
          </p>
        ) : null}
        {status?.setupLog ? (
          <pre className="max-h-40 overflow-auto rounded-lg bg-muted/50 p-2 text-2xs whitespace-pre-wrap">
            {status.setupLog}
          </pre>
        ) : null}
      </section>

      <section className="grid gap-2">
        <h2 className="text-sm font-semibold">{gt`Method`}</h2>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {methods.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={cn(
                "flex flex-col gap-1 rounded-xl border p-3 text-start transition-colors hover:bg-accent",
                method === entry.id && "border-primary bg-primary/8",
              )}
              onClick={() => {
                setMethod(entry.id);
                setLearningRate(String(entry.learningRate));
              }}
            >
              <span className="text-sm font-medium">{entry.name}</span>
              <span className="text-2xs font-medium text-primary">{entry.stage}</span>
              <span className="text-xs text-muted-foreground">{entry.summary}</span>
            </button>
          ))}
        </div>
      </section>

      {info ? (
        <section className="grid gap-2 rounded-xl border bg-muted/30 p-4">
          <h2 className="text-base font-semibold">{info.name}</h2>
          <ul className="grid list-disc gap-1 ps-5 text-sm">
            {info.details.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="grid gap-1 text-xs sm:grid-cols-2">
            <span>
              <span className="font-medium">{gt`Data: `}</span>
              {info.data}
            </span>
            <span>
              <span className="font-medium">{gt`Memory: `}</span>
              {info.memory}
            </span>
          </div>
          <code className="overflow-x-auto rounded-lg bg-background p-2 text-2xs">
            {info.example}
          </code>
        </section>
      ) : null}

      <section className="grid gap-3 rounded-xl border p-4">
        <h2 className="text-sm font-semibold">{gt`Your data and settings`}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <TrainingField id="train-base" label={gt`Base model (Hugging Face id or folder)`}>
            <Input
              id="train-base"
              value={baseModel}
              onChange={(event) => setBaseModel(event.target.value)}
            />
          </TrainingField>
          <TrainingField id="train-data" label={gt`Dataset file (.jsonl, .json, .csv, .txt)`}>
            <Input
              id="train-data"
              value={datasetPath}
              placeholder={gt`E:\\data\\my-examples.jsonl`}
              onChange={(event) => setDatasetPath(event.target.value)}
            />
          </TrainingField>
          <TrainingField id="train-name" label={gt`Name of the result`}>
            <Input
              id="train-name"
              value={outputName}
              onChange={(event) => setOutputName(event.target.value)}
            />
          </TrainingField>
          <div className="grid grid-cols-3 gap-2">
            <TrainingField id="train-epochs" label={gt`Epochs`}>
              <Input
                id="train-epochs"
                value={epochs}
                onChange={(event) => setEpochs(event.target.value)}
              />
            </TrainingField>
            <TrainingField id="train-lr" label={gt`Learning rate`}>
              <Input
                id="train-lr"
                value={learningRate}
                onChange={(event) => setLearningRate(event.target.value)}
              />
            </TrainingField>
            <TrainingField id="train-batch" label={gt`Batch size`}>
              <Input
                id="train-batch"
                value={batchSize}
                onChange={(event) => setBatchSize(event.target.value)}
              />
            </TrainingField>
            <TrainingField id="train-rank" label={gt`LoRA rank`}>
              <Input
                id="train-rank"
                value={loraRank}
                onChange={(event) => setLoraRank(event.target.value)}
              />
            </TrainingField>
            <TrainingField id="train-len" label={gt`Max length`}>
              <Input
                id="train-len"
                value={maxSeqLength}
                onChange={(event) => setMaxSeqLength(event.target.value)}
              />
            </TrainingField>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            disabled={environmentId === null || !status?.ready || !datasetPath.trim()}
            onClick={() => {
              if (environmentId === null) return;
              act(
                runStart({
                  environmentId,
                  input: {
                    method,
                    baseModel: baseModel.trim(),
                    datasetPath: datasetPath.trim(),
                    outputName: outputName.trim(),
                    epochs: Number(epochs) || 1,
                    learningRate: Number(learningRate) || 2e-4,
                    loraRank: Number(loraRank) || 16,
                    maxSeqLength: Number(maxSeqLength) || 2048,
                    batchSize: Number(batchSize) || 1,
                  },
                }),
              );
            }}
          >
            <PlayIcon className="size-4" aria-hidden />
            {gt`Start training`}
          </Button>
          {message ? <span className="text-sm text-muted-foreground">{message}</span> : null}
        </div>
      </section>

      <section className="grid gap-2">
        <h2 className="text-sm font-semibold">{gt`Runs`}</h2>
        {(status?.jobs ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">{gt`No training runs yet.`}</p>
        ) : null}
        {(status?.jobs ?? []).map((job) => (
          <div key={job.id} className="grid gap-2 rounded-xl border p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">{job.outputName}</span>
              <Badge variant="outline">{job.method.toUpperCase()}</Badge>
              <span className="text-xs text-muted-foreground">{job.baseModel}</span>
              <Badge
                variant={
                  job.status === "done"
                    ? "success"
                    : job.status === "failed"
                      ? "error"
                      : job.status === "running"
                        ? "info"
                        : "outline"
                }
              >
                {job.status === "done"
                  ? gt`Done`
                  : job.status === "failed"
                    ? gt`Failed`
                    : job.status === "running"
                      ? gt`Running`
                      : gt`Stopped`}
              </Badge>
              {job.loss !== null ? (
                <span className="text-xs tabular-nums">{gt`loss ${{ loss: job.loss.toFixed(3) }}`}</span>
              ) : null}
              <span className="flex-1" />
              {job.status === "running" ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    if (environmentId === null) return;
                    act(runStop({ environmentId, input: { id: job.id } }));
                  }}
                >
                  <CircleStopIcon className="size-3.5" aria-hidden />
                  {gt`Stop`}
                </Button>
              ) : null}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${Math.round(job.progress * 100)}%` }}
              />
            </div>
            <span className="flex items-center gap-1 text-2xs text-muted-foreground">
              <FolderOpenIcon className="size-3" aria-hidden />
              {job.outputDir}
            </span>
            {job.log ? (
              <pre className="max-h-32 overflow-auto rounded-lg bg-muted/50 p-2 text-2xs whitespace-pre-wrap">
                {job.log}
              </pre>
            ) : null}
          </div>
        ))}
      </section>
    </WorkspaceFullPage>
  );
}

function TrainingField(props: {
  readonly id: string;
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      {props.children}
    </div>
  );
}
