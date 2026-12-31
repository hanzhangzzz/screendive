import type { Readable, Writable } from 'node:stream'
import {
  ScreendiveEngine,
  type ScreendiveAction,
  type ScreendiveConfig,
  type WindowObservation,
} from './core/index.ts'

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'screendive_apps',
    description:
      'List running macOS desktop applications (bundleId, name, pid, active state), system permissions, and whether semantic VLM grounding is configured.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'screendive_observe',
    description:
      'Activate and capture a high-resolution live window screenshot of a macOS application by bundleId (and optional `pid` when multiple instances of the same app are running) with a built-in cyan 0..1000 coordinate ruler grid. Optionally pass `crop: [x1, y1, x2, y2]` (normalized 0..1000) for an instant 2x magnified close-up with original-window coordinate labels.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bundleId'],
      properties: {
        bundleId: {
          type: 'string',
          description: 'Target macOS bundleId, e.g. com.apple.finder or com.google.Chrome.',
        },
        pid: {
          type: 'integer',
          description:
            'Optional exact macOS process ID (PID) to disambiguate multiple running instances of the same bundleId (e.g. isolated browser profiles). Never falls back to another instance if this PID is absent.',
        },
        crop: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number' },
          description: 'Optional [x1, y1, x2, y2] normalized 0..1000 sub-region for instant 2x high-res zoom.',
        },
        note: {
          type: 'string',
          description: 'Optional short checkpoint label displayed in the HUD and echoed in observation metadata.',
        },
      },
    },
  },
  {
    name: 'screendive_act',
    description:
      'Execute 1 to 24 sequential GUI actions (click, drag, scroll, key, type, wait) on a macOS app (by bundleId and optional exact `pid`) and return the updated 1440px cyan 0..1000 ruler-grid screenshot. Supports compound `key` (optional x,y to click before pressing), compound `type` (optional x,y,count,selectAll,submit; ASCII via keystrokes, non-ASCII/CJK via clipboard paste), and 1:1 pixel-accurate trackpad `scroll` (wheel lines if |dy|<=30, exact logical point deltas if |dy|>30). Coordinates use normalized 0..1000 values across the captured window, OR pass semantic `target` / `fromTarget`+`toTarget` for optional VLM grounding.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bundleId', 'actions'],
      properties: {
        bundleId: { type: 'string', description: 'Target macOS application bundleId.' },
        pid: {
          type: 'integer',
          description:
            'Optional exact macOS process ID (PID) to disambiguate multiple running instances of the same bundleId. Never falls back to another instance.',
        },
        expectedRevision: {
          type: 'number',
          description: 'Optional revision number from latest observation to prevent stale dispatch.',
        },
        note: {
          type: 'string',
          description: 'Optional short checkpoint label echoed in post-action observation metadata.',
        },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            required: ['type'],
            properties: {
              type: { type: 'string', enum: ['click', 'drag', 'scroll', 'key', 'type', 'wait'] },
              target: { type: 'string' },
              fromTarget: { type: 'string' },
              toTarget: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              x1: { type: 'number' },
              y1: { type: 'number' },
              x2: { type: 'number' },
              y2: { type: 'number' },
              waypoints: {
                type: 'array',
                items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              },
              button: { type: 'string', enum: ['left', 'right'] },
              count: { type: 'number' },
              mods: { type: 'array', items: { type: 'string' } },
              dx: { type: 'number' },
              dy: { type: 'number' },
              key: { type: 'string' },
              background: { type: 'boolean' },
              text: { type: 'string' },
              selectAll: { type: 'boolean' },
              submit: { type: 'boolean' },
              ms: { type: 'number' },
              durationMs: { type: 'number' },
              note: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'screendive_run',
    description:
      'Autonomous inner VLM loop primarily for non-vision / text-only MCP clients (or when explicitly requested by the user). If you are a multimodal vision model (Codex, Claude, Gemini, etc.) that can see the returned 0..1000 cyan-grid screenshots directly, DO NOT call `screendive_run` — use `screendive_observe` + batched `screendive_act` (1..24 actions per turn) directly to avoid double-VLM round-trips and preserve full visual accuracy.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bundleId', 'goal'],
      properties: {
        bundleId: {
          type: 'string',
          description: 'Target macOS application bundleId, e.g. com.apple.calculator or com.apple.Notes.',
        },
        pid: {
          type: 'integer',
          description:
            'Optional exact macOS process ID (PID) to disambiguate multiple running instances of the same bundleId.',
        },
        goal: {
          type: 'string',
          description:
            'Focused, self-contained GUI sub-goal for this stage (specify clear visual stopping criteria so you can verify the returned screenshot before destructive edits or final export).',
        },
        maxTurns: {
          type: 'integer',
          description: 'Maximum fast-runner VLM turns for this sub-goal (default 8, recommended 4..8 per stage, range 1..30).',
        },
        model: {
          type: 'string',
          description: 'Optional fast VLM model override (defaults to SCREENDIVE_RUNNER_MODEL or provider fast default).',
        },
      },
    },
  },
  {
    name: 'screendive_stop',
    description: 'Immediately stop any active Screendive sequence and bump the task revision.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string' },
      },
    },
  },
]

