// T5 Code: fine-tuning local models on the user's own data (the optional Training tab).
import * as Schema from "effect/Schema";

export const TrainingMethod = Schema.Literals([
  "sft",
  "lora",
  "qlora",
  "dpo",
  "orpo",
  "kto",
  "grpo",
  "cpt",
]);
export type TrainingMethod = typeof TrainingMethod.Type;

export const TrainingJob = Schema.Struct({
  id: Schema.String,
  method: TrainingMethod,
  baseModel: Schema.String,
  outputName: Schema.String,
  status: Schema.Literals(["running", "done", "failed", "stopped"]),
  /** 0 to 1, from the trainer's step count. */
  progress: Schema.Number,
  loss: Schema.NullOr(Schema.Number),
  startedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  outputDir: Schema.String,
  /** The last lines the trainer printed. */
  log: Schema.String,
});
export type TrainingJob = typeof TrainingJob.Type;

export const TrainingStatus = Schema.Struct({
  /** Python with torch, transformers, trl and peft is set up. */
  ready: Schema.Boolean,
  /** A setup is running. */
  settingUp: Schema.Boolean,
  setupLog: Schema.String,
  python: Schema.NullOr(Schema.String),
  root: Schema.String,
  gpu: Schema.NullOr(Schema.String),
  vramGb: Schema.NullOr(Schema.Number),
  jobs: Schema.Array(TrainingJob),
});
export type TrainingStatus = typeof TrainingStatus.Type;

export const TrainingStartInput = Schema.Struct({
  method: TrainingMethod,
  /** A Hugging Face model id, e.g. Qwen/Qwen3-0.6B. */
  baseModel: Schema.String,
  /** A local .jsonl, .json, .csv or .txt file. */
  datasetPath: Schema.String,
  outputName: Schema.String,
  epochs: Schema.Number,
  learningRate: Schema.Number,
  loraRank: Schema.Number,
  maxSeqLength: Schema.Number,
  batchSize: Schema.Number,
});
export type TrainingStartInput = typeof TrainingStartInput.Type;

export const TrainingActionResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
});
export type TrainingActionResult = typeof TrainingActionResult.Type;
