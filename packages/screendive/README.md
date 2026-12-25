# `screendive`

Core macOS computer-use engine behind **Screendive** (open-source alternative to OpenAI Skydive).

Includes:
- Prebuilt ~163 KB native Swift driver (`ScreenCaptureKit` per-app window capture, `<0.5ms` `64×64` frame-diff, non-activating translucent top HUD pill, Pointer Quiet Period mouse-yield, `Double-Esc` emergency stop, smooth `click`/`drag`/`scroll`/`key`/chunked `type`).
- High-resolution single-frame batch visual grounding router (`Qwen3-VL-30B-A3B` / `Qwen3-VL-8B` or any OpenAI-compatible VLM).
- Frame-Diff Loop Breaker & task `revision` stale-action fence.
