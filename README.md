# stet

Cloud bursting for TypeScript — AWS parallel map.

`stet` is part of the [burst family](https://github.com/scttfrdmn/burst-core) of cloud-bursting libraries. It offloads parallel work to AWS ECS/Fargate workers with a single function call.

```typescript
import { map } from 'stet'

// Run 1000 items in parallel on Fargate — change one line
const results = await map(items, x => expensiveCompute(x), { workers: 50 })
```

## Key Innovation

For pure TypeScript/JavaScript functions, `stet` uses **esbuild** to bundle your function and all its imports into a single CJS bundle. This bundle is embedded directly in the task file alongside your data — no per-job Docker build. One worker image per stet version and CPU architecture (`burst-workers-typescript:base-<hash>-<arch>`, built once by `stet setup`) runs every pure-JS job.

## Requirements

- Node.js ≥ 20
- [burst-core](https://github.com/scttfrdmn/burst-core) CLI in PATH
- Docker or Podman, once, to build the worker image (`stet setup`)
- AWS credentials (via environment or `~/.aws/credentials`)

## Installation

```bash
npm install stet
```

## Usage

### Top-level `map()`

```typescript
import { map } from 'stet'

const results = await map([1, 2, 3, 4, 5], x => x * x, {
  workers: 5,
  cpu: 1,
  memory: '2GB',
})
// [1, 4, 9, 16, 25]
```

### `mapTolerant()` — keep going when items fail

```typescript
import { mapTolerant } from 'stet'

const results = await mapTolerant(items, fn, { workers: 10 })
// one entry per item, in order; null where the item failed
```

`map()` throws `BurstPartialError` instead; its `.results` and `.errors` also
have one entry per item (`errors[i]` is `null` where item `i` succeeded).

### `Pool` — reuse image and bundle

```typescript
import { Pool } from 'stet'

const pool = new Pool({ workers: 10 })
const resultsA = await pool.map(itemsA, processItem)
const resultsB = await pool.map(itemsB, processItem)  // reuses cached bundle
await pool.shutdown()
```

### `Executor` — full control

```typescript
import { Executor } from 'stet'

const exec = new Executor({ workers: 20, cpu: 2, memory: '4GB', timeout: 300 })
const results = await exec.map(fn, items)
await exec.shutdown()
```

### Async workflows with `attach()`

```typescript
import { attach } from 'stet'

// In another process / later:
const ds = await attach('ts-20260315-aabbccdd')
const status = await ds.status()
const results = await ds.collect()
await ds.cleanup()
```

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `workers` | `number` | config `defaultWorkers` | Number of Fargate workers |
| `cpu` | `number` | config `defaultCpu` | vCPUs per worker |
| `memory` | `string` | config default | Memory per worker (`"2GB"`, `"512MB"`) |
| `backend` | `'fargate' \| 'ec2'` | `'fargate'` | Launch type |
| `spot` | `boolean` | `false` | Use Spot capacity |
| `maxCost` | `number` | — | Abort if estimated cost exceeds limit ($) |
| `costAlert` | `number` | — | Print warning when cost approaches threshold |
| `timeout` | `number` | — | Seconds to wait for the workers; then `BurstTimeoutError`. The workers keep running; pass its `sessionId` to `attach()` to collect later |
| `region` | `string` | config region | AWS region override |
| `arch` | `'amd64' \| 'arm64'` | `'amd64'` | Worker CPU architecture; needs the worker image for that arch |
| `signal` | `AbortSignal` | — | Stops waiting and rejects with `signal.reason`; the workers keep running |

## Setup

```bash
# AWS resources (burst-core setup), then build and push the amd64 worker image
stet setup

# Flags other than --arch go to burst-core setup
stet setup --region us-west-2 --arch arm64

# Only the worker image, e.g. after upgrading stet or for another arch
stet image build --arch arm64
```

The worker image is `node:22-slim` plus stet's bundled worker, tagged
`base-<hash>-<arch>` where the hash covers the Dockerfile and the worker, so
each stet release uses its own image. `map()` throws `BurstSetupError` naming
the `stet image build` command to run if the image for its `arch` is missing.

## Error Classes

```typescript
import {
  BurstError,
  BurstPartialError,   // some items failed — .results, .errors (one entry per item)
  BurstQuotaError,     // Fargate vCPU quota exceeded
  BurstCostLimitError, // estimated cost > maxCost
  BurstTimeoutError,   // timeout expired
  BurstSetupError,     // AWS infrastructure not configured
} from 'stet'
```

## Failed workers

A worker whose ECS task stops without reporting (out of memory, image pull
failure, crash) fails its items with the reason ECS gives, for example
`ECS task stopped: OutOfMemoryError: Container killed due to memory usage (exit 137)`,
instead of leaving `map()` waiting. stet checks this every 15 seconds with
`ecs:ListTasks` and `ecs:DescribeTasks`; without those permissions it warns
once and relies on the status files and `timeout`.

## Native Modules

Functions that import native `.node` addons are not supported yet: `map()`
throws `BurstSetupError` (step `bundle`) before any AWS call. See
[#22](https://github.com/scttfrdmn/stet/issues/22) for the planned
environment-specific image.

## License

MIT
