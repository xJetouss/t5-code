/* oxlint-disable t3code/no-untranslated-copy -- catalog data shown as product names, like MCP_CATALOG */
// T5 Code: connectors the shared catalog does not list yet. They install as custom MCP servers
// named `t5-<id>`, so the server needs no catalog change. `${NAME}` in an argument is filled from
// the field of that name and is not passed as an environment variable.
import type { McpCatalogEntry } from "@t3tools/contracts";

const avatar = (owner: string) => `https://github.com/${owner}.png?size=96`;

export const EXTRA_CONNECTORS: ReadonlyArray<McpCatalogEntry> = [
  {
    id: "unity",
    name: "Unity",
    description:
      "Control the Unity editor: scenes, GameObjects, components, tests and the console. Add the Unity package from Package Manager (git URL in the guide), then open Tools > MCP Unity and click Configure.",
    category: "design",
    manual: true,
    logo: "unity",
    homepage: "https://github.com/CoderGamester/mcp-unity",
  },
  {
    id: "unity-mcp",
    name: "Unity MCP (AI Game Developer)",
    description:
      "Alternative Unity bridge with runtime tools. Install the Unity plugin from the releases page; it sets up its server for you.",
    category: "design",
    manual: true,
    logo: "unity",
    homepage: "https://github.com/IvanMurzak/Unity-MCP",
  },
  {
    id: "unreal",
    name: "Unreal Engine",
    description:
      "Spawn actors, edit Blueprints and drive the Unreal editor. Copy the UnrealMCP plugin into your project, then run its Python server with uv (steps in the guide).",
    category: "design",
    manual: true,
    logo: "unrealengine",
    homepage: "https://github.com/chongdashu/unreal-mcp",
  },
  {
    id: "roblox-studio",
    name: "Roblox Studio",
    description: "Let agents read and edit places in Roblox Studio (installer in the guide).",
    category: "design",
    manual: true,
    logo: "roblox",
    homepage: "https://github.com/Roblox/studio-rust-mcp-server",
  },
  {
    id: "ableton",
    name: "Ableton Live",
    description: "Create tracks, clips and devices in Ableton Live (needs its Remote Script).",
    category: "media",
    command: "uvx",
    args: ["ableton-mcp"],
    requires: "uvx",
    logo: "abletonlive",
    homepage: "https://github.com/ahujasid/ableton-mcp",
  },
  {
    id: "puppeteer",
    name: "Puppeteer",
    description: "Drive Chrome with Puppeteer: navigate, screenshot, click and run scripts.",
    category: "browser",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-puppeteer"],
    logo: "puppeteer",
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    description: "Query and inspect a Postgres database, explain plans and check health.",
    category: "data",
    command: "uvx",
    args: ["postgres-mcp", "--access-mode=restricted"],
    requires: "uvx",
    env: [{ name: "DATABASE_URI", label: "Connection string (postgresql://…)" }],
    logo: "postgresql",
    homepage: "https://github.com/crystaldba/postgres-mcp",
  },
  {
    id: "sqlite",
    name: "SQLite",
    description: "Read and write a local SQLite database file.",
    category: "data",
    command: "uvx",
    args: ["mcp-server-sqlite", "--db-path", "${DB_PATH}"],
    requires: "uvx",
    env: [{ name: "DB_PATH", label: "Path to the .db file" }],
    logo: "sqlite",
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
  },
  {
    id: "filesystem",
    name: "Filesystem",
    description: "Read, write and search files inside one folder you choose.",
    category: "files",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "${FOLDER}"],
    env: [{ name: "FOLDER", label: "Folder the agent may use" }],
    logo: avatar("modelcontextprotocol"),
    homepage: "https://github.com/modelcontextprotocol/servers",
  },
  {
    id: "redis",
    name: "Redis",
    description: "Get, set and search keys in a Redis server.",
    category: "data",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-redis", "${REDIS_URL}"],
    env: [{ name: "REDIS_URL", label: "Redis URL (redis://localhost:6379)" }],
    logo: "redis",
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
  },
  {
    id: "aws-api",
    name: "AWS",
    description: "Run AWS CLI commands and look up services with your local AWS credentials.",
    category: "dev",
    command: "uvx",
    args: ["awslabs.aws-api-mcp-server@latest"],
    requires: "uvx",
    logo: avatar("awslabs"),
    homepage: "https://github.com/awslabs/mcp",
  },
  {
    id: "azure",
    name: "Azure",
    description: "Manage Azure resources: storage, Cosmos DB, monitor logs and more.",
    category: "dev",
    command: "npx",
    args: ["-y", "@azure/mcp@latest", "server", "start"],
    logo: avatar("Azure"),
    homepage: "https://github.com/microsoft/mcp",
  },
  {
    id: "heroku",
    name: "Heroku",
    description: "Deploy and manage Heroku apps, dynos, add-ons and logs.",
    category: "dev",
    command: "npx",
    args: ["-y", "@heroku/mcp-server"],
    env: [{ name: "HEROKU_API_KEY", label: "Heroku API key" }],
    logo: "heroku",
    homepage: "https://github.com/heroku/heroku-mcp-server",
  },
  {
    id: "terraform",
    name: "Terraform",
    description: "Look up Terraform providers, modules and registry docs (runs in Docker).",
    category: "dev",
    command: "docker",
    args: ["run", "-i", "--rm", "hashicorp/terraform-mcp-server"],
    requires: "docker",
    logo: "terraform",
    homepage: "https://github.com/hashicorp/terraform-mcp-server",
  },
  {
    id: "semgrep",
    name: "Semgrep",
    description: "Scan code for security bugs with Semgrep rules.",
    category: "dev",
    command: "uvx",
    args: ["semgrep-mcp"],
    requires: "uvx",
    logo: avatar("semgrep"),
    homepage: "https://github.com/semgrep/mcp",
  },
  {
    id: "chroma",
    name: "Chroma",
    description: "Store and search embeddings in a Chroma vector database.",
    category: "data",
    command: "uvx",
    args: ["chroma-mcp"],
    requires: "uvx",
    logo: avatar("chroma-core"),
    homepage: "https://github.com/chroma-core/chroma-mcp",
  },
  {
    id: "qdrant",
    name: "Qdrant",
    description: "Keep memories and search them in a Qdrant vector database.",
    category: "data",
    command: "uvx",
    args: ["mcp-server-qdrant"],
    requires: "uvx",
    env: [
      { name: "QDRANT_URL", label: "Qdrant URL" },
      { name: "COLLECTION_NAME", label: "Collection name" },
    ],
    logo: avatar("qdrant"),
    homepage: "https://github.com/qdrant/mcp-server-qdrant",
  },
  {
    id: "pinecone",
    name: "Pinecone",
    description: "Search and manage Pinecone indexes and their docs.",
    category: "data",
    command: "npx",
    args: ["-y", "@pinecone-database/mcp"],
    env: [{ name: "PINECONE_API_KEY", label: "Pinecone API key" }],
    logo: avatar("pinecone-io"),
    homepage: "https://github.com/pinecone-io/pinecone-mcp",
  },
  {
    id: "google-maps",
    name: "Google Maps",
    description: "Geocode places, get directions and search nearby.",
    category: "web",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-google-maps"],
    env: [{ name: "GOOGLE_MAPS_API_KEY", label: "Google Maps API key" }],
    logo: "googlemaps",
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
  },
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Search and read files in Google Drive (needs an OAuth client, see the guide).",
    category: "files",
    manual: true,
    logo: "googledrive",
    homepage: "https://github.com/modelcontextprotocol/servers-archived",
  },
];

/** The MCP server name an extra connector installs under. */
export const extraServerName = (id: string) => `t5-${id}`;

const FIELD = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;

/** Splits the fields into filled-in arguments and environment variables. */
export function resolveExtraConnector(
  entry: McpCatalogEntry,
  values: Record<string, string>,
): { readonly args: ReadonlyArray<string>; readonly env: Record<string, string> } {
  const inArgs = new Set<string>();
  const args = (entry.args ?? []).map((arg) => {
    const field = FIELD.exec(arg)?.[1];
    if (!field) return arg;
    inArgs.add(field);
    return values[field]?.trim() ?? "";
  });
  const env: Record<string, string> = {};
  for (const field of entry.env ?? []) {
    if (!inArgs.has(field.name)) env[field.name] = values[field.name]?.trim() ?? "";
  }
  return { args, env };
}
