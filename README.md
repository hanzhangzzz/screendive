# Screendive

**An open-source alternative to OpenAI Skydive for DeepSeek Harness (DSH) & MCP.**

Operate **any** installed desktop application on macOS—including closed, custom-rendered apps without APIs or CLIs such as **CapCut / Jianying Pro (剪映专业版)**, **Excel**, **Blender**, and native desktop messengers—with smooth visible cursor trajectories, high-precision visual grounding (~5px median error), instant mouse-move yield, and a hardware-level `Double-Esc` emergency stop.

## Why Screendive?

Traditional computer-use tools break down on real-world desktop apps:
- **Accessibility-only agents fail on custom canvases**: QtQuick, Metal, OpenGL, and game/video-timeline UIs expose empty trees or fake `AXPress` callbacks.
- **Full-screen downsampled screenshots miss dense icons**: Compressing a Retina or tall window into a 640k pixel budget drops accuracy on 24×24 toolbar buttons below 15%.
- **One-action-per-screenshot loops feel sluggish**: Waiting 4–6 seconds between every click makes 20-step tasks unbearable.

**Screendive** combines a **~145 KB native Swift driver** with **high-resolution batch visual grounding** and **action chunking**:
1. **Per-App Native Window Capture (`ScreenCaptureKit`)**: Captures the target app's live window union (including modal export/file dialogs) at crisp logical resolution + sub-millisecond `64×64` frame-diff calculation.
2. **Decoupled Brain & Eyes**: Keep your favorite reasoning model (e.g., `DeepSeek` inside DSH, `Claude`, `Codex`) as the planner while routing dense UI localization to fast open-weights grounding models (`Qwen3-VL-30B-A3B` / `Qwen3-VL-8B`, achieving **92.9% hit rate / 5.0px median error** on Jianying Pro 11.8).
3. **Skydive-Grade Control & Safety HUD**:
   - Non-activating translucent top HUD pill showing live step status;
   - **Pointer Quiet Period**: Touching your physical mouse immediately pauses AI cursor dispatch so you never fight for the cursor;
   - **Double-Esc Kill Switch**: Double-tapping `Esc` halts in-flight drags/keys at the `CGEventTap` level;
   - **Frame-Diff Loop Breaker**: Automatically detects no-op clicks and breaks repetitive VLM hallucinations.

## Packages

| Package | Description |
|---|---|
| [`screendive`](./packages/screendive) | Core TypeScript engine + native macOS driver (`ScreenCaptureKit`, HUD, smooth `click`/`drag`/`scroll`/`key`, batch VLM grounding, frame-diff breaker). |
| [`dsh-screendive`](./packages/dsh-screendive) | Native bundle plugin for **DeepSeek Harness (DSH)**. |
| [`screendive-mcp`](./packages/screendive-mcp) | Standard stdio **Model Context Protocol (MCP)** server for Claude Code, Codex, Cursor, OpenCode, and any MCP client. |

## Quick Start

### 1. Environment Variables (Optional High-Precision Grounding)

Screendive works out of the box with normalized coordinates (`0..1000`), and unlocks high-precision semantic `target` grounding when pointed at any OpenAI-compatible VLM endpoint (such as DashScope / Bailian, OpenRouter, or a local `mlx_vlm` / `vLLM` server running `Qwen3-VL`):

```bash
# Domestic low-latency DashScope (recommended in CN) or OpenRouter / local vLLM:
export SCREENDIVE_VLM_API_KEY="your-api-key"
export SCREENDIVE_VLM_BASE_URL="https://dashscope.aliyuncs.com/compatible-mode/v1" # or https://openrouter.ai/api/v1
export SCREENDIVE_VLM_MODEL="qwen3-vl-30b-a3b-instruct" # or qwen/qwen3-vl-30b-a3b-instruct
```

### 2. Use in DeepSeek Harness (DSH)

```bash
cd ~/.dsh/profiles/web
pnpm add dsh-screendive
```

### 3. Use as an MCP Server (Claude Code / Codex / Cursor)

```json
{
  "mcpServers": {
    "screendive": {
      "command": "npx",
      "args": ["-y", "screendive-mcp"],
      "env": {
        "SCREENDIVE_VLM_API_KEY": "your-api-key",
        "SCREENDIVE_VLM_BASE_URL": "https://openrouter.ai/api/v1",
        "SCREENDIVE_VLM_MODEL": "qwen/qwen3-vl-30b-a3b-instruct"
      }
    }
  }
}
```

## Development

```bash
pnpm install
pnpm run build:driver
pnpm run typecheck && pnpm run test && pnpm run build
```

## License

MIT
