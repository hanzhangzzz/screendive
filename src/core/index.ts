import { AccessPolicy, type AccessPolicyConfig } from './access.ts'
import { MacOSDriver } from './driver.ts'
import { groundTargetsBatch, resolveVlmEndpoint, type NormalizedPoint, type VlmConfig } from './grounding.ts'
import { LoopBreaker } from './loop-breaker.ts'
import {
  parseRunnerDecision,
  requestRunnerDecision,
  resolveRunnerEndpoint,
  type RunGoalOptions,
  type RunGoalResult,
  type RunnerConfig,
  type RunnerDecision,
  type RunnerTurnRecord,
} from './runner.ts'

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
export {
  parseRunnerDecision,
  resolveRunnerEndpoint,
  type RunGoalOptions,
  type RunGoalResult,
  type RunnerConfig,
  type RunnerDecision,
  type RunnerTurnRecord,
} from './runner.ts'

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
  readonly windowId?: number
  /** Global Quartz screen region [x, y, width, height] covered by this capture. */
  readonly region: readonly [number, number, number, number]
  readonly imageSize: readonly [number, number]
  readonly bytes: number
  /** 64x64 grayscale MAD against previous capture of this app (-1 on first frame). */
  readonly frameDiff: number
  readonly axHints: readonly string[]
  readonly menuShortcuts: readonly string[]
  readonly jpegBase64: string
  readonly crop?: readonly [number, number, number, number]
  readonly note?: string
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
      /** Optional normalized 0..1000 click point to focus before pressing the key (compound click+key). */
      readonly x?: number
      readonly y?: number
      /** Send directly to target PID without requiring foreground focus (for supported shortcuts). */
      readonly background?: boolean
      readonly note?: string
    }
  | {
      readonly type: 'type'
      readonly text: string
      /** Optional normalized 0..1000 input box coordinate to click (or double-click) before typing. */
      readonly x?: number
      readonly y?: number
      readonly count?: number
      /** When true, automatically presses Cmd+A before typing to replace existing text. */
      readonly selectAll?: boolean
      /** When true, automatically presses Return after typing to commit the value. */
      readonly submit?: boolean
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
  readonly actionTurn: number
  readonly executed: readonly ExecutedActionRecord[]
  readonly groundingLatencyMs: number
  readonly groundingModel?: string
  readonly executionMs: number
  readonly after: WindowObservation
}

export interface ScreendiveConfig {
  readonly mode?: 'foreground' | 'background'
  readonly binaryPath?: string
  readonly maxDimension?: number
  readonly access?: AccessPolicyConfig
  readonly vlm?: VlmConfig
  readonly runner?: RunnerConfig
}

export class ScreendiveEngine {
  private readonly background: boolean
  private readonly driver: MacOSDriver
  private readonly access: AccessPolicy
  private readonly loopBreaker = new LoopBreaker()
  private readonly maxDimension: number
  private readonly vlmConfig: VlmConfig
  private readonly runnerConfig: RunnerConfig
  private revision = 1
  private actionTurnCount = 0
  private lastCaptureByBundle = new Map<string, WindowObservation>()

  constructor(config: ScreendiveConfig = {}) {
    const mode = config.mode ?? process.env.SCREENDIVE_MODE ?? 'foreground'
    if (mode !== 'foreground' && mode !== 'background') throw new Error('Invalid SCREENDIVE_MODE: expected foreground or background')
    this.background = mode === 'background'
    this.driver = new MacOSDriver(config.binaryPath, this.background)
    this.access = new AccessPolicy(config.access)
    this.maxDimension = config.maxDimension ?? 1440
    this.vlmConfig = config.vlm ?? {}
    this.runnerConfig = config.runner ?? {}
  }

  get currentRevision(): number {
    return this.revision
  }

  get hasSemanticGrounding(): boolean {
    return resolveVlmEndpoint(this.vlmConfig) !== null
  }

