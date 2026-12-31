#!/usr/bin/env node
import { resolveRunnerEndpoint, resolveVlmEndpoint, ScreendiveEngine } from './core/index.ts'
import { ScreendiveMcpServer } from './mcp.ts'

const args = process.argv.slice(2)

async function runDoctor(): Promise<void> {
  const engine = new ScreendiveEngine()
  try {
    const snap = await engine.listApps()
    const vlm = resolveVlmEndpoint()
    const runner = resolveRunnerEndpoint()
    const report = {
      ok: snap.accessibilityTrusted && snap.screenRecordingGranted,
      permissions: {
        accessibility: snap.accessibilityTrusted,
        screenRecording: snap.screenRecordingGranted,
      },
      semanticGrounding: vlm
        ? { enabled: true, baseUrl: vlm.baseUrl, model: vlm.model }
        : {
            enabled: false,
            hint: 'Set SCREENDIVE_VLM_API_KEY (or DASHSCOPE_API_KEY / OPENROUTER_API_KEY) to enable high-precision semantic target grounding.',
          },
      fastRunner: runner
        ? { enabled: true, baseUrl: runner.baseUrl, model: runner.model }
        : {
            enabled: false,
            hint: 'Set SCREENDIVE_RUNNER_API_KEY or OPENROUTER_API_KEY / DASHSCOPE_API_KEY to enable continuous screendive_run execution.',
          },
      visibleDesktopApps: snap.apps.length,
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exitCode = report.ok ? 0 : 1
  } finally {
    await engine.dispose()
  }
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'screendive — Open-source OpenAI Skydive alternative (DSH plugin & MCP server in one package)',
      '',
      'Usage:',
      '  npx -y screendive          Start the stdio MCP server (for Claude Code, Codex, Cursor, OpenCode)',
      '  npx -y screendive --background   Target a running app without activation (beta)',
      '  npx -y screendive doctor   Check macOS Accessibility/Screen Recording permissions & VLM config',
      '',
      'DeepSeek Harness (DSH) one-command install:',
      '  cd ~/.dsh/profiles/web && pnpm add screendive',
      '',
    ].join('\n'),
  )
} else if (args[0] === 'doctor') {
  void runDoctor()
} else {
  const server = new ScreendiveMcpServer(args.includes('--background') ? { mode: 'background' } : {})
  server.attach(process.stdin, process.stdout)

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      void server.dispose().finally(() => process.exit(0))
    })
  }
}
