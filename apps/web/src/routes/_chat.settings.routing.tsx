import { createFileRoute } from "@tanstack/react-router";
import { TaskRoutingSettings } from "../components/settings/TaskRoutingSettings";

export const Route = createFileRoute("/_chat/settings/routing")({
  component: TaskRoutingSettings,
});
