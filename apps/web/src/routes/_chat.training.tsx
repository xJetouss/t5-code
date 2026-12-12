import { createFileRoute } from "@tanstack/react-router";

import { TrainingPage } from "../components/training/TrainingPage";

export const Route = createFileRoute("/_chat/training")({
  component: TrainingPage,
});
