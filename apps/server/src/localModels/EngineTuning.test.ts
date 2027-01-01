// oxlint-disable effecttsgo/node-builtin-import -- Writes small GGUF files to read.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  bestWay,
  fittingWay,
  type Measured,
  type ModelTraits,
  newWay,
  nextWay,
  parseTuned,
  readTensorTraits,
  tuningStamp,
  usualWay,
  wayFits,
  wayLaunch,
} from "./EngineTuning.ts";

const GB = 1024 ** 3;
const traits: ModelTraits = {
  weights: 8 * GB,
  codes: null,
  experts: null,
  table: false,
  layer: false,
  goodLayer: false,
  draft: null,
};
const muse: ModelTraits = { ...traits, codes: 3 * GB, draft: 2 * GB };
const qwen4: ModelTraits = { ...traits, table: true, layer: true, goodLayer: true };

const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const u64 = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const text = (value: string) => Buffer.concat([u64(value.length), Buffer.from(value)]);

function gguf(
  keys: ReadonlyArray<Buffer>,
  tensors: ReadonlyArray<readonly [string, ReadonlyArray<number>, number, number]>,
  weights: number,
): string {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-gguf-"));
  const path = NodePath.join(folder, "model.gguf");
  const header = [Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(keys.length), ...keys];
  const infos = tensors.map(([name, sizes, type, start]) =>
    Buffer.concat([text(name), u32(sizes.length), ...sizes.map(u64), u32(type), u64(start)]),
  );
  NodeFS.writeFileSync(path, Buffer.concat([...header, ...infos, Buffer.alloc(weights)]));
  return path;
}

describe("readTensorTraits", () => {
  it("finds plain codes, the prediction layer and the size of the word-sequence table", () => {
    const strings = Buffer.concat([u32(8), u64(2), text("a"), text("longer")]);
    const path = gguf(
      [
        Buffer.concat([text("general.architecture"), u32(8), text("qwen4exp")]),
        Buffer.concat([text("tokenizer.ggml.tokens"), u32(9), strings]),
        Buffer.concat([text("qwen4exp.nextn_predict_layers"), u32(4), u32(1)]),
      ],
      [
        ["blk.0.attn_q.weight", [256, 8], 16, 0],
        ["blk.0.ffn_down_exps.weight", [256, 8, 4], 18, 600],
        ["per_layer_token_embd.weight", [128, 8], 8, 5000],
        ["output.weight", [100, 8], 16, 6000],
      ],
      7000,
    );
    expect(readTensorTraits([path])).toEqual({
      codes: 8 * (102 - 66),
      expertCodes: 32 * (134 - 104),
      tableBytes: 1000,
      predictLayer: true,
      goodPredictLayer: true,
    });
  });

  it("offers nothing for a file that is no model", () => {
    const path = NodePath.join(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-")), "x");
    NodeFS.writeFileSync(path, "hello");
    expect(readTensorTraits([path]).codes).toBeNull();
    expect(readTensorTraits(["/nonexistent.gguf"]).codes).toBeNull();
  });
});

describe("ways", () => {
  it("starts with what is usually fastest", () => {
    expect(usualWay(traits)).toEqual(newWay("rows", "repeats"));
    expect(usualWay(qwen4)).toEqual(newWay("rows", "layer"));
    expect(usualWay(muse)).toEqual(newWay("codes", "draft"));
  });

  it("keeps the usual way unless another is clearly faster", () => {
    const usual: Measured = { way: newWay("rows", "layer"), speed: 20 };
    const other = (speed: number): Measured => ({ way: { ...usual.way, most: 2 }, speed });
    expect(bestWay([usual, other(20.4)], qwen4)).toEqual(usual.way);
    expect(bestWay([usual, other(22)], qwen4).most).toBe(2);
  });

  it("falls back step by step when RAM is short, also for the image part", () => {
    const way = usualWay(muse);
    const room = (freeGb: number, visionGb = 0) => ({
      contextTokens: 32_768,
      freeBytes: freeGb * GB,
      visionBytes: visionGb * GB,
    });
    expect(fittingWay(way, muse, room(18))).toEqual(way);
    expect(fittingWay(way, muse, room(18, 2))).toEqual(newWay("rows", "repeats"));
    expect(fittingWay(way, muse, room(12))).toEqual(newWay("rows", "repeats"));
    expect(fittingWay(way, muse, room(8))).toEqual(newWay("file", "repeats"));
    expect(wayFits(newWay("file", "draft"), muse, room(100))).toBe(false);
  });

  it("measures until no neighbour of the best way is left", () => {
    const speeds = new Map([
      ["rows/layer/3", 20],
      ["rows/layer/2", 22],
    ]);
    const measured: Measured[] = [];
    for (let way = nextWay(measured, qwen4, () => true); way;) {
      measured.push({ way, speed: speeds.get(`${way.layout}/${way.guess}/${way.most}`) ?? 10 });
      way = nextWay(measured, qwen4, () => true);
    }
    expect(bestWay(measured, qwen4)).toEqual({ layout: "rows", guess: "layer", most: 2 });
    expect(measured.map((entry) => entry.way.most)).toEqual([3, 16, 2, 1]);
  });

  it("tells the engine about a way", () => {
    const draft = wayLaunch(usualWay(muse), "/models/dflash.gguf");
    expect(draft.args.join(" ")).toContain("-md /models/dflash.gguf --spec-type dflash:n_max=6");
    expect(draft.env).toEqual({ LLAMA_LOAD_DIRECT: "1", LLAMA_CODES_REPACK: "1" });
    const file = wayLaunch(newWay("file", "repeats"), null);
    expect(file.args).not.toContain("--run-time-repack");
    expect(file.args).toContain("--cache-ram");
    expect(file.env).toEqual({});
  });
});

describe("parseTuned", () => {
  const stamp = tuningStamp("v1", muse);
  const way = { layout: "rows", guess: "layer", most: 2 };

  it("only takes measurements of the same engine and files", () => {
    expect(stamp).toBe(`1 v1 ${8 * GB} ${2 * GB}`);
    expect(parseTuned({ of: stamp, measured: [{ way, speed: 3 }] }, stamp)).toHaveLength(1);
    expect(parseTuned({ of: "other", measured: [{ way, speed: 3 }] }, stamp)).toEqual([]);
  });

  it("skips entries it does not understand", () => {
    const measured = [null, { way: { ...way, layout: "new" }, speed: 3 }, { way }];
    expect(parseTuned({ of: stamp, measured }, stamp)).toEqual([]);
    expect(parseTuned("text", stamp)).toEqual([]);
  });
});
