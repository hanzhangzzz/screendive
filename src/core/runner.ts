/**
 * Built-in Zero-Thinking Sliding-Window Fast CUA Runner (`screendive_run`).
 *
 * Keeps outer flagship coding agents (Claude Opus/Sonnet, Codex Astra/Terra, DSH) out of the
 * slow per-click screenshot loop by executing multi-step GUI sub-goals inside Screendive:
 * - Single-image sliding window (constant ~1.3k input tokens per turn; zero historical image bloat)
 * - Direct `0..1000` cyan ruler coordinate batching (1..6 actions/turn; zero double-VLM grounding hop)
 * - Persistent Node HTTP keep-alive + low-latency provider routing + minimal/zero reasoning overhead
 */

import type { ResolvedVlmEndpoint, VlmConfig } from './grounding.ts'
import { resolveVlmEndpoint } from './grounding.ts'
import type { ScreendiveAction, WindowObservation } from './index.ts'

export interface RunnerConfig extends VlmConfig {
  /** Capture maxDimension used during fast inner-loop turns (default 1120). */
  readonly frameMaxDimension?: number
  /** Capture JPEG quality (0.45..0.95) during fast inner-loop turns (default 0.75). */
  readonly frameQuality?: number
}

export interface RunnerTurnRecord {
  readonly turn: number
  readonly vlmMs: number
  readonly execMs: number
  readonly actions: readonly string[]
  readonly frameDiff: number
  readonly note?: string
  readonly warning?: string
}

export interface RunGoalOptions {
  readonly pid?: number
  readonly maxTurns?: number
  readonly model?: string
  readonly signal?: AbortSignal
}

export interface RunGoalResult {
  readonly status: 'completed' | 'blocked' | 'max_turns'
  readonly summary: string
  readonly model: string
  readonly revision: number
  readonly turnsUsed: number
  readonly actionsExecuted: number
  readonly totalWallMs: number
  readonly totalVlmMs: number
  readonly totalExecMs: number
  readonly promptTokens: number
  readonly completionTokens: number
  readonly history: readonly RunnerTurnRecord[]
  readonly final: WindowObservation
}

export interface RunnerDecision {
  readonly done: boolean
  readonly summary?: string
  readonly blocked?: string
  readonly actions: readonly ScreendiveAction[]
}

export function resolveRunnerEndpoint(
  runnerCfg: RunnerConfig = {},
  fallbackVlmCfg: VlmConfig = {},
  modelOverride?: string,
): ResolvedVlmEndpoint | null {
  const env = process.env
  const explicitKey =
    runnerCfg.apiKey ??
    env.SCREENDIVE_RUNNER_API_KEY
  const explicitBase =
    runnerCfg.baseUrl ??
    env.SCREENDIVE_RUNNER_BASE_URL
  const explicitModel =
    modelOverride ??
    runnerCfg.model ??
    env.SCREENDIVE_RUNNER_MODEL

  const baseVlm = resolveVlmEndpoint({
    ...fallbackVlmCfg,
    ...(explicitKey ? { apiKey: explicitKey } : {}),
    ...(explicitBase ? { baseUrl: explicitBase } : {}),
  })
  if (!baseVlm) return null

  let fastDefaultModel = baseVlm.model
  if (!explicitModel) {
    if (baseVlm.baseUrl.includes('openrouter.ai')) {
      fastDefaultModel = 'google/gemini-3-flash-preview'
    } else if (baseVlm.baseUrl.includes('dashscope.aliyuncs.com')) {
      fastDefaultModel = env.SCREENDIVE_VLM_MODEL ?? 'qwen3-vl-plus'
    } else if (baseVlm.baseUrl.includes('api.openai.com')) {
      fastDefaultModel = env.SCREENDIVE_VLM_MODEL ?? 'gpt-4.1-mini'
    }
  }

  return {
    apiKey: baseVlm.apiKey,
    baseUrl: baseVlm.baseUrl,
    model: explicitModel ?? fastDefaultModel,
    timeoutMs: runnerCfg.timeoutMs ?? fallbackVlmCfg.timeoutMs ?? 25_000,
  }
}

function clampCoord(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  if (!Number.isFinite(n)) return undefined
  return Math.max(0, Math.min(1000, Math.round(n)))
}