function formatObsText(obs: WindowObservation): string {
  const parts = [
    `app: ${obs.bundleId} (pid=${obs.pid}, revision=${obs.revision})`,
    `windowRegion: [${obs.region.join(', ')}] | image: ${obs.imageSize[0]}x${obs.imageSize[1]} | frameDiff: ${obs.frameDiff}`,
  ]
  if (obs.note) parts.push(`note: ${obs.note}`)
  if (obs.warning) parts.push(`warning: ${obs.warning}`)
  if (obs.axHints.length > 0) parts.push(`axHints: ${obs.axHints.slice(0, 25).join(' | ')}`)
  if (obs.menuShortcuts.length > 0) parts.push(`shortcuts: ${obs.menuShortcuts.slice(0, 20).join(', ')}`)
  return parts.join('\n')
}

export class ScreendiveMcpServer {
  private readonly engine: ScreendiveEngine
  private framingMode: 'ndjson' | 'content-length' = 'ndjson'

  constructor(config: ScreendiveConfig = {}) {
    this.engine = new ScreendiveEngine(config)
  }

  async handleRequest(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    if (msg.id === undefined) {
      // JSON-RPC notification (e.g. notifications/initialized)
      return null
    }

    try {
      switch (msg.method) {
        case 'initialize': {
          const clientProto = (msg.params?.protocolVersion as string | undefined) ?? '2024-11-05'
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: clientProto,
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: 'screendive',
                version: '0.1.8',
              },
            },
          }
        }
        case 'ping':
          return { jsonrpc: '2.0', id: msg.id, result: {} }

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: MCP_TOOLS },
          }

        case 'tools/call': {
          const toolName = String(msg.params?.name ?? '')
          const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {}
          const toolResult = await this.invokeTool(toolName, args)
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: toolResult,
          }
        }

        default:
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      }
    }
  }

  private async invokeTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
    if (toolName === 'screendive_apps') {
      const snap = await this.engine.listApps()
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...snap,
                semanticGroundingActive: this.engine.hasSemanticGrounding,
                fastRunnerActive: this.engine.hasFastRunner,
                revision: this.engine.currentRevision,
              },
              null,
              2,
            ),
          },
        ],
      }
    }

    if (toolName === 'screendive_observe') {
      const bundleId = String(args.bundleId ?? '')
      const pid = typeof args.pid === 'number' ? args.pid : undefined
      const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined
      const rawCrop = Array.isArray(args.crop) && args.crop.length === 4
        ? ([Number(args.crop[0]), Number(args.crop[1]), Number(args.crop[2]), Number(args.crop[3])] as const)
        : undefined
      const obs = await this.engine.observe(bundleId, {
        ...(pid !== undefined ? { pid } : {}),
        activate: !rawCrop,
        fast: Boolean(rawCrop),
        ...(rawCrop ? { crop: rawCrop } : {}),
        ...(note ? { note } : {}),
      })
      return {
        content: [
          { type: 'text', text: formatObsText(obs) },
          { type: 'image', data: obs.jpegBase64, mimeType: 'image/jpeg' },
        ],
      }
    }

    if (toolName === 'screendive_act') {
      const bundleId = String(args.bundleId ?? '')
      const pid = typeof args.pid === 'number' ? args.pid : undefined
      const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined
      const actions = (args.actions as ScreendiveAction[] | undefined) ?? []
      const expectedRevision =
        typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined
      const res = await this.engine.act(bundleId, actions, {
        ...(pid !== undefined ? { pid } : {}),
        expectedRevision,
        ...(note ? { note } : {}),
      })
      const text = [
        `turn #${res.actionTurn} executed: ${res.executed.map((e) => e.summary).join(' -> ')}`,
        `timing: exec=${res.executionMs}ms, grounding=${res.groundingLatencyMs}ms${res.groundingModel ? ` (${res.groundingModel})` : ''}`,
        formatObsText(res.after),
      ].join('\n')
      return {
        content: [
          { type: 'text', text },
          { type: 'image', data: res.after.jpegBase64, mimeType: 'image/jpeg' },
        ],
      }
    }

    if (toolName === 'screendive_run') {
      const bundleId = String(args.bundleId ?? '')
      const goal = String(args.goal ?? '')
      const pid = typeof args.pid === 'number' ? args.pid : undefined
      const maxTurns = typeof args.maxTurns === 'number' ? args.maxTurns : undefined
      const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
      const res = await this.engine.run(bundleId, goal, {
        ...(pid !== undefined ? { pid } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(model ? { model } : {}),
      })
      const traceLines = res.history.map(
        (h) => `  #${h.turn} (vlm=${h.vlmMs}ms, exec=${h.execMs}ms, diff=${h.frameDiff}): ${h.actions.join(' -> ')}`,
      )
      const text = [
        `status: ${res.status} | model: ${res.model} | turns: ${res.turnsUsed} | actions: ${res.actionsExecuted}`,
        `timing: wall=${res.totalWallMs}ms (vlm=${res.totalVlmMs}ms, exec=${res.totalExecMs}ms) | tokens: in=${res.promptTokens}, out=${res.completionTokens}`,
        `summary: ${res.summary}`,
        ...(traceLines.length > 0 ? ['trace:', ...traceLines] : []),
        formatObsText(res.final),
      ].join('\n')
      return {
        content: [
          { type: 'text', text },
          { type: 'image', data: res.final.jpegBase64, mimeType: 'image/jpeg' },
        ],
      }
    }

    if (toolName === 'screendive_stop') {
      const reason = typeof args.reason === 'string' ? args.reason : undefined
      const stopped = await this.engine.stop(reason)
      return {
        content: [{ type: 'text', text: `Screendive stopped (revision=${stopped.revision})` }],
      }
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
    }
  }

  /** Attach to stdio streams, auto-detecting NDJSON vs Content-Length MCP framing. */
  attach(input: Readable = process.stdin, output: Writable = process.stdout): void {
    let buffer = Buffer.alloc(0)

    const writeMessage = (payload: Record<string, unknown>) => {
      const json = JSON.stringify(payload)
      if (this.framingMode === 'content-length') {
        const byteLen = Buffer.byteLength(json, 'utf8')
        output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`)
      } else {
        output.write(`${json}\n`)
      }
    }

    const processBuffer = () => {
      while (buffer.length > 0) {
        const headStr = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf8')
        if (/^Content-Length:/i.test(headStr)) {
          this.framingMode = 'content-length'
          const sepIdx = buffer.indexOf('\r\n\r\n')
          if (sepIdx === -1) return
          const header = buffer.subarray(0, sepIdx).toString('utf8')
          const m = /Content-Length:\s*(\d+)/i.exec(header)
          if (!m) {
            buffer = buffer.subarray(sepIdx + 4)
            continue
          }
          const len = Number(m[1])
          const bodyEnd = sepIdx + 4 + len
          if (buffer.length < bodyEnd) return
          const bodyStr = buffer.subarray(sepIdx + 4, bodyEnd).toString('utf8')
          buffer = buffer.subarray(bodyEnd)
          this.dispatchRawJson(bodyStr, writeMessage)
        } else {
          const nlIdx = buffer.indexOf('\n')
          if (nlIdx === -1) return
          const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
          buffer = buffer.subarray(nlIdx + 1)
          if (!line) continue
          this.framingMode = 'ndjson'
          this.dispatchRawJson(line, writeMessage)
        }
      }
    }

    input.on('data', (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      buffer = Buffer.concat([buffer, b])
      processBuffer()
    })

    input.on('end', () => {
      void this.dispose()
    })
  }

  private dispatchRawJson(
    raw: string,
    writeMessage: (payload: Record<string, unknown>) => void,
  ): void {
    let parsed: JsonRpcRequest
    try {
      parsed = JSON.parse(raw) as JsonRpcRequest
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }
    void this.handleRequest(parsed).then((reply) => {
      if (reply) writeMessage(reply)
    })
  }

  async dispose(): Promise<void> {
    await this.engine.dispose()
  }
}
