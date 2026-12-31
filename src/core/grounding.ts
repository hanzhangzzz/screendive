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

function coercePointValue(val: unknown): NormalizedPoint | null {
  if (typeof val === 'string') {
    const nums = val.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
    if (nums.length >= 4) return clampNormPoint((nums[0] + nums[2]) / 2, (nums[1] + nums[3]) / 2)
    if (nums.length >= 2) return clampNormPoint(nums[0], nums[1])
    return null
  }
  if (Array.isArray(val)) {
    if (val.length === 1 && typeof val[0] === 'string') return coercePointValue(val[0])
    if (val.length >= 4 && val.slice(0, 4).every((n) => Number.isFinite(Number(n)))) {
      return clampNormPoint((Number(val[0]) + Number(val[2])) / 2, (Number(val[1]) + Number(val[3])) / 2)
    }
    if (val.length >= 2) return clampNormPoint(Number(val[0]), Number(val[1]))
    return null
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>
    if ('x' in rec && 'y' in rec) return clampNormPoint(Number(rec.x), Number(rec.y))
    if ('point' in rec) return coercePointValue(rec.point)
    if ('bbox_2d' in rec) return coercePointValue(rec.bbox_2d)
  }
  return null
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
  let slice = cleaned.slice(start, end + 1)
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(slice) as Record<string, unknown>
  } catch {
    // Handle occasional extra trailing '}' emitted by VLMs such as `{"1":["250,666"]}}`
    let parsed: Record<string, unknown> | null = null
    for (let trim = slice.length - 1; trim > 1; trim--) {
      if (slice[trim - 1] !== '}') continue
      try {
        parsed = JSON.parse(slice.slice(0, trim)) as Record<string, unknown>
        break
      } catch {
        // continue trimming trailing extra braces
      }
    }
    if (!parsed) {
      throw new Error(`VLM grounding reply invalid JSON: ${raw.slice(0, 160)}`)
    }
    obj = parsed
  }

  if (expectedCount === 1) {
    const direct = coercePointValue(obj)
    if (direct) return [direct]
  }

  const out: NormalizedPoint[] = []
  for (let i = 1; i <= expectedCount; i++) {
    const pt = coercePointValue(obj[String(i)])
    if (!pt) {
      throw new Error(`VLM grounding reply missing coordinate for target #${i}: ${raw.slice(0, 160)}`)
    }
    out.push(pt)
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
        ...(endpoint.baseUrl.includes('openrouter.ai') ? { provider: { sort: 'latency' } } : {}),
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
