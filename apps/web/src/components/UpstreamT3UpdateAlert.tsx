// @effect-diagnostics globalTimers:off
// T5 Code: pop-up when T3 Code has a newer stable release than the one T5 Code is based on.
// Off by default; turned on in Settings → General.
import { T, Var } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import {
  fetchLatestT3Release,
  isNewerVersion,
  T3_BASE_VERSION,
  type UpstreamT3Release,
} from "../upstreamT3Version";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const SKIPPED_KEY = "t5.upstreamT3UpdateAlert.skippedVersion";

function readSkipped(): string | null {
  try {
    return localStorage.getItem(SKIPPED_KEY);
  } catch {
    return null;
  }
}

export function UpstreamT3UpdateAlert() {
  const enabled = useClientSettings((settings) => settings.upstreamT3UpdateAlert);
  const [release, setRelease] = useState<UpstreamT3Release | null>(null);
  const [open, setOpen] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub's release API on a timer while the alert is on
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const check = async () => {
      const latest = await fetchLatestT3Release();
      if (cancelled || !latest) return;
      if (!isNewerVersion(latest.version, T3_BASE_VERSION)) return;
      if (readSkipped() === latest.version) return;
      setRelease(latest);
      setOpen(true);
    };
    void check();
    const timer = setInterval(() => void check(), CHECK_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);

  const skip = () => {
    if (release) {
      try {
        localStorage.setItem(SKIPPED_KEY, release.version);
      } catch {
        // Not remembered; it asks again next time.
      }
    }
    setOpen(false);
  };

  return (
    <AlertDialog open={enabled && open && release !== null} onOpenChange={setOpen}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>New T3 Code version available</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              T3 Code <Var>{release?.version ?? ""}</Var> is out. T5 Code is still based on T3 Code{" "}
              <Var>{T3_BASE_VERSION}</Var>.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="ghost" onClick={skip}>
            <T>Skip this version</T>
          </Button>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Later</T>
          </AlertDialogClose>
          <Button
            onClick={() => {
              if (release) window.open(release.url, "_blank", "noopener,noreferrer");
              setOpen(false);
            }}
          >
            <T>Show release</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
