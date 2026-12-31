<div align="center">

# Screendive

**The Open-Source Alternative to OpenAI Skydive**
*OpenAI Skydive 的开源平替 — 单包一键接入 Codex / Claude Code / Cursor / DeepSeek Harness (DSH)*

[![npm version](https://img.shields.io/npm/v/screendive?color=2ecc8a&label=npm)](https://www.npmjs.com/package/screendive)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20%26%20Intel-black?logo=apple)](https://github.com/hanzhangzzz/screendive)
[![MCP & DSH](https://img.shields.io/badge/protocol-MCP%20%2B%20DSH%20Plugin-448aff)](#one-command-install)

**Same end-to-end result on closed desktop apps without APIs or CLIs.**
~25–30% slower wall-clock (`126.5s` vs `96.2s`) · **33% fewer turns (`20` vs `~28–30`)** · **100% MIT Open Source**

</div>

---

## Side-by-Side Result & Live Benchmark

Most desktop apps people actually use—**CapCut / Jianying Pro (剪映专业版)**, **Excel**, **Blender**, **Figma**, desktop messengers—do not expose CLIs or reliable Accessibility trees. **Screendive** gives any multimodal coding agent (Codex, Claude Code, Cursor, DeepSeek Harness) direct, human-like visual control over **any** installed macOS app.

### Output & Metric Comparison

![Screendive vs OpenAI Skydive Result Comparison](./assets/result-comparison.png)

### Live Recording (Real 30-Step Video Edit in Jianying Pro 11.8)

![Screendive vs OpenAI Skydive Live Benchmark GIF](./assets/screendive-vs-skydive.gif)

> **Full 1080p HD comparison video** (40s side-by-side + exported film showcase) is attached to [Release v0.1.5](https://github.com/hanzhangzzz/screendive/releases/tag/v0.1.5).

### Honest Benchmark Breakdown (Apple M4 · Zero App-Specific Hardcoding)

Same machine, identical project state, identical prompt (*drag 48s 16:9 film onto timeline → switch to 9:16 + canvas blur → split at 1/3 & 2/3 and delete middle → drag free transition → adjust volume + fade-in/out → add centered golden Chinese title → export `1280×2276` `.mov`*):

| System | Turns | Pure Action Time | Wall-Clock Time | Exported Output | License / Cost |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **OpenAI Skydive** (`sd-fast`) | ~28–30 | ~35.0s | **96.2s** | `1280×2276` · `31.95s` | Closed (`$200/mo` Pro) |
| **Screendive v0.1.5 MCP** + Codex (`gpt-6.1-terra Low`) | **20** *(33% fewer)* | **36.6s** *(0 bash)* | **126.5s** *(~30% slower)* | `1280×2276` · `31.93s` | **MIT (Free & Open Source)** |
| **Screendive** + DeepSeek Harness (`V4.1-Flash Low`) | 64–98 | 37.9s–49.7s | ~375s | `1280×2276` · `31.9s` | **MIT (Free & Open Source)** |

- **Why is the result identical?** Screendive executes real calibrated pointer trajectories, integer-delta drags, hardware `.line` wheel scrolling, and dual-path UTF-8/ASCII typing directly on the app's native GUI—with zero app-specific prompts or scripts.
- **Why is wall-clock ~30% slower?** The execution engine itself is virtually tied (`36.6s` vs `~35s`). The ~30s gap comes purely from standard stateless LLM API round-trip latency versus OpenAI's proprietary WebRTC video stream—partially offset because Screendive's action batching cuts turns by 33% (`20` vs `~28–30`).

---

## One-Command Install

**One single 95 KB package (`screendive`) works everywhere**—includes the precompiled native Swift driver (`ScreenCaptureKit` + `CoreGraphics`), MCP server, and DSH plugin. No Xcode build or multi-package setup required.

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

### DeepSeek Harness (DSH)

```bash
# DSH Desktop App:
dsh plugin --profile desktop add screendive

# DSH Web UI:
npx -y @deepseek-ai/dsh@latest plugin --profile web add screendive
```

### Verify Permissions (Accessibility & Screen Recording)

```bash
npx -y screendive doctor
```

---

## Background mode (macOS beta)

Foreground control remains the default. From a build of this checkout, start the MCP server with `node lib/cli.js --background` or set `SCREENDIVE_MODE=background` in the MCP or DSH process environment and restart it. Check that `--help` lists the flag first. Older releases can silently ignore it and run in the foreground. DSH plugin config accepts `mode: background`. The SDK uses `new ScreendiveEngine({ mode: 'background' })`. Explicit configuration takes precedence over the environment.

- Open the target first, leave it unminimized, then switch to another app. Screendive captures the largest on-screen window of the selected process even when covered. Use `pid` to distinguish instances. Separate popovers and secondary windows are outside that capture.
- Input goes directly to the captured process and window. The driver skips activation, physical pointer movement, clipboard paste and the HUD. You can move your mouse while it works. Double Esc still stops input.
- A small teal pointer marks the agent’s actions. It pulses on click, follows drags and shows a badge for scrolling or typing. The keyboard badge uses the last pointer location or the top of the window. The overlay passes clicks through, stays out of target screenshots and fades after a second of inactivity.
- Input stops if the target is active, missing or has moved or resized. Observe again after a window change. The driver never retries with global input.
- Check the returned screenshot. Apps can ignore inactive-window events, reject Unicode input or bring themselves forward. Click the text field before typing. Background input uses an undocumented macOS window-coordinate API and fails closed if unavailable. The benchmarks above use foreground mode.

### Cooperative interaction in a visible window

Set `SCREENDIVE_COOPERATIVE=1` with `--background` for a client that handles user activity. The selected app may be frontmost. The native helper reports `inputMonitored`, `inputEpoch`, `inputQuiet` and `inputAborted` on app entries. It ignores its tagged input, records no keystroke contents, and requires three seconds without mouse, wheel or keyboard activity before a new input. A fresh observation is required after human input. Clients must revalidate the page and control before resuming. Only `human_input_before_dispatch_reobserve` explicitly certifies that the rejected action was not started. Never replay an uncertain submission. Double Escape stops input for the session.

Set `SCREENDIVE_FOCUS_ON_IDLE=1` as well to allow the visible app to come forward before an observation following the quiet period. The driver still checks the captured process, window and bounds. Set `SCREENDIVE_PERSISTENT_CURSOR=1` to keep the non-activating virtual cursor visible on the observed background window until stop/quit, and `SCREENDIVE_FOCUS_FOR_TYPE=1` to borrow focus only during text typing and immediately restore the previous frontmost app. All cooperative options default to off.

## Continuous Fast Runner (`screendive_run`) & Semantic VLM Grounding

Outer coding agents (Claude Code, Codex, Cursor, DSH) often accumulate dozens of full-resolution screenshots in context and spend several seconds reasoning before every click. Whenever an OpenAI-compatible VLM key is present (`OPENROUTER_API_KEY`, `DASHSCOPE_API_KEY`, `SCREENDIVE_RUNNER_API_KEY`, or `SCREENDIVE_VLM_API_KEY`), **`screendive_run`** executes multi-step GUI sub-goals inside a tight in-process loop:

- **Single-frame sliding window**: Sends only the latest `1120px` cyan `0..1000` gridded JPEG (`~70–100 KB`) plus a compact text action ledger—zero historical screenshot bloat and ~98% less upload traffic.
- **Direct grid batching (no double-VLM hop)**: Batches 1–6 visible actions per turn directly in `0..1000` coordinates over a persistent keep-alive TLS connection (`~1.2–1.5s/turn`), while preserving `Pointer Quiet Period` and `Double-Esc` emergency stop.

Screendive also works out of the box using normalized `0..1000` coordinates on `screendive_observe` / `screendive_act`, or optional semantic `target` grounding (`Qwen3-VL-30B-A3B` / `Qwen3-VL-8B`):

```bash
# Auto-detected DashScope (low latency in CN):
export DASHSCOPE_API_KEY="your-key"

# Or OpenRouter / any OpenAI-compatible endpoint:
export OPENROUTER_API_KEY="your-key"
# Optional fast-runner model override (defaults to google/gemini-3-flash-preview on OpenRouter, qwen3-vl-plus on DashScope):
export SCREENDIVE_RUNNER_MODEL="google/gemini-3-flash-preview"
```

---

## Why Screendive Works on Closed Apps

- **Built for custom-rendered canvases**: Works reliably on QtQuick, Metal, OpenGL, and Electron apps where Accessibility APIs (`AXPress`) fail—via calibrated pointer interpolation, integer `mouseEventDeltaX/Y` drags with accidental double-click guards, native `.line` wheel scrolling, and dual-path typing (direct ASCII keystrokes + clipboard CJK/UTF-8 paste with automatic clipboard restore).
- **Precision visual grounding built in (<5ms)**: Every `ScreenCaptureKit` screenshot (`1440px`) overlays a lightweight cyan `0..1000` coordinate ruler grid (never shown on your real screen), plus an on-demand `2x` magnified `crop` magnifier and `<0.5ms` `64×64` frame-diff detection.
- **Action chunking & compound primitives**: Runs 1–8 ordered steps per turn (including compound `key(x,y)` and `type(x,y,selectAll,submit)`) and returns an automatic post-action verification screenshot (`~145ms`), cutting turn counts by 33%.
- **Skydive-grade human-in-the-loop safety**:
  - **Translucent non-activating HUD** at the top of your screen so you always know when the agent is acting.
  - The stop notice clears after 1.5 seconds. If a client abandons a task, stale HUD text expires after about 15 seconds. The native helper exits after 1.5 seconds of inactivity following stop or 60 seconds between commands otherwise. The MCP connection stays available and starts a new helper on demand.
  - **Pointer Quiet Period**: Move your physical mouse at any time to pause immediately; stops interfering and auto-resumes cleanly once idle.
  - **Double-Esc Emergency Stop**: Hardware-level global tap cancels execution immediately.
  - **Frame-Diff Loop Breaker**: Stops blind retry loops automatically when the UI stops responding.

---

## License

[MIT](./LICENSE)
