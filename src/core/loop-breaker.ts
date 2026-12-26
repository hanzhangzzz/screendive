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
   * Requires 2 consecutive near-zero changes at the same spot before blocking
   * so legitimate retries (e.g. after dismissing a transient popup) are never falsely blocked.
   */
  checkAndRecord(
    bundleId: string,
    frameDiff: number,
    nextAction: ActionSignature,
  ): { blocked: boolean; warning?: string } {
    const prev = this.lastByBundle.get(bundleId)
    const isDrag = nextAction.kind === 'drag'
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
          if (count >= 2) {
            return {
              blocked: true,
              warning: isDrag
                ? `Frame-Diff Loop Breaker blocked repeated drag near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}) after ${count} near-zero changes (frameDiff=${frameDiff}). Try clicking the target directly, editing a numeric field, or using a different coordinate.`
                : `Frame-Diff Loop Breaker blocked repeated click near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}) after ${count} near-zero changes (frameDiff=${frameDiff}). Re-check the coordinate ruler or try an alternative interaction.`,
            }
          }
          return {
            blocked: false,
            warning: `Previous ${nextAction.kind} near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}) caused near-zero change (frameDiff=${frameDiff}). Verify coordinates carefully before repeating.`,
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
