import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitsReport } from "@t3tools/contracts/providerUsageLimits";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { mSource, msg, T, useGT, useMessages, plural, part } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { LimitWindows, ResetCredits } from "../usage/UsageLimits";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function accountLabel(account: UsageLimitsReport["accounts"][number]): string {
  if (!account.instanceId) return account.label;
  const driver = providerClients.get(account.driver)?.label ?? String(account.driver);
  const instance =
    account.displayName?.trim() ||
    (String(account.instanceId) !== String(account.driver) ? account.instanceId : "");
  return instance && instance.toLowerCase() !== driver.toLowerCase()
    ? `${driver} · ${instance}`
    : driver;
}

function AccountSummary({ account }: { readonly account: UsageLimitsReport["accounts"][number] }) {
  const gt = useGT();
  const label = accountLabel(account);
  return (
    <>
      {label.includes("@") ? (
        <RedactedSensitiveText
          key={label}
          value={label}
          ariaLabel={gt`Toggle account label visibility`}
          revealTooltip={gt`Click to reveal account`}
          hideTooltip={gt`Click to hide account`}
          className="max-w-full truncate align-bottom font-sans text-xs leading-normal"
        />
      ) : (
        label
      )}
      {account.plan ? ` · ${account.plan}` : null}
    </>
  );
}

export function usageLimitsBannerItem(
  id: string,
  report: UsageLimitsReport,
  environmentId: EnvironmentId,
  onDismiss: () => void,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const [first] = report.accounts;
  const single = report.accounts.length === 1 && first ? first : null;
  const summary = single ? (
    <AccountSummary account={single} />
  ) : (
    resolve(
      msg`${plural(
        { count: report.accounts.length },
        {
          one: part`${{ count: report.accounts.length }} account`,
          other: part`${{ count: report.accounts.length }} accounts`,
        },
      )}`,
    )
  );
  return {
    id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    description: summary,
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss,
    children: <UsageLimitsBannerBody report={report} environmentId={environmentId} />,
  };
}

export function modelFallbackBannerItem(
  {
    fallbackModelName,
    defaultProviderName,
    defaultModelName,
    resetsAt,
    timestampFormat,
    onUseDefault,
    onDismiss,
  }: {
    readonly fallbackModelName: string;
    readonly defaultProviderName: string;
    readonly defaultModelName: string;
    readonly resetsAt: string | null;
    readonly timestampFormat: TimestampFormat;
    readonly onUseDefault: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg`Using ${{ model: fallbackModelName }}`),
    description: resetsAt
      ? resolve(
          msg`${{ provider: defaultProviderName }} is out of usage · resets ${{
            time: formatUpcomingTimestamp(
              resetsAt,
              timestampFormat,
              Date.now(),
              undefined,
              resolve,
            ),
          }}`,
        )
      : resolve(msg`${{ provider: defaultProviderName }} is out of usage`),
    actions: (
      <Button size="xs" variant="ghost" onClick={onUseDefault}>
        {resolve(msg`Use ${{ model: defaultModelName }}`)}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss,
  };
}

/** T5 Code: the notice asks for usage access; this opens the same question the Usage page asks. */
function UsageAccessButton({ prompt }: { readonly prompt: UsageAccessPrompt | null }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        onClick={() =>
          // Without an instance the switch lives on the provider's card in Settings.
          prompt === null ? void navigate({ to: "/settings/providers" }) : setOpen(true)
        }
      >
        <T>Set up</T>
      </Button>
      {open && prompt !== null ? (
        <UsageAccessDialog prompts={[prompt]} onOpenChange={setOpen} />
      ) : null}
    </>
  );
}

function UsageLimitsBannerBody({
  report,
  environmentId,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const now = Date.parse(report.createdAt);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="flex flex-col gap-2 pt-1 pb-1.5 pe-2">
        {report.accounts
          // T5 Code: accounts whose limits could not be read are left out, not listed as errors.
          .filter(
            (account) =>
              account.limits.unavailable?.reason !== "probeFailed" || report.accounts.length === 1,
          )
          .map((account) => {
            const resetCreditInput =
              account.resetCreditInput ??
              (account.instanceId ? { instanceId: account.instanceId } : undefined);
            const notice = limitsNotice(account.limits, messages);
            const externalUsage = account.limits.externalUsage;
            return (
              <div key={account.id} className="flex min-w-0 flex-col gap-1">
                {report.accounts.length > 1 ? (
                  <span className="truncate text-xs text-muted-foreground">
                    <AccountSummary account={account} />
                  </span>
                ) : null}
                {notice ? (
                  <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {notice}
                    {account.limits.needsUsageAccess ? (
                      <UsageAccessButton
                        prompt={
                          account.instanceId
                            ? {
                                environmentId,
                                environmentLabel: "",
                                instanceId: account.instanceId,
                                driver: account.driver,
                              }
                            : null
                        }
                      />
                    ) : null}
                  </span>
                ) : (
                  <LimitWindows
                    compact
                    driver={account.driver}
                    accentColor={account.accentColor}
                    windows={account.limits.windows}
                    now={now}
                  />
                )}
                {externalUsage ? (
                  <Button
                    size="sm"
                    variant="link"
                    className="self-start"
                    onClick={() => void ensureLocalApi().shell.openExternal(externalUsage.url)}
                  >
                    <T>Manage usage</T>
                  </Button>
                ) : null}
                {resetCreditInput && account.limits.resetCredits ? (
                  <ResetCredits
                    environmentId={environmentId}
                    input={resetCreditInput}
                    credits={account.limits.resetCredits}
                    now={now}
                  />
                ) : null}
              </div>
            );
          })}
        {report.notices.map((notice) => (
          <span key={notice} className="text-xs text-muted-foreground">
            {notice}
          </span>
        ))}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}
