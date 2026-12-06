# API reference

Everything below is exported from the package root:

```typescript
import {
  map, mapTolerant, Pool, Executor, attach, parseMemoryGb, VERSION,
  BurstError, BurstPartialError, BurstQuotaError, BurstCostLimitError,
  BurstTimeoutError, BurstSetupError,
  type BurstOptions, type SessionStatus,
} from 'stet'
```

Signatures are copied from `src/`.

## `map<T, U>(items: T[], fn: (item: T) => Promise<U> | U, options?: BurstOptions): Promise<U[]>`

Runs `fn` over `items` on Fargate workers and returns the results in input
order. Creates an `Executor` with `options`, calls `executor.map`, and shuts
the executor down.

| Parameter | Type | Default | Meaning |
|---|---|---|---|
| `items` | `T[]` | required | Input values. Must be serializable with `node:v8`. |
| `fn` | `(item: T) => Promise<U> | U` | required | Function applied to each item. Must be self-contained (see [Quickstart](quickstart.md#write-a-self-contained-function)). |
| `options` | `BurstOptions` | `{}` | See [`BurstOptions`](#burstoptions). |

Returns `Promise<U[]>`, one result per item.

Throws, in the order the checks happen:

| Error | When |
|---|---|
| `BurstCostLimitError` | `options.maxCost` is set and one hour at the requested size costs more. |
| `BurstSetupError` | No native modules detected and `burst-workers-typescript:base` is not in ECR. |
| `BurstQuotaError` | `min(workers, items.length) * cpu` exceeds `fargate_quota_vcpu` from the config. |
| `Error('Aborted')` | `options.signal` aborted while waiting. |
| `BurstTimeoutError` | `options.timeout` seconds passed before every chunk finished. |
| `BurstPartialError` | Every chunk finished and at least one failed. |

esbuild errors from bundling `fn` and AWS SDK errors (missing bucket, missing
credentials, ECS rejections) propagate unchanged.

## `mapTolerant<T, U>(items: T[], fn: (item: T) => Promise<U> | U, options?: BurstOptions): Promise<(U | null)[]>`

Same as `map`, except that when chunks fail it returns `BurstPartialError.results`
instead of throwing: successful values, with `null` for each failed chunk.
A failed chunk contributes one `null` regardless of how many items it held,
so the array is shorter than `items` when a failed chunk had more than one
item. All other errors from `map` still throw.

## `BurstOptions`

Options accepted by `map`, `mapTolerant`, `Pool`, `Executor` and
`executor.map` overrides. Every field is optional. Defaults not listed here
come from `~/.burst/config.json` (see [Architecture](architecture.md#config-file)).

| Option | Type | Default | Meaning |
|---|---|---|---|
| `workers` | `number` | config `default_workers` (10) | Requested workers. stet uses `min(workers, items.length)`. |
| `cpu` | `number` | config `default_cpu` (1) | vCPUs per worker. Sent to ECS as `cpu * 1024` CPU units. |
| `memory` | `string` | config `default_memory_gb` (2) | Memory per worker, parsed by [`parseMemoryGb`](#parsememorygbmemory-string-number), e.g. `"2GB"`, `"512MB"`. Sent to ECS as `memoryGb * 1024` MiB. |
| `backend` | `"fargate" | "ec2"` | config `backend` (`"fargate"`) | ECS launch type. With `"ec2"` stet sets launch type `EC2` and omits the network configuration; the task definition is still registered as Fargate-only. |
| `spot` | `boolean` | config `spot` (`false`) | Accepted and stored, but not used when launching tasks: no capacity provider is set, so tasks run on regular Fargate. |
| `maxCost` | `number` | none | Dollar limit. Throws `BurstCostLimitError` before launch if one hour at the requested size costs more. |
| `costAlert` | `number` | none | Dollar threshold. Prints a warning to stderr at each poll once the running estimate reaches it. |
| `timeout` | `number` | none (wait indefinitely) | Seconds to wait for workers, counted from when the tasks are launched. Throws `BurstTimeoutError` when exceeded. |
| `region` | `string` | config `region` (`"us-east-1"`) | Overrides the region for the S3, ECS, EC2 and ECR clients. |
| `signal` | `AbortSignal` | none | Checked at each 2-second poll; aborting rejects with `Error('Aborted')`. |
| `arch` | `string` | `"amd64"` | `"arm64"` registers the task definition with `ARM64`; anything else uses `X86_64`. Ignored by `Pool`. |

The config file's `max_cost_per_job` and `cost_alert_threshold` are not used
as defaults for `maxCost` and `costAlert`.

## `Pool`

Runs repeated maps with shared settings, caching the config, the bundle and
the worker image URI between calls.

### `new Pool(options?: BurstOptions)`

Stores `options`. Nothing is loaded until the first `map` call.

### `pool.map<T, U>(items: T[], fn: (item: T) => Promise<U> | U): Promise<U[]>`

Same behavior and errors as `map`. The config is loaded on the first call and
reused. The bundle and image URI are reused while `fn` is the same function
object (compared by reference); a different function triggers a new bundle
and image lookup. Each call is a separate session. Throws
`Error('Pool has been shut down')` after `shutdown()`. There is no
`pool.mapTolerant`.

### `pool.shutdown(): Promise<void>`

Marks the pool as shut down so later `map` calls throw. It does not touch AWS
resources.

## `Executor`

The engine behind `map` and `mapTolerant`. Note the argument order: `fn`
first, then `items`.

### `new Executor(options?: BurstOptions)`

Stores `options` as the defaults for every call.

### `executor.map<T, U>(fn: (item: T) => Promise<U> | U, items: T[], overrides?: BurstOptions): Promise<U[]>`

Runs one session. `overrides` is merged over the constructor options
(`{ ...options, ...overrides }`). Loads the config on every call, bundles
`fn` on every call, then behaves as `map`. Throws
`Error('Executor has been shut down')` after `shutdown()`.

```typescript
import { Executor } from 'stet'

const exec = new Executor({ workers: 20, cpu: 2, memory: '4GB', timeout: 300 })
const results = await exec.map((x: number) => x * 2, [1, 2, 3])
await exec.shutdown()
```

### `executor.mapTolerant<T, U>(fn: (item: T) => Promise<U> | U, items: T[], overrides?: BurstOptions): Promise<(U | null)[]>`

`executor.map` with the `mapTolerant` return behavior.

### `executor.shutdown(): Promise<void>`

Marks the executor as shut down. It does not touch AWS resources.

## `attach(sessionId: string, cfg?: Config): Promise<DetachedSession>`

Returns a `DetachedSession` for an existing session ID. With no `cfg`, loads
`~/.burst/config.json`. `Config` and `DetachedSession` are not exported by
name; use the return type. `attach` makes no AWS call.

See the limits in [Quickstart](quickstart.md#attach-to-a-session): stet
writes the manifest once at launch and deletes task objects after a
successful run.

## `DetachedSession`

Returned by `attach`.

### `readonly sessionId: string`

The session ID passed to `attach`.

### `status(): Promise<SessionStatus>`

Reads `sessions/{sessionId}/manifest.json` and maps its snake_case fields to
a `SessionStatus`. Throws the S3 error if the manifest does not exist.

### `collect(timeout?: number, signal?: AbortSignal): Promise<unknown[]>`

Reads the manifest for the chunk count (`chunk_count`, else `tasks_total`),
polls each chunk's `.status` object every 2 seconds until all are `done` or
`failed`, then downloads and concatenates the `.result` objects in chunk
order. Throws `BurstTimeoutError` after `timeout` seconds,
`BurstPartialError` if any chunk failed, and `Error('Aborted')` if `signal`
aborts.

### `cleanup(): Promise<void>`

Lists every object under `sessions/{sessionId}/`, manifest included, and
deletes them in batches of 1000. It does not stop ECS tasks.

## `SessionStatus`

Returned by `DetachedSession.status()` and carried by `BurstTimeoutError`.

| Field | Type | Manifest key |
|---|---|---|
| `sessionId` | `string` | `session_id` |
| `status` | `"pending" | "running" | "complete" | "failed" | "partial"` | `status` |
| `tasksTotal` | `number` | `tasks_total` |
| `tasksComplete` | `number` | `tasks_complete` |
| `tasksFailed` | `number` | `tasks_failed` |
| `workersActive` | `number` | `workers_active` |
| `elapsedSeconds` | `number` | `elapsed_seconds` |
| `costActual` | `number` | `cost_actual` |
| `costEstimatePerHour` | `number` | `cost_estimate_per_hour` |

`tasksTotal` counts chunks (ECS tasks), not items.

## `parseMemoryGb(memory: string): number`

Parses a memory string into whole or fractional GB. Case-insensitive.

| Input | Result |
|---|---|
| `"4GB"`, `"8gb"` | `4`, `8` |
| `"1.5GB"` | `1.5` |
| `"512MB"` | `1` (MB values are rounded up to whole GB, minimum 1) |
| `"2048MB"` | `2` |
| `"2"` | `2` (a plain number is GB) |

## `VERSION`

The version string in `src/index.ts`, currently `"0.1.0"`.

## Errors

All error classes extend `BurstError`, which extends `Error`, so
`instanceof` works for each. Each sets `name` to its class name.

| burst-core error | stet class | Thrown by stet when |
|---|---|---|
| — | `BurstError` | Base class; stet does not throw it directly. |
| `BurstPartialError` | `BurstPartialError` | All chunks finished and at least one failed. |
| `BurstQuotaError` | `BurstQuotaError` | Requested vCPUs exceed the configured `fargate_quota_vcpu`. |
| `BurstCostLimitError` | `BurstCostLimitError` | The one-hour estimate exceeds `maxCost`. |
| `BurstTimeoutError` | `BurstTimeoutError` | `timeout` elapsed while polling. |
| `BurstSetupError` | `BurstSetupError` | The base worker image is missing from ECR. |

### `new BurstError(message: string)`

Base class.

### `new BurstPartialError(results: (unknown | null)[], errors: (Error | null)[])`

| Field | Type | Meaning |
|---|---|---|
| `results` | `(unknown | null)[]` | Successful values; `null` for each failed chunk. |
| `errors` | `(Error | null)[]` | Parallel to `results`: `Error('Task i failed')` where `results[i]` is `null`, else `null`. |
| `failedCount` | `number` | Non-null entries in `errors`. |
| `successCount` | `number` | Non-null entries in `results`. |

Message: `"{failed} of {results.length} tasks failed"`. Because `errors` is
derived from `null` entries in `results`, an item whose function legitimately
returned `null` is also counted as failed. The worker's own error message is
not included.

### `new BurstQuotaError(requestedWorkers: number, actualWorkers: number, quotaName: string, quotaValue: number)`

| Field | Type | Meaning |
|---|---|---|
| `requestedWorkers` | `number` | `min(workers, items.length)`. |
| `actualWorkers` | `number` | `floor(quotaValue / cpu)`, the workers that would fit. |
| `quotaName` | `string` | `"fargate_vcpu"`. |
| `quotaValue` | `number` | `fargate_quota_vcpu` from the config (default 256). |

stet prints a quota warning to stderr and then throws; it does not retry
with fewer workers. The quota value comes from the config file, not from
AWS Service Quotas.

### `new BurstCostLimitError(limit: number, estimatedCost: number, partialResults?: unknown[])`

| Field | Type | Meaning |
|---|---|---|
| `limit` | `number` | The `maxCost` you passed. |
| `estimatedCost` | `number` | One hour at the requested workers, CPU and memory. |
| `partialResults` | `unknown[]` | Always `[]` from stet, which checks before launching. |

### `new BurstTimeoutError(sessionId: string, timeoutSeconds: number, status: SessionStatus)`

| Field | Type | Meaning |
|---|---|---|
| `sessionId` | `string` | The session that timed out. |
| `timeoutSeconds` | `number` | The timeout that was exceeded. |
| `status` | `SessionStatus` | `status: "running"`, `tasksTotal`, `elapsedSeconds` and `costEstimatePerHour` are filled in; `tasksComplete`, `tasksFailed`, `workersActive` and `costActual` are always `0`. |

The workers keep running and the session's objects stay in S3.

### `new BurstSetupError(step: string, cause: string, remediation: string)`

| Field | Type | Meaning |
|---|---|---|
| `step` | `string` | `"image"` when the base worker image is missing. |
| `cause` | `string` | What went wrong (a string, shadowing `Error.cause`). |
| `remediation` | `string` | Suggested fix text. |

Message: `"Setup failed at {step}: {cause}"`. stet does not validate
`~/.burst/config.json` before a run; an incomplete config surfaces as an AWS
SDK error rather than a `BurstSetupError`.

## `stet` CLI

The package installs a `stet` binary.

| Command | What it does |
|---|---|
| `stet setup [args]` | Runs `burst-core setup [args]`. |
| `stet status [args]` | Runs `burst-core status [args]`. |
| `stet session list` | Runs `burst-core session list`. |
| `stet session status <id>` | Runs `burst-core session status <id>`. |
| `stet session cleanup <id>` | Runs `burst-core session cleanup <id>`. |
| `stet config show` | Prints the loaded config (defaults merged in) as camelCase JSON. |
| `stet config set <key> <value>` | Sets a field and saves `~/.burst/config.json`. |
| `stet version`, `stet --version`, `stet -v` | Prints `stet v{version}`. |
| `stet --help`, `stet -h`, `stet` | Prints usage. |

The `setup`, `status` and `session` commands exit with an error if
`burst-core` is not on `PATH`. They forward positional arguments only:
option flags are dropped and their values passed on as positionals, so
`stet setup --region us-west-2` runs `burst-core setup us-west-2`. Call
`burst-core` directly when you need flags. `config set` takes the camelCase field name
(`s3Bucket`, `region`, ...) and stores the value as a string, so use it for
string fields and edit the file directly for numeric or boolean ones.