function sanitizeAction(raw: unknown): ScreendiveAction | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const type = typeof r.type === 'string' ? r.type.trim().toLowerCase() : ''
  const note = typeof r.note === 'string' && r.note.trim() ? r.note.trim().slice(0, 80) : undefined
  const mods = Array.isArray(r.mods)
    ? r.mods.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
    : undefined

  if (type === 'click') {
    const x = clampCoord(r.x)
    const y = clampCoord(r.y)
    if (x === undefined || y === undefined) return null
    const button = r.button === 'right' ? 'right' : 'left'
    const count = Number.isFinite(Number(r.count)) ? Math.max(1, Math.min(3, Math.round(Number(r.count)))) : undefined
    return {
      type: 'click',
      x,
      y,
      ...(button === 'right' ? { button } : {}),
      ...(count && count > 1 ? { count } : {}),
      ...(mods && mods.length > 0 ? { mods } : {}),
      ...(note ? { note } : {}),
    }
  }

  if (type === 'drag') {
    const x1 = clampCoord(r.x1)
    const y1 = clampCoord(r.y1)
    const x2 = clampCoord(r.x2)
    const y2 = clampCoord(r.y2)
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return null
    const waypoints = Array.isArray(r.waypoints)
      ? r.waypoints
          .map((wp) => {
            if (!Array.isArray(wp) || wp.length < 2) return null
            const wx = clampCoord(wp[0])
            const wy = clampCoord(wp[1])
            return wx !== undefined && wy !== undefined ? ([wx, wy] as const) : null
          })
          .filter((wp): wp is readonly [number, number] => wp !== null)
      : undefined
    const durationMs = Number.isFinite(Number(r.durationMs))
      ? Math.max(240, Math.min(1200, Math.round(Number(r.durationMs))))
      : undefined
    return {
      type: 'drag',
      x1,
      y1,
      x2,
      y2,
      ...(waypoints && waypoints.length > 0 ? { waypoints } : {}),
      ...(durationMs ? { durationMs } : {}),
      ...(note ? { note } : {}),
    }
  }

  if (type === 'scroll') {
    const dyRaw = Number(r.dy)
    if (!Number.isFinite(dyRaw)) return null
    const dxRaw = Number.isFinite(Number(r.dx)) ? Math.round(Number(r.dx)) : undefined
    const x = clampCoord(r.x)
    const y = clampCoord(r.y)
    return {
      type: 'scroll',
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(dxRaw !== undefined ? { dx: dxRaw } : {}),
      dy: Math.round(dyRaw),
      ...(note ? { note } : {}),
    }
  }

  if (type === 'key') {
    const key = typeof r.key === 'string' ? r.key.trim().toLowerCase() : ''
    if (!key) return null
    const x = clampCoord(r.x)
    const y = clampCoord(r.y)
    return {
      type: 'key',
      key,
      ...(mods && mods.length > 0 ? { mods } : {}),
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(note ? { note } : {}),
    }
  }

  if (type === 'type') {
    if (typeof r.text !== 'string') return null
    const x = clampCoord(r.x)
    const y = clampCoord(r.y)
    const count = Number.isFinite(Number(r.count)) ? Math.max(1, Math.min(3, Math.round(Number(r.count)))) : undefined
    return {
      type: 'type',
      text: r.text,
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(count && count > 1 ? { count } : {}),
      ...(r.selectAll === true ? { selectAll: true } : {}),
      ...(r.submit === true ? { submit: true } : {}),
      ...(note ? { note } : {}),
    }
  }

  if (type === 'wait') {
    const ms = Number.isFinite(Number(r.ms)) ? Math.max(50, Math.min(5000, Math.round(Number(r.ms)))) : 400
    return {
      type: 'wait',
      ms,
      ...(note ? { note } : {}),
    }
  }

  return null
}

