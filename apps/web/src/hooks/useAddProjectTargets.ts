import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { isProjectShareUrl } from "@t3tools/contracts/projectTransfer";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<
  EnvironmentOption,
  "environmentId" | "label" | "machine" | "pinned"
> & {
  /** T5 Code copies the project there by itself. Otherwise the machine clones its remote. */
  readonly transfer: boolean;
};

/**
 * Connected machines that do not have the project yet and can get it.
 * `projectEnvironments` is the project's current machine list, from
 * `useLogicalProjectEnvironments`. A machine that cannot take a copy needs a git remote to clone.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const canWrite = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  if (!project) return [];
  const remoteUrl = project.repositoryIdentity?.locator.remoteUrl;
  const canClone = remoteUrl !== undefined && !isProjectShareUrl(remoteUrl);
  const transfers = (environmentId: string) =>
    canWrite.has(project.environmentId) &&
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.projectTransfer === true;
  const sourceTransfers = transfers(project.environmentId);
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return environments
    .filter(
      (environment) =>
        !hasProject.has(environment.environmentId) &&
        canWrite.has(environment.environmentId) &&
        canCreateProjectInEnvironment(environment.connection.phase) &&
        environment.serverConfig !== null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      pinned: environment.pinned,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
      transfer: sourceTransfers && transfers(environment.environmentId),
    }))
    .filter((target) => target.transfer || canClone)
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    });
}
