import { AccessPolicy, type AccessPolicyConfig } from './access.ts'
import { MacOSDriver } from './driver.ts'
import { groundTargetsBatch, resolveVlmEndpoint, type NormalizedPoint, type VlmConfig } from './grounding.ts'
import { LoopBreaker } from './loop-breaker.ts'

export { AccessPolicy, BUILTIN_DENIED_BUNDLES, type AccessPolicyConfig } from './access.ts'
export { MacOSDriver, resolveDefaultMacOSBinary, type DriverResponse } from './driver.ts'
export {
  groundTargetsBatch,
  parseBatchPointsFromText,
  resolveVlmEndpoint,
  type NormalizedPoint,
  type ResolvedVlmEndpoint,
  type VlmConfig,
} from './grounding.ts'
export { LoopBreaker, type ActionSignature } from './loop-breaker.ts'

export interface RunningAppInfo {
  readonly bundleId: string
  readonly name: string
  readonly pid: number
  readonly isActive: boolean
}

export interface AppsSnapshot {
  readonly accessibilityTrusted: boolean
  readonly screenRecordingGranted: boolean
  readonly apps: readonly RunningAppInfo[]
}

export interface WindowObservation {
  readonly revision: number
  readonly bundleId: string
  readonly pid: number
  /** Global Quartz screen region [x, y, width, height] covered by this capture. */
  readonly region: readonly [number, number, number, number]
  readonly imageSize: readonly [number, number]
  readonly bytes: number
  /** 64x64 grayscale MAD against previous capture of this app (-1 on first frame). */
  readonly frameDiff: number
  readonly axHints: readonly string[]
  readonly menuShortcuts: readonly string[]
  readonly jpegBase64: string
  readonly warning?: string
}

export type ScreendiveAction =
  | {
      readonly type: 'click'
      /** Semantic UI description resolved via high-res VLM grounding (mutually optional with x,y). */
      readonly target?: string
      /** Normalized 0..1000 X across captured window region. */
      readonly x?: number
      /** Normalized 0..1000 Y across captured window region. */
      readonly y?: number
      readonly button?: 'left' | 'right'
      readonly count?: number
      readonly mods?: readonly string[]
      readonly note?: string
    }
  | {
      readonly type: 'drag'
      readonly fromTarget?: string
      readonly toTarget?: string
      readonly x1?: number
      readonly y1?: number
      readonly x2?: number
      readonly y2?: number
      /** Optional intermediate normalized [0..1000] waypoints for curved/multi-stage drags. */
      readonly waypoints?: ReadonlyArray<readonly [number, number]>
      readonly durationMs?: number
      readonly note?: string
    }
  | {
      readonly type: 'scroll'
      readonly target?: string
      readonly x?: number
      readonly y?: number
      readonly dx?: number
      readonly dy: number
      readonly note?: string
    }
  | {
      readonly type: 'key'
      readonly key: string
      readonly mods?: readonly string[]
      /** Send directly to target PID without requiring foreground focus (for supported shortcuts). */
      readonly background?: boolean
      readonly note?: string
    }
  | {
      readonly type: 'type'
      readonly text: string
      readonly note?: string
    }
  | {
      readonly type: 'wait'
      readonly ms: number
      readonly note?: string
    }

export interface ExecutedActionRecord {
  readonly index: number
  readonly type: ScreendiveAction['type']
  readonly summary: string
  readonly resolvedNorm?: ReadonlyArray<NormalizedPoint>
}

export interface ActBatchResult {
  readonly revision: number
  readonly executed: readonly ExecutedActionRecord[]
  readonly groundingLatencyMs: number
  readonly groundingModel?: string
  readonly executionMs: number
  readonly after: WindowObservation
}

export interface ScreendiveConfig {
  readonly binaryPath?: string
  readonly maxDimension?: number
  readonly access?: AccessPolicyConfig
  readonly vlm?: VlmConfig
}

export class ScreendiveEngine {
  private readonly driver: MacOSDriver
  private readonly access: AccessPolicy
  private readonly loopBreaker = new LoopBreaker()
  private readonly maxDimension: number
  private readonly vlmConfig: VlmConfig
  private revision = 1
  private lastCaptureByBundle = new Map<string, WindowObservation>()

