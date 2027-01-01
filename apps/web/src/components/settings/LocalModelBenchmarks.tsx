// T5 Code: the Benchmarks tab of Local models. Open-weight models in one table, sortable by any
// benchmark or by the T5 score, with whether each would run on this computer; the three best
// closed models sit above it for scale.
import type { LocalHardware } from "@t3tools/contracts/localModels";
import { useGT } from "gt-react";
import { ArrowDownIcon, CloudIcon, ExternalLinkIcon, TrophyIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { modelFamilyLogo } from "../../modelFamilyLogos";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  BENCHMARK_MODELS,
  BENCHMARKS,
  BENCHMARKS_AS_OF,
  BENCHMARKS_SOURCE_URL,
  type BenchmarkId,
  type BenchmarkModel,
  benchmarkCount,
  type LocalFit,
  localFit,
  q4SizeGb,
  t5Score,
} from "./localModelBenchmarkData";

type SortKey = "t5" | BenchmarkId;

const SCORED = BENCHMARK_MODELS.map((model) => ({ model, t5: t5Score(model) }));

function valueOf(row: (typeof SCORED)[number], key: SortKey): number | undefined {
  return key === "t5" ? row.t5 : row.model.scores[key];
}

function formatScore(value: number | undefined, percent: boolean): string {
  if (value === undefined) return "–";
  return percent ? `${value.toFixed(1)}%` : String(value);
}

function formatParams(model: BenchmarkModel): string {
  if (model.totalB === null) return "–";
  const total = model.totalB >= 1000 ? `${model.totalB / 1000}T` : `${model.totalB}B`;
  return model.activeB === null ? total : `${total} · ${model.activeB}B active`;
}

function formatContext(tokens: number): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${Math.round(tokens / 1024)}k`;
}

function ModelLogo({ model }: { readonly model: BenchmarkModel }) {
  const logo = modelFamilyLogo(model.id, model.name, model.creator);
  return (
    <span className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-2xs font-semibold text-muted-foreground">
      {logo ? <img src={logo} alt="" className="size-4" /> : model.creator.slice(0, 1)}
    </span>
  );
}

function FitBadge({ fit, model }: { readonly fit: LocalFit; readonly model: BenchmarkModel }) {
  const gt = useGT();
  if (fit === "cloud") {
    return (
      <Badge variant="outline">
        <CloudIcon className="size-3" aria-hidden />
        {gt`Cloud only`}
      </Badge>
    );
  }
  const size = model.totalB === null ? 0 : q4SizeGb(model.totalB);
  const title = gt`About ${{ gb: size }} GB at 4-bit`;
  if (fit === "vram") return <Badge variant="success" title={title}>{gt`In VRAM`}</Badge>;
  if (fit === "ram") return <Badge variant="warning" title={title}>{gt`VRAM + RAM`}</Badge>;
  return (
    <Badge variant="outline" title={title}>
      {gt`Too big here`}
    </Badge>
  );
}

/** What each benchmark tests, in a few words. */
function useBenchmarkAbout(): (id: BenchmarkId) => string {
  const gt = useGT();
  const about: Record<BenchmarkId, string> = {
    index: gt`Artificial Analysis' own mix of ten evaluations`,
    terminal: gt`Agentic coding in a real terminal`,
    scicode: gt`Scientific coding problems`,
    livecodebench: gt`Fresh competitive-programming tasks`,
    hle: gt`Expert questions across many fields`,
    hleDiamond: gt`The hardest part of Humanity's Last Exam`,
    gpqa: gt`Graduate-level science questions`,
    lcr: gt`Reasoning over long documents`,
    ifbench: gt`Following precise instructions`,
    tau2: gt`Tool use in a customer-service task`,
    aime: gt`Competition mathematics`,
  };
  return (id) => about[id];
}

