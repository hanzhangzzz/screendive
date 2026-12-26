/**
 * Frame-Diff Loop Breaker: prevents repetitive no-op clicking when a modal
 * has already closed or a button did not respond (anchoring hallucination guard).
 */

export interface ActionSignature {
  readonly kind: string
  readonly x?: number
  readonly y?: number
}

export class LoopBreaker {
  private lastByBundle = new Map<string, { sig: ActionSignature; unchangedCount: number }>()

  /**
   * Evaluate whether the upcoming coordinate action (`click` or `drag`) repeats
   * previous no-op attempts on an unchanged/barely-changed frame.
   */
  checkAndRecord(
    bundleId: string,
    frameDiff: number,
    nextAction: ActionSignature,
  ): { blocked: boolean; warning?: string } {
    const prev = this.lastByBundle.get(bundleId)
    const isDrag = nextAction.kind === 'drag'
    // Small inspector controls (buttons, checkboxes, numeric fields, sliders) naturally produce
    // frameDiff in 0.08..0.80 when they succeed. Only treat near-zero (< 0.06) as truly unchanged.
    const diffThreshold = isDrag ? 0.08 : 0.06
    const frameUnchanged = frameDiff >= 0 && frameDiff < diffThreshold

    if (prev && frameUnchanged && prev.sig.kind === nextAction.kind) {
      if (
        prev.sig.x !== undefined &&
        prev.sig.y !== undefined &&
        nextAction.x !== undefined &&
        nextAction.y !== undefined
      ) {
        const dist = Math.hypot(nextAction.x - prev.sig.x, nextAction.y - prev.sig.y)
        const radius = isDrag ? 28 : 14
        if (dist <= radius) {
          const count = prev.unchangedCount + 1
          this.lastByBundle.set(bundleId, { sig: nextAction, unchangedCount: count })
          if (!isDrag || count >= 2) {
            return {
              blocked: true,
              warning: isDrag
                ? `Frame-Diff Loop Breaker blocked repeated tiny drag near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}) after ${count} near-zero changes (frameDiff=${frameDiff}). STOP dragging this slider/knob: click directly along the track or double-click the numeric input box and type the value.`
                : `Frame-Diff Loop Breaker blocked repeated ${nextAction.kind} near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}): previous action produced near-zero screen change (frameDiff=${frameDiff}). Re-read the cyan 0..1000 grid coordinates carefully before retrying.`,
            }
          }
          return {
            blocked: false,
            warning: `Repeated drag near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}) caused near-zero change (frameDiff=${frameDiff}). Next time, click directly on the slider track or double-click the numeric box and type the value instead of dragging.`,
          }
        }
      }
    }

    const unchangedCount = frameUnchanged && prev ? prev.unchangedCount + 1 : 0
    this.lastByBundle.set(bundleId, { sig: nextAction, unchangedCount })
    return { blocked: false }
  }

  reset(bundleId?: string): void {
    if (bundleId) {
      this.lastByBundle.delete(bundleId)
    } else {
      this.lastByBundle.clear()
    }
  }
}
