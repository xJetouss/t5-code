import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  CodeXmlIcon,
  CpuIcon,
  GiftIcon,
  MessageCircleIcon,
  SettingsIcon,
  StoreIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useOpenTabKey } from "../../hooks/useOpenTabKey";
import { isHomeDraftOpen } from "../../homeDraft";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { cn } from "../../lib/utils";
import { PAGE_TAB_PREFIX, useThreadTabsStore } from "../../threadTabsStore";
import { APP_BASE_NAME } from "../../branding";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      {/* One row that never wraps: on a narrow sidebar the brand shrinks first, so the Threads and
          Chats toggle stays visible (a wrapped row was clipped away, which hid Chats). */}
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-nowrap items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          <div className="ms-auto hidden shrink-0 items-center md:flex">
            {isElectron ? (
              <>
                <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
                <HistoryNavigationButton
                  direction="forward"
                  onBackdrop={backdropVariant !== null}
                />
                <span className="mx-0.5 h-4 w-px bg-border" aria-hidden />
              </>
            ) : null}
            <TitlebarModeToggle />
          </div>
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark onBackdrop={false} />
        {isElectron ? (
          <div className="w-[calc(2*var(--workspace-titlebar-control-size)+0.5rem)]" />
        ) : null}
        <TitlebarModeToggleView active="code" />
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-xs"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

const TITLEBAR_MODES = {
  code: { to: "/", icon: CodeXmlIcon },
  chats: { to: "/chats", icon: MessageCircleIcon },
} as const;

type TitlebarMode = keyof typeof TITLEBAR_MODES;

/** T5 Code: the Threads and Chats switch beside the history arrows. */
function TitlebarModeToggle() {
  const navigate = useNavigate();
  const openTabKey = useOpenTabKey();
  const active = useLocation({
    select: (location): TitlebarMode => (location.pathname.startsWith("/chats") ? "chats" : "code"),
  });
  return (
    <TitlebarModeToggleView
      active={active}
      onSelect={(mode) => {
        const tabs = useThreadTabsStore.getState();
        // With tabs or a split, only the active pane's tab swaps; the other panes stay as they are.
        if (tabs.enabled || tabs.panes.length > 1) {
          openTabKey(tabs.switchMode(mode));
          return;
        }
        void navigate({ to: TITLEBAR_MODES[mode].to });
      }}
      onMiddleClick={(mode) => {
        const tabs = useThreadTabsStore.getState();
        if (tabs.enabled && mode === "chats") {
          tabs.openInBackground(`${PAGE_TAB_PREFIX}${TITLEBAR_MODES[mode].to}`);
          return;
        }
        tabs.requestNewTab();
        void navigate({ to: TITLEBAR_MODES[mode].to });
      }}
    />
  );
}

function TitlebarModeToggleView(props: {
  readonly active: TitlebarMode;
  readonly onSelect?: (mode: TitlebarMode) => void;
  readonly onMiddleClick?: (mode: TitlebarMode) => void;
}) {
  const gt = useGT();
  const labels: Record<TitlebarMode, string> = { code: gt`Threads`, chats: gt`Chats` };
  return (
    <div
      role="group"
      aria-label={gt`Threads or chats`}
      className="ms-1 flex h-7 shrink-0 items-center gap-0.5 rounded-lg border border-border/70 p-0.5 [-webkit-app-region:no-drag]"
    >
      {(["chats", "code"] as const).map((mode) => {
        const Icon = TITLEBAR_MODES[mode].icon;
        const selected = props.active === mode;
        return (
          <SharedTooltipTrigger
            key={mode}
            label={labels[mode]}
            side="bottom"
            render={
              <button
                type="button"
                aria-label={labels[mode]}
                aria-pressed={selected}
                className={cn(
                  "flex size-6 items-center justify-center rounded-md outline-hidden transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected
                    ? "bg-foreground/10 text-foreground"
                    : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                )}
                onClick={() => props.onSelect?.(mode)}
                onMouseDown={(event) => {
                  // Stops the browser's middle-click autoscroll.
                  if (event.button === 1) event.preventDefault();
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  props.onMiddleClick?.(mode);
                }}
              />
            }
          >
            <Icon className={cn("size-3.5 shrink-0", selected && "text-primary")} aria-hidden />
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const router = useRouter();
  return (
    <Link
      aria-label={gt`T5 Code home`}
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 w-fit min-w-0 shrink items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      onClick={(event) => {
        // Modified clicks open another tab or window.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Home would replace itself with this same draft, leaving a duplicate Back stop.
        if (isHomeDraftOpen(router)) event.preventDefault();
      }}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark(_props: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center text-sm font-medium tracking-tight">
      <T3Wordmark aria-hidden className="h-[1cap] w-auto shrink-0" />
      <span className="ms-1.5 truncate">
        {APP_BASE_NAME.replace(/^T5\s*/, "").replace(/\s*Electron$/, "")}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isWrappedUnopened = useWrappedUnopened();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };

  const handleLocalModelsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings/local-models" });
  };

  const handleMarketClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings/mcp" });
  };

  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={handleSettingsClick}
          />
          <SidebarUtilityItem
            icon={<ChartNoAxesColumnIcon />}
            label={gt`Usage`}
            onClick={handleUsageClick}
          />
          <SidebarUtilityItem
            icon={<CpuIcon />}
            label={gt`Local models`}
            onClick={handleLocalModelsClick}
          />
          <SidebarUtilityItem
            icon={<StoreIcon />}
            label={gt`T5 Market`}
            onClick={handleMarketClick}
          />
          <SidebarUtilityItem
            icon={
              <>
                <GiftIcon />
                {isWrappedUnopened ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Wrapped 2026`}
            onClick={handleWrappedClick}
          />
        </>
      )}
      <SidebarThreadUndoNotice />
      <SidebarHostPressureWarning />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
