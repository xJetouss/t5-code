// T5 Code: the plugin store (MCP servers). A catalog of plugins for everyday apps, chat channels,
// media, data and dev tools. Installing one adds it to the agents' own user configs (Claude Code,
// Codex and OpenCode), so every thread and workflow can use it; local plugins run a command,
// remote ones are reached by URL. Custom servers can be added by hand.
import * as Schema from "effect/Schema";

export const McpStoreAgent = Schema.Literals(["claude", "codex", "opencode"]);
export type McpStoreAgent = typeof McpStoreAgent.Type;

/** Game engines whose projects T5 prepares itself. */
export const McpEngine = Schema.Literals(["unity", "unreal"]);
export type McpEngine = typeof McpEngine.Type;

/** The Unity package and its server speak one protocol, so both are pinned to this version. */
export const UNITY_MCP_VERSION = "10.3.0";

export type McpCatalogCategory =
  | "browser"
  | "desktop"
  | "files"
  | "chat"
  | "web"
  | "media"
  | "design"
  | "dev"
  | "data"
  | "productivity"
  | "finance"
  | "thinking";

export interface McpCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: McpCatalogCategory;
  /** A local plugin: the program and its arguments. */
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  /** A remote plugin: its URL and how it is spoken to. */
  readonly url?: string;
  readonly transport?: "http" | "sse";
  /** Variables the user fills in, such as an API token; stored in each agent's config. */
  readonly env?: ReadonlyArray<{
    readonly name: string;
    readonly label: string;
    /** May stay empty: the server finds the value itself (Godot on PATH). */
    readonly optional?: boolean;
  }>;
  /** A program that must be installed first, such as `uvx` (from uv). */
  readonly requires?: string;
  /** Needs steps T5 cannot do (such as a bridge to pair); the card links to its guide. */
  readonly manual?: boolean;
  /** Installs into one of this engine's projects, which the user picks. */
  readonly engine?: McpEngine;
  /** A Simple Icons slug for the logo, or a full image URL. */
  readonly logo?: string;
  readonly homepage: string;
}

