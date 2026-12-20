# SysGraph — Visual Architecture & System Graph

[![Visual Studio Marketplace](https://img.shields.io/visual-studio-marketplace/v/SysGraph.sysgraph-vscode?label=VS%20Marketplace&color=2563eb)](https://marketplace.visualstudio.com/items?itemName=SysGraph.sysgraph-vscode)
[![Open VSX Registry](https://img.shields.io/open-vsx/v/SysGraph/sysgraph-vscode?label=Open%20VSX&color=0ea5e9)](https://open-vsx.org/extension/SysGraph/sysgraph-vscode)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate.svg)](https://github.com/rdougla3/sysgraph/blob/main/LICENSE)

**SysGraph** is a local-first, WebGL2-accelerated architecture and codebase graph companion for VS Code, Antigravity, and Cursor. Built for understanding complex AI-generated codebases, microservices, cloud infrastructure, and live Git diffs side-by-side with your coding agent.

**No bundled LLMs or API keys.** SysGraph combines fast deterministic parsers (Tree-sitter WASM, Cloudflare Wrangler, Docker Compose, GitHub Actions, Postgres/env) with a **3-way MCP server** so your existing AI agent can read the architecture graph, annotate semantic domains, and spotlight live request walkthroughs directly on the canvas.

## Where to Install

* **VS Code:** Search **`SysGraph`** in the Extensions view or install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=SysGraph.sysgraph-vscode) (`ext install SysGraph.sysgraph-vscode`).
* **Antigravity, Cursor, Windsurf & VSCodium:** Search **`SysGraph`** in the Extensions view or install from the [Open VSX Registry](https://open-vsx.org/extension/SysGraph/sysgraph-vscode).
* **Manual `.vsix`:** Download the latest `sysgraph-vscode-*.vsix` from [GitHub Releases](https://github.com/rdougla3/sysgraph/releases) and run **`Extensions: Install from VSIX...`**.

## Getting Started

1. **Right-click any project folder** in the Explorer file tree and select **`Open in SysGraph`**, *or*
2. Click the **SysGraph icon** in the left Activity Bar to pick a workspace project (or click **`Clone & Open SysGraph`** to explore SysGraph's own architecture right away).
3. Connect your AI coding agent via **`SysGraph: Configure MCP Server`** (`$(plug)` icon in the SysGraph sidebar header).

## Key Features

* **WebGL2 Liquid Glass Canvas & Focal Mitosis:** Scroll-zoom over any service or package to divide it smoothly around your cursor while sibling nodes push aside, or jump globally across `Infra & Services`, `Modules`, and `Files` tiers.
* **Full-System Extraction:** Automatically maps TypeScript/JS/Python modules, monorepo workspace packages, Cloudflare Workers (`wrangler.toml`/`.jsonc`, D1, R2, KV, Queues, Durable Objects, Hyperdrive), Docker Compose stacks, GitHub Actions CI/CD pipelines, and sanitized database connections.
* **Live Git Architectural Diffs:** Toggle **`vs HEAD`**, **`vs main`**, and **`Changed Only`** to inspect newly added, modified, or removed modules and dependencies in real time.
* **3-Way Agent MCP Integration:** Copy any node's `sysgraph://node/<id>` handle from the canvas into chat, or ask your agent to trace flows onto the canvas via `highlight_path` and `focus_node`.

## Canvas Controls & 3-Way MCP Tools

| Gesture / Tool | Action |
| --- | --- |
| **Scroll / Pinch over a container** | Focal Mitosis — smoothly divides or recombines the targeted service/module around your cursor |
| **Left-Drag / `Space + Drag` / Minimap** | Pan across the canvas (use `Shift + Left-Drag` to pin a top-level node's position) |
| **Double-Click** | Drill down into a container (with breadcrumb navigation) or open a source file in the editor |
| **Right-Click / `⋯`** | Expand/collapse in-place, copy MCP reference, spotlight 2-hop blast radius, or open source file |
| **MCP Read Tools** | `get_system_overview`, `get_node_details`, `get_blast_radius`, `get_architectural_diff` |
| **MCP Write & Canvas Tools** | `upsert_semantic_group`, `annotate_node`, `upsert_custom_edge`, `remove_override`, `focus_node`, `highlight_path`, `clear_highlights` |