  constructor(config: ScreendiveConfig = {}) {
    this.driver = new MacOSDriver(config.binaryPath)
    this.access = new AccessPolicy(config.access)
    this.maxDimension = config.maxDimension ?? 1344
    this.vlmConfig = config.vlm ?? {}
  }

  get currentRevision(): number {
    return this.revision
  }

  get hasSemanticGrounding(): boolean {
    return resolveVlmEndpoint(this.vlmConfig) !== null
  }

  async listApps(signal?: AbortSignal): Promise<AppsSnapshot> {
    const res = await this.driver.request({ cmd: 'apps' }, signal)
    if (!res.ok) throw new Error(`Failed to list running apps: ${String(res.error ?? 'unknown')}`)
    const rawApps = (res.apps as RunningAppInfo[] | undefined) ?? []
    return {
      accessibilityTrusted: Boolean(res.accessibilityTrusted),
      screenRecordingGranted: Boolean(res.screenRecordingGranted),
      apps: rawApps.filter((a) => this.access.isAllowed(a.bundleId)),
    }
  }

  /** Immediately bump revision, clear abort latch if requested later, and hide/mark stopped. */
  async stop(reason = 'Stopped by user/agent'): Promise<{ revision: number }> {
    this.revision += 1
    this.loopBreaker.reset()
    await this.driver.request({
      cmd: 'status',
      text: `⏹ Screendive 已停止: ${reason}`,
    }).catch(() => undefined)
    return { revision: this.revision }
  }

  async observe(
    bundleId: string,
    options: { activate?: boolean; hud?: string; signal?: AbortSignal } = {},
  ): Promise<WindowObservation> {
    this.access.assertAllowed(bundleId)
    await this.driver.request({ cmd: 'reset_abort' }, options.signal)

    if (options.activate !== false) {
      const actRes = await this.driver.request(
        {
          cmd: 'activate',
          bundleId,
          launch: true,
          hud: options.hud ?? `🟢 Screendive 观察窗口 (${bundleId})... [动鼠让权 · 双击Esc急停]`,
        },
        options.signal,
      )
      if (!actRes.ok) {
        throw new Error(`Cannot activate "${bundleId}": ${String(actRes.error ?? 'unknown')}`)
      }
    }

    const cap = await this.driver.request(
      {
        cmd: 'capture',
        bundleId,
        maxDimension: this.maxDimension,
        ...(options.hud ? { hud: options.hud } : {}),
      },
      options.signal,
    )
    if (!cap.ok) {
      throw new Error(`Window capture failed for "${bundleId}": ${String(cap.error ?? 'unknown')}`)
    }

    const regionArr = cap.region as number[]
    const imgSizeArr = cap.imageSize as number[]
    const obs: WindowObservation = {
      revision: this.revision,
      bundleId,
      pid: Number(cap.pid),
      region: [regionArr[0], regionArr[1], regionArr[2], regionArr[3]],
      imageSize: [imgSizeArr[0], imgSizeArr[1]],
      bytes: Number(cap.bytes),
      frameDiff: Number(cap.frameDiff),
      axHints: (cap.axHints as string[] | undefined) ?? [],
      menuShortcuts: (cap.menuShortcuts as string[] | undefined) ?? [],
      jpegBase64: String(cap.jpegBase64),
    }
    this.lastCaptureByBundle.set(bundleId, obs)
    return obs
  }