export const MCP_CATALOG: ReadonlyArray<McpCatalogEntry> = [
  {
    id: "playwright",
    name: "Browser (Playwright)",
    description: "Open pages, click, type and read websites in a real browser.",
    category: "browser",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    homepage: "https://github.com/microsoft/playwright-mcp",
  },
  {
    id: "chrome-devtools",
    name: "Chrome DevTools",
    description: "Drive Chrome and read its console, network and performance.",
    category: "browser",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@latest"],
    logo: "googlechrome",
    homepage: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
  },
  {
    id: "windows-mcp",
    name: "Desktop control (Windows)",
    description: "See the screen and click, type and open apps on this Windows PC.",
    category: "desktop",
    command: "uvx",
    args: ["windows-mcp"],
    requires: "uvx",
    homepage: "https://github.com/CursorTouch/Windows-MCP",
  },
  {
    id: "desktop-commander",
    name: "Desktop Commander",
    description: "Run terminal commands and edit files anywhere on this computer.",
    category: "desktop",
    command: "npx",
    args: ["-y", "@wonderwhy-er/desktop-commander@latest"],
    homepage: "https://github.com/wonderwhy-er/DesktopCommanderMCP",
  },
  {
    id: "excel",
    name: "Excel files",
    description: "Read and write Excel workbooks: sheets, cells, tables.",
    category: "files",
    command: "npx",
    args: ["-y", "@negokaz/excel-mcp-server"],
    homepage: "https://github.com/negokaz/excel-mcp-server",
  },
  {
    id: "godot",
    name: "Godot",
    description: "Open the Godot editor, run projects, read debug output and build scenes.",
    category: "design",
    command: "npx",
    args: ["-y", "@coding-solo/godot-mcp"],
    env: [
      {
        name: "GODOT_PATH",
        label: "Path to the Godot program (optional, found automatically)",
        optional: true,
      },
    ],
    logo: "godotengine",
    homepage: "https://github.com/Coding-Solo/godot-mcp",
  },
  {
    id: "unity",
    name: "Unity",
    description:
      "Control the Unity editor: scenes, GameObjects, scripts and tests. T5 sets up your project.",
    category: "design",
    command: "uvx",
    args: [
      "--from",
      `mcpforunityserver==${UNITY_MCP_VERSION}`,
      "mcp-for-unity",
      "--transport",
      "stdio",
    ],
    engine: "unity",
    logo: "unity",
    homepage: "https://github.com/CoplayDev/unity-mcp",
  },
  {
    id: "unreal",
    name: "Unreal Engine",
    description:
      "Spawn actors, edit Blueprints and drive the Unreal editor (5.8 or newer). T5 sets up your project.",
    category: "design",
    url: "http://127.0.0.1:8000/mcp",
    transport: "http",
    engine: "unreal",
    logo: "unrealengine",
    homepage:
      "https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-mcp-in-unreal-editor",
  },
  {
    id: "blender",
    name: "Blender",
    description: "Model, light and render scenes in Blender (needs its add-on).",
    category: "design",
    command: "uvx",
    args: ["blender-mcp"],
    requires: "uvx",
    logo: "blender",
    homepage: "https://github.com/ahujasid/blender-mcp",
  },
  {
    id: "discord",
    name: "Discord",
    description: "Read channels and send messages as your Discord bot.",
    category: "chat",
    command: "npx",
    args: ["-y", "mcp-discord"],
    env: [{ name: "DISCORD_TOKEN", label: "Discord bot token" }],
    logo: "discord",
    homepage: "https://github.com/barryyip0625/mcp-discord",
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "Read and send Telegram messages from your account.",
    category: "chat",
    command: "uvx",
    args: ["mcp-telegram"],
    env: [
      { name: "TELEGRAM_API_ID", label: "Telegram API ID" },
      { name: "TELEGRAM_API_HASH", label: "Telegram API hash" },
    ],
    requires: "uvx",
    logo: "telegram",
    homepage: "https://github.com/sparfenyuk/mcp-telegram",
  },
  {
    id: "slack",
    name: "Slack",
    description: "Read channels, threads and DMs, search and post messages in a Slack workspace.",
    category: "chat",
    command: "npx",
    args: ["-y", "slack-mcp-server@latest", "--transport", "stdio"],
    env: [{ name: "SLACK_MCP_XOXP_TOKEN", label: "Slack user token (xoxp-…)" }],
    logo: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/slack.svg",
    homepage: "https://github.com/korotovsky/slack-mcp-server",
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    description:
      "Search and send WhatsApp messages through your own account (needs a one-time bridge setup).",
    category: "chat",
    manual: true,
    logo: "whatsapp",
    homepage: "https://github.com/lharries/whatsapp-mcp",
  },
  {
    id: "google-workspace",
    name: "Google Workspace",
    description: "Gmail, Calendar, Drive, Docs and Sheets in one plugin.",
    category: "productivity",
    command: "uvx",
    args: ["workspace-mcp"],
    env: [
      { name: "GOOGLE_OAUTH_CLIENT_ID", label: "Google OAuth client ID" },
      { name: "GOOGLE_OAUTH_CLIENT_SECRET", label: "Google OAuth client secret" },
    ],
    requires: "uvx",
    logo: "google",
    homepage: "https://github.com/taylorwilsdon/google_workspace_mcp",
  },
  {
    id: "fetch",
    name: "Fetch",
    description: "Download web pages as Markdown.",
    category: "web",
    command: "uvx",
    args: ["mcp-server-fetch"],
    requires: "uvx",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
  },
  {
    id: "brave-search",
    name: "Brave Search",
    description: "Search the web with the Brave Search API.",
    category: "web",
    command: "npx",
    args: ["-y", "@brave/brave-search-mcp-server"],
    env: [{ name: "BRAVE_API_KEY", label: "Brave Search API key" }],
    logo: "brave",
    homepage: "https://github.com/brave/brave-search-mcp-server",
  },
  {
    id: "exa",
    name: "Exa search",
    description: "Neural web search and page contents.",
    category: "web",
    url: "https://mcp.exa.ai/mcp",
    transport: "http",
    homepage: "https://github.com/exa-labs/exa-mcp-server",
  },
  {
    id: "tavily",
    name: "Tavily",
    description: "Web search and extraction made for agents.",
    category: "web",
    command: "npx",
    args: ["-y", "tavily-mcp@latest"],
    env: [{ name: "TAVILY_API_KEY", label: "Tavily API key" }],
    homepage: "https://github.com/tavily-ai/tavily-mcp",
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    description: "Crawl and scrape whole websites to clean Markdown.",
    category: "web",
    command: "npx",
    args: ["-y", "firecrawl-mcp"],
    env: [{ name: "FIRECRAWL_API_KEY", label: "Firecrawl API key" }],
    homepage: "https://github.com/firecrawl/firecrawl-mcp-server",
  },
  {
    id: "perplexity",
    name: "Perplexity",
    description: "Ask Perplexity for answers with sources.",
    category: "web",
    command: "npx",
    args: ["-y", "@perplexity-ai/mcp-server"],
    env: [{ name: "PERPLEXITY_API_KEY", label: "Perplexity API key" }],
    logo: "perplexity",
    homepage: "https://github.com/perplexityai/modelcontextprotocol",
  },
  {
    id: "youtube-transcript",
    name: "YouTube transcripts",
    description: "Read the transcript of a YouTube video.",
    category: "web",
    command: "npx",
    args: ["-y", "@kimtaeyoon83/mcp-server-youtube-transcript"],
    logo: "youtube",
    homepage: "https://github.com/kimtaeyoon83/mcp-server-youtube-transcript",
  },
  {
    id: "deepwiki",
    name: "DeepWiki",
    description: "Ask questions about any public GitHub repository.",
    category: "dev",
    url: "https://mcp.deepwiki.com/mcp",
    transport: "http",
    homepage: "https://docs.devin.ai/work-with-devin/deepwiki-mcp",
  },
  {
    id: "context7",
    name: "Context7 docs",
    description: "Current documentation for libraries and frameworks.",
    category: "dev",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@latest"],
    homepage: "https://github.com/upstash/context7",
  },
  {
    id: "aws-docs",
    name: "AWS documentation",
    description: "Search and read the AWS documentation.",
    category: "dev",
    command: "uvx",
    args: ["awslabs.aws-documentation-mcp-server@latest"],
    requires: "uvx",
    homepage: "https://github.com/awslabs/mcp",
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs voice",
    description: "Text to speech, voice cloning and sound effects.",
    category: "media",
    command: "uvx",
    args: ["elevenlabs-mcp"],
    env: [{ name: "ELEVENLABS_API_KEY", label: "ElevenLabs API key" }],
    requires: "uvx",
    logo: "elevenlabs",
    homepage: "https://github.com/elevenlabs/elevenlabs-mcp",
  },
  {
    id: "replicate",
    name: "Replicate",
    description: "Generate images, video and audio with thousands of models.",
    category: "media",
    command: "npx",
    args: ["-y", "replicate-mcp"],
    env: [{ name: "REPLICATE_API_TOKEN", label: "Replicate API token" }],
    logo: "replicate",
    homepage: "https://github.com/replicate/replicate-mcp",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    description: "Search models, datasets and Spaces; run Spaces such as image generators.",
    category: "media",
    url: "https://huggingface.co/mcp",
    transport: "http",
    logo: "huggingface",
    homepage: "https://huggingface.co/settings/mcp",
  },
  {
    id: "canva",
    name: "Canva",
    description: "Search, create and export Canva designs.",
    category: "design",
    url: "https://mcp.canva.com/mcp",
    transport: "http",
    logo: "https://www.canva.com/favicon.ico",
    homepage: "https://www.canva.dev/docs/connect/canva-mcp-server-setup/",
  },
  {
    id: "figma",
    name: "Figma (desktop)",
    description: "Read frames and variables from the Figma desktop app's Dev Mode server.",
    category: "design",
    url: "http://127.0.0.1:3845/mcp",
    transport: "http",
    logo: "figma",
    homepage: "https://help.figma.com/hc/en-us/articles/32132100833559",
  },
  {
    id: "webflow",
    name: "Webflow",
    description: "Manage Webflow sites, pages and CMS items.",
    category: "design",
    url: "https://mcp.webflow.com/sse",
    transport: "sse",
    logo: "webflow",
    homepage: "https://developers.webflow.com/mcp",
  },
  {
    id: "github",
    name: "GitHub",
    description: "Issues, pull requests and repositories on GitHub.",
    category: "dev",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: [{ name: "GITHUB_PERSONAL_ACCESS_TOKEN", label: "GitHub personal access token" }],
    logo: "github",
    homepage: "https://github.com/github/github-mcp-server",
  },
  {
    id: "gitlab",
    name: "GitLab",
    description: "Projects, issues, merge requests and pipelines through GitLab's own MCP server.",
    category: "dev",
    url: "https://gitlab.com/api/v4/mcp",
    transport: "http",
    logo: "gitlab",
    homepage: "https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/",
  },
  {
    id: "git",
    name: "Git",
    description: "Read history, diffs and branches of local repositories.",
    category: "dev",
    command: "uvx",
    args: ["mcp-server-git"],
    requires: "uvx",
    logo: "git",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
  },
  {
    id: "sentry",
    name: "Sentry",
    description: "Read errors, issues and releases from Sentry.",
    category: "dev",
    url: "https://mcp.sentry.dev/mcp",
    transport: "http",
    logo: "sentry",
    homepage: "https://docs.sentry.io/product/sentry-mcp/",
  },
  {
    id: "vercel",
    name: "Vercel",
    description: "Deployments, logs and projects on Vercel.",
    category: "dev",
    url: "https://mcp.vercel.com",
    transport: "http",
    logo: "vercel",
    homepage: "https://vercel.com/docs/mcp/vercel-mcp",
  },
  {
    id: "netlify",
    name: "Netlify",
    description: "Create, deploy and manage Netlify sites.",
    category: "dev",
    command: "npx",
    args: ["-y", "@netlify/mcp"],
    logo: "netlify",
    homepage: "https://github.com/netlify/netlify-mcp",
  },
  {
    id: "cloudflare-docs",
    name: "Cloudflare docs",
    description: "Search the Cloudflare developer documentation.",
    category: "dev",
    url: "https://docs.mcp.cloudflare.com/mcp",
    transport: "http",
    logo: "cloudflare",
    homepage: "https://github.com/cloudflare/mcp-server-cloudflare",
  },
  {
    id: "cloudflare-bindings",
    name: "Cloudflare Workers",
    description: "Workers, KV, R2 and D1 in your Cloudflare account.",
    category: "dev",
    url: "https://bindings.mcp.cloudflare.com/mcp",
    transport: "http",
    logo: "cloudflare",
    homepage: "https://github.com/cloudflare/mcp-server-cloudflare",
  },
  {
    id: "docker",
    name: "Docker",
    description: "Containers, images, volumes and compose stacks.",
    category: "dev",
    command: "uvx",
    args: ["mcp-server-docker"],
    requires: "uvx",
    logo: "docker",
    homepage: "https://github.com/ckreiling/mcp-server-docker",
  },
  {
    id: "kubernetes",
    name: "Kubernetes",
    description: "Pods, deployments and logs in your clusters.",
    category: "dev",
    command: "npx",
    args: ["-y", "mcp-server-kubernetes"],
    logo: "kubernetes",
    homepage: "https://github.com/Flux159/mcp-server-kubernetes",
  },
  {
    id: "supabase",
    name: "Supabase",
    description: "Databases, auth and storage in Supabase.",
    category: "data",
    url: "https://mcp.supabase.com/mcp",
    transport: "http",
    logo: "supabase",
    homepage: "https://supabase.com/docs/guides/getting-started/mcp",
  },
  {
    id: "neon",
    name: "Neon Postgres",
    description: "Serverless Postgres projects, branches and queries.",
    category: "data",
    url: "https://mcp.neon.tech/mcp",
    transport: "http",
    homepage: "https://github.com/neondatabase-labs/mcp-server-neon",
  },
  {
    id: "mongodb",
    name: "MongoDB",
    description: "Query and manage MongoDB and Atlas.",
    category: "data",
    command: "npx",
    args: ["-y", "mongodb-mcp-server"],
    env: [{ name: "MDB_MCP_CONNECTION_STRING", label: "MongoDB connection string" }],
    logo: "mongodb",
    homepage: "https://github.com/mongodb-js/mongodb-mcp-server",
  },
  {
    id: "airtable",
    name: "Airtable",
    description: "Read and write Airtable bases and records.",
    category: "data",
    command: "npx",
    args: ["-y", "airtable-mcp-server"],
    env: [{ name: "AIRTABLE_API_KEY", label: "Airtable personal access token" }],
    logo: "airtable",
    homepage: "https://github.com/domdomegg/airtable-mcp-server",
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search, read and write Notion pages and databases.",
    category: "productivity",
    command: "npx",
    args: ["-y", "@notionhq/notion-mcp-server"],
    env: [{ name: "NOTION_TOKEN", label: "Notion integration token" }],
    logo: "notion",
    homepage: "https://github.com/makenotion/notion-mcp-server",
  },
  {
    id: "linear",
    name: "Linear",
    description: "Issues, projects and cycles in Linear.",
    category: "productivity",
    url: "https://mcp.linear.app/mcp",
    transport: "http",
    logo: "linear",
    homepage: "https://linear.app/docs/mcp",
  },
  {
    id: "atlassian",
    name: "Atlassian",
    description: "Jira and Confluence: issues, pages and search.",
    category: "productivity",
    url: "https://mcp.atlassian.com/v1/sse",
    transport: "sse",
    logo: "atlassian",
    homepage:
      "https://support.atlassian.com/rovo/docs/getting-started-with-the-atlassian-remote-mcp-server/",
  },
  {
    id: "asana",
    name: "Asana",
    description: "Tasks, projects and goals in Asana.",
    category: "productivity",
    url: "https://mcp.asana.com/sse",
    transport: "sse",
    logo: "asana",
    homepage: "https://developers.asana.com/docs/using-asanas-mcp-server",
  },
  {
    id: "todoist",
    name: "Todoist",
    description: "Add, find and complete Todoist tasks.",
    category: "productivity",
    url: "https://ai.todoist.net/mcp",
    transport: "http",
    logo: "todoist",
    homepage: "https://github.com/Doist/todoist-ai",
  },
  {
    id: "monday",
    name: "monday.com",
    description: "Boards, items and updates on monday.com.",
    category: "productivity",
    url: "https://mcp.monday.com/sse",
    transport: "sse",
    homepage: "https://github.com/mondaycom/mcp",
  },
  {
    id: "box",
    name: "Box",
    description: "Search and read files in Box.",
    category: "productivity",
    url: "https://mcp.box.com",
    transport: "http",
    logo: "box",
    homepage: "https://developer.box.com/guides/box-mcp/",
  },
  {
    id: "intercom",
    name: "Intercom",
    description: "Conversations and contacts in Intercom.",
    category: "productivity",
    url: "https://mcp.intercom.com/mcp",
    transport: "http",
    logo: "intercom",
    homepage: "https://developers.intercom.com/docs/guides/mcp",
  },
  {
    id: "hubspot",
    name: "HubSpot",
    description: "Contacts, companies and deals in HubSpot.",
    category: "productivity",
    url: "https://mcp.hubspot.com/anthropic",
    transport: "http",
    logo: "hubspot",
    homepage: "https://developers.hubspot.com/mcp",
  },
  {
    id: "stripe",
    name: "Stripe",
    description: "Customers, payments and products in Stripe.",
    category: "finance",
    url: "https://mcp.stripe.com",
    transport: "http",
    logo: "stripe",
    homepage: "https://docs.stripe.com/mcp",
  },
  {
    id: "paypal",
    name: "PayPal",
    description: "Invoices, orders and transactions in PayPal.",
    category: "finance",
    url: "https://mcp.paypal.com/mcp",
    transport: "http",
    logo: "paypal",
    homepage: "https://developer.paypal.com/tools/mcp-server/",
  },
  {
    id: "square",
    name: "Square",
    description: "Payments, catalog and orders in Square.",
    category: "finance",
    url: "https://mcp.squareup.com/sse",
    transport: "sse",
    logo: "square",
    homepage: "https://developer.squareup.com/docs/mcp",
  },
  {
    id: "microsoft-365",
    name: "Microsoft 365",
    description: "Outlook mail and calendar, OneDrive, Teams and Excel through Microsoft Graph.",
    category: "productivity",
    command: "npx",
    args: ["-y", "@softeria/ms-365-mcp-server"],
    logo: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/microsoft.svg",
    homepage: "https://github.com/Softeria/ms-365-mcp-server",
  },
  {
    id: "teams",
    name: "Microsoft Teams",
    description: "Read and post Teams chats and channel messages (part of Microsoft 365).",
    category: "chat",
    command: "npx",
    args: ["-y", "@softeria/ms-365-mcp-server", "--org-mode"],
    logo: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/microsoft-teams.svg",
    homepage: "https://github.com/Softeria/ms-365-mcp-server",
  },
  {
    id: "zapier",
    name: "Zapier",
    description: "Thousands of app actions through your Zapier MCP link (create it on zapier.com).",
    category: "productivity",
    manual: true,
    logo: "zapier",
    homepage: "https://zapier.com/mcp",
  },
  {
    id: "make",
    name: "Make",
    description: "Run your Make scenarios as tools (uses your own Make MCP link).",
    category: "productivity",
    manual: true,
    logo: "make",
    homepage: "https://www.make.com/en/integrations/mcp",
  },
  {
    id: "n8n",
    name: "n8n",
    description: "Call your n8n workflows from agents (n8n's MCP Server Trigger).",
    category: "productivity",
    manual: true,
    logo: "n8n",
    homepage: "https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger/",
  },
  {
    id: "attio",
    name: "Attio",
    description: "People, companies and deals in your Attio CRM.",
    category: "productivity",
    url: "https://mcp.attio.com/mcp",
    transport: "http",
    homepage: "https://docs.attio.com/mcp/overview",
  },
  {
    id: "fireflies",
    name: "Fireflies",
    description: "Search meeting transcripts and summaries from Fireflies.",
    category: "productivity",
    url: "https://api.fireflies.ai/mcp",
    transport: "http",
    homepage: "https://docs.fireflies.ai/mcp-tools/overview",
  },
  {
    id: "home-assistant",
    name: "Home Assistant",
    description:
      "Control lights, sensors and automations (Home Assistant's MCP Server integration).",
    category: "desktop",
    manual: true,
    logo: "homeassistant",
    homepage: "https://www.home-assistant.io/integrations/mcp_server/",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    description: "Read and write notes in an Obsidian vault (Local REST API plugin).",
    category: "files",
    command: "uvx",
    args: ["mcp-obsidian"],
    env: [{ name: "OBSIDIAN_API_KEY", label: "Obsidian Local REST API key" }],
    requires: "uvx",
    logo: "obsidian",
    homepage: "https://github.com/MarkusPfundstein/mcp-obsidian",
  },
  {
    id: "apify",
    name: "Apify",
    description: "Thousands of ready scrapers and automations (Actors).",
    category: "web",
    url: "https://mcp.apify.com",
    transport: "http",
    logo: "https://apify.com/favicon.ico",
    homepage: "https://docs.apify.com/platform/integrations/mcp",
  },
  {
    id: "browserbase",
    name: "Browserbase",
    description: "Cloud browsers for agents: open, click, extract.",
    category: "browser",
    command: "npx",
    args: ["-y", "@browserbasehq/mcp-server-browserbase"],
    env: [
      { name: "BROWSERBASE_API_KEY", label: "Browserbase API key" },
      { name: "BROWSERBASE_PROJECT_ID", label: "Browserbase project ID" },
    ],
    homepage: "https://github.com/browserbase/mcp-server-browserbase",
  },
  {
    id: "kiwi",
    name: "Kiwi.com flights",
    description: "Search flights and fares.",
    category: "web",
    url: "https://mcp.kiwi.com",
    transport: "http",
    homepage: "https://mcp-install-instructions.alpic.cloud/servers/kiwi-com-flight-search",
  },
  {
    id: "airbnb",
    name: "Airbnb",
    description: "Search stays and read listing details.",
    category: "web",
    command: "npx",
    args: ["-y", "@openbnb/mcp-server-airbnb", "--ignore-robots-txt"],
    logo: "airbnb",
    homepage: "https://github.com/openbnb-org/mcp-server-airbnb",
  },
  {
    id: "microsoft-learn",
    name: "Microsoft Learn",
    description: "Search and read Microsoft and Azure documentation.",
    category: "dev",
    url: "https://learn.microsoft.com/api/mcp",
    transport: "http",
    logo: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/microsoft.svg",
    homepage: "https://github.com/MicrosoftDocs/mcp",
  },
  {
    id: "shopify-dev",
    name: "Shopify dev",
    description: "Shopify API docs and GraphQL schema for app and theme work.",
    category: "dev",
    command: "npx",
    args: ["-y", "@shopify/dev-mcp@latest"],
    logo: "shopify",
    homepage: "https://shopify.dev/docs/apps/build/devmcp",
  },
  {
    id: "posthog",
    name: "PostHog",
    description: "Product analytics, feature flags and errors in PostHog.",
    category: "data",
    url: "https://mcp.posthog.com/mcp",
    transport: "http",
    logo: "posthog",
    homepage: "https://posthog.com/docs/model-context-protocol",
  },
  {
    id: "prisma",
    name: "Prisma Postgres",
    description: "Create and query Prisma Postgres databases.",
    category: "data",
    url: "https://mcp.prisma.io/mcp",
    transport: "http",
    logo: "prisma",
    homepage: "https://www.prisma.io/docs/postgres/integrations/mcp-server",
  },
  {
    id: "jam",
    name: "Jam",
    description: "Bug reports with console logs, network and video from Jam.",
    category: "dev",
    url: "https://mcp.jam.dev/mcp",
    transport: "http",
    homepage: "https://jam.dev/docs/debug-a-jam/mcp",
  },
  {
    id: "cloudinary",
    name: "Cloudinary",
    description: "Upload, transform and search images and videos.",
    category: "media",
    url: "https://asset-management.mcp.cloudinary.com/sse",
    transport: "sse",
    logo: "cloudinary",
    homepage: "https://cloudinary.com/documentation/cloudinary_llm_mcp",
  },
  {
    id: "wix",
    name: "Wix",
    description: "Build and manage Wix sites, stores and bookings.",
    category: "design",
    url: "https://mcp.wix.com/sse",
    transport: "sse",
    logo: "wix",
    homepage: "https://dev.wix.com/docs/sdk/articles/use-the-wix-mcp/about-the-wix-mcp",
  },
  {
    id: "spotify",
    name: "Spotify",
    description: "Search music and control playback on your devices.",
    category: "media",
    manual: true,
    logo: "spotify",
    homepage: "https://github.com/marcelmarais/spotify-mcp",
  },
  {
    id: "memory",
    name: "Memory",
    description: "A knowledge graph the agent keeps between chats.",
    category: "thinking",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
  },
  {
    id: "sequential-thinking",
    name: "Sequential thinking",
    description: "Lets the agent think through hard problems step by step.",
    category: "thinking",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
  },
  {
    id: "time",
    name: "Time",
    description: "Current time and time zone conversion.",
    category: "thinking",
    command: "uvx",
    args: ["mcp-server-time"],
    requires: "uvx",
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/time",
  },
];

