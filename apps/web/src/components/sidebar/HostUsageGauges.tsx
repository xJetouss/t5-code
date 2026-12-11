// T5 Code: GPU and RAM load of the machine T5 runs on, as two small ring gauges above the sidebar.
// Clicking a gauge opens the task manager. GPU shows only where the server can read one (NVIDIA via nvidia-smi); otherwise CPU takes its place.
import { useGT, useMessages } from "gt-react";
import { CpuIcon, MemoryStickIcon, MonitorIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const GIB = 1024 ** 3;

/** Opens the system's task manager (Electron only; the desktop shell knows this link). */
function openTaskManager() {
  void ensureLocalApi()
    .shell.openExternal("t5:task-manager")
    .catch(() => undefined);
}

function Ring({ value }: { readonly value: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const tone = value >= 0.9 ? "text-error" : value >= 0.75 ? "text-warning" : "text-foreground/80";
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90" aria-hidden>
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="2.25"
        className="stroke-foreground/15"
      />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeDasharray={`${circumference * Math.min(1, Math.max(0, value))} ${circumference}`}
        className={cn("stroke-current transition-[stroke-dasharray] duration-500", tone)}
      />
    </svg>
  );
}

function Gauge(props: {
  readonly icon: typeof CpuIcon;
  readonly value: number;
  readonly label: string;
}) {
  const Icon = props.icon;
  return (
    <SharedTooltipTrigger
      side="bottom"
      label={props.label}
      render={
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 rounded-sm tabular-nums hover:text-sidebar-foreground"
          aria-label={props.label}
          onClick={openTaskManager}
        />
      }
    >
      <Icon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" aria-hidden />
      <Ring value={props.value} />
      <span>{Math.round(props.value * 100)} %</span>
    </SharedTooltipTrigger>
  );
}

export function HostUsageGauges({ className }: { readonly className?: string }) {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.hostResources({ environmentId, input: {} }),
    resolve,
  );
  const host = query.data;
  if (!host || host.totalMemoryBytes <= 0) return null;
  const ramUsed = 1 - host.availableMemoryBytes / host.totalMemoryBytes;
  const gpu = host.gpus?.[0];
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  return (
    <div
      className={cn(
        "flex items-center gap-3 px-2 text-xs font-medium text-sidebar-muted-foreground",
        className,
      )}
    >
      {gpu ? (
        <Gauge
          icon={MonitorIcon}
          value={gpu.utilization ?? gpu.memoryUsedBytes / gpu.memoryTotalBytes}
          label={gt`GPU ${{ name: gpu.name }}: ${{ load: Math.round((gpu.utilization ?? 0) * 100) }} % load, ${{ used: gb(gpu.memoryUsedBytes) }} of ${{ total: gb(gpu.memoryTotalBytes) }} GB video memory`}
        />
      ) : host.cpuUtilization !== null ? (
        <Gauge
          icon={CpuIcon}
          value={host.cpuUtilization}
          label={gt`CPU: ${{ load: Math.round(host.cpuUtilization * 100) }} % across ${{ count: host.cpuCount }} cores`}
        />
      ) : null}
      <Gauge
        icon={MemoryStickIcon}
        value={ramUsed}
        label={gt`RAM: ${{ used: gb(host.totalMemoryBytes - host.availableMemoryBytes) }} of ${{ total: gb(host.totalMemoryBytes) }} GB in use`}
      />
    </div>
  );
}
