// T5 Code: the workflow calendar, a full page next to the sidebar. A week as a time grid, Monday
// to Sunday, with every scheduled task at the hour it runs, in its own colour, with the model
// that runs it; repeating and webhook workflows sit beside it. Any agent can make workflows: in
// Settings, with /workflow in a chat, or through its scheduled-task tool.
import { useAtomValue } from "@effect/atom-react";
import type { ScheduledTask } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale } from "gt-react";
import {
  BotIcon,
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  RepeatIcon,
  WebhookIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { WorkspaceFullPage } from "../WorkspaceFullPage";

const calendarTasksAtom = environmentAtomList("web-workflow-calendar", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

/** Monday first; the schema counts 0 as Sunday. */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
const HOUR_HEIGHT = 44;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** A colour per task, stable across renders. */
const TONES = [
  "border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-200",
  "border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-200",
  "border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-200",
  "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200",
  "border-rose-500/40 bg-rose-500/12 text-rose-700 dark:text-rose-200",
  "border-teal-500/40 bg-teal-500/12 text-teal-700 dark:text-teal-200",
  "border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200",
] as const;

function toneOf(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return TONES[Math.abs(hash) % TONES.length] ?? TONES[0];
}

interface CalendarEntry {
  readonly task: ScheduledTask;
  readonly time: string;
}

function startOfWeek(now: Date): Date {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return day;
}

/** Which weekdays (0 = Sunday) a task runs on in the given week, and at what time. */
function calendarEntries(
  tasks: ReadonlyArray<ScheduledTask>,
  weekStart: Date,
): { readonly byDay: Map<number, CalendarEntry[]>; readonly repeating: ScheduledTask[] } {
  const byDay = new Map<number, CalendarEntry[]>(WEEK.map((day) => [day, []]));
  const repeating: ScheduledTask[] = [];
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 7);
  for (const task of tasks) {
    const schedule = task.schedule;
    if (schedule.type === "fixed_time") {
      const days = schedule.weekdays && schedule.weekdays.length > 0 ? schedule.weekdays : WEEK;
      for (const day of days) byDay.get(day)?.push({ task, time: schedule.timeOfDay });
    } else if (schedule.type === "once") {
      const at = new Date(schedule.runAt);
      if (at >= weekStart && at < weekEnd) {
        const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
        byDay.get(at.getDay())?.push({ task, time });
      }
    } else if (schedule.type === "interval") {
      repeating.push(task);
      // Every few hours or longer: each run also sits in the grid at the time it happens.
      const anchorIso = task.nextRunAt ?? task.lastRunAt;
      if (schedule.everyMs < 3 * 3_600_000 || anchorIso === null) continue;
      const anchor = new Date(anchorIso).getTime();
      const steps = Math.ceil((weekStart.getTime() - anchor) / schedule.everyMs);
      for (
        let at = anchor + steps * schedule.everyMs;
        at < weekEnd.getTime();
        at += schedule.everyMs
      ) {
        const date = new Date(at);
        const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
        byDay.get(date.getDay())?.push({ task, time });
      }
    } else {
      repeating.push(task);
    }
  }
  return { byDay, repeating };
}

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function everyLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours} h` : `${hours.toFixed(1)} h`;
}

function TaskBlock({ entry }: { readonly entry: CalendarEntry }) {
  const top = (minutesOf(entry.time) / 60) * HOUR_HEIGHT;
  return (
    <Link
      to="/settings/scheduled-tasks"
      style={{ top, minHeight: HOUR_HEIGHT - 6 }}
      className={cn(
        "absolute inset-x-1 flex flex-col gap-0.5 overflow-hidden rounded-md border px-1.5 py-1 text-xs shadow-xs/5 transition-colors hover:brightness-110",
        toneOf(entry.task.id),
        !entry.task.enabled && "opacity-45",
      )}
    >
      <span className="flex items-center gap-1 font-medium">
        <span className="tabular-nums opacity-80">{entry.time}</span>
        <span className="truncate">{entry.task.title}</span>
      </span>
      <span className="truncate opacity-75">{entry.task.modelSelection.model}</span>
    </Link>
  );
}

export function WorkflowCalendarPage() {
  const gt = useGT();
  const locale = useLocale();
  const environmentIds = useConnectedEnvironmentIds();
  const queries = useAtomValue(calendarTasksAtom(environmentIdsKey(environmentIds)));
  const tasks = queries.flatMap((query) => AsyncResult.getOrElse(query, () => null)?.tasks ?? []);
  // The minute tick (an ISO time) keeps "today" and the now line right without reading the clock in render.
  const now = new Date(useNowMinute());
  const [weekOffset, setWeekOffset] = useState(0);
  const weekStart = startOfWeek(now);
  weekStart.setDate(weekStart.getDate() + weekOffset * 7);
  const { byDay, repeating } = calendarEntries(tasks, weekStart);
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const dayNumber = new Intl.DateTimeFormat(locale, { day: "numeric" });
  const monthLabel = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" });
  const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT;
  return (
    <WorkspaceFullPage
      icon={<CalendarDaysIcon className="size-4" aria-hidden />}
      title={gt`Workflows`}
      actions={
        <Button size="xs" render={<Link to="/settings/scheduled-tasks" />}>
          <PlusIcon className="size-3.5" aria-hidden />
          {gt`New workflow`}
        </Button>
      }
    >
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-lg font-semibold">{monthLabel.format(weekStart)}</h2>
        <Button size="xs" variant="outline" onClick={() => setWeekOffset(0)}>
          {gt`Today`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Previous week`}
          onClick={() => setWeekOffset((offset) => offset - 1)}
        >
          <ChevronLeftIcon className="size-4" aria-hidden />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Next week`}
          onClick={() => setWeekOffset((offset) => offset + 1)}
        >
          <ChevronRightIcon className="size-4" aria-hidden />
        </Button>
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="overflow-hidden rounded-xl border">
          <div className="grid grid-cols-[3rem_repeat(7,minmax(0,1fr))] border-b bg-muted/40">
            <span />
            {WEEK.map((day, index) => {
              const date = new Date(weekStart);
              date.setDate(date.getDate() + index);
              const today = date.toDateString() === now.toDateString();
              return (
                <div key={day} className="flex flex-col items-center gap-0.5 py-2 text-xs">
                  <span className="text-muted-foreground">{dayName.format(date)}</span>
                  <span
                    className={cn(
                      "flex size-7 items-center justify-center rounded-full text-sm font-medium tabular-nums",
                      today && "bg-primary text-primary-foreground",
                    )}
                  >
                    {dayNumber.format(date)}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="relative max-h-[36rem] overflow-y-auto">
            <div
              className="grid grid-cols-[3rem_repeat(7,minmax(0,1fr))]"
              style={{ height: HOUR_HEIGHT * 24 }}
            >
              <div className="relative">
                {HOURS.map((hour) => (
                  <span
                    key={hour}
                    style={{ top: hour * HOUR_HEIGHT - 6 }}
                    className="absolute end-1.5 text-3xs text-muted-foreground tabular-nums"
                  >
                    {hour === 0 ? "" : `${String(hour).padStart(2, "0")}:00`}
                  </span>
                ))}
              </div>
              {WEEK.map((day, index) => {
                const date = new Date(weekStart);
                date.setDate(date.getDate() + index);
                const today = date.toDateString() === now.toDateString();
                return (
                  <div
                    key={day}
                    className={cn("relative border-s", today && "bg-primary/4")}
                    style={{
                      backgroundImage: `repeating-linear-gradient(to bottom, transparent 0, transparent ${HOUR_HEIGHT - 1}px, var(--border) ${HOUR_HEIGHT - 1}px, var(--border) ${HOUR_HEIGHT}px)`,
                    }}
                  >
                    {(byDay.get(day) ?? []).map((entry) => (
                      <TaskBlock key={`${entry.task.id}:${entry.time}`} entry={entry} />
                    ))}
                    {today ? (
                      <span
                        style={{ top: nowTop }}
                        className="pointer-events-none absolute inset-x-0 h-0.5 bg-destructive"
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        <aside className="flex flex-col gap-3">
          <h3 className="flex items-center gap-1.5 text-sm font-medium">
            <RepeatIcon className="size-3.5" aria-hidden />
            {gt`Repeating and on events`}
          </h3>
          {repeating.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt`Workflows that repeat or run on a webhook show up here.`}
            </p>
          ) : (
            repeating.map((task) => (
              <Link
                key={task.id}
                to="/settings/scheduled-tasks"
                className={cn(
                  "flex flex-col gap-0.5 rounded-lg border px-3 py-2 text-xs hover:brightness-110",
                  toneOf(task.id),
                  !task.enabled && "opacity-45",
                )}
              >
                <span className="flex items-center gap-1.5 font-medium">
                  {task.schedule.type === "interval" ? (
                    <RepeatIcon className="size-3" aria-hidden />
                  ) : (
                    <WebhookIcon className="size-3" aria-hidden />
                  )}
                  <span className="truncate">{task.title}</span>
                </span>
                <span className="opacity-75">
                  {task.schedule.type === "interval"
                    ? gt`every ${{ interval: everyLabel(task.schedule.everyMs) }}`
                    : gt`Webhook`}{" "}
                  · {task.modelSelection.model}
                </span>
              </Link>
            ))
          )}
          <Link
            to="/settings/scheduled-tasks"
            className="flex flex-col gap-0.5 rounded-lg border border-dashed px-3 py-2 text-xs hover:bg-accent"
          >
            <span className="flex items-center gap-1.5 font-medium">
              <BotIcon className="size-3.5" aria-hidden />
              {gt`Prebuilt agents`}
            </span>
            <span className="text-muted-foreground">
              {gt`Morning brief, issue triage, dependency check, test watcher, code review and more: New task, then pick one.`}
            </span>
          </Link>
          {tasks.length === 0 ? (
            <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
              {gt`No workflows yet. Add one with New workflow, type /workflow in a chat, or ask any agent, for example: every Monday at 13:00, summarize open issues.`}
            </p>
          ) : null}
        </aside>
      </div>
    </WorkspaceFullPage>
  );
}
