// T5 Code: the Agents tab, a full page next to the sidebar. Your agents (made here or downloaded
// from the store) with their tasks, rules, plugins and limits. Threads are not listed here: an
// agent is picked for a thread next to the model in the composer.
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { WorkspaceFullPage } from "../WorkspaceFullPage";
import { MyAgentsSection } from "./CustomAgents";

export function AgentsPage() {
  const gt = useGT();
  return (
    <WorkspaceFullPage icon={<BotIcon className="size-4" aria-hidden />} title={gt`Agents`}>
      <p className="text-sm text-muted-foreground">
        {gt`Agents have a task, instructions, rules and plugins. Pick one for a thread with the agent button next to the model.`}
      </p>
      <MyAgentsSection />
    </WorkspaceFullPage>
  );
}