/** The name each agent knows a store plugin by. */
export const mcpStoreServerName = (id: string) => `t5-${id}`;

export const McpStoreListResult = Schema.Struct({
  /** Catalog id → agents it is installed in. */
  installed: Schema.Record(Schema.String, Schema.Array(McpStoreAgent)),
  /** Every MCP server in the agents' configs, from the store or not, by name. */
  servers: Schema.Array(
    Schema.Struct({ name: Schema.String, agents: Schema.Array(McpStoreAgent) }),
  ),
  /** Agents whose CLI was found on this machine. */
  agents: Schema.Array(McpStoreAgent),
  /** Connectors T5 can see but not change: the Claude app, Claude Code projects and plugins. */
  others: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.String })),
  ),
});
export type McpStoreListResult = typeof McpStoreListResult.Type;

export const McpStoreCustomServer = Schema.Struct({
  name: Schema.String,
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  url: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** T5 Code: how a URL server is reached; a command always runs over stdio. */
  transport: Schema.optional(Schema.Literals(["http", "sse"])),
  /** HTTP headers sent to a URL server, such as Authorization. */
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The agents to add it to; all installed agents when left out. */
  agents: Schema.optional(Schema.Array(McpStoreAgent)),
  /** OpenCode only: how long a tool call may take, in milliseconds. */
  timeoutMs: Schema.optional(Schema.Number),
  /** OpenCode only: false adds the server switched off. */
  enabled: Schema.optional(Schema.Boolean),
});
export type McpStoreCustomServer = typeof McpStoreCustomServer.Type;

