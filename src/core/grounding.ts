/**
 * High-resolution Batch Visual Grounding Router (OpenAI-compatible VLM endpoint).
 * Resolves 1..N semantic UI descriptions on a single window JPEG in one round-trip,
 * avoiding 640k full-screen downsampling accuracy loss.
 */

export interface VlmConfig {
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly model?: string
  readonly timeoutMs?: number
}

export interface NormalizedPoint {
  /** 0..1000 across window width */
  readonly x: number
  /** 0..1000 across window height */
  readonly y: number
}

export interface ResolvedVlmEndpoint {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
  readonly timeoutMs: number
}

export function resolveVlmEndpoint(config: VlmConfig = {}): ResolvedVlmEndpoint | null {
  const env = process.env
  const dashscopeKey = env.DASHSCOPE_API_KEY
  const openrouterKey = env.OPENROUTER_API_KEY ?? env.openrouter_api_key
  const apiKey =
    config.apiKey ??
    env.SCREENDIVE_VLM_API_KEY ??
    dashscopeKey ??
    openrouterKey ??
    env.OPENAI_API_KEY

  if (!apiKey) return null

  let defaultBase = 'https://openrouter.ai/api/v1'
  let defaultModel = 'qwen/qwen3-vl-30b-a3b-instruct'
  if (!config.baseUrl && !env.SCREENDIVE_VLM_BASE_URL && dashscopeKey && apiKey === dashscopeKey) {
    defaultBase = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    defaultModel = 'qwen3-vl-30b-a3b-instruct'
  }

  return {
    apiKey,
    baseUrl: (config.baseUrl ?? env.SCREENDIVE_VLM_BASE_URL ?? defaultBase).replace(/\/+$/, ''),
    model: config.model ?? env.SCREENDIVE_VLM_MODEL ?? defaultModel,
    timeoutMs: config.timeoutMs ?? 30_000,
  }
}

export function parseBatchPointsFromText(raw: string, expectedCount: number): NormalizedPoint[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`VLM grounding reply missing JSON object: ${raw.slice(0, 140)}`)
  }
  const obj = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>

  if (expectedCount === 1 && typeof obj.x !== 'undefined' && typeof obj.y !== 'undefined') {
    return [clampNormPoint(Number(obj.x), Number(obj.y))]
  }

  const out: NormalizedPoint[] = []
  for (let i = 1; i <= expectedCount; i++) {
    const val = obj[String(i)]
    if (Array.isArray(val) && val.length >= 2) {
      out.push(clampNormPoint(Number(val[0]), Number(val[1])))
    } else if (val && typeof val === 'object' && 'x' in val && 'y' in val) {
      const rec = val as { x: unknown; y: unknown }
      out.push(clampNormPoint(Number(rec.x), Number(rec.y)))
    } else {
      throw new Error(`VLM grounding reply missing coordinate for target #${i}: ${raw.slice(0, 160)}`)
    }
  }
  return out
}

function clampNormPoint(x: number, y: number): NormalizedPoint {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Non-finite grounding coordinates: (${String(x)}, ${String(y)})`)
  }
  return {
    x: Math.max(0, Math.min(1000, Math.round(x))),
    y: Math.max(0, Math.min(1000, Math.round(y))),
  }
}

export async function groundTargetsBatch(
  jpegBase64: string,
  targets: readonly string[],
  config: VlmConfig = {},
  signal?: AbortSignal,
): Promise<{ points: NormalizedPoint[]; latencyMs: number; model: string }> {
  if (targets.length === 0) {
    return { points: [], latencyMs: 0, model: 'none' }
  }
  const endpoint = resolveVlmEndpoint(config)
  if (!endpoint) {
    throw new Error(
      'Semantic target grounding requires SCREENDIVE_VLM_API_KEY (or DASHSCOPE_API_KEY / OPENROUTER_API_KEY). Otherwise pass normalized x,y (0..1000) coordinates directly.',
    )
  }

  const listText = targets.map((t, idx) => `${idx + 1}. ${t}`).join('\n')
  const schemaExample = Object.fromEntries(targets.map((_, idx) => [String(idx + 1), ['<x>', '<y>']]))
  const prompt = [
    'Locate the exact center click points (normalized 0 to 1000 integer coordinates across image width and height, top-left is [0,0], bottom-right is [1000,1000]) for ALL UI elements listed below.',
    `Reply ONLY with a valid JSON object matching keys "1".."${targets.length}", e.g. ${JSON.stringify(schemaExample)}:`,
    listText,
  ].join('\n')

  const t0 = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs)
  const onCallerAbort = () => controller.abort()
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  try {
    const resp = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${endpoint.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
              { type: 'text', text: prompt },
            ],
          },
        ],
        temperature: 0.0,
        max_tokens: Math.max(128, targets.length * 48),
      }),
      signal: controller.signal,
    })

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '')
      throw new Error(`VLM grounding HTTP ${resp.status}: ${errBody.slice(0, 200)}`)
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = data.choices?.[0]?.message?.content ?? ''
    const points = parseBatchPointsFromText(content, targets.length)
    return {
      points,
      latencyMs: Math.round(performance.now() - t0),
      model: endpoint.model,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}
