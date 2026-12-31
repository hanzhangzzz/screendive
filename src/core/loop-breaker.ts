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
    const isScroll = nextAction.kind === 'scroll'
    const diffThreshold = isScroll ? 0.25 : isDrag ? 0.08 : 0.06
    const frameUnchanged = frameDiff >= 0 && frameDiff < diffThreshold

    if (prev && frameUnchanged && prev.sig.kind === nextAction.kind) {
      const bothCoordlessScroll =
        isScroll &&
        prev.sig.x === undefined &&
        prev.sig.y === undefined &&
        nextAction.x === undefined &&
        nextAction.y === undefined
      const hasCoords =
        prev.sig.x !== undefined &&
        prev.sig.y !== undefined &&
        nextAction.x !== undefined &&
        nextAction.y !== undefined

      if (bothCoordlessScroll || hasCoords) {
        const dist = hasCoords
          ? Math.hypot(nextAction.x! - prev.sig.x!, nextAction.y! - prev.sig.y!)
          : 0
        const radius = isScroll ? 40 : isDrag ? 28 : 14
        if (dist <= radius) {
          const count = prev.unchangedCount + 1
          this.lastByBundle.set(bundleId, { sig: nextAction, unchangedCount: count })
          const locLabel = hasCoords
            ? `near (${Math.round(nextAction.x!)}, ${Math.round(nextAction.y!)})`
            : 'without explicit pane coordinates'
          if (count >= 2) {
            return {
              blocked: true,
              warning: isScroll
                ? `Frame-Diff Loop Breaker blocked repeated scroll ${locLabel} after ${count} near-zero changes (frameDiff=${frameDiff}). Move (x, y) directly over the scrollable content pane, use a larger pixel delta (e.g. dy: -1500), or stop scrolling if the pane reached its end.`
                : isDrag
                  ? `Frame-Diff Loop Breaker blocked repeated drag ${locLabel} after ${count} near-zero changes (frameDiff=${frameDiff}). Try clicking the target directly, editing a numeric field, or using a different coordinate.`
                  : `Frame-Diff Loop Breaker blocked repeated click ${locLabel} after ${count} near-zero changes (frameDiff=${frameDiff}). Re-check the coordinate ruler or try an alternative interaction.`,
            }
          }
          return {
            blocked: false,
            warning: isScroll
              ? `Previous scroll ${locLabel} caused minimal change (frameDiff=${frameDiff}). Ensure (x, y) is inside the scrollable pane and use pixel deltas like dy: -1200 to -2000, or stop if at the end of the pane.`
              : `Previous ${nextAction.kind} ${locLabel} caused near-zero change (frameDiff=${frameDiff}). Verify coordinates carefully before repeating.`,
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
