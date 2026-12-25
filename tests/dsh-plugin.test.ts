import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as dshPlugin from '../src/index.ts'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('screendive single-package DSH bundle contract', () => {
  it('exports valid Cordis plugin metadata and matching cordis.patch.yml', () => {
    expect(dshPlugin.name).toBe('screendive')
    expect(dshPlugin.inject).toEqual(['tools', 'systemPrompt', 'attachments'])
    expect(typeof dshPlugin.apply).toBe('function')

    const pkgJson = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8')) as {
      name: string
      bin: { screendive: string }
      dsh: { bundle: { patch: string } }
    }
    expect(pkgJson.name).toBe('screendive')
    expect(pkgJson.bin.screendive).toBe('./lib/cli.js')
    expect(pkgJson.dsh.bundle.patch).toBe('./cordis.patch.yml')

    const patchYml = readFileSync(resolve(rootDir, 'cordis.patch.yml'), 'utf8')
    expect(patchYml).toContain('name: screendive')
  })
})