  get hasFastRunner(): boolean {
    return resolveRunnerEndpoint(this.runnerConfig, this.vlmConfig) !== null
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

  private checkRevision(startRev: number): void {
    if (this.revision !== startRev) {
      throw new Error('Task stopped or superseded mid-batch; remaining actions discarded.')
    }
  }

  /** Invalidate pending work before requesting the driver's transient stop indicator. */
  async stop(reason = 'Stopped by user/agent'): Promise<{ revision: number }> {
    this.revision += 1
    this.actionTurnCount = 0
    this.loopBreaker.reset()
    this.lastCaptureByBundle.clear()
    await this.driver.request({
      cmd: this.background ? 'hide_hud' : 'status',
      stopped: true,
      text: `⏹ Screendive 已停止: ${reason}`,
    }).catch(() => undefined)
    return { revision: this.revision }
  }

  async observe(
    bundleId: string,
    options: {
      pid?: number
      activate?: boolean
      fast?: boolean
      grid?: boolean
      maxDimension?: number
      quality?: number
      crop?: readonly [number, number, number, number]
      note?: string
      hud?: string
      signal?: AbortSignal
    } = {},
  ): Promise<WindowObservation> {
    this.access.assertAllowed(bundleId)
    const startRev = this.revision
    const targetPid = normalizePid(options.pid)
    const targetKey = targetPid !== undefined ? `${bundleId}#${targetPid}` : bundleId
    const targetLabel = targetPid !== undefined ? `${bundleId} pid=${targetPid}` : bundleId
    if (!options.fast) {
      await this.driver.request({ cmd: 'reset_abort' }, options.signal)
      this.checkRevision(startRev)
    }

    if (!this.background && options.activate !== false) {
      // Always pass fast:true on activate because capture right below collects AX summary when needed,
      // avoiding duplicate ~600ms AX tree walks on a single observe().
      const actRes = await this.driver.request(
        {
          cmd: 'activate',
          bundleId,
          ...(targetPid !== undefined ? { pid: targetPid } : {}),
          launch: targetPid === undefined,
          fast: true,
          hud: options.hud ?? `🟢 Screendive 观察窗口 (${targetLabel}${options.note ? ` · ${options.note}` : ''})... [动鼠让权 · 双击Esc急停]`,
        },
        options.signal,
      )
      this.checkRevision(startRev)
      if (!actRes.ok) {
        throw new Error(`Cannot activate "${targetLabel}": ${String(actRes.error ?? 'unknown')}`)
      }
    }

    const prevObs = this.lastCaptureByBundle.get(targetKey)
    const isCropped = Boolean(options.crop && options.crop.length === 4)
    const includeAX = (!options.fast && !isCropped) || !prevObs
    const capturePid = targetPid ?? (this.background && options.fast ? prevObs?.pid : undefined)
    const cap = await this.driver.request(
      {
        cmd: 'capture',
        bundleId,
        ...(capturePid !== undefined ? { pid: capturePid } : {}),
        maxDimension: options.maxDimension ?? this.maxDimension,
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        includeAX,
        grid: options.grid !== false,
        ...(isCropped ? { crop: options.crop } : {}),
        ...(options.hud ? { hud: options.hud } : {}),
      },
      options.signal,
    )
    this.checkRevision(startRev)
    if (!cap.ok) {
      throw new Error(`Window capture failed for "${targetLabel}": ${String(cap.error ?? 'unknown')}`)
    }

    const regionArr = cap.region as number[]
    const imgSizeArr = cap.imageSize as number[]
    const obs: WindowObservation = {
      revision: this.revision,
      bundleId,
      pid: Number(cap.pid),
      ...(this.background ? { windowId: Number(cap.windowId) } : {}),
      region: [regionArr[0], regionArr[1], regionArr[2], regionArr[3]],
      imageSize: [imgSizeArr[0], imgSizeArr[1]],
      bytes: Number(cap.bytes),
      frameDiff: Number(cap.frameDiff),
      axHints: includeAX
        ? ((cap.axHints as string[] | undefined) ?? [])
        : (prevObs?.axHints ?? []),
      menuShortcuts: includeAX
        ? ((cap.menuShortcuts as string[] | undefined) ?? [])
        : (prevObs?.menuShortcuts ?? []),
      jpegBase64: String(cap.jpegBase64),
      ...(isCropped && options.crop ? { crop: options.crop } : {}),
      ...(options.note ? { note: options.note } : {}),
    }
    if (!isCropped) {
      this.lastCaptureByBundle.set(targetKey, obs)
      // Explicit observe() resets loop breaker so a standalone screenshot inspection never
      // poisons the next genuine coordinate action with frameDiff=0.
      if (!options.fast) {
        this.loopBreaker.reset(targetKey)
      }
    }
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
    options: {
      pid?: number
      expectedRevision?: number
      note?: string
      skipPreActivate?: boolean
      captureMaxDimension?: number
      captureQuality?: number
      signal?: AbortSignal
    } = {},
  ): Promise<ActBatchResult> {
    this.access.assertAllowed(bundleId)
    const targetPid = normalizePid(options.pid)
    const targetKey = targetPid !== undefined ? `${bundleId}#${targetPid}` : bundleId
    const targetLabel = targetPid !== undefined ? `${bundleId} pid=${targetPid}` : bundleId
    if (actions.length === 0 || actions.length > 24) {
      throw new Error(`Screendive action batch must contain 1 to 24 actions (received ${actions.length}).`)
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

    // Ensure we have a fresh window region (and fresh UN-GRIDDED screenshot whenever semantic grounding is used)
    let baseObs = this.lastCaptureByBundle.get(targetKey)
    if (!baseObs || needsGrounding) {
      baseObs = await this.observe(bundleId, {
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        activate: true,
        grid: !needsGrounding,
        ...(options.captureMaxDimension !== undefined ? { maxDimension: options.captureMaxDimension } : {}),
        ...(options.captureQuality !== undefined ? { quality: options.captureQuality } : {}),
        hud: `🟢 Screendive 视觉定位中 (${targetLabel})... [动鼠让权 · 双击Esc急停]`,
        signal: options.signal,
      })
    } else if (!this.background && !options.skipPreActivate) {
      const actRes = await this.driver.request(
        {
          cmd: 'activate',
          bundleId,
          ...(targetPid !== undefined ? { pid: targetPid } : {}),
          launch: targetPid === undefined,
          fast: true,
        },
        options.signal,
      )
      this.checkRevision(startRev)
      if (!actRes.ok) {
        throw new Error(`Cannot activate "${targetLabel}": ${String(actRes.error ?? 'unknown')}`)
      }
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

    // Bind every sub-action, including compound key/type, to the exact captured window.
    const input = (payload: Record<string, unknown>, signal?: AbortSignal) => {
      this.checkRevision(startRev)
      return this.driver.request(this.background
        ? { ...payload, bundleId, pid: baseObs.pid, windowId: baseObs.windowId, region: baseObs.region }
        : payload, signal)
    }

    let gCursor = 0
    const executed: ExecutedActionRecord[] = []
    const warnings: string[] = []
    const tExec0 = performance.now()

    for (let i = 0; i < actions.length; i++) {
      this.checkRevision(startRev)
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

        const loopCheck = this.loopBreaker.checkAndRecord(targetKey, baseObs.frameDiff, {
          kind: 'click',
          x: pt.x,
          y: pt.y,
        })
        if (loopCheck.warning) warnings.push(loopCheck.warning)
        if (loopCheck.blocked) {
          throw new Error(loopCheck.warning!)
        }

        const [sx, sy] = normToScreen(pt.x, pt.y)
        const res = await input(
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
        const nextIsWait = actions[i + 1]?.type === 'wait'
        if (!nextIsWait) await sleep(i === actions.length - 1 ? 65 : 85)
      } else if (act.type === 'drag') {
        let pFrom: NormalizedPoint
        let pTo: NormalizedPoint
        if (act.fromTarget) pFrom = groundedPoints[gCursor++]
        else if (act.x1 !== undefined && act.y1 !== undefined) pFrom = { x: act.x1, y: act.y1 }
        else throw new Error('drag action requires "fromTarget" or ("x1", "y1").')

        if (act.toTarget) pTo = groundedPoints[gCursor++]
        else if (act.x2 !== undefined && act.y2 !== undefined) pTo = { x: act.x2, y: act.y2 }
        else throw new Error('drag action requires "toTarget" or ("x2", "y2").')

        const dragLoop = this.loopBreaker.checkAndRecord(targetKey, baseObs.frameDiff, {
          kind: 'drag',
          x: pFrom.x,
          y: pFrom.y,
        })
        if (dragLoop.warning) warnings.push(dragLoop.warning)
        if (dragLoop.blocked) {
          throw new Error(dragLoop.warning!)
        }

        const allNorm: NormalizedPoint[] = [
          pFrom,
          ...(act.waypoints ?? []).map(([wx, wy]) => ({ x: wx, y: wy })),
          pTo,
        ]
        const screenPoints = allNorm.map((p) => normToScreen(p.x, p.y))
        const res = await input(
          {
            cmd: 'drag',
            points: screenPoints,
            durationMs: act.durationMs ?? 420,
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        executed.push({
          index: i,
          type: 'drag',
          summary: `drag((${pFrom.x},${pFrom.y})->(${pTo.x},${pTo.y}))`,
          resolvedNorm: [pFrom, pTo],
        })
        const nextIsWait = actions[i + 1]?.type === 'wait'
        if (!nextIsWait) await sleep(i === actions.length - 1 ? 160 : 220)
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
        const scrollLoop = this.loopBreaker.checkAndRecord(targetKey, baseObs.frameDiff, {
          kind: 'scroll',
          ...(resolved?.[0] ? { x: resolved[0].x, y: resolved[0].y } : {}),
        })
        if (scrollLoop.warning) warnings.push(scrollLoop.warning)
        if (scrollLoop.blocked) {
          throw new Error(scrollLoop.warning!)
        }
        const res = await input(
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
        const atPrefix = resolved?.[0] ? `@${resolved[0].x},${resolved[0].y} ` : ''
        executed.push({
          index: i,
          type: 'scroll',
          summary: `scroll(${atPrefix}dx=${act.dx ?? 0},dy=${act.dy})`,
          ...(resolved ? { resolvedNorm: resolved } : {}),
        })
        const nextIsWait = actions[i + 1]?.type === 'wait'
        if (!nextIsWait) await sleep(90)
      } else if (act.type === 'key') {
        if (act.x !== undefined && act.y !== undefined) {
          const [sx, sy] = normToScreen(act.x, act.y)
          const clkRes = await input(
            { cmd: 'click', x: sx, y: sy, button: 'left', count: 1, mods: [], hud: stepHud },
            options.signal,
          )
          this.assertDriverOk(clkRes)
          await sleep(80)
        }
        const res = await input(
          {
            cmd: 'key',
            key: act.key,
            mods: act.mods ?? [],
            bundleId,
            ...(targetPid !== undefined ? { pid: targetPid } : {}),
            background: Boolean(act.background),
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        this.loopBreaker.reset(targetKey)
        const combo = [...(act.mods ?? []), act.key].join('+')
        executed.push({
          index: i,
          type: 'key',
          summary: act.x !== undefined && act.y !== undefined
            ? `click(${act.x},${act.y})+key(${combo})`
            : `key(${combo})`,
        })
        const nextIsWait = actions[i + 1]?.type === 'wait'
        if (!nextIsWait) await sleep(i === actions.length - 1 ? 110 : 140)
      } else if (act.type === 'type') {
        if (act.x !== undefined && act.y !== undefined) {
          const [sx, sy] = normToScreen(act.x, act.y)
          const clkRes = await input(
            { cmd: 'click', x: sx, y: sy, button: 'left', count: act.count ?? 1, mods: [], hud: stepHud },
            options.signal,
          )
          this.assertDriverOk(clkRes)
          await sleep(85)
        }
        if (act.selectAll) {
          const selRes = await input(
            {
              cmd: 'key',
              key: 'a',
              mods: ['cmd'],
              bundleId,
              ...(targetPid !== undefined ? { pid: targetPid } : {}),
              background: false,
              hud: stepHud,
            },
            options.signal,
          )
          this.assertDriverOk(selRes)
          await sleep(60)
        }
        const res = await input(
          {
            cmd: 'type',
            text: act.text,
            hud: stepHud,
          },
          options.signal,
        )
        this.assertDriverOk(res)
        if (act.submit) {
          await sleep(70)
          const subRes = await input(
            {
              cmd: 'key',
              key: 'return',
              mods: [],
              bundleId,
              ...(targetPid !== undefined ? { pid: targetPid } : {}),
              background: false,
              hud: stepHud,
            },
            options.signal,
          )
          this.assertDriverOk(subRes)
        }
        this.loopBreaker.reset(targetKey)
        executed.push({
          index: i,
          type: 'type',
          summary: `${act.x !== undefined && act.y !== undefined ? `click(${act.x},${act.y})+` : ''}${act.selectAll ? 'cmd+a+' : ''}type(${JSON.stringify(act.text)})${act.submit ? '+return' : ''}`,
        })
        const nextIsWait = actions[i + 1]?.type === 'wait'
        if (!nextIsWait) await sleep(85)
      } else if (act.type === 'wait') {
        const ms = Math.max(50, Math.min(10_000, Math.round(act.ms)))
        await this.driver.request({ cmd: 'status', text: stepHud }, options.signal)
        let waitedMs = 0
        if (ms >= 1800 && i === actions.length - 1) {
          let sawMajorTransition = false
          const stepMs = 800
          while (waitedMs < ms) {
            const chunk = Math.min(stepMs, ms - waitedMs)
            await sleep(chunk)
            waitedMs += chunk
            this.checkRevision(startRev)
            if (waitedMs >= ms) break
            const probe = await this.driver.request(
              {
                cmd: 'capture',
                bundleId,
                ...(targetPid !== undefined ? { pid: targetPid } : {}),
                maxDimension: 640,
                quality: 0.55,
              },
              options.signal,
            )
            if (probe.ok) {
              const d = Number(probe.frameDiff ?? 0)
              if (d >= 5.5) {
                sawMajorTransition = true
              } else if (sawMajorTransition && d >= 0 && d < 0.25) {
                break
              }
            }
          }
        } else {
          await sleep(ms)
          waitedMs = ms
        }
        this.loopBreaker.reset(targetKey)
        executed.push({
          index: i,
          type: 'wait',
          summary: waitedMs < ms ? `wait(${waitedMs}ms/${ms}ms settled)` : `wait(${ms}ms)`,
        })
      }
    }

    this.checkRevision(startRev)
    const executionMs = Math.round(performance.now() - tExec0)
    const afterRaw = await this.observe(bundleId, {
      ...(targetPid !== undefined ? { pid: targetPid } : {}),
      activate: false,
      fast: true,
      ...(options.captureMaxDimension !== undefined ? { maxDimension: options.captureMaxDimension } : {}),
      ...(options.captureQuality !== undefined ? { quality: options.captureQuality } : {}),
      ...(options.note ? { note: options.note } : {}),
      hud: `🟢 Screendive 步骤已完成 (${targetLabel})`,
      signal: options.signal,
    })

    const hasTextKeyOrWait = actions.some((a) => a.type === 'type' || a.type === 'key' || a.type === 'wait')
    if (!hasTextKeyOrWait && afterRaw.frameDiff >= 0 && afterRaw.frameDiff < 0.08) {
      warnings.push(
        `Post-action frameDiff is near zero (${afterRaw.frameDiff}): UI did not visibly change. Read the cyan 0..1000 coordinate ruler closely or call screendive_observe with crop:[x1,y1,x2,y2] to inspect the target before retrying.`,
      )
    }

    const after: WindowObservation = warnings.length > 0
      ? { ...afterRaw, warning: warnings.join(' | ') }
      : afterRaw

    this.actionTurnCount += 1
    return {
      revision: this.revision,
      actionTurn: this.actionTurnCount,
      executed,
      groundingLatencyMs,
      ...(groundingModel ? { groundingModel } : {}),
      executionMs,
      after,
    }
  }

  /**
   * Execute a multi-step GUI goal continuously inside Screendive using a low-latency,
   * single-frame sliding-window VLM loop (`screendive_run`).
   * Eliminates outer-agent multi-screenshot context bloat, heavy thinking pauses, and double-VLM hops.
   */
  async run(
    bundleId: string,
    goal: string,
    options: RunGoalOptions = {},
  ): Promise<RunGoalResult> {
    this.access.assertAllowed(bundleId)
    const trimmedGoal = goal.trim()
    if (!trimmedGoal) {
      throw new Error('screendive_run requires a non-empty `goal`.')
    }
    const endpoint = resolveRunnerEndpoint(this.runnerConfig, this.vlmConfig, options.model)
    if (!endpoint) {
      throw new Error(
        'screendive_run requires SCREENDIVE_RUNNER_API_KEY or SCREENDIVE_VLM_API_KEY (or DASHSCOPE_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY).',
      )
    }

    const targetPid = normalizePid(options.pid)
    const targetLabel = targetPid !== undefined ? `${bundleId} pid=${targetPid}` : bundleId
    const maxTurns = Math.max(1, Math.min(30, Math.round(options.maxTurns ?? 8)))
    const frameMaxDim = this.runnerConfig.frameMaxDimension ?? 1120
    const frameQuality = this.runnerConfig.frameQuality ?? 0.75
    const startRev = this.revision
    const tRun0 = performance.now()

    let obs = await this.observe(bundleId, {
      ...(targetPid !== undefined ? { pid: targetPid } : {}),
      activate: true,
      maxDimension: frameMaxDim,
      quality: frameQuality,
      hud: `⚡ Screendive 连续执行启动 (${targetLabel})... [动鼠暂停 · 双击Esc急停]`,
      signal: options.signal,
    })

    const history: RunnerTurnRecord[] = []
    let totalVlmMs = 0
    let totalExecMs = 0
    let totalActions = 0
    let promptTokens = 0
    let completionTokens = 0
    let status: RunGoalResult['status'] = 'max_turns'
    let finalSummary = `Reached maxTurns (${maxTurns}) before explicit completion.`

    for (let turn = 1; turn <= maxTurns; turn++) {
      this.checkRevision(startRev)
      const stepRes = await requestRunnerDecision({
        obs,
        goal: trimmedGoal,
        history,
        maxTurns,
        turn,
        endpoint,
        signal: options.signal,
      })
      this.checkRevision(startRev)
      totalVlmMs += stepRes.latencyMs
      promptTokens += stepRes.promptTokens
      completionTokens += stepRes.completionTokens

      const { decision } = stepRes
      if (decision.blocked) {
        status = 'blocked'
        finalSummary = decision.blocked
        break
      }

      if (decision.done && decision.actions.length === 0) {
        status = 'completed'
        finalSummary = decision.summary ?? 'Goal visibly completed.'
        break
      }

      try {
        const batchRes = await this.act(bundleId, decision.actions, {
          ...(targetPid !== undefined ? { pid: targetPid } : {}),
          expectedRevision: obs.revision,
          skipPreActivate: true,
          captureMaxDimension: frameMaxDim,
          captureQuality: frameQuality,
          ...(decision.summary ? { note: decision.summary } : {}),
          signal: options.signal,
        })
        totalExecMs += batchRes.executionMs
        totalActions += batchRes.executed.length
        obs = batchRes.after

        history.push({
          turn,
          vlmMs: stepRes.latencyMs,
          execMs: batchRes.executionMs,
          actions: batchRes.executed.map((e) => e.summary),
          frameDiff: obs.frameDiff,
          ...(decision.summary ? { note: decision.summary } : {}),
          ...(obs.warning ? { warning: obs.warning } : {}),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!msg.includes('Frame-Diff Loop Breaker blocked')) {
          throw err
        }
        const targetKey = targetPid !== undefined ? `${bundleId}#${targetPid}` : bundleId
        this.loopBreaker.reset(targetKey)
        obs = { ...obs, warning: msg }
        history.push({
          turn,
          vlmMs: stepRes.latencyMs,
          execMs: 0,
          actions: ['blocked_by_loop_breaker'],
          frameDiff: obs.frameDiff,
          ...(decision.summary ? { note: decision.summary } : {}),
          warning: msg,
        })
      }

      if (decision.done && !obs.warning && turn === maxTurns) {
        status = 'completed'
        finalSummary = decision.summary ?? 'Goal completed on final turn.'
        break
      }
    }

    const finalObs = await this.observe(bundleId, {
      ...(targetPid !== undefined ? { pid: targetPid } : {}),
      activate: false,
      fast: true,
      hud:
        status === 'completed'
          ? `✅ Screendive 已完成 (${targetLabel})`
          : `⚠️ Screendive 已暂停 (${targetLabel} · ${status})`,
      signal: options.signal,
    })

    return {
      status,
      summary: finalSummary,
      model: endpoint.model,
      revision: this.revision,
      turnsUsed: history.length,
      actionsExecuted: totalActions,
      totalWallMs: Math.round(performance.now() - tRun0),
      totalVlmMs,
      totalExecMs,
      promptTokens,
      completionTokens,
      history,
      final: finalObs,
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

function normalizePid(pid?: number): number | undefined {
  if (pid === undefined) return undefined
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid pid "${String(pid)}": pid must be a positive integer.`)
  }
  return pid
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms))
}
