import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  AccessPolicy,
  LoopBreaker,
  MacOSDriver,
  resolveDefaultMacOSBinary,
  parseBatchPointsFromText,
  parseRunnerDecision,
  resolveRunnerEndpoint,
  resolveVlmEndpoint,
  ScreendiveEngine,
} from '../src/core/index.ts'

describe('AccessPolicy', () => {
  it('blocks built-in credential managers by default', () => {
    const policy = new AccessPolicy()
    expect(policy.isAllowed('com.apple.keychainaccess')).toBe(false)
    expect(policy.isAllowed('com.1password.1password')).toBe(false)
    expect(policy.isAllowed('com.lemon.lvpro')).toBe(true)
    expect(() => policy.assertAllowed('com.apple.keychainaccess')).toThrow(/Access denied/)
  })

  it('enforces allowBundles and custom denyBundles', () => {
    const policy = new AccessPolicy({
      allowBundles: ['com.lemon.lvpro', 'com.microsoft.Excel'],
      denyBundles: ['com.microsoft.Excel'],
    })
    expect(policy.isAllowed('com.lemon.lvpro')).toBe(true)
    expect(policy.isAllowed('com.microsoft.Excel')).toBe(false)
    expect(policy.isAllowed('com.apple.Calculator')).toBe(false)
  })
})

describe('LoopBreaker (Frame-Diff guard)', () => {
  it('warns on 2nd and blocks 3rd repeated click when previous frameDiff < 0.06', () => {
    const lb = new LoopBreaker()
    expect(lb.checkAndRecord('com.lemon.lvpro', -1, { kind: 'click', x: 450, y: 100 }).blocked).toBe(false)
    // 2nd click at same spot with frameDiff=0.02 warns without blocking
    const second = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'click', x: 452, y: 103 })
    expect(second.blocked).toBe(false)
    expect(second.warning).toMatch(/near-zero change/)
    // 3rd repeated no-op click at same spot is blocked
    const third = lb.checkAndRecord('com.lemon.lvpro', 0.01, { kind: 'click', x: 451, y: 102 })
    expect(third.blocked).toBe(true)
    expect(third.warning).toMatch(/Frame-Diff Loop Breaker blocked/)

    // Clicking a completely different control is permitted without false warning
    const diffTarget = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'click', x: 960, y: 15 })
    expect(diffTarget.blocked).toBe(false)
    expect(diffTarget.warning).toBeUndefined()
  })

  it('warns on 2nd tiny no-op drag and blocks 3rd repeated drag on the same target', () => {
    const lb = new LoopBreaker()
    expect(lb.checkAndRecord('com.lemon.lvpro', -1, { kind: 'drag', x: 760, y: 246 }).blocked).toBe(false)
    const second = lb.checkAndRecord('com.lemon.lvpro', 0.04, { kind: 'drag', x: 763, y: 246 })
    expect(second.blocked).toBe(false)
    expect(second.warning).toMatch(/near-zero change/)
    const third = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'drag', x: 765, y: 246 })
    expect(third.blocked).toBe(true)
    expect(third.warning).toMatch(/blocked repeated drag/)
  })

  it('warns on 2nd ineffective scroll and blocks 3rd repeated scroll on stalled pane', () => {
    const lb = new LoopBreaker()
    expect(lb.checkAndRecord('com.lemon.lvpro', -1, { kind: 'scroll', x: 880, y: 500 }).blocked).toBe(false)
    const second = lb.checkAndRecord('com.lemon.lvpro', 0.12, { kind: 'scroll', x: 885, y: 505 })
    expect(second.blocked).toBe(false)
    expect(second.warning).toMatch(/minimal change/)
    const third = lb.checkAndRecord('com.lemon.lvpro', 0.08, { kind: 'scroll', x: 882, y: 502 })
    expect(third.blocked).toBe(true)
    expect(third.warning).toMatch(/blocked repeated scroll/)
  })
})

