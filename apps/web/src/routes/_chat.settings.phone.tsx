import { createFileRoute } from "@tanstack/react-router";
import { PhoneTailscaleSettings } from "../components/settings/PhoneTailscaleSettings";

export const Route = createFileRoute("/_chat/settings/phone")({
  component: PhoneTailscaleSettings,
});
