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
  mode?: 'foreground' | 'background'
  timeoutMs?: number
  maxDimension?: number
  allowBundles?: string[]
  denyBundles?: string[]
  vlmBaseUrl?: string
  vlmModel?: string
}

export const Config: z<Config> = z.object({
  mode: z.union([z.const('foreground'), z.const('background')]),
  timeoutMs: z.number().default(90_000),
  maxDimension: z.number().default(1440),
  allowBundles: z.array(z.string()).default([]),
  denyBundles: z.array(z.string()).default([]),
  vlmBaseUrl: z.string().default(''),
  vlmModel: z.string().default(''),
})

const SYSTEM_GUIDANCE = [
  'For native macOS desktop GUI tasks, use the `screendive_*` tools directly.',
  '1) For multi-step UI workflows (2+ clicks/edits), PREFER `screendive_run` (when fastRunnerActive is true) so Screendive’s built-in low-latency sliding-window loop executes and verifies steps continuously without multi-second pauses between clicks.',
  '2) Every screenshot from `screendive_observe` and `screendive_act` includes a normalized `0..1000` cyan coordinate ruler (major lines every 100, dashed midlines every 50). Use `screendive_observe` to inspect a window initially (or with optional `crop: [x1, y1, x2, y2]` if a small control is hard to read).',
  '3) `screendive_act` executes 1–8 sequential actions (`click`, `drag`, `scroll`, `key`, `type`, `wait`) in one call and automatically returns the updated window screenshot. Batch clearly visible deterministic steps together when appropriate.',
  '4) Compound conveniences: `key` accepts optional `x, y` (click before pressing); `type` accepts optional `x, y, count, selectAll, submit` and uses direct Unicode events in background mode. Background mode requires a running inactive app. Check the screenshot because some controls ignore background events. `scroll` accepts either wheel lines (`|dy| <= 30`) or pixel deltas (`|dy| > 30`).',
  '5) Stop immediately if the user triggers Double-Esc emergency stop.',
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
  if (obs.note) lines.push(`note: ${obs.note}`)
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
    mode: config.mode,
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
          fastRunnerActive: { type: 'boolean', required: true },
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
        fastRunnerActive: engine.hasFastRunner,
        revision: engine.currentRevision,
        apps: snap.apps.map((a) => ({ ...a })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'screendive_observe',
    description: 'Activate and capture a high-resolution (1440px) live window screenshot of a macOS application by bundleId (and optional `pid` when multiple instances share a bundleId) with a built-in cyan 0..1000 coordinate ruler grid. Optionally pass `crop: [x1, y1, x2, y2]` (normalized 0..1000) for a 2x magnified close-up with original-window coordinates.',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS bundle identifier, e.g. com.apple.finder or com.google.Chrome.' },
      pid: { type: 'number', description: 'Optional exact macOS process ID (PID) to disambiguate multiple running instances of the same bundleId.' },
      crop: {
        type: 'array',
        description: 'Optional [x1, y1, x2, y2] normalized 0..1000 sub-region for a 2x magnified close-up with original-window coordinates.',
        items: { type: 'number' },
      },
      note: { type: 'string', description: 'Optional short checkpoint label echoed in observation metadata.' },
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
      const { bundleId, pid, crop, note } = args as { bundleId: string; pid?: number; crop?: number[]; note?: string }
      const validCrop =
        Array.isArray(crop) && crop.length === 4
          ? ([crop[0], crop[1], crop[2], crop[3]] as const)
          : undefined
      const obs = await engine.observe(bundleId, {
        ...(pid !== undefined ? { pid } : {}),
        activate: !validCrop,
        fast: Boolean(validCrop),
        ...(validCrop ? { crop: validCrop } : {}),
        ...(note ? { note } : {}),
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
    description: 'Execute 1 to 24 sequential GUI actions (click, drag, scroll, key, type, wait) on a macOS app and return the updated 1440px cyan-grid screenshot. Supports compound `key` (optional x,y to click before pressing) and compound `type` (optional x,y,count,selectAll,submit).',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS application bundleId.' },
      pid: { type: 'number', description: 'Optional exact macOS process ID (PID) to disambiguate multiple running instances of the same bundleId.' },
      expectedRevision: { type: 'number', description: 'Optional revision from latest observation to discard stale batches.' },
      note: { type: 'string', description: 'Optional short checkpoint label echoed in post-action observation metadata.' },
      actions: {
        type: 'array',
        required: true,
        description: '1 to 24 ordered actions executed sequentially in one batch.',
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
        const header = `turn #${v.actionTurn} executed [${v.executed.join(' -> ')}] (exec=${v.executionMs}ms, grounding=${v.groundingLatencyMs}ms)\n${v.summary}`
        return renderWithScreenshot(v.shot, header)
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parsed = args as {
        bundleId: string
        pid?: number
        expectedRevision?: number
        note?: string
        actions: ScreendiveAction[]
      }
      const res = await engine.act(parsed.bundleId, parsed.actions, {
        ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
        expectedRevision: parsed.expectedRevision,
        ...(parsed.note ? { note: parsed.note } : {}),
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
    name: 'screendive_run',
    description: 'Autonomous inner VLM loop primarily for non-vision / text-only models (or when explicitly requested). Multimodal vision models that can see the 0..1000 cyan-grid screenshots directly should prefer batched `screendive_act` (1..24 actions/turn) to avoid double-VLM latency.',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS application bundleId.' },
      pid: { type: 'number', description: 'Optional exact macOS process ID (PID) to disambiguate multiple instances.' },
      goal: { type: 'string', required: true, description: 'Focused GUI sub-goal for this stage with clear visual stopping criteria.' },
      maxTurns: { type: 'number', description: 'Maximum fast-runner VLM turns for this sub-goal (default 8, recommended 4..8 per stage, range 1..30).' },
      model: { type: 'string', description: 'Optional fast VLM model override.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          model: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          turnsUsed: { type: 'integer', required: true },
          actionsExecuted: { type: 'integer', required: true },
          totalWallMs: { type: 'integer', required: true },
          totalVlmMs: { type: 'integer', required: true },
          totalExecMs: { type: 'integer', required: true },
          trace: { type: 'array', required: true, items: { type: 'string' } },
          finalSummary: { type: 'string', required: true },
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
          status: string
          summary: string
          model: string
          turnsUsed: number
          actionsExecuted: number
          totalWallMs: number
          totalVlmMs: number
          totalExecMs: number
          trace: string[]
          finalSummary: string
          shot?: SavedShotRef
        }
        const header = [
          `status=${v.status} (${v.model}) | turns=${v.turnsUsed}, actions=${v.actionsExecuted} | wall=${v.totalWallMs}ms (vlm=${v.totalVlmMs}ms, exec=${v.totalExecMs}ms)`,
          `summary: ${v.summary}`,
          ...v.trace,
          v.finalSummary,
        ].join('\n')
        return renderWithScreenshot(v.shot, header)
      },
    },
    timeoutMs: Math.max(timeoutMs, 180_000),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parsed = args as { bundleId: string; pid?: number; goal: string; maxTurns?: number; model?: string }
      const res = await engine.run(parsed.bundleId, parsed.goal, {
        ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
        ...(parsed.maxTurns !== undefined ? { maxTurns: parsed.maxTurns } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
        signal: exec.signal,
      })
      const shot = await saveJpegAttachment(res.final)
      return {
        status: res.status,
        summary: res.summary,
        model: res.model,
        revision: res.revision,
        turnsUsed: res.turnsUsed,
        actionsExecuted: res.actionsExecuted,
        totalWallMs: res.totalWallMs,
        totalVlmMs: res.totalVlmMs,
        totalExecMs: res.totalExecMs,
        trace: res.history.map(
          (h) => `  #${h.turn} (vlm=${h.vlmMs}ms, exec=${h.execMs}ms, diff=${h.frameDiff}): ${h.actions.join(' -> ')}`,
        ),
        finalSummary: formatObservationSummary(res.final),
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
