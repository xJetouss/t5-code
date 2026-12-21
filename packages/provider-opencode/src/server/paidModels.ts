/* oxlint-disable effecttsgo/node-builtin-import -- a tiny cache beside the relay, outside Effect */
// T5 Code: models an API refused with "payment required" or "subscription only", per API base URL,
// so "free models only" hides them even when the listing called them free. Model ids only.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const paidModelsFile = () =>
  NodePath.join(
    process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
    "caches",
    "custom-provider-paid-models.json",
  );

let paidModels: Map<string, Set<string>> | undefined;

const baseKey = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, "").toLowerCase();

function readPaidModels(): Map<string, Set<string>> {
  if (paidModels) return paidModels;
  paidModels = new Map();
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(paidModelsFile(), "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [base, ids] of Object.entries(parsed as Record<string, unknown>)) {
        if (Array.isArray(ids)) {
          paidModels.set(base, new Set(ids.filter((id): id is string => typeof id === "string")));
        }
      }
    }
  } catch {
    // Nothing learned yet.
  }
  return paidModels;
}

/** An upstream answer that says the model needs a paid plan, whatever the status code. */
export function isPaymentRequiredResponse(status: number, body: string): boolean {
  if (status === 402) return true;
  return status >= 400 && /payment required|subscription/i.test(body);
}

export function rememberPaidModel(baseUrl: string, modelId: string): void {
  const all = readPaidModels();
  const key = baseKey(baseUrl);
  const ids = all.get(key) ?? new Set<string>();
  if (ids.has(modelId)) return;
  ids.add(modelId);
  all.set(key, ids);
  try {
    NodeFS.mkdirSync(NodePath.dirname(paidModelsFile()), { recursive: true });
    NodeFS.writeFileSync(
      paidModelsFile(),
      JSON.stringify(
        Object.fromEntries([...all].map(([base, set]) => [base, [...set].toSorted()])),
        null,
        2,
      ),
    );
  } catch {
    // Remembered in memory for this run.
  }
}

/** Model ids this API refused for want of payment. */
export function knownPaidModels(baseUrl: string): ReadonlySet<string> {
  return readPaidModels().get(baseKey(baseUrl)) ?? new Set();
}
