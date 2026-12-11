// T5 Code: Skills. Popular agent skills (SKILL.md folders) with a preview image, their makers'
// logos, install counts and whether they are installed; one click installs a skill for every
// agent. Below the store, every skill found on this computer, from the store or not (also the
// ones Claude Code plugins bring).
import { SKILL_CATALOG, type InstalledSkill, type SkillCatalogEntry } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { BookOpenIcon, CheckIcon, DownloadIcon, StarIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StoreLogoTile, StorePreview } from "./StorePreview";

const AGENT_LABEL: Record<string, string> = {
  agents: "Shared",
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  gemini: "Gemini",
};

const agentLabel = (agent: string) =>
  AGENT_LABEL[agent] ?? agent.replace(/^claude plugin /, "Claude plugin: ");

/** Skill cards shown at once; more on request. */
const PAGE_SIZE = 60;

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

function SkillCard(props: {
  readonly entry: SkillCatalogEntry;
  readonly installed: boolean;
  readonly busy: boolean;
  readonly working: boolean;
  readonly onInstall: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { entry } = props;
  const repo = entry.source.includes("/") ? entry.source : null;
  const owner = repo ? repo.split("/")[0] : null;
  return (
    <div className="flex flex-col overflow-hidden rounded-xl bg-muted/40 transition-colors hover:bg-muted/70">
      <StorePreview toneKey={entry.source} repo={repo} fallback={BookOpenIcon} />
      <div className="flex flex-1 flex-col gap-2 px-3 pb-3">
        <div className="flex items-end justify-between gap-2">
          <StoreLogoTile
            src={owner ? `https://github.com/${owner}.png?size=96` : null}
            fallback={BookOpenIcon}
          />
          {props.installed ? (
            <Badge variant="success" size="sm">
              <CheckIcon aria-hidden />
              {gt`Installed`}
            </Badge>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-semibold">{entry.id}</span>
          <span className="line-clamp-2 text-xs text-muted-foreground">{entry.description}</span>
        </div>
        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          <span className="truncate text-xs text-muted-foreground">
            {entry.stars > 0 ? (
              <span className="inline-flex items-center gap-0.5 tabular-nums">
                <StarIcon className="size-3" aria-hidden />
                {compactCount(entry.stars)}
              </span>
            ) : null}{" "}
            {entry.source}
            {entry.installsK > 0
              ? ` · ${gt`${{ count: compactCount(entry.installsK * 1000) }} installs`}`
              : null}
          </span>
          {props.installed ? (
            <Button size="xs" variant="outline" disabled={props.busy} onClick={props.onRemove}>
              {gt`Remove`}
            </Button>
          ) : (
            <Button size="xs" disabled={props.busy} onClick={props.onInstall}>
              <DownloadIcon className="size-3.5" aria-hidden />
              {props.working ? gt`Installing…` : gt`Get`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function InstalledSkillRow(props: {
  readonly skill: InstalledSkill;
  readonly busy: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { skill } = props;
  // Skills a Claude Code plugin brings are removed with that plugin, not here.
  const removable = skill.agents.some((agent) => !agent.startsWith("claude plugin"));
  return (
    <li className="flex items-start gap-3 px-3 py-2">
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
        <BookOpenIcon className="size-4" aria-hidden />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-medium">{skill.name}</span>
        {skill.description ? (
          <span className="line-clamp-2 text-xs text-muted-foreground">{skill.description}</span>
        ) : null}
        <span className="flex flex-wrap gap-1">
          {skill.agents.map((agent) => (
            <Badge key={agent} variant="outline" size="sm">
              {agentLabel(agent)}
            </Badge>
          ))}
        </span>
      </span>
      {removable ? (
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Remove ${{ name: skill.name }}`}
          disabled={props.busy}
          onClick={props.onRemove}
        >
          <Trash2Icon className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </li>
  );
}

export function AbilitiesView() {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.skillsList({ environmentId, input: {} }),
    resolve,
  );
  const install = useAtomCommand(serverEnvironment.skillsInstall, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.skillsUninstall, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const installed = new Set(query.data?.installed ?? []);
  const allInstalled = query.data?.skills ?? [];

  const change = async (id: string, add: boolean) => {
    if (environmentId === null) return;
    setBusyId(id);
    setStatus(null);
    const result = await (add ? install : uninstall)({ environmentId, input: { id } });
    setBusyId(null);
    query.refresh();
    setStatus(
      result._tag === "Success"
        ? result.value.message
        : gt`That did not work. Check that T5 may manage providers.`,
    );
  };

  const needle = search.trim().toLowerCase();
  const matches = (text: string | undefined) => !!text && text.toLowerCase().includes(needle);
  const entries = SKILL_CATALOG.filter(
    (entry) => !needle || matches(entry.id) || matches(entry.description) || matches(entry.source),
  );
  const local = allInstalled.filter(
    (skill) => !needle || matches(skill.name) || matches(skill.description),
  );
  const busy = busyId !== null || environmentId === null;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {gt`Skills teach agents how to do a job well. They install for Claude Code, Codex, OpenCode and other agents at once; ${{ count: allInstalled.length }} skills are on this computer.`}
      </p>
      <Input
        placeholder={gt`Search ${{ count: SKILL_CATALOG.length }} skills`}
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setShown(PAGE_SIZE);
        }}
      />
      {status ? <p className="text-sm">{status}</p> : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {entries.slice(0, shown).map((entry) => (
          <SkillCard
            key={entry.id}
            entry={entry}
            installed={installed.has(entry.id)}
            busy={busy}
            working={busyId === entry.id}
            onInstall={() => void change(entry.id, true)}
            onRemove={() => void change(entry.id, false)}
          />
        ))}
      </div>
      {entries.length > shown ? (
        <Button
          variant="outline"
          size="sm"
          className="self-center"
          onClick={() => setShown((count) => count + PAGE_SIZE)}
        >
          {gt`Show more (${{ count: entries.length - shown }} left)`}
        </Button>
      ) : null}
      <h3 className="mt-2 text-sm font-medium">
        {gt`On this computer (${{ count: allInstalled.length }})`}
      </h3>
      <InstalledSkillsList
        skills={local}
        busy={busy}
        onRemove={(name) => void change(name, false)}
      />
    </>
  );
}

/** Every skill found on this computer, with the agents that have it. */
function InstalledSkillsList(props: {
  readonly skills: ReadonlyArray<InstalledSkill>;
  readonly busy: boolean;
  readonly onRemove: (name: string) => void;
}) {
  const gt = useGT();
  if (props.skills.length === 0) {
    return <p className="text-sm text-muted-foreground">{gt`No skills found.`}</p>;
  }
  return (
    <ul className="flex flex-col divide-y divide-border/50 rounded-xl bg-muted/40">
      {props.skills.map((skill) => (
        <InstalledSkillRow
          key={skill.name}
          skill={skill}
          busy={props.busy}
          onRemove={() => props.onRemove(skill.name)}
        />
      ))}
    </ul>
  );
}

/** The Installed tab's skills: the same list, with removing. */
export function InstalledSkillsSection() {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.skillsList({ environmentId, input: {} }),
    resolve,
  );
  const uninstall = useAtomCommand(serverEnvironment.skillsUninstall, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const skills = query.data?.skills ?? [];
  return (
    <>
      <h3 className="text-sm font-medium">{gt`Installed skills (${{ count: skills.length }})`}</h3>
      <p className="text-xs text-muted-foreground">
        {gt`Skills found on this computer. They are available to every provider in the composer.`}
      </p>
      <InstalledSkillsList
        skills={skills}
        busy={busy || environmentId === null}
        onRemove={(name) => {
          if (environmentId === null) return;
          setBusy(true);
          void uninstall({ environmentId, input: { id: name } }).finally(() => {
            setBusy(false);
            query.refresh();
          });
        }}
      />
    </>
  );
}
