import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as dshPlugin from '../src/index.ts'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('dsh-screendive bundle contract', () => {
  it('exports valid Cordis plugin metadata and matching cordis.patch.yml', () => {
    expect(dshPlugin.name).toBe('dsh-screendive')
    expect(dshPlugin.inject).toEqual(['tools', 'systemPrompt', 'attachments'])
    expect(typeof dshPlugin.apply).toBe('function')

    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8')) as {
      name: string
      dsh: { bundle: { patch: string } }
    }
    expect(pkgJson.name).toBe('dsh-screendive')
    expect(pkgJson.dsh.bundle.patch).toBe('./cordis.patch.yml')

    const patchYml = readFileSync(resolve(pkgDir, 'cordis.patch.yml'), 'utf8')
    expect(patchYml).toContain('name: dsh-screendive')
  })
})
