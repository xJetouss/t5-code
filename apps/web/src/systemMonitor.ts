// T5 Code: the desktop app's way to open and choose the OS task manager; absent in a browser.
export interface SystemMonitorApp {
  readonly path: string;
  readonly name: string;
}

export interface SystemMonitorState {
  /** Null opens the first task manager found. */
  readonly selected: SystemMonitorApp | null;
  /** The user's own shell command, used instead of an app. */
  readonly command: string | null;
  readonly apps: readonly SystemMonitorApp[];
}

interface SystemMonitorBridge {
  readonly open: () => Promise<boolean>;
  // An older desktop app can only open it.
  readonly getState?: () => Promise<SystemMonitorState>;
  readonly select?: (path: string | null) => Promise<SystemMonitorState>;
  readonly setCommand?: (command: string) => Promise<SystemMonitorState>;
  readonly pick?: () => Promise<SystemMonitorState>;
}

export function systemMonitorBridge(): SystemMonitorBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { t5SystemMonitor?: SystemMonitorBridge }).t5SystemMonitor;
}
