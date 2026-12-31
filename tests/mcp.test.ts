import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { MCP_TOOLS, ScreendiveMcpServer } from '../src/mcp.ts'

describe('ScreendiveMcpServer (single-package MCP entry)', () => {
  it('handles initialize, tools/list, screendive_apps, and screendive_stop over NDJSON stdio', async () => {
    const server = new ScreendiveMcpServer()
    const input = new PassThrough()
    const output = new PassThrough()

    const replies: Array<Record<string, unknown>> = []
    let outBuf = ''
    output.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8')
      let nl = outBuf.indexOf('\n')
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim()
        outBuf = outBuf.slice(nl + 1)
        if (line) replies.push(JSON.parse(line) as Record<string, unknown>)
        nl = outBuf.indexOf('\n')
      }
    })

    server.attach(input, output)

    try {
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n')
      input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'screendive_apps', arguments: {} } }) + '\n')
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'screendive_stop', arguments: { reason: 'mcp-test' } } }) + '\n')

      const deadline = Date.now() + 3000
      while (replies.length < 4 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }

      expect(replies.length).toBe(4)
      expect((replies[0].result as { serverInfo: { name: string; version: string } }).serverInfo.name).toBe('screendive')
      expect((replies[0].result as { serverInfo: { version: string } }).serverInfo.version).toBe('0.1.8')
      const listedTools = (replies[1].result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools
      expect(listedTools.length).toBe(MCP_TOOLS.length)
      expect(listedTools.find((t) => t.name === 'screendive_observe')?.inputSchema.properties).toHaveProperty('pid')
      expect(listedTools.find((t) => t.name === 'screendive_act')?.inputSchema.properties).toHaveProperty('pid')
      expect(listedTools.find((t) => t.name === 'screendive_run')?.inputSchema.properties).toHaveProperty('goal')

      const appsContent = (replies[2].result as { content: Array<{ text: string }> }).content[0].text
      const parsedApps = JSON.parse(appsContent) as { apps: unknown[]; revision: number }
      expect(Array.isArray(parsedApps.apps)).toBe(true)
      expect(parsedApps.apps.length).toBeGreaterThan(0)

      const stopText = (replies[3].result as { content: Array<{ text: string }> }).content[0].text
      expect(stopText).toMatch(/revision=2/)
    } finally {
      await server.dispose()
    }
  })

  it('supports Content-Length framed MCP stdio requests', async () => {
    const server = new ScreendiveMcpServer()
    const input = new PassThrough()
    const output = new PassThrough()
    let rawOut = ''
    output.on('data', (c: Buffer) => {
      rawOut += c.toString('utf8')
    })

    server.attach(input, output)
    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })
      input.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      await new Promise((r) => setTimeout(r, 150))
      expect(rawOut).toMatch(/^Content-Length:\s*\d+\r\n\r\n/)
      expect(rawOut).toContain('"id":99')
    } finally {
      await server.dispose()
    }
  })
})