describe('VLM Batch Grounding parser & endpoint routing', () => {
  it('parses fenced multi-target JSON responses and clamps coordinates to 0..1000', () => {
    const raw = '```json\n{"1": [370, 30], "2": ["410, 20"], "3": {"x": "1020", "y": "-5"}, "4": [100, 200, 300, 400]}\n```'
    const pts = parseBatchPointsFromText(raw, 4)
    expect(pts).toEqual([
      { x: 370, y: 30 },
      { x: 410, y: 20 },
      { x: 1000, y: 0 },
      { x: 200, y: 300 },
    ])
    expect(parseBatchPointsFromText('{"1":["250,666"]}}', 1)).toEqual([{ x: 250, y: 666 }])
  })

  it('auto-selects DashScope compatible URL when DASHSCOPE_API_KEY is used', () => {
    const prev = { ...process.env }
    try {
      delete process.env.SCREENDIVE_VLM_API_KEY
      delete process.env.SCREENDIVE_VLM_BASE_URL
      delete process.env.SCREENDIVE_VLM_MODEL
      process.env.DASHSCOPE_API_KEY = 'sk-test-dashscope'
      const ep = resolveVlmEndpoint()
      expect(ep?.baseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1')
      expect(ep?.model).toBe('qwen3-vl-30b-a3b-instruct')
    } finally {
      process.env = prev
    }
  })
})

describe('ScreendiveEngine native macOS driver integration (non-intrusive)', () => {
  it('spawns screendive-macos, lists regular apps, bumps revision on stop, and disposes cleanly', async () => {
    const engine = new ScreendiveEngine()
    try {
      const snap = await engine.listApps()
      expect(typeof snap.accessibilityTrusted).toBe('boolean')
      expect(typeof snap.screenRecordingGranted).toBe('boolean')
      expect(Array.isArray(snap.apps)).toBe(true)
      expect(snap.apps.length).toBeGreaterThan(0)
      expect(snap.apps.some((a) => a.bundleId === 'com.apple.keychainaccess')).toBe(false)

      const r0 = engine.currentRevision
      const stopped = await engine.stop('unit-test')
      expect(stopped.revision).toBe(r0 + 1)

      // Stale revision batch must be rejected before touching any window
      await expect(
        engine.act('com.apple.finder', [{ type: 'wait', ms: 50 }], { expectedRevision: r0 }),
      ).rejects.toThrow(/Stale task revision/)

      // Invalid or mismatched PID must reject cleanly without launching or falling back to another app
      await expect(engine.observe('com.apple.finder', { pid: 0 })).rejects.toThrow(/Invalid pid/)
      const finder = snap.apps.find((a) => a.bundleId === 'com.apple.finder')
      if (finder) {
        await expect(
          engine.observe('com.google.Chrome', { pid: finder.pid, activate: false }),
        ).rejects.toThrow(/pid_not_running_or_bundle_mismatch/)
      }
      await expect(
        engine.observe('com.apple.finder', { pid: 999_999, activate: true }),
      ).rejects.toThrow(/pid_not_running_or_bundle_mismatch/)
    } finally {
      await engine.dispose()
    }
  })
})

describe('background mode', () => {
  it('pins compound actions to the observed window without activation, including cached batches', async () => {
    const driver = vi.spyOn(MacOSDriver.prototype, 'request').mockResolvedValue({
      ok: true, pid: 42, windowId: 17, region: [50, 40, 400, 300], imageSize: [400, 300], frameDiff: 2,
    })
    const engine = new ScreendiveEngine({ mode: 'background' })
    try {
      await engine.observe('test.app', { activate: true })
      await engine.act('test.app', [{ type: 'type', x: 100, y: 200, text: '中文', selectAll: true, submit: true }])
      await engine.act('test.app', [{ type: 'scroll', dy: -3 }])
      const requests = driver.mock.calls.map(([req]) => req)
      expect(requests.map(r => r.cmd)).toEqual([
        'reset_abort', 'capture', 'click', 'key', 'type', 'key', 'capture', 'scroll', 'capture',
      ])
      for (const r of requests.slice(2)) {
        expect(r.pid).toBe(42)
        if (r.cmd !== 'capture') expect(r).toMatchObject({ windowId: 17, bundleId: 'test.app', region: [50, 40, 400, 300] })
      }
    } finally {
      driver.mockRestore()
      await engine.dispose()
    }
  })

  it('cooperative mode refuses input without a fresh observation, even on startup', async () => {
    const env = { ...process.env, SCREENDIVE_COOPERATIVE: '1' }
    const proc = spawn(resolveDefaultMacOSBinary(), ['--background'], { env })
    try {
      const reply = once(proc.stdout, 'data')
      proc.stdin.write(JSON.stringify({ cmd: 'background', action: 'click', pid: -1 }) + '\n')
      const [line] = await reply
      expect(JSON.parse(line.toString())).toMatchObject({ ok: false, error: 'human_input_before_dispatch_reobserve' })
    } finally {
      const exit = once(proc, 'exit')
      proc.stdin.end()
      await exit
    }
  })

  it('rejects activation and unbound input in the native helper', async () => {
    const driver = new MacOSDriver(undefined, true)
    try {
      expect(await driver.request({ cmd: 'activate' })).toMatchObject({ ok: false, error: 'unsupported_background_command' })
      for (const cmd of ['click', 'drag', 'scroll', 'key', 'type']) {
        expect(await driver.request({ cmd })).toMatchObject({ ok: false, error: expect.stringMatching(/^background_/) })
      }
    } finally {
      await driver.dispose()
    }
  })
})

describe('stop lifecycle', () => {
  it('does not start a new helper for a redundant stop', async () => {
    const driver = new MacOSDriver('/no/such/helper')
    try {
      expect(await driver.request({ cmd: 'status', stopped: true })).toEqual({ ok: true })
    } finally {
      await driver.dispose()
    }
  })

  it('drops the delayed final capture when stop interrupts a wait', async () => {
    const engine = new ScreendiveEngine({ mode: 'background' })
    const driver = vi.spyOn(MacOSDriver.prototype, 'request').mockImplementation(async req => {
      if (req.cmd === 'status') await engine.stop()
      return { ok: true, pid: 42, windowId: 17, region: [50, 40, 400, 300], imageSize: [400, 300] }
    })
    try {
      await expect(engine.act('test.app', [{ type: 'wait', ms: 50 }])).rejects.toThrow(/stopped/)
      expect(driver.mock.calls.map(([r]) => r.cmd)).toEqual(['reset_abort', 'capture', 'status', 'hide_hud'])
    } finally {
      driver.mockRestore()
      await engine.dispose()
    }
  })

  it('reaps a stopped native helper with stdin still open', async () => {
    const proc = spawn(resolveDefaultMacOSBinary(), ['--background'])
    try {
      const exited = once(proc, 'exit')
      proc.stdin.write(JSON.stringify({ cmd: 'background', action: 'hide_hud', stopped: true }) + '\n')
      const [reply] = await once(proc.stdout, 'data')
      expect(JSON.parse(reply.toString())).toMatchObject({ ok: true })
      expect(await exited).toEqual([0, null])
    } finally {
      if (proc.exitCode === null) proc.kill()
    }
  })
})

describe('Fast Runner (screendive_run sliding-window loop)', () => {
  it('parses batched action decisions, clamps coordinates, and handles done/blocked states', () => {
    const raw = '```json\n{"done":false,"summary":"focus and type","actions":[{"type":"click","x":"1050","y":"-10","note":"box"},{"type":"type","text":"hello","selectAll":true,"submit":true}]}}\n```'
    const dec = parseRunnerDecision(raw)
    expect(dec.done).toBe(false)
    expect(dec.summary).toBe('focus and type')
    expect(dec.actions).toEqual([
      { type: 'click', x: 1000, y: 0, note: 'box' },
      { type: 'type', text: 'hello', selectAll: true, submit: true },
    ])

    const doneDec = parseRunnerDecision('{"done":true,"summary":"all set","actions":[]}')
    expect(doneDec).toEqual({ done: true, summary: 'all set', actions: [] })

    const blockedDec = parseRunnerDecision('{"done":false,"blocked":"CAPTCHA detected","actions":[]}')
    expect(blockedDec).toEqual({ done: false, blocked: 'CAPTCHA detected', actions: [] })
  })

  it('selects low-latency fast defaults per provider and respects SCREENDIVE_RUNNER_MODEL', () => {
    const prev = { ...process.env }
    try {
      delete process.env.SCREENDIVE_RUNNER_API_KEY
      delete process.env.SCREENDIVE_RUNNER_BASE_URL
      delete process.env.SCREENDIVE_RUNNER_MODEL
      delete process.env.SCREENDIVE_VLM_API_KEY
      delete process.env.SCREENDIVE_VLM_BASE_URL
      delete process.env.SCREENDIVE_VLM_MODEL
      delete process.env.DASHSCOPE_API_KEY
      process.env.OPENROUTER_API_KEY = 'sk-or-test'

      const orEp = resolveRunnerEndpoint()
      expect(orEp?.baseUrl).toBe('https://openrouter.ai/api/v1')
      expect(orEp?.model).toBe('google/gemini-3-flash-preview')

      process.env.SCREENDIVE_RUNNER_MODEL = 'google/gemini-3.5-flash-lite'
      expect(resolveRunnerEndpoint()?.model).toBe('google/gemini-3.5-flash-lite')
    } finally {
      process.env = prev
    }
  })

  it('executes multi-turn batches with single-frame sliding window and verifies completion', async () => {
    const driver = vi.spyOn(MacOSDriver.prototype, 'request').mockResolvedValue({
      ok: true,
      pid: 77,
      windowId: 9,
      region: [0, 0, 800, 600],
      imageSize: [800, 600],
      bytes: 12000,
      frameDiff: 6.5,
      axHints: ['Calculator'],
      menuShortcuts: [],
      jpegBase64: 'ZmFrZQ==',
    })

    const fetchPayloads: Array<Record<string, unknown>> = []
    let turnCall = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      fetchPayloads.push(body)
      turnCall += 1
      const reply =
        turnCall === 1
          ? '{"done":false,"summary":"enter 12+34","actions":[{"type":"click","x":200,"y":400,"note":"1"},{"type":"type","text":"2+34","submit":true}]}'
          : '{"done":true,"summary":"result 46 displayed","actions":[]}'
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 1200, completion_tokens: 45 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch)

    const engine = new ScreendiveEngine({
      mode: 'background',
      runner: { apiKey: 'sk-or-test', baseUrl: 'https://openrouter.ai/api/v1' },
    })
    try {
      const res = await engine.run('com.apple.calculator', 'Calculate 12 + 34')
      expect(res.status).toBe('completed')
      expect(res.turnsUsed).toBe(1)
      expect(res.actionsExecuted).toBe(2)
      expect(res.promptTokens).toBe(2400)
      // Verify sliding window: even on turn 2, only 1 image_url block is sent (no accumulated image history!)
      expect(fetchPayloads.length).toBe(2)
      const turn2Msgs = fetchPayloads[1].messages as Array<{ content: unknown }>
      const userParts = turn2Msgs[1].content as Array<{ type: string }>
      expect(userParts.filter((p) => p.type === 'image_url').length).toBe(1)
    } finally {
      fetchSpy.mockRestore()
      driver.mockRestore()
      await engine.dispose()
    }
  })
})
