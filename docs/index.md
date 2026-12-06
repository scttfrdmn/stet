# stet

Cloud bursting for TypeScript: an AWS parallel map.

stet runs a function over an array on AWS ECS Fargate workers and returns the
results in input order. It is the remote counterpart of
`await Promise.all(items.map(fn))`: stet splits the array into one chunk per
worker, bundles the function with esbuild, ships function and data to S3, runs
the workers, and collects the results. Pure JavaScript functions run on a
pre-built worker image, so there is no per-job Docker build.

## Install

stet is not on npm yet. Build it from source and link it into your project:

```bash
git clone https://github.com/scttfrdmn/stet.git
cd stet
npm install
npm run build
npm link
```

Then run `npm link stet` in your project. See [Installation](installation.md)
for requirements and the alternative `npm install /path/to/stet`.

## Quick example

```typescript
import { map } from 'stet'

const results = await map([1, 2, 3, 4, 5], x => x * x, {
  workers: 5,
  cpu: 1,
  memory: '2GB',
})
// [1, 4, 9, 16, 25]
```

The function must be self-contained: stet bundles the function's source text,
not the module around it. See [Quickstart](quickstart.md#write-a-self-contained-function).

## How it fits

stet is the TypeScript client of burst-core. `burst-core setup` provisions the
shared AWS infrastructure; stet reads the resulting `~/.burst/config.json`
(S3 bucket, ECS cluster, ECR base URI, IAM role ARNs) and runs its workers as
ECS Fargate tasks in your own AWS account. Tasks, results and session manifests
live in your S3 bucket under the burst-core key schema (`sessions/{id}/...`). See
[burst-core.dev](https://burst-core.dev/) for the CLI and the other libraries.

Part of the [burst family](https://burst-core.dev/).
