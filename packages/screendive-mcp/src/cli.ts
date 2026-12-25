#!/usr/bin/env node
import { ScreendiveMcpServer } from './server.ts'

const server = new ScreendiveMcpServer()
server.attach(process.stdin, process.stdout)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void server.dispose().finally(() => process.exit(0))
  })
}
