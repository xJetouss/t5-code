// T5 Code: add an OpenAI-compatible service (FreeLLMAPI, OpenRouter, Groq, ...) in one step.
// It becomes an OpenCode instance whose only provider is that API, with only the models this key
// can use, a usage bar and OpenCode's tools and skills; or a Pi / Oh My Pi instance serving it.
import { useState } from "react";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";

import { mSource as resolveMessage } from "gt-react";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { CUSTOM_PROVIDER_PRESETS, type CustomProviderPreset } from "../../customProviderPresets";
import { faviconUrlForWebsite, sanitizeProviderLogoUrl } from "../../providerLogo";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardPanel } from "../ui/wizard";
import { CloudflareAccountIdHint } from "./CloudflareAccountIdHint";

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const PI_DRIVER = ProviderDriverKind.make("pi");

const HARNESSES = ["opencode", "pi", "omp"] as const;
type Harness = (typeof HARNESSES)[number];

const BLANK_CUSTOM_PRESET: CustomProviderPreset = {
  id: "custom",
  name: "",
  baseUrl: "",
};

function presetLogo(preset: CustomProviderPreset): string | null {
  return preset.logo ?? faviconUrlForWebsite(preset.websiteUrl);
}

function PresetLogo({ preset }: { readonly preset: CustomProviderPreset }) {
  const [failed, setFailed] = useState(false);
  const logo = presetLogo(preset);
  if (!logo || failed) {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-md border bg-card text-3xs font-semibold">
        {preset.name ? preset.name.slice(0, 1) : <PlusIcon className="size-3" />}
      </span>
    );
  }
  return (
    <img
      alt=""
      aria-hidden
      src={logo}
      referrerPolicy="no-referrer"
      className="size-5 shrink-0 rounded-sm object-contain"
      onError={() => setFailed(true)}
    />
  );
}

