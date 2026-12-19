# SysGraph — Visual System & Codebase Graph Companion

**SysGraph** is a local-first architecture & codebase graph companion designed for AI-driven software engineering. It renders a continuous semantic-zoom graph—from **Cloudflare Workers, Docker Compose hosts, Databases, and GitHub Actions CI/CD** down to **Workspace Packages, Semantic Modules, and Source Files**—overlaid with live **Git architectural diffs** and powered by a **3-way MCP server**.

Zero bundled LLMs. Zero API keys. Your own AI agent acts as the semantic intelligence layer via MCP.

## Quick Start

```bash
pnpm install
pnpm build
pnpm test
```

### Run Standalone Local Server (Browser Canvas)

```bash
# Single repo or multi-repo workspace
node packages/engine/dist/cli.js serve /path/to/repo-a /path/to/repo-b
```

### Add SysGraph 3-Way MCP Server to Your AI Agent

Add this entry to your `mcp_config.json` (or run **`SysGraph: Copy MCP Server Configuration`** in VS Code):

```json
{
  "mcpServers": {
    "sysgraph": {
      "command": "node",
      "args": [
        "/home/dougl/sandbox/sysgraph/packages/engine/dist/cli.js",
        "mcp",
        "/path/to/your/repo"
      ]
    }
  }
}
```

### Run the VS Code Extension

1. Open `/home/dougl/sandbox/sysgraph` in VS Code / Antigravity / Cursor and press **`F5`** (`Run SysGraph VS Code Extension`), or package with `npx @vscode/vsce package` inside `packages/vscode`.
2. Run **`SysGraph: Open Architecture Canvas`** (or click **`SysGraph`** in the bottom status bar) to open the interactive canvas side-by-side with your AI agent.

## 3-Way MCP Tools

* **Read:** `get_system_overview`, `get_node_details`, `get_blast_radius`, `get_architectural_diff`
* **Write (`.sysgraph.yaml`):** `upsert_semantic_group`, `annotate_node`, `upsert_custom_edge`, `remove_override`
* **Live Canvas Control:** `focus_node`, `highlight_path`, `clear_highlights`
