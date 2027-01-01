import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { apiKeyLabel, joinApiKeys } from "@t3tools/shared/apiKeys";
import { T, useGT } from "gt-react";
import { EyeIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SecretInput } from "./SecretInput";

const SAVED_KEY_MASK = "\u2022".repeat(12);

/**
 * Several API keys for one provider, saved one per line in the instance's single secret field.
 * Requests use the first key and move on to the next when one is refused or out of quota.
 */
export function ApiKeyListControl(props: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: string;
  readonly configured: boolean;
  readonly onSave: (joined: string) => void;
}) {
  const gt = useGT();
  const reveal = useAtomCommand(serverEnvironment.providerApiKeysReveal, { reportFailure: true });
  const [keys, setKeys] = useState<ReadonlyArray<string> | null>(null);
  const [visible, setVisible] = useState(false);
  const [draft, setDraft] = useState("");
  const requested = useRef(false);

  const load = async () => {
    const result = await reveal({
      environmentId: props.environmentId,
      input: { providerInstanceId: props.providerInstanceId },
    });
    if (result._tag === "Success") setKeys(result.value.keys);
    return result._tag === "Success" ? result.value.keys : null;
  };
  const save = (next: ReadonlyArray<string>) => {
    setKeys(next);
    props.onSave(joinApiKeys(next));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a saved key is read once so it lists as an entry, never as an empty field.
  useEffect(() => {
    if (props.configured && keys === null && !requested.current) {
      requested.current = true;
      void load();
    }
  });

  if (keys === null && !props.configured) {
    return (
      <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-80">
        <SecretInput
          size="sm"
          className="min-w-0 flex-1"
          configured={false}
          value=""
          aria-label={gt`Add API key`}
          onCommit={(next) => {
            if (next.trim()) save([next.trim()]);
          }}
        />
      </div>
    );
  }

  if (keys === null) {
    // The saved key, masked, until the server reveals it.
    return (
      <div className="grid w-full min-w-0 gap-1.5 @min-[32rem]/settings-row:w-80">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="w-12 shrink-0 text-2xs text-muted-foreground">
            <T>Main</T>
          </span>
          <input
            className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs"
            type="password"
            readOnly
            value={SAVED_KEY_MASK}
            aria-label={gt`Saved API key`}
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-destructive"
            aria-label={gt`Delete saved API key`}
            onClick={() => save([])}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Show keys`}
            onClick={() => void load().then((saved) => saved && setVisible(true))}
          >
            <EyeIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid w-full min-w-0 gap-1.5 @min-[32rem]/settings-row:w-80">
      {keys.map((key, index) => (
        <div key={key} className="flex min-w-0 items-center gap-1.5">
          <span className="w-12 shrink-0 text-2xs text-muted-foreground">
            {index === 0 ? <T>Main</T> : apiKeyLabel(key, index).split(" · ")[0]}
          </span>
          <input
            className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs"
            type={visible ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            defaultValue={key}
            aria-label={apiKeyLabel(key, index)}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (value === key) return;
              save(value ? keys.map((old, at) => (at === index ? value : old)) : keys);
            }}
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-destructive"
            aria-label={gt`Delete ${{ key: apiKeyLabel(key, index) }}`}
            onClick={() => save(keys.filter((_, at) => at !== index))}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      ))}
      <div className="flex min-w-0 items-center gap-1.5">
        <input
          className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          placeholder={gt`New API key`}
          aria-label={gt`New API key`}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Add API key`}
          disabled={!draft.trim()}
          onClick={() => {
            save([...keys, draft.trim()]);
            setDraft("");
          }}
        >
          <PlusIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={visible ? gt`Hide keys` : gt`Show keys`}
          onClick={() => setVisible((shown) => !shown)}
        >
          <EyeIcon className="size-3.5" />
        </Button>
      </div>
      <p className="text-2xs text-muted-foreground">
        <T>The first key is used; when it is refused or out of quota, the next one takes over.</T>
      </p>
    </div>
  );
}
