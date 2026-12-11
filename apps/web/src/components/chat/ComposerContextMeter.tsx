// T5 Code: the chat's context window, always on the right of the composer bar next to the
// provider limit. The ring fills as the conversation uses context; hovering lists the numbers.
import type { ModelSelection, ServerProviderModel } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { TriangleAlertIcon } from "lucide-react";

import { formatContextWindowTokens } from "../../lib/contextWindow";

/** `200k`, `1m`, `128000` as a token count, or null when the value is not a size. */
function parseContextWindowTokens(value: string | undefined): number | null {
  const trimmed = value?.trim() ?? "";
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(trimmed);
  if (match === null) return null;
  const scale = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2] ? 1_000 : 1;
  const tokens = Math.round(Number(match[1]) * scale);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

/** The selected model's declared context window, when its provider reports one. */
export function modelContextWindowTokens(
  selection: Pick<ModelSelection, "model" | "options">,
  models: ReadonlyArray<ServerProviderModel>,
): number | null {
  const explicit = selection.options?.find((option) => option.id === "contextWindow");
  const model = models.find((candidate) => candidate.slug === selection.model);
  const descriptor = model?.capabilities?.optionDescriptors?.find(
    (option) => option.id === "contextWindow",
  );
  const value =
    explicit !== undefined
      ? typeof explicit.value === "string"
        ? explicit.value
        : undefined
      : getProviderOptionCurrentValue(descriptor);
  // T5 Code: without a context-window option, the provider catalog's window for the model.
  return (
    parseContextWindowTokens(typeof value === "string" ? value : undefined) ??
    model?.contextWindowTokens ??
    null
  );
}

/** Shown when the chat already holds more context than the selected model can take. */
export function ContextWindowTooSmallWarning({
  usage,
  modelWindowTokens,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly modelWindowTokens: number | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (modelWindowTokens === null || usage.usedTokens <= modelWindowTokens) return null;
  return (
    <div
      role="status"
      className="mx-3 mb-2 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
    >
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" aria-hidden />
      <span>
        {gt`This model takes ${{ model: formatContextWindowTokens(modelWindowTokens, locale) }} tokens of context, but this chat already has ${{ used: formatContextWindowTokens(usage.usedTokens, locale) }}. Pick a model with a larger context or compact first.`}
      </span>
    </div>
  );
}
