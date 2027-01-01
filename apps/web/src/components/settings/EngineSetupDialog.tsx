// T5 Code: sets up Unity or Unreal for the agents. The user picks a project; T5 changes the project
// and adds the server to every agent, so there is no guide to follow.
import type { McpCatalogEntry, McpEngine } from "@t3tools/contracts/mcpStore";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, FolderOpenIcon } from "lucide-react";
import { useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export function EngineSetupDialog(props: {
  readonly entry: McpCatalogEntry;
  readonly engine: McpEngine;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onInstalled: () => void;
}) {
  const gt = useGT();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt`Set up ${{ name: props.entry.name }}`}</DialogTitle>
          <DialogDescription>
            {props.engine === "unity"
              ? gt`Pick a project. T5 adds the MCP for Unity package to it and connects your agents. If uv is missing, T5 installs it.`
              : gt`Pick a project. T5 turns on Unreal's own MCP plugins in it and connects your agents. Close the Unreal editor first.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <EngineProjects
            entry={props.entry}
            engine={props.engine}
            onInstalled={props.onInstalled}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function EngineProjects(props: {
  readonly entry: McpCatalogEntry;
  readonly engine: McpEngine;
  readonly onInstalled: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.mcpStoreEngineProjects({
          environmentId,
          input: { engine: props.engine },
        }),
    resolve,
  );
  const install = useAtomCommand(serverEnvironment.mcpStoreInstall, { reportFailure: false });
  const [otherPath, setOtherPath] = useState("");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [status, setStatus] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  const projects = query.data?.projects ?? [];
  const pickFolder = window.desktopBridge?.pickFolder;

  const setUp = async (projectPath: string) => {
    if (environmentId === null) return;
    setBusyPath(projectPath);
    setStatus(null);
    const result = await install({ environmentId, input: { id: props.entry.id, projectPath } });
    setBusyPath(null);
    query.refresh();
    props.onInstalled();
    if (result._tag !== "Success") {
      setStatus({ ok: false, text: gt`That did not work. Check that T5 may manage providers.` });
      return;
    }
    const { changed, errors } = result.value;
    const done =
      props.engine === "unity"
        ? gt`Done. Open the project in Unity and start a new thread.`
        : gt`Done. Open the project in Unreal and start a new thread.`;
    setStatus({
      ok: errors.length === 0,
      text: [changed.length > 0 ? done : null, ...errors.map((error) => error.message)]
        .filter(Boolean)
        .join(" "),
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {query.data === null ? (
        <p className="text-sm text-muted-foreground">{gt`Looking for projects…`}</p>
      ) : projects.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`No projects found. Enter a project folder below.`}
        </p>
      ) : (
        <ul className="flex max-h-72 flex-col divide-y divide-border/50 overflow-y-auto rounded-xl bg-muted/40">
          {projects.map((project) => (
            <li key={project.path} className="flex items-center gap-3 px-3 py-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">
                  {project.name}
                  {project.version ? (
                    <span className="ms-2 text-xs font-normal text-muted-foreground">
                      {project.version}
                    </span>
                  ) : null}
                </span>
                <span className="truncate text-xs text-muted-foreground">{project.path}</span>
              </span>
              {project.problem === "engineTooOld" ? (
                <span className="text-xs text-muted-foreground">{gt`Needs Unreal 5.8`}</span>
              ) : (
                <>
                  {project.ready ? (
                    <Badge variant="success">
                      <CheckIcon aria-hidden />
                      {gt`Ready`}
                    </Badge>
                  ) : null}
                  <Button
                    size="xs"
                    variant={project.ready ? "outline" : "default"}
                    disabled={busyPath !== null}
                    onClick={() => void setUp(project.path)}
                  >
                    {busyPath === project.path
                      ? gt`Setting up…`
                      : project.ready
                        ? gt`Set up again`
                        : gt`Set up`}
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (otherPath.trim()) void setUp(otherPath.trim());
        }}
      >
        <Input
          aria-label={gt`Other project folder`}
          placeholder={gt`Other project folder`}
          value={otherPath}
          onChange={(event) => setOtherPath(event.target.value)}
        />
        {pickFolder ? (
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={gt`Choose folder`}
            onClick={() => {
              void pickFolder()
                .catch(() => null)
                .then((folder) => {
                  if (folder) setOtherPath(folder);
                });
            }}
          >
            <FolderOpenIcon className="size-4" aria-hidden />
          </Button>
        ) : null}
        <Button
          size="sm"
          type="submit"
          variant="outline"
          disabled={busyPath !== null || !otherPath.trim()}
        >
          {busyPath !== null && busyPath === otherPath.trim() ? gt`Setting up…` : gt`Set up`}
        </Button>
      </form>
      {busyPath !== null ? (
        <p className="text-xs text-muted-foreground">
          {gt`The first time can take a few minutes.`}
        </p>
      ) : null}
      {status ? (
        <p role="status" className={status.ok ? "text-sm" : "text-sm text-destructive-foreground"}>
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
