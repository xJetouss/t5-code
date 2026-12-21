// T5 Code: Skills, a catalog of agent skills (SKILL.md folders) to install with one click.
// Installing runs the open `skills` CLI (vercel-labs/skills), which copies the skill into every
// agent's skills folder (Claude Code, Codex, OpenCode and more).
import * as Schema from "effect/Schema";

export interface SkillCatalogEntry {
  /** The skill's folder name, as the `skills` CLI knows it. */
  readonly id: string;
  readonly description: string;
  /** Where it comes from: `owner/repo` on GitHub, or a site with a well-known skills index. */
  readonly source: string;
  /** Installs, in thousands, from skills.sh (0 when unknown). */
  readonly installsK: number;
  /** GitHub stars of its source repository (0 when not on GitHub). */
  readonly stars: number;
}

export const SKILL_CATALOG: ReadonlyArray<SkillCatalogEntry> = [
  {
    id: "reverse-engineer-anything",
    description: "Reverse engineers an app or system from its behavior and rebuilds it.",
    source: "morluto/rea",
    installsK: 0,
    stars: 494608,
  },
  {
    id: "ponytail",
    description:
      "Lazy senior dev mode: the smallest change that fully solves the task, and a short reply.",
    source: "DietrichGebert/ponytail",
    installsK: 0,
    stars: 207813,
  },
  {
    id: "graphify",
    description:
      "Turns a codebase or documents into a knowledge graph and answers from it with fewer tokens.",
    source: "safishamsi/graphify",
    installsK: 0,
    stars: 159049,
  },
  {
    id: "design-taste-frontend",
    description:
      "Anti-slop frontend design: art direction, plain copy and polished company websites.",
    source: "Leonxlnx/taste-skill",
    installsK: 0,
    stars: 127562,
  },
  {
    id: "caveman",
    description:
      "Terse replies: the answer first, no filler, every technical fact kept. Saves output tokens.",
    source: "JuliusBrussee/caveman",
    installsK: 0,
    stars: 125818,
  },
  {
    id: "impeccable",
    description:
      "Design vocabulary for frontends: shape, critique, audit, polish and animate an interface.",
    source: "pbakaus/impeccable",
    installsK: 0,
    stars: 124523,
  },
  {
    id: "archify",
    description:
      "Architecture, sequence, data-flow and ERD diagrams as explorable standalone pages.",
    source: "tt-a1i/archify",
    installsK: 0,
    stars: 106812,
  },
  {
    id: "understand",
    description: "Analyzes a codebase into an interactive knowledge graph of its architecture.",
    source: "Egonex-AI/Understand-Anything",
    installsK: 0,
    stars: 95993,
  },
  {
    id: "last30days",
    description:
      "Researches what happened about a topic in the last 30 days across social and news sources.",
    source: "mvanhorn/last30days-skill",
    installsK: 0,
    stars: 82783,
  },
  {
    id: "diagram-design",
    description:
      "Editorial diagrams: architecture, flowcharts, sequences, state machines, timelines.",
    source: "cathrynlavery/diagram-design",
    installsK: 0,
    stars: 81072,
  },
  {
    id: "humanizer",
    description: "Rewrites AI-sounding text so it reads like a person wrote it, meaning unchanged.",
    source: "blader/humanizer",
    installsK: 0,
    stars: 78783,
  },
  {
    id: "i-have-adhd",
    description: "Answers that lead with the next action, numbered steps and no tangents.",
    source: "ayghri/i-have-adhd",
    installsK: 0,
    stars: 65767,
  },
  {
    id: "open-code-review",
    description:
      "Reviews workspace changes, pull requests, commits or branch comparisons with a full review pipeline.",
    source: "alibaba/open-code-review",
    installsK: 0,
    stars: 59153,
  },
  {
    id: "book-to-skill",
    description: "Turns books and documents (PDF, EPUB, DOCX, Markdown) into agent skills.",
    source: "virgiliojr94/book-to-skill",
    installsK: 0,
    stars: 40074,
  },
  {
    id: "frontend-slides",
    description: "Animated HTML presentations from scratch or from a PowerPoint file.",
    source: "zarazhangrui/frontend-slides",
    installsK: 0,
    stars: 34197,
  },
  {
    id: "anatomy",
    description:
      "Detailed interactive isometric SVG figures that explain a technical idea as an object.",
    source: "wheresryan22/anatomy",
    installsK: 0,
    stars: 30987,
  },
  {
    id: "skill-inspector",
    description:
      "Checks an agent skill for vulnerabilities and malicious patterns before you install it.",
    source: "NVIDIA/SkillSpector",
    installsK: 0,
    stars: 29362,
  },
  {
    id: "planning-with-files",
    description:
      "Persistent file-based plans for long multi-step tasks that survive context resets.",
    source: "OthmanAdi/planning-with-files",
    installsK: 0,
    stars: 28458,
  },
  {
    id: "lemo-opuscar",
    description: "Short films made entirely in code, in one of 99 ready film styles.",
    source: "lemomo-ai/lemo-opuscar",
    installsK: 0,
    stars: 27673,
  },
  {
    id: "ego-browser",
    description: "Opens and operates websites: forms, buttons, screenshots and page reading.",
    source: "citrolabs/ego-lite",
    installsK: 0,
    stars: 27201,
  },
  {
    id: "video-shotcraft",
    description:
      "Cinematic product videos from a frontend project with Remotion and real page captures.",
    source: "Vincentwei1021/video-shotcraft",
    installsK: 0,
    stars: 26100,
  },
  {
    id: "brag",
    description: "Turns the project you just built into a short shareable launch video.",
    source: "latent-spaces/brag",
    installsK: 0,
    stars: 23858,
  },
  {
    id: "notebooklm",
    description:
      "Drives Google NotebookLM from the agent: notebooks, sources, notes and audio overviews.",
    source: "teng-lin/notebooklm-py",
    installsK: 0,
    stars: 20543,
  },
  {
    id: "prompt-master",
    description: "Writes and fixes prompts for a specific AI tool when you ask for one.",
    source: "nidhinjs/prompt-master",
    installsK: 0,
    stars: 16765,
  },
  {
    id: "rust-anything",
    description: "Ports TypeScript, Python, Go, C and more to Rust, step by step with checks.",
    source: "erkamyaman/rust-anything",
    installsK: 0,
    stars: 15803,
  },
  {
    id: "skill-builder",
    description: "Builds agent skills from documentation sites, GitHub repositories and PDFs.",
    source: "yusufkaraaslan/Skill_Seekers",
    installsK: 0,
    stars: 15470,
  },
  {
    id: "opentui",
    description: "Builds terminal user interfaces with OpenTUI: components, layout, testing.",
    source: "anomalyco/opentui",
    installsK: 0,
    stars: 14049,
  },
  {
    id: "kami",
    description:
      "Typesets professional documents: one-pagers, white papers, letters, portfolios and decks.",
    source: "tw93/Kami",
    installsK: 0,
    stars: 12793,
  },
  {
    id: "pixelfx",
    description: "Pixel art effects and sprite animations in code, from 244 ready-made ones.",
    source: "patch-gg/pixelfx",
    installsK: 0,
    stars: 12139,
  },
  {
    id: "directing-stickman-videos",
    description:
      "Turns notes or scripts into finished stick figure and whiteboard explainer videos.",
    source: "kaomei/stickman-video-director",
    installsK: 0,
    stars: 11015,
  },
  {
    id: "openshorts",
    description:
      "Cuts long videos into vertical clips with subtitles for TikTok, Reels and Shorts.",
    source: "mutonby/openshorts",
    installsK: 0,
    stars: 10407,
  },
  {
    id: "logo-design",
    description: "Logo and brand mark design from brief to production files.",
    source: "kaankiziltug/logo-design-skill",
    installsK: 0,
    stars: 9030,
  },
  {
    id: "codex-ppt",
    description: "Visually unified slide decks (PPTX) from articles, reports, papers or notes.",
    source: "ningzimu/codex-ppt-skill",
    installsK: 0,
    stars: 8480,
  },
  {
    id: "geo-sleuth",
    description: "Works out where and when a photo was taken, with tool-verified reasoning.",
    source: "Oldcircle/geo-sleuth",
    installsK: 0,
    stars: 8395,
  },
  {
    id: "gepa-optimize-anything",
    description:
      "Automatically improves anything that can be scored: prompts, code, configs, schemas.",
    source: "gepa-ai/gepa",
    installsK: 0,
    stars: 7775,
  },
  {
    id: "asset-gen",
    description: "Game and project assets: images, transparent sprites and animated sprite GIFs.",
    source: "htdt/godogen",
    installsK: 0,
    stars: 7608,
  },
  {
    id: "fast-anything",
    description:
      "Speeds up a slow app by porting its hot paths to a faster language, with benchmarks.",
    source: "EL4CTEO/fast-anything",
    installsK: 0,
    stars: 7192,
  },
  {
    id: "answer-me-with-html",
    description: "Answers a hard question as a one-page visual HTML explainer.",
    source: "QingYunA/answer-me-with-html",
    installsK: 0,
    stars: 6898,
  },
  {
    id: "install-anti-slop",
    description: "Adds anti-slop lint rules that catch typical AI-written code patterns.",
    source: "dmmulroy/anti-slop",
    installsK: 0,
    stars: 6697,
  },
  {
    id: "extract-design",
    description: "Extracts a website's full design system: tokens, Tailwind config and a preview.",
    source: "Manavarya09/design-extract",
    installsK: 0,
    stars: 5299,
  },
  {
    id: "onetake",
    description:
      "Short product motion videos as one continuous HTML composition, rendered frame by frame.",
    source: "feitangyuan/onetake",
    installsK: 0,
    stars: 5067,
  },
  {
    id: "council",
    description: "A council of thinker personas deliberates a hard decision from several angles.",
    source: "0xNyk/council-of-high-intelligence",
    installsK: 0,
    stars: 4951,
  },
  {
    id: "oil-ui",
    description:
      "UI design for websites, apps and dashboards: explore directions, refine and review.",
    source: "oil-oil/oil-ui",
    installsK: 0,
    stars: 4504,
  },
  {
    id: "task-observer",
    description:
      "Turns your corrections and repeated workflows into small, evidenced skill updates.",
    source: "rebelytics/one-skill-to-rule-them-all",
    installsK: 0,
    stars: 4146,
  },
  {
    id: "anything2explainer",
    description: "A topic in, a narrated explainer video out, with chapters and subtitles.",
    source: "Vincentwei1021/anything2explainer",
    installsK: 0,
    stars: 3999,
  },
  {
    id: "find-skills",
    description: "Finds and installs the right skill when you ask “is there a skill for X?”.",
    source: "vercel-labs/skills",
    installsK: 4700,
    stars: 42942,
  },
  {
    id: "agent-browser",
    description: "Browser automation for agents: navigate, fill forms, click, take screenshots.",
    source: "vercel-labs/agent-browser",
    installsK: 1900,
    stars: 55960,
  },
  {
    id: "hyperframes",
    description:
      "Make, edit and animate videos as HTML and render them (launch films, explainers).",
    source: "heygen-com/hyperframes",
    installsK: 1800,
    stars: 97850,
  },
  {
    id: "hyperframes-cli",
    description: "HyperFrames CLI: new project, check frames, timeline, preview, render.",
    source: "heygen-com/hyperframes",
    installsK: 1800,
    stars: 97850,
  },
  {
    id: "design-mobile-apps",
    description: "Design mobile app screens and build them in React Native or HTML.",
    source: "designed-by-ai/skills",
    installsK: 1800,
    stars: 57,
  },
  {
    id: "grill-me",
    description: "A relentless interview that sharpens a plan or design.",
    source: "mattpocock/skills",
    installsK: 1700,
    stars: 343482,
  },
  {
    id: "media-use",
    description:
      "Find or make media for videos: music, sound effects, images, icons, voice-over, avatars.",
    source: "heygen-com/hyperframes",
    installsK: 1700,
    stars: 97850,
  },
  {
    id: "reddit-automation",
    description: "Finds Reddit threads with real demand and drafts helpful, openly marked replies.",
    source: "flowkit-labs/skills",
    installsK: 1700,
    stars: 54,
  },
  {
    id: "hyperframes-registry",
    description:
      "About 450 ready HyperFrames blocks: transitions, overlays, titles, captions, charts.",
    source: "heygen-com/hyperframes",
    installsK: 1600,
    stars: 97850,
  },
  {
    id: "grill-with-docs",
    description: "Like grill-me, and writes ADRs and a glossary as it goes.",
    source: "mattpocock/skills",
    installsK: 1400,
    stars: 343482,
  },
  {
    id: "improve-codebase-architecture",
    description:
      "Scans a codebase for deepening chances, writes an HTML report, then interviews you.",
    source: "mattpocock/skills",
    installsK: 1300,
    stars: 343482,
  },
  {
    id: "tdd",
    description: "Test-driven development: red, green, refactor, integration tests.",
    source: "mattpocock/skills",
    installsK: 1300,
    stars: 343482,
  },
  {
    id: "grilling",
    description: "Questions a plan, decision or idea for weak spots, step by step.",
    source: "mattpocock/skills",
    installsK: 1200,
    stars: 343482,
  },
  {
    id: "handoff",
    description: "Condenses the conversation into a handoff document for the next agent.",
    source: "mattpocock/skills",
    installsK: 1200,
    stars: 343482,
  },
  {
    id: "frontend-design",
    description: "Distinctive, intentional UI design: look, typography, layout.",
    source: "anthropics/skills",
    installsK: 1200,
    stars: 206245,
  },
  {
    id: "ui-taste",
    description: "Design sense and UI quality for agents.",
    source: "uizze.sh",
    installsK: 1200,
    stars: 0,
  },
  {
    id: "ai-avatar-video",
    description: "Avatar and talking-head videos (P-Video-Avatar, OmniHuman, Fabric).",
    source: "101-skills/superpowers",
    installsK: 1100,
    stars: 41,
  },
  {
    id: "ai-image-generation",
    description: "AI images with GPT-Image, FLUX, Gemini, Seedream and more.",
    source: "101-skills/superpowers",
    installsK: 1100,
    stars: 41,
  },
  {
    id: "ai-video-generation",
    description: "AI videos with Veo, Seedance, Kling, Wan and more through inference.sh.",
    source: "101-skills/superpowers",
    installsK: 1100,
    stars: 41,
  },
  {
    id: "twitter-automation",
    description: "Automates X/Twitter: post, like, repost, manage users.",
    source: "101-skills/superpowers",
    installsK: 1100,
    stars: 41,
  },
  {
    id: "hyperframes-animation",
    description: "Animation know-how for HyperFrames: motion rules, scene blueprints, transitions.",
    source: "heygen-com/hyperframes",
    installsK: 1000,
    stars: 97850,
  },
  {
    id: "remotion-best-practices",
    description: "Router and best practices for all Remotion video skills.",
    source: "remotion-dev/skills",
    installsK: 1000,
    stars: 9060,
  },
  {
    id: "brainstorming",
    description: "Turns a rough idea into a design through questions before any code.",
    source: "obra/superpowers",
    installsK: 900,
    stars: 335347,
  },
  {
    id: "docx",
    description: "Create, edit and read Word documents, with tracked changes and comments.",
    source: "anthropics/skills",
    installsK: 900,
    stars: 206245,
  },
  {
    id: "webapp-testing",
    description: "Tests local web apps with Playwright: screenshots, logs and UI checks.",
    source: "anthropics/skills",
    installsK: 0,
    stars: 206245,
  },
  {
    id: "mcp-builder",
    description: "Guides building high-quality MCP servers in TypeScript or Python.",
    source: "anthropics/skills",
    installsK: 0,
    stars: 206245,
  },
  {
    id: "canvas-design",
    description: "Creates posters and visual art as PNG or PDF from a design philosophy.",
    source: "anthropics/skills",
    installsK: 0,
    stars: 206245,
  },
  {
    id: "pdf",
    description: "Read, fill, merge, split and create PDF files.",
    source: "anthropics/skills",
    installsK: 900,
    stars: 206245,
  },
  {
    id: "systematic-debugging",
    description: "Four-phase debugging: find the root cause before fixing.",
    source: "obra/superpowers",
    installsK: 850,
    stars: 335347,
  },
  {
    id: "writing-plans",
    description: "Writes step-by-step implementation plans an agent can follow.",
    source: "obra/superpowers",
    installsK: 850,
    stars: 335347,
  },
  {
    id: "pptx",
    description: "Create and edit PowerPoint decks with layouts and speaker notes.",
    source: "anthropics/skills",
    installsK: 850,
    stars: 206245,
  },
  {
    id: "xlsx",
    description: "Spreadsheets with formulas, formatting and charts.",
    source: "anthropics/skills",
    installsK: 850,
    stars: 206245,
  },
  {
    id: "executing-plans",
    description: "Works through a written plan in batches with checkpoints.",
    source: "obra/superpowers",
    installsK: 800,
    stars: 335347,
  },
  {
    id: "test-driven-development",
    description: "Write the failing test first, then the code.",
    source: "obra/superpowers",
    installsK: 800,
    stars: 335347,
  },
  {
    id: "skill-creator",
    description: "Write, test and improve your own skills.",
    source: "anthropics/skills",
    installsK: 800,
    stars: 206245,
  },
  {
    id: "verification-before-completion",
    description: "Proves work is done (build, tests, output) before saying so.",
    source: "obra/superpowers",
    installsK: 750,
    stars: 335347,
  },
  {
    id: "canopy-part-title",
    description: "Leaves sweep through the frame and part to reveal the headline.",
    source: "heygen-com/hyperframes",
    installsK: 0,
    stars: 97850,
  },
  {
    id: "pr-labeling",
    description:
      "Classify a skills CLI pull request from its description and patch, while respecting existing labels.",
    source: "vercel-labs/skills",
    installsK: 0,
    stars: 42942,
  },
  {
    id: "deploy-to-vercel",
    description: "Deploy applications and websites to Vercel.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "vercel-cli-with-tokens",
    description: "Deploy and manage projects on Vercel using token-based authentication.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "vercel-composition-patterns",
    description: "React composition patterns that scale.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "vercel-optimize",
    description:
      "Use for Vercel cost and performance optimization on deployed projects, especially Next.js, SvelteKit, Nuxt, and limited Astro apps.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "vercel-react-best-practices",
    description: "React and Next.js performance optimization guidelines from Vercel Engineering.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "vercel-react-native-skills",
    description: "React Native and Expo best practices for building performant mobile apps.",
    source: "vercel-labs/agent-skills",
    installsK: 0,
    stars: 35722,
  },
  {
    id: "remotion-captions",
    description: "Transcribing, displaying and animating captions",
    source: "remotion-dev/skills",
    installsK: 0,
    stars: 9060,
  },
  {
    id: "remotion-create",
    description: "Create a new Remotion video",
    source: "remotion-dev/skills",
    installsK: 0,
    stars: 9060,
  },
  {
    id: "remotion-docs",
    description: "Search Remotion documentation",
    source: "remotion-dev/skills",
    installsK: 0,
    stars: 9060,
  },
  {
    id: "remotion-elements",
    description:
      "Installs Elements, reusable video components such as titles, backgrounds, charts and caption styles, into a Remotion project with `npx remotion ele…",
    source: "remotion-dev/skills",
    installsK: 0,
    stars: 9060,
  },
  {
    id: "remotion-interactivity",
    description:
      "Structures Remotion markup so layers, timing and styles are editable in Remotion Studio.",
    source: "remotion-dev/skills",
    installsK: 0,
    stars: 9060,
  },
  {
    id: "address-sanitizer",
    description:
      "Builds and runs code under AddressSanitizer to catch buffer overflows, use-after-free, and other memory errors during fuzzing or tests.",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "adjudicate-regression",
    description:
      "Use when deciding whether source and live reproduction evidence establish a new regression or an exclusion.",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "aflpp",
    description:
      "Sets up and runs AFL++ for multi-core fuzzing of C/C++ projects built with afl-clang-fast or afl-gcc-fast.",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "agentic-actions-auditor",
    description:
      "Audits GitHub Actions workflows for security vulnerabilities in AI agent integrations including Claude Code Action, Gemini CLI, OpenAI Codex, and G…",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "algorand-vulnerability-scanner",
    description:
      "Scans Algorand smart contracts for 11 common vulnerabilities including rekeying attacks, unchecked transaction fees, missing field validations, and…",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "atheris",
    description: "Sets up and runs Atheris, the coverage-guided Python fuzzer built on libFuzzer.",
    source: "trailofbits/skills",
    installsK: 0,
    stars: 8732,
  },
  {
    id: "eas-app-stores",
    description:
      "Build and submit iOS and Android apps with EAS to TestFlight, the App Store, or Google Play.",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "eas-hosting",
    description:
      "Deploy Expo websites and Expo Router API routes to EAS Hosting - export the web bundle, deploy to production or PR preview URLs, manage environment…",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "eas-observe",
    description:
      "Use for anything related to EAS Observe - adding `expo-observe` to an Expo project (ObserveRoot/AppMetricsRoot, markInteractive, useObserve, Observ…",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "eas-simulator",
    description:
      "Run and control a user's app on a remote iOS/Android simulator with Expo Simulators (also called EAS Simulator).",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "eas-update",
    description:
      "Configure and use EAS Update for over-the-air JavaScript and asset updates with expo-updates and EAS CLI.",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "eas-update-insights",
    description:
      "Check the health of published EAS Update: crash rates, install/launch counts, unique users, payload size, and the split between embedded and OTA us…",
    source: "expo/skills",
    installsK: 0,
    stars: 4364,
  },
  {
    id: "agents-sdk",
    description:
      "Build, debug, or review Cloudflare Agents SDK applications using the agents package.",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "artifacts",
    description:
      "Build, debug, or review code that uses Cloudflare Artifacts, Git-compatible versioned storage, from Workers, the REST API, or Git clients.",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "basin",
    description:
      "Build and troubleshoot Cloudflare Basin analytics workflows with Basin Pipelines, Basin Catalog, and Basin SQL.",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "cf-cli",
    description:
      "Cloudflare's official cf CLI (beta) for the public Cloudflare API and Workers projects.",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "cloudflare",
    description:
      "Discover and choose Cloudflare products for apps, APIs, AI agents, storage, networking, and security.",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "cloudflare-app-bootstrap",
    description:
      "Get a Cloudflare Workers app to a working local request by connecting its bindings, secrets, and initial data, then verifying real application beha…",
    source: "cloudflare/skills",
    installsK: 0,
    stars: 3637,
  },
  {
    id: "supabase",
    description: "Use when doing ANY task involving Supabase.",
    source: "supabase/agent-skills",
    installsK: 0,
    stars: 3216,
  },
  {
    id: "supabase-postgres-best-practices",
    description: "Postgres best practices maintained by Supabase, for Postgres running anywhere.",
    source: "supabase/agent-skills",
    installsK: 0,
    stars: 3216,
  },
  {
    id: "agent-device",
    description:
      "Automates interactions for Apple-platform apps (iOS, tvOS, macOS) and Android devices.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
  {
    id: "assess-react-native-migration",
    description:
      "Assesses whether and how an existing mobile product should migrate to React Native.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
  {
    id: "create-react-native-library",
    description:
      "Scaffolds React Native libraries with create-react-native-library for standalone libraries or local native modules and views.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
  {
    id: "dogfood",
    description:
      "Systematically explore and test a mobile app on iOS/Android with agent-device to find bugs, UX issues, and other problems.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
  {
    id: "github-actions",
    description:
      "GitHub Actions workflow patterns for React Native iOS simulator and Android emulator cloud builds with downloadable artifacts.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
  {
    id: "react-native-best-practices",
    description:
      "Provides React Native performance optimization guidelines for FPS, TTI, bundle size, memory leaks, re-renders, and animations.",
    source: "callstackincubator/agent-skills",
    installsK: 0,
    stars: 1725,
  },
];

export const InstalledSkill = Schema.Struct({
  /** The skill's folder name. */
  name: Schema.String,
  /** From its SKILL.md, when it has one. */
  description: Schema.optional(Schema.String),
  /** The skill's folder (holds SKILL.md); any agent can read and follow it from there. */
  path: Schema.optional(Schema.String),
  /** Agents whose skills folder has it: claude, codex, opencode, agents (shared). */
  agents: Schema.Array(Schema.String),
});
export type InstalledSkill = typeof InstalledSkill.Type;

export const SkillsListResult = Schema.Struct({
  /** Skill folder names found in the agents' skills folders. */
  installed: Schema.Array(Schema.String),
  /** Every installed skill, from the catalog or not. */
  skills: Schema.Array(InstalledSkill),
});
export type SkillsListResult = typeof SkillsListResult.Type;

export const SkillsChangeInput = Schema.Struct({ id: Schema.String });
export type SkillsChangeInput = typeof SkillsChangeInput.Type;

export const SkillsChangeResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
});
export type SkillsChangeResult = typeof SkillsChangeResult.Type;
