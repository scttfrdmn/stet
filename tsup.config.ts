import { defineConfig } from 'tsup'

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: true,
    // import.meta.url in the CJS build (used to find the packaged worker)
    shims: true,
    platform: 'node',
    target: 'node20',
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    platform: 'node',
    target: 'node20',
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  {
    // ECS worker entrypoint, copied into the worker image. Everything,
    // including the AWS SDK, is bundled in so the image needs no npm install.
    entry: { worker: 'src/worker.ts' },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    dts: false,
    sourcemap: false,
    platform: 'node',
    target: 'node20',
    noExternal: [/.*/],
  },
])
