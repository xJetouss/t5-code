import { createFileRoute } from "@tanstack/react-router";

import { McpStoreSettingsPanel } from "../components/settings/McpStoreSettings";

export const Route = createFileRoute("/_chat/settings/mcp")({
  component: McpStoreSettingsPanel,
});
