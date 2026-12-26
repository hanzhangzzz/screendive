import { describe, expect, it } from 'vitest'
import {
  AccessPolicy,
  LoopBreaker,
  parseBatchPointsFromText,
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
  it('blocks repeated coordinate clicks when previous frameDiff < 0.06', () => {
    const lb = new LoopBreaker()
    expect(lb.checkAndRecord('com.lemon.lvpro', -1, { kind: 'click', x: 450, y: 100 }).blocked).toBe(false)
    // Next turn: screen barely changed (frameDiff = 0.02) and model tries clicking (452, 103) again
    const second = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'click', x: 452, y: 103 })
    expect(second.blocked).toBe(true)
    expect(second.warning).toMatch(/Frame-Diff Loop Breaker blocked/)

    // Clicking a completely different control is permitted without false warning
    const diffTarget = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'click', x: 960, y: 15 })
    expect(diffTarget.blocked).toBe(false)
    expect(diffTarget.warning).toBeUndefined()
  })

  it('warns on 2nd tiny no-op drag and blocks 3rd repeated drag on the same slider', () => {
    const lb = new LoopBreaker()
    expect(lb.checkAndRecord('com.lemon.lvpro', -1, { kind: 'drag', x: 760, y: 246 }).blocked).toBe(false)
    const second = lb.checkAndRecord('com.lemon.lvpro', 0.04, { kind: 'drag', x: 763, y: 246 })
    expect(second.blocked).toBe(false)
    expect(second.warning).toMatch(/slider track|numeric box/)
    const third = lb.checkAndRecord('com.lemon.lvpro', 0.02, { kind: 'drag', x: 765, y: 246 })
    expect(third.blocked).toBe(true)
    expect(third.warning).toMatch(/STOP dragging/)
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
    } finally {
      await engine.dispose()
    }
  })
})
