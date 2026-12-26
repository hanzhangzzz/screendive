import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-system-prompt'
import {
  ScreendiveEngine,
  type ScreendiveAction,
  type WindowObservation,
} from './core/index.ts'

export const name = 'screendive'
export const inject = ['tools', 'systemPrompt', 'attachments']

export interface Config {
  timeoutMs?: number
  maxDimension?: number
  allowBundles?: string[]
  denyBundles?: string[]
  vlmBaseUrl?: string
  vlmModel?: string
}

export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(90_000),
  maxDimension: z.number().default(1440),
  allowBundles: z.array(z.string()).default([]),
  denyBundles: z.array(z.string()).default([]),
  vlmBaseUrl: z.string().default(''),
  vlmModel: z.string().default(''),
})

const SYSTEM_GUIDANCE = [
  'For ANY native macOS desktop GUI task (especially custom-rendered apps like Jianying/CapCut `com.lemon.lvpro`, Excel, Blender), ALWAYS use `screendive_*` tools directly — NEVER call `cua_run_code` (it hangs 60s+ and times out on custom-rendered apps), `computer-use` skill, `bash`, `screencapture`, `sips`, `cliclick`, `osascript`, `pbcopy`, or `read_image`. If a click misses, simply re-read the cyan 0..1000 ruler and retry via `screendive_act`.',
  '1) TURN BUDGET DISCIPLINE (TARGET <= 28–32 TOTAL TURNS, EVERY TURN MUST ADVANCE STATE): Call `screendive_observe` AT MOST ONCE at the very start of the task. After that, EVERY `screendive_act` already returns a sharp 1440px screenshot with a cyan `0..1000` coordinate ruler (major lines every 100, dashed midlines every 50) — NEVER waste a turn calling `screendive_observe` again just to inspect!',
  '2) USE COMPOUND ACTIONS + BATCHING (2–8 actions per `screendive_act` call):',
  '   - `key` supports optional `x, y` to click-and-press in ONE action! Example: split at 1/3, split at 2/3, and delete middle clip in ONE SINGLE TURN: `[{"type":"key","x":290,"y":600,"key":"b","mods":["cmd"]},{"type":"key","x":430,"y":600,"key":"b","mods":["cmd"]},{"type":"key","x":360,"y":780,"key":"backspace"}]`!',
  '   - `type` supports optional `x, y, count, selectAll: true, submit: true` to focus + Cmd+A + type ASCII/Chinese + press Return in ONE action! Example: set volume + fades in ONE turn, or fill export filename + click Export in ONE turn!',
  '   - `scroll` auto-pulses large distances: a single `{"type":"scroll","x":850,"y":350,"dy":-1200}` scrolls the full panel immediately — do NOT spend 4 turns doing tiny scrolls.',
  '3) SATISFICE & MOVE ON (NO MICRO-POLISHING): As soon as a step meets the user requirement (e.g. title text is entered, warm gold/yellow, and placed in the upper blur area), move IMMEDIATELY to the next step! Do NOT spend 15 turns fine-tuning font size/bold/stroke/exact pixel centering, and once the app shows "导出成功", stop immediately and report — do NOT open Finder or QuickLook to double-check.',
  '4) NEVER append redundant `wait` after click/drag/scroll/key/type (auto-settled); only use `wait` while an actual export progress bar is rendering. Stop immediately on Double-Esc.',
].join(' ')

interface SavedShotRef {
  readonly attachmentId: string
  readonly mediaType: 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly bytes: number
}

function formatObservationSummary(obs: WindowObservation): string {
  const lines = [
    `app: ${obs.bundleId} (pid=${obs.pid}, rev=${obs.revision})`,
    `windowRegion: [${obs.region.join(', ')}] | image: ${obs.imageSize[0]}x${obs.imageSize[1]} | frameDiff: ${obs.frameDiff}${obs.crop ? ` | magnifiedCrop: [${obs.crop.join(', ')}] (grid labels are original 0..1000 window coords)` : ' | grid: cyan 0..1000 ruler'}`,
  ]
  if (obs.warning) lines.push(`warning: ${obs.warning}`)
  if (obs.axHints.length > 0) lines.push(`axHints: ${obs.axHints.slice(0, 25).join(' | ')}`)
  if (obs.menuShortcuts.length > 0) lines.push(`shortcuts: ${obs.menuShortcuts.slice(0, 20).join(', ')}`)
  return lines.join('\n')
}

