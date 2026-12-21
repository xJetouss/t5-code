import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { buildPlainChatModelOptions } from "../../lib/plainChats";
import { useEnvironments } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** Connected environments with a config, which is where chat models come from. */
export function useChatEnvironments() {
  const { environments } = useEnvironments();
  return environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [{ ...environment, serverConfig: environment.serverConfig }]
      : [],
  );
}

/** The models a chat on `environmentId` can use. */
export function usePlainChatModels(environmentId: EnvironmentId | null) {
  const environments = useChatEnvironments();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const environment =
    environments.find((entry) => entry.environmentId === environmentId) ?? environments[0] ?? null;
  const local = useEnvironmentQuery(
    environment === null
      ? null
      : serverEnvironment.localModelsSnapshot({
          environmentId: environment.environmentId,
          input: {},
        }),
  );
  const options =
    environment === null
      ? []
      : buildPlainChatModelOptions({
          environmentId: environment.environmentId,
          local: local.data,
          providers: providersByEnvironment.get(environment.environmentId) ?? [],
          settings: environment.serverConfig.settings,
        });
  return { environments, environment, options, loading: local.isPending && !local.data };
}
