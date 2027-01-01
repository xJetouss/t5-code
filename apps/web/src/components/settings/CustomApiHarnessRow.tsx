import { useRef } from "react";
import { useGT } from "gt-react";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import {
  CUSTOM_API_HARNESSES,
  type CustomApiHarness,
  customApiHarness,
  switchCustomApiHarness,
} from "./customApiHarness.logic";
import { SettingsRow } from "./settingsLayout";

/** Moves a custom API instance between OpenCode, Pi and Oh My Pi; renders nothing for others. */
export function CustomApiHarnessRow({
  instanceId,
  instance,
  readOnly,
  onUpdate,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly readOnly: boolean;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  // Only a pick from the open list switches; focus or typing on the closed trigger never does.
  const listOpen = useRef(false);
  const harness = customApiHarness(instanceId, instance);
  if (harness === null) return null;
  const harnessLabel = (value: CustomApiHarness) =>
    value === "opencode" ? gt`OpenCode` : value === "pi" ? gt`Pi` : gt`Oh My Pi`;
  const change = async (value: unknown) => {
    const next = CUSTOM_API_HARNESSES.find((candidate) => candidate === value);
    if (!listOpen.current || !next || next === harness) return;
    if (await onUpdate(switchCustomApiHarness(instance, next))) {
      toastManager.add({
        type: "success",
        title: gt`Now running on ${{ harness: harnessLabel(next) }}`,
        description: gt`Open chats continue on it from their next message.`,
      });
    }
  };
  return (
    <SettingsRow
      title={gt`Harness`}
      description={gt`The coding agent that runs this API's models. Pi and Oh My Pi must be installed.`}
      control={
        <Select
          key={instanceId}
          value={harness}
          disabled={readOnly}
          onOpenChange={(open) => {
            if (open) listOpen.current = true;
          }}
          onValueChange={(value) => {
            void change(value);
            listOpen.current = false;
          }}
        >
          <SelectTrigger size="sm" className="w-36 shrink-0" aria-label={gt`Harness`}>
            <SelectValue>{(value: CustomApiHarness) => harnessLabel(value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {CUSTOM_API_HARNESSES.map((value) => (
              <SelectItem key={value} value={value}>
                {harnessLabel(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