  /**
   * Execute an ordered short batch of 1..6 actions against `bundleId`.
   * Resolves all semantic `target`/`fromTarget`/`toTarget` strings in a SINGLE batch VLM call
   * on a fresh high-res window capture, dispatches actions smoothly with revision & Double-Esc guards,
   * and returns a post-action verification observation.
   */
  async act(
    bundleId: string,
    actions: readonly ScreendiveAction[],
    options: { expectedRevision?: number; signal?: AbortSignal } = {},
  ): Promise<ActBatchResult> {
    this.access.assertAllowed(bundleId)
    if (actions.length === 0 || actions.length > 6) {
      throw new Error(`Screendive action batch must contain 1 to 6 actions (received ${actions.length}).`)
    }
    if (options.expectedRevision !== undefined && options.expectedRevision !== this.revision) {
      throw new Error(
        `Stale task revision ${options.expectedRevision} discarded (current revision is ${this.revision}). Re-observe before acting.`,
      )
    }

    const startRev = this.revision
    const needsGrounding = actions.some(
      (a) =>
        (a.type === 'click' && Boolean(a.target)) ||
        (a.type === 'drag' && (Boolean(a.fromTarget) || Boolean(a.toTarget))) ||
        (a.type === 'scroll' && Boolean(a.target)),
    )

    // Ensure we have a fresh window region (and fresh screenshot whenever semantic grounding is used)
    let baseObs = this.lastCaptureByBundle.get(bundleId)
    if (!baseObs || needsGrounding) {
      baseObs = await this.observe(bundleId, {
        activate: true,
        hud: `🟢 Screendive 视觉定位中 (${bundleId})... [动鼠让权 · 双击Esc急停]`,
        signal: options.signal,
      })
    } else {
      await this.driver.request({ cmd: 'activate', bundleId, launch: true }, options.signal)
    }

    // Collect all semantic targets in batch order for a single VLM round-trip
    const semanticTargets: string[] = []
    for (const a of actions) {
      if (a.type === 'click' && a.target) semanticTargets.push(a.target)
      else if (a.type === 'drag') {
        if (a.fromTarget) semanticTargets.push(a.fromTarget)
        if (a.toTarget) semanticTargets.push(a.toTarget)
      } else if (a.type === 'scroll' && a.target) {
        semanticTargets.push(a.target)
      }
    }

    let groundedPoints: NormalizedPoint[] = []
    let groundingLatencyMs = 0
    let groundingModel: string | undefined
    if (semanticTargets.length > 0) {
      const g = await groundTargetsBatch(baseObs.jpegBase64, semanticTargets, this.vlmConfig, options.signal)
      groundedPoints = g.points
      groundingLatencyMs = g.latencyMs
      groundingModel = g.model
    }

    const [rx, ry, rw, rh] = baseObs.region
    const normToScreen = (nx: number, ny: number): [number, number] => [
      rx + (nx / 1000) * rw,
      ry + (ny / 1000) * rh,
    ]

    let gCursor = 0
    const executed: ExecutedActionRecord[] = []
    const warnings: string[] = []
    const tExec0 = performance.now()

    for (let i = 0; i < actions.length; i++) {
      if (this.revision !== startRev) {
        throw new Error('Task stopped or superseded mid-batch; remaining actions discarded.')
      }
      const act = actions[i]
      const stepHud = `🟢 步骤 ${i + 1}/${actions.length} | ${act.note ?? act.type}  [动鼠暂停 · 双击Esc急停]`

      if (act.type === 'click') {
        let pt: NormalizedPoint
        if (act.target) {
          pt = groundedPoints[gCursor++]
        } else if (act.x !== undefined && act.y !== undefined) {
          pt = { x: act.x, y: act.y }
        } else {
          throw new Error('click action requires either "target" or both "x" and "y" (0..1000).')
        }

        const loopCheck = this.loopBreaker.checkAndRecord(bundleId, baseObs.frameDiff, {
          kind: 'click',
          x: pt.x,
          y: pt.y,
        })
        if (loopCheck.warning) warnings.push(loopCheck.warning)
        if (loopCheck.blocked) {
          throw new Error(loopCheck.warning!)
        }

        const [sx, sy] = normToScreen(pt.x, pt.y)
        const res = await this.driver.request(
          {
            cmd: 'click',
            x: sx,
            y: sy,
            button: act.button ?? 'left',
            count: act.count ?? 1,
            mods: act.mods ?? [],
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        executed.push({
          index: i,
          type: 'click',
          summary: `click(${pt.x},${pt.y}${act.target ? ` "${act.target}"` : ''})`,
          resolvedNorm: [pt],
        })
        await sleep(280)
      } else if (act.type === 'drag') {
        let pFrom: NormalizedPoint
        let pTo: NormalizedPoint
        if (act.fromTarget) pFrom = groundedPoints[gCursor++]
        else if (act.x1 !== undefined && act.y1 !== undefined) pFrom = { x: act.x1, y: act.y1 }
        else throw new Error('drag action requires "fromTarget" or ("x1", "y1").')

        if (act.toTarget) pTo = groundedPoints[gCursor++]
        else if (act.x2 !== undefined && act.y2 !== undefined) pTo = { x: act.x2, y: act.y2 }
        else throw new Error('drag action requires "toTarget" or ("x2", "y2").')

        const allNorm: NormalizedPoint[] = [
          pFrom,
          ...(act.waypoints ?? []).map(([wx, wy]) => ({ x: wx, y: wy })),
          pTo,
        ]
        const screenPoints = allNorm.map((p) => normToScreen(p.x, p.y))
        const res = await this.driver.request(
          {
            cmd: 'drag',
            points: screenPoints,
            durationMs: act.durationMs ?? 540,
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        this.loopBreaker.reset(bundleId)
        executed.push({
          index: i,
          type: 'drag',
          summary: `drag((${pFrom.x},${pFrom.y})->(${pTo.x},${pTo.y}))`,
          resolvedNorm: [pFrom, pTo],
        })
        await sleep(420)
      } else if (act.type === 'scroll') {
        let screenXY: [number, number] | undefined
        let resolved: NormalizedPoint[] | undefined
        if (act.target) {
          const pt = groundedPoints[gCursor++]
          screenXY = normToScreen(pt.x, pt.y)
          resolved = [pt]
        } else if (act.x !== undefined && act.y !== undefined) {
          screenXY = normToScreen(act.x, act.y)
          resolved = [{ x: act.x, y: act.y }]
        }
        const res = await this.driver.request(
          {
            cmd: 'scroll',
            ...(screenXY ? { x: screenXY[0], y: screenXY[1] } : {}),
            dx: act.dx ?? 0,
            dy: act.dy,
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        executed.push({
          index: i,
          type: 'scroll',
          summary: `scroll(dx=${act.dx ?? 0},dy=${act.dy})`,
          ...(resolved ? { resolvedNorm: resolved } : {}),
        })
        await sleep(220)
      } else if (act.type === 'key') {
        const res = await this.driver.request(
          {
            cmd: 'key',
            key: act.key,
            mods: act.mods ?? [],
            bundleId,
            background: Boolean(act.background),
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        this.loopBreaker.reset(bundleId)
        const combo = [...(act.mods ?? []), act.key].join('+')
        executed.push({ index: i, type: 'key', summary: `key(${combo})` })
        await sleep(320)
      } else if (act.type === 'type') {
        const res = await this.driver.request(
          {
            cmd: 'type',
            text: act.text,
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        this.loopBreaker.reset(bundleId)
        executed.push({ index: i, type: 'type', summary: `type(${JSON.stringify(act.text)})` })
        await sleep(200)
      } else if (act.type === 'wait') {
        const ms = Math.max(50, Math.min(10_000, Math.round(act.ms)))
        await this.driver.request({ cmd: 'status', text: stepHud }, options.signal)
        await sleep(ms)
        executed.push({ index: i, type: 'wait', summary: `wait(${ms}ms)` })
      }
    }

    const executionMs = Math.round(performance.now() - tExec0)
    const afterRaw = await this.observe(bundleId, {
      activate: false,
      hud: `🟢 Screendive 步骤已完成 (${bundleId})`,
      signal: options.signal,
    })

    if (afterRaw.frameDiff >= 0 && afterRaw.frameDiff < 0.85) {
      warnings.push(
        `Post-action frameDiff is very low (${afterRaw.frameDiff}): UI hardly changed. Check whether a modal or focus issue prevented the action before repeating.`,
      )
    }

    const after: WindowObservation = warnings.length > 0
      ? { ...afterRaw, warning: warnings.join(' | ') }
      : afterRaw

    return {
      revision: this.revision,
      executed,
      groundingLatencyMs,
      ...(groundingModel ? { groundingModel } : {}),
      executionMs,
      after,
    }
  }

  private assertDriverOk(res: { ok: boolean; aborted?: boolean; error?: string }): void {
    if (res.aborted) {
      this.revision += 1
      this.loopBreaker.reset()
      throw new Error('Emergency Stop triggered by user (Double-Esc). Do NOT retry automatically; report status and wait for user instruction.')
    }
    if (!res.ok) {
      throw new Error(`Native driver action failed: ${String(res.error ?? 'unknown')}`)
    }
  }

  async dispose(): Promise<void> {
    await this.driver.dispose()
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms))
}
