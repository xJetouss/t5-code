import { useAtomValue } from "@effect/atom-react";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, plural, part } from "gt-react";
import { Fragment, type ReactNode, use, useState, useSyncExternalStore } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { systemMonitorBridge } from "../../systemMonitor";
import { HiddenThreadContext } from "./backgroundThread";
import { machineLoadItems, type MachineLoadItemId, machineReports } from "./machineLoadItems";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

function systemMonitorOpener(): (() => void) | undefined {
  const monitor = systemMonitorBridge();
  return monitor ? () => void monitor.open() : undefined;
}

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1 && storage.combined !== null) {
    const totalUsed = formatBytes(storage.combined.usedBytes);
    const totalCapacity = formatBytes(storage.combined.totalBytes);
    const totalFree = formatBytes(storage.combined.freeBytes);
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.combined.usedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span
                  dir={disk.displayName === disk.mount ? "ltr" : "auto"}
                  className="truncate text-foreground"
                >
                  {disk.displayName}
                </span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** CPU, memory, disk and graphics card on the machine the thread runs on, colored by whether work there stalls. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const storedItems = useClientSettings((settings) => settings.machineLoadItems);
  const storedOrder = useClientSettings((settings) => settings.machineLoadOrder);
  const items = machineLoadItems({ machineLoadItems: storedItems, machineLoadOrder: storedOrder });
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const pollingActive = !hiddenThread && documentVisible;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  // Only the machine this window runs on can open its task manager.
  const openMonitor = environmentId === primaryEnvironmentId ? systemMonitorOpener() : undefined;
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;
  // Threads are not cores: a processor with 8 cores and 16 threads is sold and known as an 8-core one.
  const cores = snapshot.cpuCoreCount;
  const cpuSize =
    cores === undefined
      ? gt`${plural(
          { count: snapshot.cpuCount },
          {
            one: part`${{ count: snapshot.cpuCount }} thread`,
            other: part`${{ count: snapshot.cpuCount }} threads`,
          },
        )}`
      : gt`${plural(
          { count: cores },
          { one: part`${{ count: cores }} core`, other: part`${{ count: cores }} cores` },
        )}`;
  const gpus = snapshot.gpus ?? [];
  // Numbered only when there is more than one; the tooltip names each.
  const gpuLabel = (label: string, index: number) =>
    gpus.length > 1 ? `${label} ${index + 1}` : label;
  const temperatureTone = (celsius: number): UsageTone =>
    celsius >= 95 ? "error" : celsius >= 85 ? "warning" : null;
  const rows: Record<MachineLoadItemId, ReactNode> = {
    cpu: (
      <UsageRow
        label={gt({ context: "machine load row label" })`CPU`}
        fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
        tone={cpuTone}
        muted
        onActivate={openMonitor}
        value={
          snapshot.cpuUtilization === null
            ? gt`Unavailable`
            : `${percentOf(snapshot.cpuUtilization)}%`
        }
        tooltip={
          <span className="text-foreground">
            {cpuTone === null
              ? [snapshot.cpuModel, cpuSize].filter(Boolean).join(" · ")
              : gt`Some tasks are waiting for a free CPU.`}
          </span>
        }
      />
    ),
    cpuTemperature:
      snapshot.cpuTemperatureC === undefined ? null : (
        <UsageRow
          label={gt({ context: "machine load row label, keep it short" })`CPU temp`}
          fill={Math.min(100, Math.max(0, snapshot.cpuTemperatureC))}
          tone={temperatureTone(snapshot.cpuTemperatureC)}
          muted
          onActivate={openMonitor}
          value={`${snapshot.cpuTemperatureC} °C`}
          tooltip={
            <span className="text-foreground">{snapshot.cpuModel ?? gt`CPU temperature`}</span>
          }
        />
      ),
    memory: (
      <UsageRow
        label={gt({ context: "machine load row label" })`Memory`}
        fill={
          snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
        }
        tone={toneOf(pressure?.memory)}
        muted
        onActivate={openMonitor}
        value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
        tooltip={
          <span className="text-foreground">
            {pressure?.memory === undefined || pressure.memory === "none"
              ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
              : gt`Agents keep waiting while the system frees up memory.`}
          </span>
        }
      />
    ),
    gpu: gpus.map((gpu, index) => (
      <UsageRow
        // oxlint-disable-next-line react/no-array-index-key -- two equal cards share a name.
        key={index}
        label={gpuLabel(gt({ context: "machine load row label" })`GPU`, index)}
        fill={gpu.utilization === null ? null : percentOf(gpu.utilization)}
        tone={null}
        muted
        onActivate={openMonitor}
        value={gpu.utilization === null ? gt`Unavailable` : `${percentOf(gpu.utilization)}%`}
        tooltip={<span className="text-foreground">{gpu.name}</span>}
      />
    )),
    gpuTemperature: gpus.map((gpu, index) =>
      gpu.temperatureC === undefined ? null : (
        <UsageRow
          // oxlint-disable-next-line react/no-array-index-key -- two equal cards share a name.
          key={index}
          label={gpuLabel(
            gt({ context: "machine load row label, keep it short" })`GPU temp`,
            index,
          )}
          fill={Math.min(100, Math.max(0, gpu.temperatureC))}
          tone={temperatureTone(gpu.temperatureC)}
          muted
          onActivate={openMonitor}
          value={`${gpu.temperatureC} °C`}
          tooltip={<span className="text-foreground">{gpu.name}</span>}
        />
      ),
    ),
    gpuMemory: gpus.map((gpu, index) => (
      <UsageRow
        // oxlint-disable-next-line react/no-array-index-key -- two equal cards share a name.
        key={index}
        label={gpuLabel(
          gt({ context: "machine load row label: graphics card memory, keep it short" })`VRAM`,
          index,
        )}
        fill={
          gpu.memoryTotalBytes > 0 ? percentOf(gpu.memoryUsedBytes / gpu.memoryTotalBytes) : null
        }
        tone={null}
        muted
        onActivate={openMonitor}
        value={`${formatBytes(gpu.memoryUsedBytes)} / ${formatBytes(gpu.memoryTotalBytes)}`}
        tooltip={<span className="text-foreground">{gpu.name}</span>}
      />
    )),
    disk:
      storage === null ? null : (
        <UsageRow
          label={gt({ context: "machine load row label" })`Disk`}
          fill={storage.primary.usedPercent}
          tone={toneOf(pressure?.disk)}
          muted
          onActivate={openMonitor}
          value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
          ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
          tooltip={
            <DiskTooltip
              storage={storage}
              diskPressure={pressure?.disk}
              pressureFreeBytes={pressure?.diskFreeBytes}
            />
          }
        />
      ),
    diskIo:
      ioTone === null ? null : (
        <UsageRow
          label={gt({ context: "machine load row label" })`Disk I/O`}
          fill={null}
          tone={ioTone}
          value={
            ioTone === "error"
              ? gt({ context: "disk I/O wait time" })`High wait time`
              : gt({ context: "disk I/O wait time" })`Elevated wait time`
          }
          description={[ioDetail]}
          tooltip={ioDetail}
          onActivate={openMonitor}
        />
      ),
  };
  const shown = items.filter((item) => item.visible && machineReports(snapshot, item.id));
  if (shown.length === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        {shown.map((item) => (
          <Fragment key={item.id}>{rows[item.id]}</Fragment>
        ))}
      </div>
    </ThreadDetailsSection>
  );
}
