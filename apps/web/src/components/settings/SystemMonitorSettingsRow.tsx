// T5 Code: which app a click on the CPU, memory and disk rows opens.
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { systemMonitorBridge, type SystemMonitorState } from "../../systemMonitor";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Paths are absolute, so none of these can be one.
const AUTOMATIC = "automatic";
const OTHER_APP = "other-app";
const COMMAND = "command";

export function SystemMonitorSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [state, setState] = useState<SystemMonitorState | null>(null);
  // Chosen in the menu, but nothing is saved until a command is typed.
  const [enteringCommand, setEnteringCommand] = useState(false);
  const supported = systemMonitorBridge()?.getState !== undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the choice and the installed apps from the desktop process once per mount.
  useEffect(() => {
    let active = true;
    void systemMonitorBridge()
      ?.getState?.()
      .then(
        (next) => {
          if (active) setState(next);
        },
        () => undefined,
      );
    return () => {
      active = false;
    };
  }, []);

  if (!supported) return null;

  const apply = (request: Promise<SystemMonitorState> | undefined) => {
    void request?.then(
      (next) => {
        setState(next);
        setEnteringCommand(false);
      },
      () => {
        toastManager.add(
          stackedThreadToast({ type: "error", title: gt`Couldn't change the task manager` }),
        );
      },
    );
  };
  const change = (value: string) => {
    setEnteringCommand(value === COMMAND);
    if (value === COMMAND) return;
    const bridge = systemMonitorBridge();
    apply(
      value === OTHER_APP ? bridge?.pick?.() : bridge?.select?.(value === AUTOMATIC ? null : value),
    );
  };

  const command = state?.command ?? null;
  const usesCommand = enteringCommand || command !== null;
  const selected = state?.selected ?? null;
  const apps = state?.apps ?? [];
  // An app picked by hand is not in the list of found ones.
  const options =
    selected === null || apps.some((app) => app.path === selected.path)
      ? apps
      : [selected, ...apps];

  return (
    <SettingsRow
      {...setting("task-manager")}
      description={<T>The app or command that opens when you click CPU, memory or disk usage.</T>}
      resetAction={
        selected !== null || usesCommand ? (
          <SettingResetButton
            ariaLabel={gt`Reset task manager to default`}
            onClick={() => change(AUTOMATIC)}
          />
        ) : null
      }
      control={
        <Select
          value={usesCommand ? COMMAND : (selected?.path ?? AUTOMATIC)}
          disabled={state === null}
          onValueChange={(value) => {
            if (value) change(value);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Task manager`}>
            <SelectValue>
              {usesCommand
                ? gt({ context: "task manager app choice" })`Command…`
                : (selected?.name ?? gt({ context: "task manager app choice" })`Automatic`)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value={AUTOMATIC}>
              {gt({ context: "task manager app choice" })`Automatic`}
            </SelectItem>
            {options.map((app) => (
              <SelectItem hideIndicator key={app.path} value={app.path}>
                {app.name}
              </SelectItem>
            ))}
            <SelectItem hideIndicator value={OTHER_APP}>
              {gt`Other app…`}
            </SelectItem>
            <SelectItem hideIndicator value={COMMAND}>
              {gt({ context: "task manager app choice" })`Command…`}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    >
      {usesCommand ? (
        <div className="mt-3 grid gap-1.5 pb-3">
          <DraftInput
            nativeInput
            size="sm"
            className="w-full"
            aria-label={gt`Task manager command`}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- A shell command.
            placeholder="xdg-terminal-exec btop"
            autoCapitalize="none"
            autoFocus={enteringCommand}
            spellCheck={false}
            value={command ?? ""}
            onCommit={(next) => apply(systemMonitorBridge()?.setCommand?.(next))}
          />
          <p className="text-xs text-muted-foreground">
            <T>Runs in your shell. A terminal program needs its terminal in the command.</T>
          </p>
        </div>
      ) : null}
    </SettingsRow>
  );
}
