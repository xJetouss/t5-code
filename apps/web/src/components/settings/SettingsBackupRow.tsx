// T5 Code: export and import every setting, API key and this device's preferences as one
// password-protected `.t5code` file.
import { T, useGT } from "gt-react";
import { DownloadIcon, UploadIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const MIN_PASSPHRASE = 8;
// Sign-ins and pairing belong to this device; a backup never carries them to another one.
const PRIVATE_KEY = /auth|token|session|pair|credential|clerk|bearer|secret/i;
const MAX_ENTRY_CHARS = 512 * 1024;

/** This device's preferences: theme, tabs, panes and other local choices. */
function readClientState(): Record<string, string> {
  const state: Record<string, string> = {};
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key === null || PRIVATE_KEY.test(key)) continue;
    const value = localStorage.getItem(key);
    if (value !== null && value.length <= MAX_ENTRY_CHARS) state[key] = value;
  }
  return state;
}

function writeClientState(state: Readonly<Record<string, string>>) {
  for (const [key, value] of Object.entries(state)) {
    if (!PRIVATE_KEY.test(key)) localStorage.setItem(key, value);
  }
}

function download(fileName: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

type Mode = { readonly kind: "export" } | { readonly kind: "import"; readonly content: string };

export function SettingsBackupRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = usePrimaryEnvironmentId();
  const exportBackup = useAtomCommand(serverEnvironment.settingsBackupExport, {
    reportFailure: true,
  });
  const importBackup = useAtomCommand(serverEnvironment.settingsBackupImport, {
    reportFailure: true,
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const formId = useId();
  const [mode, setMode] = useState<Mode | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setMode(null);
    setPassphrase("");
    setRepeat("");
    setError(null);
    setBusy(false);
  };
  const exporting = mode?.kind === "export";
  const canSubmit =
    !busy &&
    environmentId !== null &&
    passphrase.length >= (exporting ? MIN_PASSPHRASE : 1) &&
    (!exporting || passphrase === repeat);

  const submit = async () => {
    if (!mode || !environmentId || !canSubmit) return;
    setBusy(true);
    setError(null);
    if (mode.kind === "export") {
      const result = await exportBackup({
        environmentId,
        input: { passphrase, clientState: readClientState() },
      });
      if (result._tag === "Success") {
        download(result.value.fileName, result.value.content);
        toastManager.add(stackedThreadToast({ type: "success", title: gt`Settings exported` }));
        close();
      } else setBusy(false);
      return;
    }
    const result = await importBackup({
      environmentId,
      input: { content: mode.content, passphrase },
    });
    if (result._tag !== "Success") {
      setBusy(false);
      return;
    }
    if (!result.value.ok) {
      setError(result.value.error ?? gt`The backup could not be imported.`);
      setBusy(false);
      return;
    }
    writeClientState(result.value.clientState);
    // Local preferences are read at start-up, so the window starts again with them.
    window.location.reload();
  };

  return (
    <>
      <SettingsRow
        {...setting("settings-backup")}
        description={gt`Save every setting, API key and this device's preferences in one .t5code file, locked with a password. Import it on another machine or after a reinstall.`}
        control={
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={environmentId === null}
              onClick={() => setMode({ kind: "export" })}
            >
              <DownloadIcon aria-hidden />
              <T>Export</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={environmentId === null}
              onClick={() => fileInput.current?.click()}
            >
              <UploadIcon aria-hidden />
              <T>Import</T>
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".t5code"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                void file.text().then((content) => setMode({ kind: "import", content }));
              }}
            />
          </div>
        }
      />
      <Dialog open={mode !== null} onOpenChange={(open) => (open ? undefined : close())}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{exporting ? <T>Export settings</T> : <T>Import settings</T>}</DialogTitle>
            <DialogDescription>
              {exporting ? (
                <T>
                  The file holds your API keys. Choose a password of at least 8 characters; without
                  it nobody can open the file, you included.
                </T>
              ) : (
                <T>
                  Replaces settings and API keys with the ones in the file. The window reloads
                  afterwards.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-passphrase`}>
                  <T>Password</T>
                </Label>
                <Input
                  id={`${formId}-passphrase`}
                  type="password"
                  autoComplete={exporting ? "new-password" : "current-password"}
                  value={passphrase}
                  onChange={(event) => setPassphrase(event.target.value)}
                  autoFocus
                />
              </div>
              {exporting ? (
                <div className="grid gap-1.5">
                  <Label htmlFor={`${formId}-repeat`}>
                    <T>Repeat password</T>
                  </Label>
                  <Input
                    id={`${formId}-repeat`}
                    type="password"
                    autoComplete="new-password"
                    value={repeat}
                    onChange={(event) => setRepeat(event.target.value)}
                  />
                  {repeat.length > 0 && repeat !== passphrase ? (
                    <p className="text-xs text-destructive-foreground">
                      <T>The passwords differ.</T>
                    </p>
                  ) : null}
                </div>
              ) : null}
              {error ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {error}
                </p>
              ) : null}
            </form>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="ghost" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" form={formId} disabled={!canSubmit}>
              {exporting ? <T>Export</T> : <T>Import</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
