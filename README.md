<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T5 Code logo" />
</p>

<h1 align="center">T5 Code</h1>

<p align="center">A personal, <strong>unofficial</strong> fork of <a href="https://github.com/pingdotgg/t3code">T3 Code</a>.<br/>Not made, endorsed or supported by T3 Tools Inc.</p>

T5 Code is T3 Code plus a few things for free and self-hosted model APIs:

- **Custom providers in one step.** Settings → Providers → Add: "Custom API…" sits at the top, next to presets for FreeLLMAPI, OpenRouter, Groq, Cohere, Gemini, Mistral, Cerebras, DeepSeek, Together AI, xAI, OpenAI, Ollama and LM Studio. Paste a key and it's done. Each one runs through OpenCode, so it gets OpenCode's tools and skills.
- **Only usable models.** Free accounts see only the models their key can use (no paid models, no used-up ones, no embedding models).
- **A usage bar for every provider.** Limits come from the API where it publishes them (OpenRouter credits and free daily requests, rate-limit headers from Groq, Cohere and others). Where it doesn't, T5 counts the requests and tokens itself through a local relay on 127.0.0.1.
- **Logos.** Each provider shows the favicon of its website, or a logo you upload.
- **Phone via Tailscale.** Settings → Phone shows how to reach T5 Code from your phone over your own tailnet.
- **T3 Code update alert.** Settings → General → "T3 Code update alert" opens a pop-up when T3 Code has a newer release than the one T5 Code is built from.
- **Automatic updates** from this repository's GitHub releases.

T5 Code keeps its data in `~/.t3-fork` and installs to its own folder, so it runs next to the official T3 Code without touching it.

## Install

Download `T5-Code-<version>-x64.exe` from [Releases](../../releases/latest). The build is not code-signed, so Windows SmartScreen asks once: "More info" → "Run anyway".

## Build a release (Windows)

```powershell
bash scripts/t5-release.sh 0.1.1302
```

This builds the installer with the update feed pointing at this repository and publishes it as a GitHub release (`gh` must be signed in). Installed copies pick it up on their next update check.

Version scheme: `0.1.13NN` is T5 build `NN` on top of T3 Code 0.1.13. When T5 is rebased onto a new T3 Code release, bump `T3_BASE_VERSION` in `apps/web/src/upstreamT3Version.ts`.

## License

MIT, like T3 Code. See [LICENSE](./LICENSE). "T3 Code" is a trademark of T3 Tools Inc.; this fork uses its own name and logo.