export const McpStoreInstallInput = Schema.Struct({
  /** A catalog id; ignored when `custom` is given. */
  id: Schema.String,
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  custom: Schema.optional(McpStoreCustomServer),
  /** The game project to prepare, for a plugin with an `engine`. */
  projectPath: Schema.optional(Schema.String),
});
export type McpStoreInstallInput = typeof McpStoreInstallInput.Type;

export const McpEngineProject = Schema.Struct({
  /** The project folder for Unity, the .uproject file for Unreal. */
  path: Schema.String,
  name: Schema.String,
  /** The engine version it opens with, when known. */
  version: Schema.optional(Schema.String),
  /** Already prepared for its MCP server. */
  ready: Schema.Boolean,
  problem: Schema.optional(Schema.Literals(["engineTooOld"])),
});
export type McpEngineProject = typeof McpEngineProject.Type;

export const McpEngineProjectsInput = Schema.Struct({ engine: McpEngine });
export type McpEngineProjectsInput = typeof McpEngineProjectsInput.Type;

export const McpEngineProjectsResult = Schema.Struct({
  projects: Schema.Array(McpEngineProject),
});
export type McpEngineProjectsResult = typeof McpEngineProjectsResult.Type;

/** A server found in the official MCP registry (registry.modelcontextprotocol.io). */
export const McpRegistryServer = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.String,
  version: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
  /** How to run it locally, when it ships a package T5 can start. */
  package: Schema.optional(
    Schema.Struct({
      registry: Schema.Literals(["npm", "pypi"]),
      identifier: Schema.String,
      env: Schema.Array(Schema.Struct({ name: Schema.String, required: Schema.Boolean })),
    }),
  ),
  /** A hosted endpoint, when it has one. */
  remote: Schema.optional(
    Schema.Struct({ url: Schema.String, transport: Schema.Literals(["http", "sse"]) }),
  ),
});
export type McpRegistryServer = typeof McpRegistryServer.Type;

