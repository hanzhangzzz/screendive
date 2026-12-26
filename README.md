# Screendive

**An open-source alternative to OpenAI Skydive — one package for DeepSeek Harness (DSH) & MCP.**

Operate **any** installed desktop application on macOS—including closed, custom-rendered apps without APIs or CLIs such as **CapCut / Jianying Pro (剪映专业版)**, **Excel**, **Blender**, and native desktop messengers—with smooth visible cursor trajectories, high-precision visual grounding (~5px median error), instant mouse-move yield, and a hardware-level `Double-Esc` emergency stop.

![Screendive vs OpenAI Skydive Live Benchmark on Jianying Pro](./assets/screendive-vs-skydive.gif)

### Head-to-Head Benchmark (Apple M4 · Real 30-Step Video Edit in Jianying Pro 11.8)

Same machine, identical draft state, identical prompt (*drag 48s 16:9 short film onto timeline → switch to 9:16 + canvas blur → split at 1/3 & 2/3 and delete middle → drag free transition → adjust volume + fade-in/out → add centered golden Chinese title → export `1280×2276` `.mov`* — zero app-specific prompts or scripts):

| System | Total Turns | Pure Action Time | Total Time to Export | Architecture | License |
| :--- | :---: | :---: | :---: | :--- | :---: |
| OpenAI Skydive (`Skydive.app` · `sd-fast`) | ~28–30 | ~35s | **96.2s** | Proprietary WebRTC video stream (`$200/mo` Pro) | Closed |
| **Codex (`gpt-6.1-terra Low`) + `screendive@0.1.5` MCP** | **20** *(100% batched)* | **36.6s** | **126.5s** *(138.5s incl. CLI boot)* | **Single 95 KB npm package (DSH + MCP)** | **MIT (Open Source)** |
| DeepSeek Harness (`DeepSeek-V4.1-Flash Low`) + `screendive` | 64–98 | 37.9s–49.7s | ~375s | Single npm package (DSH plugin) | **MIT (Open Source)** |

*(Earlier 2-clip drag/split/export smoke benchmark: OpenAI Skydive `38.0s` vs DSH + Screendive `42.5s` vs Codex in-thread `node_repl` `233.5s`.)*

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

- **Works on closed, custom-rendered apps**: Bypasses broken `AXPress` callbacks on QtQuick/Metal/OpenGL/Electron canvases via calibrated physical pointer interpolation, integer `mouseEventDeltaX/Y` drags with accidental double-click guards, native hardware `.line` wheel scrolling, and dual-path text entry (direct ASCII keystrokes + clipboard CJK/UTF-8 paste with automatic restore).
- **Precision visual grounding built in (<5ms local)**: Every `ScreenCaptureKit` capture (`1440px`) overlays a lightweight cyan `0..1000` coordinate ruler grid (never shown on your real screen) plus optional `2x` magnified `crop` and `<0.5ms` `64×64` grayscale frame-diff.
- **Action Chunking & Compound Primitives**: Executes 1–8 ordered steps per turn (including compound `key(x,y)` and `type(x,y,selectAll,submit)`) and returns an automatic fast post-action verification screenshot (`~145ms`).
- **Skydive-grade safety**: Non-activating translucent top HUD pill, **Pointer Quiet Period** (touch your physical mouse while AI is acting to pause immediately, auto-resumes cleanly), **Double-Esc emergency stop**, and **Frame-Diff Loop Breaker**.

## License

MIT
