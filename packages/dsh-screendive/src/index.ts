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
} from 'screendive'

export const name = 'dsh-screendive'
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
  maxDimension: z.number().default(1344),
  allowBundles: z.array(z.string()).default([]),
  denyBundles: z.array(z.string()).default([]),
  vlmBaseUrl: z.string().default(''),
  vlmModel: z.string().default(''),
})

const SYSTEM_GUIDANCE = [
  'Use `screendive_*` tools to visually observe and operate macOS desktop applications (including custom-rendered apps like Jianying/CapCut, Excel, Blender).',
  '1) Call `screendive_apps` to discover running app bundleIds, then `screendive_observe` to capture the live window image, AX hints, and menu shortcuts.',
  '2) Use `screendive_act` to execute 1 to 6 sequential actions in one batch (Action Chunking) when controls are visible on the same screen; end a batch right after any action that opens a modal/dialog.',
  '3) Prefer keyboard shortcuts (`key` action from `menuShortcuts`) over clicking tiny menu items whenever available. For dense custom icons, pass a clear `target` description (resolved by Screendive high-res VLM grounding when configured) or normalized `x,y` (0..1000) coordinates.',
  '4) If the user triggers Double-Esc Emergency Stop, stop immediately and wait for new instructions.',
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
    `windowRegion: [${obs.region.join(', ')}] | image: ${obs.imageSize[0]}x${obs.imageSize[1]} | frameDiff: ${obs.frameDiff}`,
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
  }, 'dsh-screendive')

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
    description: 'Activate and capture a high-resolution live window screenshot of a macOS application by bundleId, returning the image, AX text hints, and active menu shortcuts.',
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
      const obs = await engine.observe(bundleId, { activate: true, signal: exec.signal })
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
    description: 'Execute a short batch of 1 to 6 sequential GUI actions (click, drag, scroll, key, type, wait) on a macOS app. Coordinates x,y use normalized 0..1000 values across the captured window, OR omit x,y and provide `target` / `fromTarget`+`toTarget` descriptions for high-precision batch VLM grounding. Automatically returns the post-action screenshot and frameDiff.',
    parameters: {
      bundleId: { type: 'string', required: true, description: 'Target macOS application bundleId.' },
      expectedRevision: { type: 'number', description: 'Optional revision from latest observation to discard stale batches.' },
      actions: {
        type: 'array',
        required: true,
        description: '1 to 6 ordered actions. Each item has `type` ("click" | "drag" | "scroll" | "key" | "type" | "wait") and action fields.',
        items: { type: 'object', additionalProperties: true },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          revision: { type: 'integer', required: true },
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
          executed: string[]
          executionMs: number
          groundingLatencyMs: number
          summary: string
          shot?: SavedShotRef
        }
        const header = `executed [${v.executed.join(' -> ')}] (exec=${v.executionMs}ms, grounding=${v.groundingLatencyMs}ms)\n${v.summary}`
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
