// T5 Code: prebuilt agents for workflows. Picking one fills the new task's title, prompt and
// schedule; everything stays editable before saving.
import { msg } from "gt-react";

import type { ScheduleMode } from "./scheduledTasksSettings.logic";

export interface WorkflowTemplate {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  readonly scheduleMode: ScheduleMode;
  readonly timeOfDay?: string;
  readonly weekdays?: ReadonlyArray<number>;
  readonly intervalMinutes?: string;
  /** Plan mode: the agent reports and proposes, it does not change files. */
  readonly planOnly?: boolean;
}

export const WORKFLOW_TEMPLATES: ReadonlyArray<WorkflowTemplate> = [
  {
    id: "morning-brief",
    title: msg("Morning brief"),
    description: msg("Weekdays 08:30: what changed in the project since yesterday."),
    prompt:
      "Write a short morning brief for this project: commits and merged pull requests since yesterday, open pull requests waiting for review, failing CI, and the three most important open issues. Use short bullet points.",
    scheduleMode: "fixed",
    timeOfDay: "08:30",
    weekdays: [1, 2, 3, 4, 5],
    planOnly: true,
  },
  {
    id: "issue-triage",
    title: msg("Issue triage"),
    description: msg("Daily 10:00: label, deduplicate and prioritise new issues."),
    prompt:
      "Look at the issues opened in the last 24 hours. For each: suggest labels, link likely duplicates, estimate severity and say who or which area it belongs to. End with a prioritised list.",
    scheduleMode: "fixed",
    timeOfDay: "10:00",
    weekdays: [1, 2, 3, 4, 5],
    planOnly: true,
  },
  {
    id: "dependency-check",
    title: msg("Dependency check"),
    description: msg("Mondays 09:00: outdated and vulnerable packages, with an update plan."),
    prompt:
      "Check this project's dependencies for outdated versions and known vulnerabilities. Group them by risk, say which updates are safe, and propose the exact commands to update the safe ones.",
    scheduleMode: "fixed",
    timeOfDay: "09:00",
    weekdays: [1],
    planOnly: true,
  },
  {
    id: "test-watch",
    title: msg("Test watcher"),
    description: msg("Every 6 hours: run the tests and fix what broke."),
    prompt:
      "Run the project's test suite. If tests fail, find the cause, fix it with the smallest change, run the tests again and summarise what you changed. If everything passes, say so in one line.",
    scheduleMode: "interval",
    intervalMinutes: "360",
  },
  {
    id: "code-review",
    title: msg("Evening code review"),
    description: msg("Weekdays 18:00: review today's changes for bugs."),
    prompt:
      "Review the changes committed today. Look for bugs, missing error handling, security problems and missing tests. List findings by severity with file and line.",
    scheduleMode: "fixed",
    timeOfDay: "18:00",
    weekdays: [1, 2, 3, 4, 5],
    planOnly: true,
  },
  {
    id: "weekly-report",
    title: msg("Weekly report"),
    description: msg("Fridays 16:00: what shipped this week, for the team."),
    prompt:
      "Write a weekly report: features shipped, bugs fixed, pull requests merged, open risks, and next week's focus. Keep it under 300 words and ready to paste into a team channel.",
    scheduleMode: "fixed",
    timeOfDay: "16:00",
    weekdays: [5],
    planOnly: true,
  },
  {
    id: "docs-sync",
    title: msg("Docs in sync"),
    description: msg("Wednesdays 11:00: update the docs where the code changed."),
    prompt:
      "Compare the README and docs with this week's code changes. Update documentation that no longer matches the code, and list what you changed.",
    scheduleMode: "fixed",
    timeOfDay: "11:00",
    weekdays: [3],
  },
  {
    id: "cleanup",
    title: msg("Tidy up"),
    description: msg("Sundays 20:00: dead code, unused files and TODOs."),
    prompt:
      "Find dead code, unused exports and files, and stale TODO comments. Remove what is clearly unused, keep anything uncertain, and summarise the changes.",
    scheduleMode: "fixed",
    timeOfDay: "20:00",
    weekdays: [0],
  },
];
