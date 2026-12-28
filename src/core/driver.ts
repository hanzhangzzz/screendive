import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

export interface DriverResponse {
  readonly ok: boolean
  readonly aborted?: boolean
  readonly error?: string
  readonly [key: string]: unknown
}

export function resolveDefaultMacOSBinary(): string {
  const envBin = process.env.SCREENDIVE_DRIVER_BIN
  if (envBin && existsSync(envBin)) return envBin

  const here = dirname(fileURLToPath(import.meta.url))
  // Works from both `packages/screendive/src/` and `packages/screendive/lib/`
  const candidates = [
    resolve(here, '../bin/screendive-macos'),
    resolve(here, '../../bin/screendive-macos'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `screendive-macos binary not found (searched: ${candidates.join(', ')}). Run "pnpm run build:driver" first.`,
  )
}

export class MacOSDriver {
  private readonly binaryPath: string
  private proc: ChildProcessWithoutNullStreams | null = null
  private rl: Interface | null = null
  private pendingQueue: Array<{
    resolve: (val: DriverResponse) => void
    reject: (err: Error) => void
  }> = []
  private sendChain: Promise<unknown> = Promise.resolve()
  private disposed = false

  constructor(binaryPath?: string, private readonly background = false) {
    this.binaryPath = binaryPath ?? resolveDefaultMacOSBinary()
  }

  private ensureStarted(): void {
    if (this.disposed) throw new Error('MacOSDriver has been disposed')
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return

    const child = spawn(this.binaryPath, this.background ? ['--background'] : [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: child.stdout })

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      const waiter = this.pendingQueue.shift()
      if (!waiter) return
      try {
        const parsed = JSON.parse(trimmed) as DriverResponse
        waiter.resolve(parsed)
      } catch (err) {
        waiter.reject(new Error(`Invalid JSON from screendive-macos: ${String(err)}`))
      }
    })

    const failPending = (reason: string) => {
      while (this.pendingQueue.length > 0) {
        const waiter = this.pendingQueue.shift()
        waiter?.reject(new Error(reason))
      }
    }

    // A helper can close its pipe at the idle boundary. Fail the request once,
    // never replay input whose delivery is uncertain.
    child.stdin.on('error', (err) => {
      if (this.proc === child) failPending(err.message)
    })
    child.on('error', (err) => {
      failPending(`screendive-macos process error: ${err.message}`)
    })
    child.on('exit', (code, sig) => {
      failPending(`screendive-macos exited (code=${String(code)}, signal=${String(sig)})`)
      if (this.proc === child) {
        this.proc = null
        this.rl = null
      }
    })

    this.proc = child
    this.rl = rl
  }

  /** Serialized NDJSON request to the native helper (one physical command in-flight at a time). */
  request(payload: Record<string, unknown>, signal?: AbortSignal): Promise<DriverResponse> {
    const run = async (): Promise<DriverResponse> => {
      if (signal?.aborted) throw new Error('Operation aborted')
      if (payload.stopped && !this.proc) return { ok: true }
      this.ensureStarted()
      return new Promise<DriverResponse>((resolvePromise, rejectPromise) => {
        const onAbort = () => {
          rejectPromise(new Error('Operation aborted by caller'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.pendingQueue.push({
          resolve: (val) => {
            signal?.removeEventListener('abort', onAbort)
            resolvePromise(val)
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort)
            rejectPromise(err)
          },
        })
        // A pre-background driver must reject these requests instead of sending global input.
        const request = this.background ? { ...payload, cmd: 'background', action: payload.cmd } : payload
        this.proc!.stdin.write(`${JSON.stringify(request)}\n`)
      })
    }

    const next = this.sendChain.then(run, run)
    this.sendChain = next.catch(() => undefined)
    return next
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (!this.proc) return
    const p = this.proc
    this.proc = null
    this.rl?.close()
    this.rl = null
    try {
      p.stdin.write('{"cmd":"quit"}\n')
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          p.kill('SIGKILL')
          res()
        }, 800)
        p.once('exit', () => {
          clearTimeout(timer)
          res()
        })
      })
    } catch {
      p.kill('SIGKILL')
    }
  }
}
