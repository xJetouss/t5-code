import { createFileRoute } from "@tanstack/react-router";

import { WorkflowCalendarPage } from "../components/calendar/WorkflowCalendarPage";

export const Route = createFileRoute("/_chat/calendar")({
  component: WorkflowCalendarPage,
});