/** Top of the Add provider dialog: one click on a service opens the short form. */
export function CustomProviderPresetGrid({
  onPick,
}: {
  readonly onPick: (preset: CustomProviderPreset) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-sm font-medium text-foreground">
          <T>Custom provider (API)</T>
        </div>
        <div className="text-xs text-muted-foreground">
          <T>Any OpenAI-compatible API, with OpenCode tools and skills</T>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <button
          type="button"
          onClick={() => onPick(BLANK_CUSTOM_PRESET)}
          className="flex items-center gap-2 rounded-lg bg-primary/8 px-3 py-2.5 text-left text-sm font-medium text-foreground ring-2 ring-inset ring-primary/40 hover:bg-primary/12 dark:bg-primary/15"
        >
          <PresetLogo preset={BLANK_CUSTOM_PRESET} />
          <span className="truncate">{gt`Custom API…`}</span>
        </button>
        {CUSTOM_PROVIDER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => onPick(preset)}
            className="flex items-center gap-2 rounded-lg bg-card px-3 py-2.5 text-left text-sm font-medium text-foreground ring-1 ring-black/5 hover:bg-muted dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5"
          >
            <PresetLogo preset={preset} />
            <span className="truncate">{preset.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** The one-step form: name, URL, key. */
export function CustomProviderQuickAddForm({
  preset,
  environmentId,
  existingIds,
  onBack,
  onAdded,
}: {
  readonly preset: CustomProviderPreset;
  readonly environmentId: EnvironmentId;
  readonly existingIds: ReadonlySet<string>;
  readonly onBack: () => void;
  readonly onAdded: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [name, setName] = useState(preset.name);
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [website, setWebsite] = useState(preset.websiteUrl ?? "");
  const [onlyUsable, setOnlyUsable] = useState(true);
  const [harness, setHarness] = useState<Harness>("opencode");
  const harnessLabel = (value: Harness) =>
    value === "opencode" ? gt`OpenCode` : value === "pi" ? gt`Pi` : gt`Oh My Pi`;
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);

  const trimmedName = name.trim();
  const trimmedUrl = baseUrl.trim();
  const urlValid = /^https?:\/\/[^\s/]+/i.test(trimmedUrl);
  const keyMissing = !preset.local && apiKey.trim().length === 0;
  const error = !trimmedName
    ? gt`Give it a name.`
    : !urlValid
      ? gt`Enter the API URL (http:// or https://).`
      : keyMissing && preset.id !== "custom"
        ? gt`Paste your API key.`
        : null;

  const save = async () => {
    setAttempted(true);
    if (error || saving) return;
    const driver = harness === "opencode" ? OPENCODE_DRIVER : PI_DRIVER;
    const instanceId = deriveAvailableInstanceId(
      (label) => deriveInstanceId(driver, label),
      trimmedName,
      new Set(existingIds),
    );
    const logo = preset.logo ? sanitizeProviderLogoUrl(preset.logo) : null;
    const instance: ProviderInstanceConfig = {
      driver,
      enabled: true,
      displayName: trimmedName,
      ...(website.trim() ? { websiteUrl: website.trim() } : {}),
      ...(logo ? { logoUrl: logo } : {}),
      config: {
        customProviderBaseUrl: trimmedUrl,
        ...(harness === "opencode" ? { onlyUsableModels: onlyUsable } : {}),
        ...(harness === "omp" ? { binaryPath: "omp" } : {}),
        // Sent once; the server moves it into the secret store.
        ...(apiKey.trim() ? { customProviderApiKey: apiKey.trim() } : {}),
      },
    };
    setSaving(true);
    const brandedId = ProviderInstanceId.make(instanceId);
    const result = await persist({ operation: "create", instanceId: brandedId, instance });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not add ${{ name: trimmedName }}`,
        description:
          failure instanceof Error
            ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
            : gt`The settings update failed.`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${{ name: trimmedName }} added`,
      description: gt`Its usable models show up in the model picker in a few seconds.`,
    });
    onAdded(brandedId);
  };

  const field = "grid gap-1.5 text-sm font-medium text-foreground";
  return (
    <>
      <WizardPanel>
        <div className="grid gap-4">
          <div className="flex items-center gap-3">
            <PresetLogo preset={{ ...preset, name: trimmedName || preset.name }} />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-foreground">
                {preset.name || gt`Custom API`}
              </div>
              {preset.note ? (
                <div className="text-xs text-muted-foreground">{preset.note}</div>
              ) : null}
            </div>
          </div>
          <label className={field}>
            {gt`Name`}
            <Input size="sm" value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label className={field}>
            {gt`API key`}
            <Input
              size="sm"
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={preset.local ? gt`Optional for local services` : "sk-…"}
              onChange={(event) => setApiKey(event.target.value)}
            />
            {preset.keyUrl ? (
              <a
                className="text-xs font-normal text-primary underline-offset-2 hover:underline"
                href={preset.keyUrl}
                target="_blank"
                rel="noreferrer"
              >
                {gt`Get a key`}
              </a>
            ) : null}
          </label>
          <label className={field}>
            {gt`API URL (OpenAI-compatible)`}
            <Input
              size="sm"
              value={baseUrl}
              placeholder="https://example.com/v1"
              spellCheck={false}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
            <CloudflareAccountIdHint baseUrl={trimmedUrl} />
          </label>
          <label className={field}>
            {gt`Website (for the logo)`}
            <Input
              size="sm"
              value={website}
              placeholder={gt`Optional, e.g. example.com`}
              spellCheck={false}
              onChange={(event) => setWebsite(event.target.value)}
            />
          </label>
          <div className="flex items-center justify-between gap-3 text-sm text-foreground">
            <span>
              <span className="font-medium">{gt`Harness`}</span>
              <span className="block text-xs text-muted-foreground">
                {gt`The coding agent that runs this API's models. Pi and Oh My Pi must be installed.`}
              </span>
            </span>
            <Select
              value={harness}
              onValueChange={(value) => {
                const next = HARNESSES.find((candidate) => candidate === value);
                if (next) setHarness(next);
              }}
            >
              <SelectTrigger size="sm" className="w-36 shrink-0" aria-label={gt`Harness`}>
                <SelectValue>{(value: Harness) => harnessLabel(value)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {HARNESSES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {harnessLabel(value)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {harness === "opencode" ? (
            <label className="flex items-center justify-between gap-3 text-sm text-foreground">
              <span>
                <span className="font-medium">{gt`Only usable models`}</span>
                <span className="block text-xs text-muted-foreground">
                  {gt`Hides paid models on free accounts, used-up limits and non-chat models.`}
                </span>
              </span>
              <Switch checked={onlyUsable} onCheckedChange={setOnlyUsable} />
            </label>
          ) : null}
          {attempted && error ? <p className="text-sm text-destructive">{error}</p> : null}
        </div>
      </WizardPanel>
      <WizardFooter>
        <Button variant="outline" size="sm" disabled={saving} onClick={onBack}>
          {gt`Back`}
        </Button>
        <Button size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? gt`Adding...` : gt`Add provider`}
        </Button>
      </WizardFooter>
    </>
  );
}