export const McpRegistrySearchInput = Schema.Struct({ query: Schema.String });
export type McpRegistrySearchInput = typeof McpRegistrySearchInput.Type;

export const McpRegistrySearchResult = Schema.Struct({
  servers: Schema.Array(McpRegistryServer),
  error: Schema.optional(Schema.String),
});
export type McpRegistrySearchResult = typeof McpRegistrySearchResult.Type;

/** T5 Code: a Claude Code plugin from a marketplace Claude Code knows (`~/.claude/plugins`). */
export const MarketPlugin = Schema.Struct({
  /** name@marketplace, what `claude plugin install` takes. */
  id: Schema.String,
  name: Schema.String,
  marketplace: Schema.String,
  description: Schema.String,
  category: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  homepage: Schema.optional(Schema.String),
  installed: Schema.Boolean,
});
export type MarketPlugin = typeof MarketPlugin.Type;

export const MarketPluginsResult = Schema.Struct({
  plugins: Schema.Array(MarketPlugin),
  /** Whether the `claude` CLI was found, which installs and removes plugins. */
  canInstall: Schema.Boolean,
});
export type MarketPluginsResult = typeof MarketPluginsResult.Type;

export const MarketPluginChangeInput = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(200)),
  action: Schema.Literals(["install", "uninstall"]),
});
export type MarketPluginChangeInput = typeof MarketPluginChangeInput.Type;

export const MarketPluginChangeResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
});
export type MarketPluginChangeResult = typeof MarketPluginChangeResult.Type;

export const McpStoreChangeResult = Schema.Struct({
  changed: Schema.Array(McpStoreAgent),
  errors: Schema.Array(Schema.Struct({ agent: McpStoreAgent, message: Schema.String })),
});
export type McpStoreChangeResult = typeof McpStoreChangeResult.Type;
