import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    mcp: 'src/mcp.ts',
    cli: 'src/cli.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  fixedExtension: false,
  dts: true,
  clean: true,
  deps: {
    neverBundle: [/^@deepseek-ai\//],
  },
})