export function parseRunnerDecision(raw: string): RunnerDecision {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Fast runner VLM reply missing JSON object: ${raw.slice(0, 160)}`)
  }

  const slice = cleaned.slice(start, end + 1)
  let obj: Record<string, unknown> | null = null
  try {
    obj = JSON.parse(slice) as Record<string, unknown>
  } catch {
    for (let trim = slice.length - 1; trim > 1; trim--) {
      if (slice[trim - 1] !== '}') continue
      try {
        obj = JSON.parse(slice.slice(0, trim)) as Record<string, unknown>
        break
      } catch {
        // continue trimming trailing extra braces
      }
    }
  }
  if (!obj) {
    throw new Error(`Fast runner VLM reply invalid JSON: ${raw.slice(0, 160)}`)
  }

  const rawActions = Array.isArray(obj.actions) ? obj.actions : []
  const actions = rawActions
    .map(sanitizeAction)
    .filter((a): a is ScreendiveAction => a !== null)
    .slice(0, 8)

  const blocked = typeof obj.blocked === 'string' && obj.blocked.trim() ? obj.blocked.trim() : undefined
  const summary =
    typeof obj.summary === 'string' && obj.summary.trim()
      ? obj.summary.trim()
      : typeof obj.status === 'string' && obj.status.trim()
        ? obj.status.trim()
        : undefined
  const done = Boolean(obj.done) && !blocked

  if (!done && !blocked && actions.length === 0) {
    throw new Error(`Fast runner VLM returned neither done/blocked nor valid actions: ${raw.slice(0, 180)}`)
  }

  return {
    done,
    ...(summary ? { summary } : {}),
    ...(blocked ? { blocked } : {}),
    actions,
  }
}

const FAST_RUNNER_SYSTEM_PROMPT = [
  'You are Screendive Fast Runner, a low-latency macOS desktop GUI execution engine.',
  'The image shows the live target window with a cyan 0..1000 normalized coordinate ruler (x:0=left..1000=right, y:0=top..1000=bottom; major grid every 100, dashed midlines every 50).',
  'Rules:',
  '1. Output ONLY a single compact JSON object, no markdown fences, no commentary:',
  '   {"done":false,"summary":"short step label","actions":[...]}',
  '   or ONLY when every requirement of Goal has been executed AND the CURRENT screenshot visibly confirms final completion:',
  '   {"done":true,"summary":"what was achieved","actions":[]}',
  '   or if blocked by login/CAPTCHA/2FA/permission/missing prerequisite outside the goal:',
  '   {"done":false,"blocked":"exact reason","actions":[]}',
  '2. Action schemas (coordinates MUST be 0..1000 integers read directly from the cyan grid; NEVER output `target` strings):',
  '   - {"type":"click","x":500,"y":300,"button":"left"|"right","count":1|2,"mods":["cmd"],"note":"label"}',
  '   - {"type":"type","x":400,"y":200,"text":"value","selectAll":true,"submit":false,"note":"fill field"} (x,y clicks to focus before typing; keep "submit":false inside inspector fields or modal dialogs because Return triggers the dialog default OK/Export button prematurely; only set "submit":true for search/URL/chat bars)',
  '   - {"type":"key","key":"return"|"escape"|"tab"|"backspace"|"a"|"b"|"e"|...,"mods":["cmd"|"shift"|"alt"|"ctrl"],"x":400,"y":200,"note":"shortcut"}',
  '   - {"type":"drag","x1":200,"y1":300,"x2":600,"y2":700,"note":"drag item"} (prefer drag when placing media/transitions/text cards onto a timeline or dragging sliders/canvas elements)',
  '   - {"type":"scroll","x":880,"y":500,"dx":0,"dy":-1500,"note":"scroll pane down"} (ALWAYS pass x,y directly inside the target scrollable pane! dy>30 uses pixel delta: negative dy scrolls down, e.g. dy:-1200 to -2200 scrolls ~1 full inspector page; avoid tiny dy like -50 or -100)',
  '   - {"type":"wait","ms":3000,"note":"wait for export"} (use when a progress bar or render spinner is visibly running)',
  '3. BATCHING & HARD STOP AT UNSEEN UI: Batch 2 to 5 deterministic actions together ONLY when EVERY target control in the batch is ALREADY visible on the CURRENT screenshot (e.g. clicking visible calculator buttons, focusing a visible field and typing, dragging visible sliders).',
  '   HARD STOP RULE: Whenever an action opens or switches to UI whose child coordinates are NOT yet visible on this screenshot — clicking a dropdown/popup button (aspect ratio, color picker, menu), switching a tab, pressing a dialog shortcut (Cmd+E, Cmd+O), clicking an Export/Save confirm button — OR before executing a destructive delete/backspace after a split/cut (you MUST visually verify the split segments and playhead/selection on the next frame before pressing backspace/delete!), stop the batch so that action is the LAST action in `actions`. NEVER guess coordinates inside an unopened popup, tab, or modal.',
  '4. COMPLETION & RECOVERY: Never set "done":true in the same turn as unexecuted actions, and never set "done":true while a setup modal is still unsubmitted or a progress bar is still running (wait until the explicit completion screen appears). Check `Executed turns so far` to track all sub-steps of Goal without skipping or repeating completed steps. If `frameDiff` was near zero, adjust (x,y) carefully instead of repeating identical coordinates.',
].join('\n')

export async function requestRunnerDecision(params: {
  readonly obs: WindowObservation
  readonly goal: string
  readonly history: readonly RunnerTurnRecord[]
  readonly maxTurns: number
  readonly turn: number
  readonly endpoint: ResolvedVlmEndpoint
  readonly signal?: AbortSignal
}): Promise<{
  readonly decision: RunnerDecision
  readonly latencyMs: number
  readonly promptTokens: number
  readonly completionTokens: number
}> {
  const { obs, goal, history, maxTurns, turn, endpoint, signal } = params

  const ctxLines: string[] = [
    `Goal: ${goal}`,
    `Turn: ${turn}/${maxTurns} | App: ${obs.bundleId} (pid=${obs.pid}) | Window: ${obs.region[2]}x${obs.region[3]} | frameDiff: ${obs.frameDiff}`,
  ]
  if (obs.menuShortcuts.length > 0) {
    ctxLines.push(`Menu shortcuts: ${obs.menuShortcuts.slice(0, 20).join(', ')}`)
  }
  if (obs.axHints.length > 0) {
    ctxLines.push(`Visible AX hints: ${obs.axHints.slice(0, 20).join(' | ')}`)
  }
  if (history.length > 0) {
    ctxLines.push('Executed turns so far:')
    for (const h of history.slice(-22)) {
      const label = h.note ? ` [${h.note}]` : ''
      ctxLines.push(
        `  #${h.turn}${label}: [${h.actions.join(' -> ')}] -> frameDiff=${h.frameDiff}${h.warning ? ` (WARNING: ${h.warning})` : ''}`,
      )
    }
  }
  if (obs.warning) {
    ctxLines.push(`LATEST WARNING: ${obs.warning}`)
  }

  const baseMessages = [
    { role: 'system', content: FAST_RUNNER_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${obs.jpegBase64}` } },
        { type: 'text', text: ctxLines.join('\n') },
      ],
    },
  ]

  const isOpenRouter = endpoint.baseUrl.includes('openrouter.ai')
  const isGemini3 = endpoint.model.includes('gemini-3')
  const vendorExtras: Record<string, unknown> = {
    ...(isOpenRouter ? { provider: { sort: 'latency' } } : {}),
    ...(isGemini3 ? { reasoning: { effort: 'minimal' } } : {}),
  }

  const t0 = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs)
  const onCallerAbort = () => controller.abort()
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  try {
    const sendReq = async (includeExtras: boolean) =>
      fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${endpoint.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: endpoint.model,
          messages: baseMessages,
          temperature: 0.0,
          max_tokens: 512,
          ...(includeExtras ? vendorExtras : {}),
        }),
        signal: controller.signal,
      })

    let resp = await sendReq(Object.keys(vendorExtras).length > 0)
    if (!resp.ok && resp.status === 400 && Object.keys(vendorExtras).length > 0) {
      resp = await sendReq(false)
    }
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '')
      throw new Error(`Fast runner VLM HTTP ${resp.status}: ${errBody.slice(0, 220)}`)
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const content = data.choices?.[0]?.message?.content ?? ''
    const decision = parseRunnerDecision(content)
    return {
      decision,
      latencyMs: Math.round(performance.now() - t0),
      promptTokens: Number(data.usage?.prompt_tokens ?? 0),
      completionTokens: Number(data.usage?.completion_tokens ?? 0),
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}
