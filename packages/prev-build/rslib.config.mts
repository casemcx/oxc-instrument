import { defineConfig } from '@rslib/core'

export default defineConfig({
  source: {
    entry: { 'build-hooks': './src/build-hooks.ts' },
  },
  lib: [{ format: 'cjs', bundle: true }],
  output: {
    target: 'node',
    filename: { js: '[name].cjs' },
    copy: [{ from: './prev.sh', to: 'prev.sh' }],
  },
})
