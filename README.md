# Screendive

**An open-source alternative to OpenAI Skydive — one package for DeepSeek Harness (DSH) & MCP.**

Operate **any** installed desktop application on macOS—including closed, custom-rendered apps without APIs or CLIs such as **CapCut / Jianying Pro (剪映专业版)**, **Excel**, **Blender**, and native desktop messengers—with smooth visible cursor trajectories, high-precision visual grounding (~5px median error), instant mouse-move yield, and a hardware-level `Double-Esc` emergency stop.

## One-Command Install

**One single package (`screendive`) works everywhere—no Xcode compilation or multi-package setup required:**

### DeepSeek Harness (DSH)

```bash
# DSH Desktop App:
dsh plugin --profile desktop add screendive

# DSH Web UI (dsh web / npx @deepseek-ai/dsh web):
npx -y @deepseek-ai/dsh@latest plugin --profile web add screendive
```

### Claude Code

```bash
claude mcp add screendive -- npx -y screendive
```

### Codex / Cursor / OpenCode (MCP JSON)

```json
{
  "mcpServers": {
    "screendive": {
      "command": "npx",
      "args": ["-y", "screendive"]
    }
  }
}
```

### Check Permissions & Environment

```bash
npx -y screendive doctor
```

### Optional: High-Precision Semantic VLM Grounding

Screendive supports normalized `0..1000` coordinates out of the box, and unlocks single-roundtrip batch semantic `target` grounding (~5px median accuracy on dense 24×24 icons) when pointed at an OpenAI-compatible VLM endpoint (`Qwen3-VL-30B-A3B` / `Qwen3-VL-8B`):

```bash
# Domestic low-latency DashScope (auto-detected via DASHSCOPE_API_KEY) or OpenRouter / local vLLM:
export DASHSCOPE_API_KEY="your-key"
# Or custom endpoint:
export SCREENDIVE_VLM_API_KEY="your-key"
export SCREENDIVE_VLM_BASE_URL="https://openrouter.ai/api/v1"
export SCREENDIVE_VLM_MODEL="qwen/qwen3-vl-30b-a3b-instruct"
```

## Why Screendive?

- **Works on closed, custom-rendered apps**: Bypasses broken `AXPress` callbacks on QtQuick/Metal/OpenGL canvases (like Jianying Pro timelines) via calibrated physical pointer interpolation, dwell-drags, and menu shortcuts.
- **High-resolution per-app capture (`ScreenCaptureKit`)**: Captures the target app's live window union (including modal export/file dialogs) + `<0.5ms` `64×64` grayscale frame-diff.
- **Action Chunking**: Executes 1–6 ordered steps per turn and returns an automatic post-action verification screenshot.
- **Skydive-grade safety**: Non-activating translucent top HUD pill, **Pointer Quiet Period** (touch your physical mouse to pause AI immediately), **Double-Esc emergency stop**, and **Frame-Diff Loop Breaker**.

## License

MIT
