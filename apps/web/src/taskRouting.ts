// T5 Code: pick a model from what the first message of a new chat asks for.
import type { TaskRouting } from "@t3tools/contracts";
import { TASK_ROUTING_TASKS } from "@t3tools/contracts";
import { msg } from "gt-react";

import type { ProviderInstanceEntry } from "./providerInstances";

export type RoutingTask = (typeof TASK_ROUTING_TASKS)[number];
export { TASK_ROUTING_TASKS };

export const ROUTING_TASK_LABELS: Record<RoutingTask, { label: string; hint: string }> = {
  coding: { label: msg("Coding"), hint: msg("Write or change code, build features, scripts.") },
  debugging: {
    label: msg("Debugging"),
    hint: msg("Errors, crashes, failing tests, things that broke."),
  },
  reasoning: {
    label: msg("Reasoning"),
    hint: msg("Why questions, maths, logic, careful analysis."),
  },
  planning: {
    label: msg("Planning"),
    hint: msg("Plans, architecture, designs, step-by-step ideas."),
  },
  review: { label: msg("Review"), hint: msg("Check code or text, pull requests, audits.") },
  writing: { label: msg("Writing"), hint: msg("Texts, e-mails, docs, summaries, translations.") },
  research: {
    label: msg("Research"),
    hint: msg("Find things out, compare options, look up docs."),
  },
  quick: { label: msg("Quick questions"), hint: msg("Short questions with a short answer.") },
  other: {
    label: msg("Other / fallback"),
    hint: msg("Everything else. Also used when a provider's API fails."),
  },
};

// English and German keywords; the first matching task wins, so specific ones come first.
const RULES: ReadonlyArray<readonly [RoutingTask, RegExp]> = [
  [
    "debugging",
    /\b(bugs?|errors?|fehler|exceptions?|stack ?traces?|traceback|crash\w*|broken|kaputt|debug\w*|fix(es|ing)?|behebe?n?|failing|fails?|schlägt fehl|geht nicht|funktioniert nicht|doesn'?t work|not working)\b/i,
  ],
  [
    "review",
    /\b(review\w*|code ?review|überprüf\w*|prüf\w*|audit\w*|pull request|\bpr\b|feedback zu)\b/i,
  ],
  [
    "planning",
    /\b(plan\w*|roadmap|architect\w*|architektur|konzept\w*|design\w* (a|an|the|ein|eine)|step[- ]by[- ]step|schritt für schritt|strateg\w*)\b/i,
  ],
  [
    "coding",
    /\b(code|coding|implement\w*|programm\w*|function|funktion|class|klasse|refactor\w*|script|component|komponente|endpoint|typescript|javascript|python|rust|java|golang|sql|regex|unit ?tests?|build|compile|kompilier\w*|feature|app)\b/i,
  ],
  [
    "reasoning",
    /\b(why|warum|wieso|weshalb|prove|beweis\w*|math\w*|calculat\w*|berechne\w*|logi[ck]\w*|analy[sz]\w*|reason\w*|think through|durchdenk\w*)\b/i,
  ],
  [
    "research",
    /\b(research\w*|recherch\w*|find out|herausfinden|sources?|quellen|look up|nachschlagen|compare|vergleich\w*|documentation|dokumentation|which is better|was ist besser)\b/i,
  ],
  [
    "writing",
    /\b(write|schreib\w*|e-?mail|essay|letter|brief|translat\w*|übersetz\w*|summar\w*|zusammenfass\w*|blog|readme|text für|formulier\w*|rewrite|umschreib\w*)\b/i,
  ],
];

/** The kind of task a message describes. */
export function classifyTask(prompt: string): RoutingTask {
  const text = prompt.trim();
  for (const [task, pattern] of RULES) {
    if (pattern.test(text)) return task;
  }
  const words = text.split(/\s+/).filter(Boolean).length;
  return words > 0 && words <= 12 ? "quick" : "other";
}

export interface RoutedModel {
  readonly task: RoutingTask;
  readonly entry: ProviderInstanceEntry;
  readonly model: string;
}

function usableRoute(
  routing: TaskRouting,
  task: RoutingTask,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): Omit<RoutedModel, "task"> | null {
  const route = routing.routes.find((candidate) => candidate.task === task);
  if (!route) return null;
  const entry = entries.find(
    (candidate) => candidate.instanceId === route.instanceId && candidate.enabled,
  );
  if (!entry || !entry.models.some((model) => model.slug === route.model)) return null;
  return { entry, model: route.model };
}

/** The model routing picks for this message: its task's model, else the "other" model. */
export function routeForPrompt(
  prompt: string,
  routing: TaskRouting | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): RoutedModel | null {
  if (!routing?.enabled) return null;
  const task = classifyTask(prompt);
  const routed = usableRoute(routing, task, entries) ?? usableRoute(routing, "other", entries);
  return routed ? { task, ...routed } : null;
}