function renderWithScreenshot(shot: SavedShotRef | undefined, summary: string): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (shot) {
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: shot.attachmentId as ImageAttachmentRef['attachmentId'],
        mediaType: shot.mediaType,
        width: shot.width,
        height: shot.height,
        bytes: shot.bytes,
      },
    })
  }
  blocks.push({ type: 'text', text: summary })
  return blocks
}

export function apply(ctx: Context, config: Config = {}): void {
  const engine = new ScreendiveEngine({
    maxDimension: config.maxDimension ?? 1344,
    access: {
      allowBundles: config.allowBundles,
      denyBundles: config.denyBundles,
    },
    vlm: {
      ...(config.vlmBaseUrl ? { baseUrl: config.vlmBaseUrl } : {}),
      ...(config.vlmModel ? { model: config.vlmModel } : {}),
    },
  })

  ctx.effect(function* () {
    yield () => void engine.dispose()
  }, 'screendive')

  const timeoutMs = config.timeoutMs ?? 90_000
  ctx.systemPrompt.section({
    name: 'tools:screendive',
    order: 122,
    text: SYSTEM_GUIDANCE,
  })

  async function saveJpegAttachment(obs: WindowObservation): Promise<SavedShotRef | undefined> {
    const attachments = ctx.get('attachments')
    if (!attachments) return undefined
    const bytes = Uint8Array.from(Buffer.from(obs.jpegBase64, 'base64'))
    const [ref] = await attachments.saveImages([{ data: bytes, mediaType: 'image/jpeg' }])
    return {
      attachmentId: ref.attachmentId,
      mediaType: 'image/jpeg',
      width: ref.width,
      height: ref.height,
      bytes: ref.bytes,
    }
  }

  ctx.tools.register(defineTool({
    name: 'screendive_apps',
    description: 'List running macOS desktop applications with their bundleId, name, pid, permission states, and whether semantic VLM grounding is active.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accessibilityTrusted: { type: 'boolean', required: true },
          screenRecordingGranted: { type: 'boolean', required: true },
          semanticGroundingActive: { type: 'boolean', required: true },
          revision: { type: 'integer', required: true },
          apps: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                bundleId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                isActive: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, val) => [{ type: 'text', text: JSON.stringify(val, null, 2) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const snap = await engine.listApps(exec.signal)
      return {
        accessibilityTrusted: snap.accessibilityTrusted,
        screenRecordingGranted: snap.screenRecordingGranted,
        semanticGroundingActive: engine.hasSemanticGrounding,
        revision: engine.currentRevision,
        apps: snap.apps.map((a) => ({ ...a })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'screendive_observe',
    description: 'One-time initial activation and 1440px window capture with cyan 0..1000 coordinate ruler grid. Call ONCE at task start; do NOT call repeatedly between actions because every `screendive_act` already returns the updated screenshot.',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS bundle identifier, e.g. com.lemon.lvpro or com.microsoft.Excel.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          revision: { type: 'integer', required: true },
          bundleId: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          frameDiff: { type: 'number', required: true },
          shot: {
            type: 'object',
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              bytes: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, value) => {
        const v = value as unknown as { summary: string; shot?: SavedShotRef }
        return renderWithScreenshot(v.shot, v.summary)
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { bundleId } = args as { bundleId: string }
      const obs = await engine.observe(bundleId, {
        activate: true,
        signal: exec.signal,
      })
      const shot = await saveJpegAttachment(obs)
      return {
        revision: obs.revision,
        bundleId: obs.bundleId,
        summary: formatObservationSummary(obs),
        frameDiff: obs.frameDiff,
        ...(shot ? { shot } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'screendive_act',
    description: 'Execute a fast batch of 1 to 8 sequential GUI actions (click, drag, scroll, key, type, wait) on a macOS app and return the updated 1440px cyan-grid screenshot. Target <= 30 total turns: batch 2–8 visible steps together, use compound `key` (optional x,y to click before pressing) and compound `type` (optional x,y,count,selectAll,submit to focus+Cmd+A+type+Return in 1 action), and NEVER append redundant `wait` after normal actions.',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS application bundleId.' },
      expectedRevision: { type: 'number', description: 'Optional revision from latest observation to discard stale batches.' },
      actions: {
        type: 'array',
        required: true,
        description: '1 to 8 ordered actions executed sequentially in one batch.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            type: {
              type: 'string',
              required: true,
              enum: ['click', 'drag', 'scroll', 'key', 'type', 'wait'],
              description: 'Action kind.',
            },
            target: {
              type: 'string',
              description: 'For click/scroll: optional semantic visual description.',
            },
            x: { type: 'number', description: 'Normalized 0..1000 X (for click, scroll, compound key click+press, or compound type focus+enter).' },
            y: { type: 'number', description: 'Normalized 0..1000 Y (for click, scroll, compound key click+press, or compound type focus+enter).' },
            button: { type: 'string', enum: ['left', 'right'], description: 'Mouse button for click (default "left").' },
            count: { type: 'number', description: 'Click count: 1 for single click, 2 for double click (works on click and compound type).' },
            fromTarget: { type: 'string', description: 'For drag: semantic visual description of drag start element.' },
            toTarget: { type: 'string', description: 'For drag: semantic visual description of drag drop zone.' },
            x1: { type: 'number', description: 'For drag: normalized start X (0..1000).' },
            y1: { type: 'number', description: 'For drag: normalized start Y (0..1000).' },
            x2: { type: 'number', description: 'For drag: normalized end X (0..1000).' },
            y2: { type: 'number', description: 'For drag: normalized end Y (0..1000).' },
            durationMs: { type: 'number', description: 'Optional drag duration in ms (default 420).' },
            dx: { type: 'number', description: 'For scroll: horizontal scroll delta.' },
            dy: { type: 'number', description: 'For scroll: vertical scroll delta (negative scrolls down; large deltas auto-pulse in one call).' },
            key: { type: 'string', description: 'For key: key name such as "b", "e", "a", "return", "escape", "backspace", "space".' },
            mods: {
              type: 'array',
              items: { type: 'string' },
              description: 'For key: modifier keys array using "cmd", "shift", "alt", "ctrl", e.g. ["cmd"].',
            },
            text: { type: 'string', description: 'For type: UTF-8 text string (ASCII via keystrokes, Chinese via instant paste).' },
            selectAll: { type: 'boolean', description: 'For type: auto-press Cmd+A before typing.' },
            submit: { type: 'boolean', description: 'For type: auto-press Return after typing.' },
            ms: { type: 'number', description: 'For wait: pause duration in ms (ONLY for export/render progress).' },
            note: { type: 'string', description: 'Short human-readable label shown in the top HUD pill.' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          revision: { type: 'integer', required: true },
          actionTurn: { type: 'integer', required: true },
          executed: { type: 'array', required: true, items: { type: 'string' } },
          executionMs: { type: 'integer', required: true },
          groundingLatencyMs: { type: 'integer', required: true },
          summary: { type: 'string', required: true },
          shot: {
            type: 'object',
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              bytes: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, value) => {
        const v = value as unknown as {
          actionTurn: number
          executed: string[]
          executionMs: number
          groundingLatencyMs: number
          summary: string
          shot?: SavedShotRef
        }
        const paceHint =
          v.actionTurn >= 20
            ? ' | PACE: near 30-turn target — batch remaining steps & export now, no micro-polishing!'
            : ' | budget target <= 30 turns (batch 2-6 visible steps per call)'
        const header = `turn #${v.actionTurn} executed [${v.executed.join(' -> ')}] (exec=${v.executionMs}ms, grounding=${v.groundingLatencyMs}ms)${paceHint}\n${v.summary}`
        return renderWithScreenshot(v.shot, header)
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parsed = args as {
        bundleId: string
        expectedRevision?: number
        actions: ScreendiveAction[]
      }
      const res = await engine.act(parsed.bundleId, parsed.actions, {
        expectedRevision: parsed.expectedRevision,
        signal: exec.signal,
      })
      const shot = await saveJpegAttachment(res.after)
      return {
        revision: res.revision,
        actionTurn: res.actionTurn,
        executed: res.executed.map((e) => e.summary),
        executionMs: res.executionMs,
        groundingLatencyMs: res.groundingLatencyMs,
        summary: formatObservationSummary(res.after),
        ...(shot ? { shot } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'screendive_stop',
    description: 'Immediately stop any active Screendive sequence and bump the task revision.',
    parameters: {
      reason: { type: 'string', description: 'Optional stop reason.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          revision: { type: 'integer', required: true },
        },
      },
      render: (_args, val) => [{ type: 'text', text: `screendive stopped (revision ${(val as { revision: number }).revision})` }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const { reason } = (args ?? {}) as { reason?: string }
      return await engine.stop(reason)
    },
  }))
}
