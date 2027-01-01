// T5 Code: a custom logo per provider; without one the website's favicon is shown.
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { sanitizeProviderLogoUrl } from "../../providerLogo";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

const MAX_LOGO_BYTES = 256 * 1024;

export function ProviderLogoRow({
  instanceId,
  instance,
  readOnly,
  onUpdate,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly readOnly: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const update = (key: "logoUrl" | "websiteUrl", value: string) => {
    const trimmed = value.trim();
    const { [key]: _omit, ...rest } = instance;
    void onUpdate(trimmed.length > 0 ? { ...rest, [key]: trimmed } : rest);
  };
  const upload = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/x-icon,.ico";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      if (file.size > MAX_LOGO_BYTES) {
        toastManager.add({ type: "error", title: gt`Logo too large (max 256 KB).` });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        if (sanitizeProviderLogoUrl(result) === null) {
          toastManager.add({ type: "error", title: gt`This file is not a supported image.` });
          return;
        }
        update("logoUrl", result);
      };
      reader.readAsDataURL(file);
    };
    input.click();
  };
  const uploaded = instance.logoUrl?.startsWith("data:") === true;

  return (
    <SettingsRow
      title={gt`Logo`}
      description={gt`Image URL or uploaded image. Empty uses the website's favicon.`}
      control={
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={cn(
            "flex w-full min-w-0 flex-wrap items-center justify-end gap-2 @min-[32rem]/settings-row:w-auto",
            readOnly && "opacity-50 select-none",
          )}
        >
          <DraftInput
            id={`provider-instance-${instanceId}-website`}
            size="sm"
            className="min-w-0 flex-1 @min-[32rem]/settings-row:w-44"
            value={instance.websiteUrl ?? ""}
            onCommit={(value) => update("websiteUrl", value)}
            placeholder={gt`Website, e.g. openrouter.ai`}
            spellCheck={false}
          />
          <DraftInput
            id={`provider-instance-${instanceId}-logo`}
            size="sm"
            className="min-w-0 flex-1 @min-[32rem]/settings-row:w-44"
            value={uploaded ? gt`Uploaded image` : (instance.logoUrl ?? "")}
            onCommit={(value) => {
              if (uploaded && value === gt`Uploaded image`) return;
              update("logoUrl", value);
            }}
            placeholder={gt`Logo URL`}
            spellCheck={false}
          />
          <Button size="sm" variant="outline" onClick={upload}>
            {gt`Upload…`}
          </Button>
          {instance.logoUrl ? (
            <Button size="sm" variant="ghost" onClick={() => update("logoUrl", "")}>
              {gt`Reset`}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}
