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
   * Evaluate whether the upcoming coordinate action repeats a previous no-op
   * on an unchanged frame (`frameDiff >= 0 && frameDiff < 0.85`).
   */
  checkAndRecord(
    bundleId: string,
    frameDiff: number,
    nextAction: ActionSignature,
  ): { blocked: boolean; warning?: string } {
    const prev = this.lastByBundle.get(bundleId)
    const frameUnchanged = frameDiff >= 0 && frameDiff < 0.85

    if (prev && frameUnchanged && prev.sig.kind === nextAction.kind) {
      if (
        prev.sig.x !== undefined &&
        prev.sig.y !== undefined &&
        nextAction.x !== undefined &&
        nextAction.y !== undefined
      ) {
        const dist = Math.hypot(nextAction.x - prev.sig.x, nextAction.y - prev.sig.y)
        if (dist <= 14) {
          const count = prev.unchangedCount + 1
          this.lastByBundle.set(bundleId, { sig: nextAction, unchangedCount: count })
          return {
            blocked: true,
            warning: `Frame-Diff Loop Breaker blocked repeated ${nextAction.kind} near (${Math.round(nextAction.x)}, ${Math.round(nextAction.y)}): previous action produced almost zero screen change (frameDiff=${frameDiff}). Re-inspect the live screenshot or use a keyboard shortcut instead.`,
          }
        }
      }
    }

    const unchangedCount = frameUnchanged && prev ? prev.unchangedCount + 1 : 0
    this.lastByBundle.set(bundleId, { sig: nextAction, unchangedCount })
    if (frameUnchanged && unchangedCount >= 1) {
      return {
        blocked: false,
        warning: `Previous action caused negligible visual change (frameDiff=${frameDiff}). Verify target state carefully from the current screenshot.`,
      }
    }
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
