# SysGraph — Visual Architecture & System Graph

[![Visual Studio Marketplace](https://vsmarketplacebadges.dev/version-short/SysGraph.sysgraph-vscode.svg)](https://marketplace.visualstudio.com/items?itemName=SysGraph.sysgraph-vscode)
[![Open VSX Registry](https://img.shields.io/open-vsx/v/SysGraph/sysgraph-vscode?label=Open%20VSX&color=0ea5e9)](https://open-vsx.org/extension/SysGraph/sysgraph-vscode)
[![CI](https://github.com/rdougla3/sysgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/rdougla3/sysgraph/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate.svg)](./LICENSE)

**SysGraph** is a local-first, WebGL2-accelerated architecture and codebase graph companion for **VS Code, Antigravity, Cursor, Windsurf, and VSCodium**. Built for understanding complex AI-generated codebases, microservices, cloud infrastructure, and live Git diffs side-by-side with your coding agent.

**No bundled LLMs or API keys.** SysGraph combines fast deterministic parsers (Tree-sitter WASM for TypeScript/JS, Java, Python, and C++; CMake, Maven, Gradle, Angular, and npm/pnpm workspaces; cross-service REST/HTTP routes & clients; framework-general DI wiring; Cloudflare Wrangler, Docker Compose, GitHub Actions, and sanitized JDBC/Postgres/env configs) with a **3-way MCP server** so your existing AI agent acts as the semantic intelligence layer.

## Install

Search **`SysGraph`** in the Extensions view of VS Code, Antigravity, Cursor, Windsurf, or VSCodium, install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=SysGraph.sysgraph-vscode) or [Open VSX Registry](https://open-vsx.org/extension/SysGraph/sysgraph-vscode), or download the latest `.vsix` from [GitHub Releases](https://github.com/rdougla3/sysgraph/releases).

Once installed:
1. Right-click any project folder in the Explorer and select **`Open in SysGraph`**, or open the **SysGraph** icon in the left Activity Bar (includes a 1-click **`Clone & Open SysGraph`** demo).
2. Click **`Configure MCP Server`** (`$(plug)` icon in the SysGraph sidebar) to connect Antigravity, Cursor, Claude Code, or VS Code Copilot in one click.

## Monorepo Architecture

* `packages/schema` (`@sysgraph/schema`) — Zod graph, `.sysgraph.yaml` override config, and WebSocket/Webview protocol schemas.
* `packages/engine` (`@sysgraph/engine`) — Deterministic infrastructure & Tree-sitter WASM code extractors, in-memory Git architectural differ, local token-authenticated daemon (`127.0.0.1`), and 3-way `stdio` MCP server.
* `packages/ui` (`@sysgraph/ui`) — Pure WebGL2 instanced canvas engine with 4-pass Framebuffer Liquid Glass optics, SDF typography, Focal Mitosis spring physics, and off-thread ELK Web Worker layout.
* `packages/vscode` (`sysgraph-vscode`) — Self-contained VS Code / Open VSX extension bundle.

## Local Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm package:vsix
```

### Run Standalone Browser Daemon

```bash
node packages/engine/dist/cli.js serve /path/to/your/project
```

## 3-Way MCP Tools

* **Read:** `get_system_overview`, `get_node_details`, `get_blast_radius`, `get_architectural_diff`
* **Write (`.sysgraph.yaml`):** `upsert_semantic_group`, `annotate_node`, `upsert_custom_edge`, `remove_override`
* **Live Canvas Control:** `focus_node`, `highlight_path`, `clear_highlights`
