// T5 Code: pick a model from what the first message of a new chat asks for.
import type { TaskRouting } from "@t3tools/contracts";
import { TASK_ROUTING_TASKS } from "@t3tools/contracts";
import { classifyTask } from "@t3tools/shared/taskClassifier";
import { msg } from "gt-react";

import type { ProviderInstanceEntry } from "./providerInstances";

export type RoutingTask = (typeof TASK_ROUTING_TASKS)[number];
export { classifyTask, TASK_ROUTING_TASKS };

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
