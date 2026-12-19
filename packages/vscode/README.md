# SysGraph — Visual Architecture & System Graph

**SysGraph** is a local-first, WebGL2-accelerated architecture and codebase graph companion for VS Code, Antigravity, and Cursor — built for understanding complex AI-generated codebases, microservices, cloud infrastructure, and live Git diffs side-by-side with your coding agent.

**Zero bundled LLMs or API keys.** SysGraph combines fast deterministic parsers (Tree-sitter WASM, Cloudflare Wrangler, Docker Compose, GitHub Actions, Postgres/env) with a **3-way MCP server** so your existing AI agent can read the architecture graph, annotate semantic domains, and spotlight live request walkthroughs directly on the canvas.

## Getting Started

1. **Right-click any project folder** in the VS Code Explorer and select **`Open in SysGraph`**, *or*
2. Click the **SysGraph icon** in the left Activity Bar to pick a project (or switch between recent SysGraph projects).
3. Connect your AI coding agent via **`SysGraph: Configure MCP Server`** (`$(plug)` icon in the SysGraph sidebar).

## Key Features

* **WebGL2 Liquid Glass Canvas & Focal Mitosis:** Scroll-zoom over any service or package to divide it smoothly around your cursor while sibling nodes push aside, or use the `Infra & Services` / `Modules` / `Files` global presets.
* **Full-System Extraction:** Automatically maps TypeScript/JS/Python modules, monorepo workspace packages, Cloudflare Workers (`wrangler.toml`/`.jsonc`, D1, R2, KV, Queues, Durable Objects, Hyperdrive), Docker Compose stacks, GitHub Actions CI/CD pipelines, and sanitized database connections.
* **Live Git Architectural Diffs:** Toggle **`vs HEAD`**, **`vs main`**, and **`Changed Only`** to inspect newly added, modified, or removed modules and dependencies in real time.
* **3-Way Agent MCP Integration:** Copy any node's `sysgraph://node/<id>` handle from the canvas into chat, or ask your agent to trace flows onto the canvas via `highlight_path` and `focus_node`.