export function LocalModelBenchmarks(props: { readonly hardware: LocalHardware | undefined }) {
  const gt = useGT();
  const [sortKey, setSortKey] = useState<SortKey>("t5");
  const [runsHere, setRunsHere] = useState(false);
  const closed = SCORED.filter((row) => !row.model.openWeights).toSorted((a, b) => b.t5 - a.t5);
  const open = SCORED.filter((row) => row.model.openWeights)
    .map((row) => ({ ...row, fit: localFit(row.model, props.hardware) }))
    .filter((row) => !runsHere || row.fit === "vram" || row.fit === "ram")
    .toSorted(
      (a, b) =>
        // Models without the chosen score go last.
        (valueOf(b, sortKey) ?? -1) - (valueOf(a, sortKey) ?? -1) || b.t5 - a.t5,
    );
  const info = BENCHMARKS.find((entry) => entry.id === sortKey);
  const percent = info?.percent ?? false;
  const best = Math.max(1, ...SCORED.map((row) => valueOf(row, sortKey) ?? 0));
  const chosenLabel = info?.fullName ?? gt`T5 score`;
  const about = useBenchmarkAbout();

  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-2">
        <h3 className="text-sm font-semibold">{gt`Best overall (closed models, for scale)`}</h3>
        <div className="grid gap-2 sm:grid-cols-3">
          {closed.map((row, index) => (
            <div key={row.model.id} className="grid gap-1.5 rounded-xl border bg-card p-3">
              <div className="flex min-w-0 items-center gap-2">
                <TrophyIcon
                  className={cn(
                    "size-4 shrink-0",
                    index === 0 ? "text-warning-foreground" : "text-muted-foreground",
                  )}
                  aria-hidden
                />
                <span className="min-w-0 truncate text-sm font-medium">{row.model.name}</span>
              </div>
              <div className="flex items-baseline gap-3 text-xs text-muted-foreground">
                <span>
                  <span className="text-lg font-semibold text-foreground tabular-nums">
                    {row.t5}
                  </span>{" "}
                  {gt`T5 score`}
                </span>
                <span className="tabular-nums">{gt`AA Index ${{ index: row.model.scores.index ?? "–" }}`}</span>
              </div>
              <span className="text-2xs text-muted-foreground">{row.model.creator}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{gt`Open-weight models`}</h3>
          <ToggleGroup
            aria-label={gt`Which models`}
            value={[runsHere ? "here" : "all"]}
            onValueChange={(next) => setRunsHere(next[0] === "here")}
          >
            <Toggle value="all">{gt`All`}</Toggle>
            <Toggle value="here">{gt`Runs on this PC`}</Toggle>
          </ToggleGroup>
        </div>
        {/* The benchmark the table ranks by; also a click on a column heading. */}
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={gt`Rank by`}>
          {[{ id: "t5" as const, short: gt`T5 score` }, ...BENCHMARKS].map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="radio"
              aria-checked={sortKey === entry.id}
              className={cn(
                "rounded-full border px-2.5 py-1 text-xs transition-colors",
                sortKey === entry.id
                  ? "border-primary bg-primary/10 font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={() => setSortKey(entry.id)}
            >
              {entry.short}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {info
            ? about(info.id)
            : gt`Every published score as a share of the best one, weighted (Intelligence Index and agentic coding count most). Models with few scores lean toward the middle.`}
        </p>

        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[56rem] text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="p-2 text-end font-medium">#</th>
                <th className="p-2 text-start font-medium">{gt`Model`}</th>
                <th className="w-56 p-2 text-start font-medium">
                  <span className="inline-flex items-center gap-1 text-foreground">
                    {chosenLabel}
                    <ArrowDownIcon className="size-3" aria-hidden />
                  </span>
                </th>
                {sortKey !== "t5" ? (
                  <SortHeader label={gt`T5`} onClick={() => setSortKey("t5")} />
                ) : null}
                {BENCHMARKS.filter((entry) => entry.id !== sortKey).map((entry) => (
                  <SortHeader
                    key={entry.id}
                    label={entry.short}
                    fullLabel={entry.fullName}
                    onClick={() => setSortKey(entry.id)}
                  />
                ))}
                <th className="p-2 text-start font-medium">{gt`Size`}</th>
                <th className="p-2 text-end font-medium">{gt`Context`}</th>
                <th className="p-2 text-start font-medium">{gt`This PC`}</th>
              </tr>
            </thead>
            <tbody>
              {open.map((row, index) => {
                const value = valueOf(row, sortKey);
                return (
                  <tr key={row.model.id} className="border-t">
                    <td className="p-2 text-end tabular-nums text-muted-foreground">
                      {value === undefined ? "–" : index + 1}
                    </td>
                    <td className="p-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <ModelLogo model={row.model} />
                        <div className="min-w-0">
                          <div className="truncate font-medium">{row.model.name}</div>
                          <div className="text-2xs text-muted-foreground">
                            {gt`${{ creator: row.model.creator }} · ${{ count: benchmarkCount(row.model) }} benchmarks`}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="p-2">
                      <div className="flex items-center gap-2">
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${((value ?? 0) / best) * 100}%` }}
                          />
                        </div>
                        <span className="w-12 text-end font-medium tabular-nums">
                          {formatScore(value, percent)}
                        </span>
                      </div>
                    </td>
                    {sortKey !== "t5" ? (
                      <td className="p-2 text-end tabular-nums">{row.t5}</td>
                    ) : null}
                    {BENCHMARKS.filter((entry) => entry.id !== sortKey).map((entry) => (
                      <td
                        key={entry.id}
                        className={cn(
                          "p-2 text-end tabular-nums",
                          row.model.scores[entry.id] === undefined && "text-muted-foreground/60",
                        )}
                      >
                        {formatScore(row.model.scores[entry.id], entry.percent)}
                      </td>
                    ))}
                    <td className="p-2 whitespace-nowrap text-muted-foreground">
                      {formatParams(row.model)}
                    </td>
                    <td className="p-2 text-end tabular-nums">
                      {formatContext(row.model.contextTokens)}
                    </td>
                    <td className="p-2">
                      <FitBadge fit={row.fit} model={row.model} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {open.length === 0 ? (
          <p className="text-sm text-muted-foreground">{gt`None of these models fits on this PC yet.`}</p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span>
            {gt`Scores as Artificial Analysis publishes them (${{ date: BENCHMARKS_AS_OF }}); "–" means not published. "This PC" assumes a 4-bit build.`}
          </span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void ensureLocalApi().shell.openExternal(BENCHMARKS_SOURCE_URL)}
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden />
            {gt`Artificial Analysis`}
          </Button>
        </div>
      </div>
    </div>
  );
}

function SortHeader(props: {
  readonly label: string;
  readonly fullLabel?: string;
  readonly onClick: () => void;
}) {
  return (
    <th className="p-2 text-end font-medium">
      <button
        type="button"
        aria-label={props.fullLabel}
        className="rounded px-1 hover:bg-accent hover:text-foreground"
        onClick={props.onClick}
      >
        {props.label}
      </button>
    </th>
  );
}
