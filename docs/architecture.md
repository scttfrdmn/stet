# Architecture

How stet implements the burst-core contract, read from its source. The cross-language
contract itself (S3 key schema, manifest and status JSON, error types, cost
display, config file) is documented at
[burst-core.dev/burst-core/architecture](https://burst-core.dev/burst-core/architecture/).

## One `map` call

`Executor.map` and `Session.run` (`src/executor.ts`, `src/session.ts`) do the
following, in order:

1. Load `~/.burst/config.json` and apply `region`.
2. If `maxCost` is set, compare it with the one-hour estimate and throw
   `BurstCostLimitError` if it is lower.
3. Bundle the function with esbuild.
4. Resolve the worker image in ECR.
5. Generate a session ID and split the items into
   `min(workers, items.length)` chunks.
6. Check `min(workers, items.length) * cpu` against `fargate_quota_vcpu`;
   print a warning and throw `BurstQuotaError` if it is higher.
7. Upload one `.task` object per chunk.
8. Write `manifest.json`.
9. Register an ECS task definition and run one ECS task per chunk.
10. Poll every chunk's `.status` object every 2 seconds.
11. Download each `.result` object and concatenate them in chunk order.
12. Print the actual cost and delete the session's task objects.

Step 10 ends with an error on abort, timeout or a failed chunk. Steps 11
and 12 then do not run, and the session's objects stay in S3.

## IDs and chunking

| Item | Format | Source |
|---|---|---|
| Session ID | `ts-{yyyymmdd}-{8 hex chars}`, UTC date, e.g. `ts-20260315-aabbccdd` | `generateSessionId()` |
| Task ID | `task-{4-digit zero-padded index}`, e.g. `task-0000` | `taskId()` |

`chunkItems(items, n)` makes contiguous chunks of `ceil(items.length / n)`
items, so the last chunk may be shorter and there may be fewer than `n`
chunks. Each chunk is one task ID and one ECS task.

## Function bundling

`bundleFunction` (`src/bundle.ts`) writes a temporary `entry.ts` containing

```javascript
const __fn = <fn.toString()>;
module.exports = { __fn };
```

and builds it with esbuild (`bundle: true`, `platform: "node"`,
`format: "cjs"`, `target: "node20"`). The output is the worker bundle. Because
the entry holds only the function's source text, outer-scope variables and
the calling module's imports are not part of it. The bundle's SHA-256 is
computed, and the esbuild metafile is checked for `.node` inputs or imports
to decide whether native modules are present.

## Serialization

Task payloads and results use `node:v8` `serialize()` / `deserialize()`
(`src/serialize.ts`), so they are Node-specific binary, not JSON.

A `.task` object is:

| Bytes | Content |
|---|---|
| 4 | Bundle length, big-endian uint32 |
| N | Worker bundle (CommonJS source) |
| 4 | Items length, big-endian uint32 |
| M | `v8.serialize(chunkItems)` |

A `.result` object is `v8.serialize(results)`, where `results` is the array of
return values for that chunk.

## S3 keys

All keys are in the configured `s3_bucket`.

| Key | Written by | Content |
|---|---|---|
| `sessions/{id}/manifest.json` | client, once at launch | JSON, see below |
| `sessions/{id}/tasks/{task-id}.task` | client | Binary task file |
| `sessions/{id}/tasks/{task-id}.status` | worker | Plain text: `running`, then `done` or `failed` |
| `sessions/{id}/tasks/{task-id}.result` | worker, on success | `v8.serialize` of the chunk's results |
| `sessions/{id}/tasks/{task-id}.error` | worker, on failure | Plain-text error message |

The client counts a chunk as finished when its `.status` reads `done` or
`failed`; a missing status object counts as not finished. It never reads
`.error`. After a successful run it deletes the `.task`, `.result`, `.status`
and `.error` keys for every chunk and keeps `manifest.json`.
`DetachedSession.cleanup()` deletes everything under `sessions/{id}/`.

On the client side the S3 client uses path-style addressing and the
endpoint in `AWS_ENDPOINT_URL` when that variable is set. The worker's S3
client sets only the region.

## Manifest

stet writes `sessions/{id}/manifest.json` once, after uploading the tasks,
and does not update it:

| Field | Value written |
|---|---|
| `session_id` | Session ID |
| `status` | `"running"` |
| `tasks_total` | Chunk count |
| `tasks_complete` | `0` |
| `tasks_failed` | `0` |
| `workers_active` | `min(workers, items.length)` |
| `elapsed_seconds` | `0` |
| `cost_actual` | `0` |
| `cost_estimate_per_hour` | Hourly estimate for the requested workers |
| `chunk_count` | Chunk count |
| `cpu` | vCPUs per worker |
| `memory_gb` | Memory per worker in GB |
| `workers_actual` | `min(workers, items.length)` |

`DetachedSession.status()` maps the first nine fields to `SessionStatus`;
`collect()` uses `chunk_count`, `cpu` and `memory_gb`.

## ECS launch

For each session stet registers a task definition and runs one task per chunk
on the configured `ecs_cluster`.

| Setting | Value |
|---|---|
| Family | `burst-{session-id}` (a new one per session; stet does not deregister it) |
| Roles | `task_role_arn`, `execution_role_arn` from the config |
| Network mode | `awsvpc` |
| Compatibility | `FARGATE` |
| CPU / memory | `cpu * 1024` units / `memoryGb * 1024` MiB |
| Platform | `LINUX`, `X86_64` (or `ARM64` when `arch` is `"arm64"`) |
| Container | `worker`, essential, image from [Worker image](#worker-image) |
| Logs | `awslogs`, group `/burst/workers`, stream prefix `burst`, group created if missing |
| Launch type | `FARGATE` (or `EC2` when `backend` is `"ec2"`) |
| Networking (Fargate) | All subnets of the region's default VPC, its `default` security group, public IP enabled |

Environment variables:

| Variable | Set in | Value |
|---|---|---|
| `BURST_S3_BUCKET` | task definition | `s3_bucket` |
| `BURST_REGION` | task definition | `region` |
| `BURST_LANG` | task definition | `typescript` |
| `BURST_SESSION_ID` | per-task override | Session ID |
| `BURST_TASK_ID` | per-task override | Task ID |
| `BURST_FUNCTION_NAME` | per-task override | Empty string |

stet does not stop tasks on timeout or abort, and `spot` has no effect on the
launch.

## Worker entrypoint

`src/worker.ts` is a standalone entrypoint with no imports from the rest of
stet. On start it:

1. Reads `BURST_SESSION_ID`, `BURST_TASK_ID` and `BURST_S3_BUCKET` (required)
   and `BURST_REGION` (default `us-east-1`).
2. Writes `.status` = `running`.
3. Downloads and decodes the `.task` object.
4. Writes the bundle to a temporary `.cjs` file and `require()`s it.
5. Calls `__fn` on every item of the chunk and awaits them together with
   `Promise.all`.
6. Writes `.result`, then `.status` = `done`.

If anything throws, including any single item, it writes the message to
`.error`, sets `.status` = `failed`, and exits with code 1. The whole chunk
fails together.

## Worker image

`resolveWorkerImage` (`src/env.ts`) picks the image URI:

| Bundle | Image | If missing |
|---|---|---|
| No native modules | `{ecr_base_uri}/burst-workers-typescript:base` | `BurstSetupError("image", ...)` |
| Native modules | `{ecr_base_uri}/burst-workers-typescript:{env-hash}` | Built with `burst-core image build` |

Existence is checked with ECR `DescribeImages`. For the native path, stet
prints a `Native modules detected` warning to stderr, computes the env hash
as the first 16 hex characters of the SHA-256 of `package-lock.json` in the
current directory (falling back to `package.json`, then the literal
`unknown`), and runs:

```bash
burst-core image build --lang typescript --env-hash <hash> --dockerfile <cwd>/Dockerfile.worker.native
```

where `<cwd>` is the current working directory of your process. The
repository's `Dockerfile.worker.native` starts from `node:20-slim`, installs
production dependencies and `@aws-sdk/client-s3`, copies `dist/worker.cjs`,
and runs `node worker.cjs`.

The repository's build (`tsup.config.ts`) produces `dist/index.*` and
`dist/cli.js` only. Nothing in the repository builds `dist/worker.cjs` or
builds and pushes the `base` image.

## Config file

stet reads `~/.burst/config.json`, or the file named by `BURST_CONFIG_PATH`
(`src/config.ts`). Keys are snake_case on disk and camelCase in TypeScript. A
missing file yields the defaults; missing keys take their default
individually. stet does not validate the file before a run.

| Key | Default | Used for |
|---|---|---|
| `region` | `"us-east-1"` | All AWS clients, `BURST_REGION`, log region |
| `s3_bucket` | `""` | Tasks, results, manifests |
| `ecs_cluster` | `"burst-cluster"` | `RunTask` cluster |
| `ecr_base_uri` | `""` | Worker image URI prefix |
| `execution_role_arn` | `""` | Task definition execution role |
| `task_role_arn` | `""` | Task definition task role |
| `default_cpu` | `1` | Default `cpu` |
| `default_memory_gb` | `2` | Default `memory` |
| `default_workers` | `10` | Default `workers` |
| `max_cost_per_job` | `10.0` | Loaded, not used by `map` |
| `cost_alert_threshold` | `5.0` | Loaded, not used by `map` |
| `backend` | `"fargate"` | Default `backend` |
| `spot` | `false` | Default `spot` (which has no effect, see above) |
| `fargate_quota_vcpu` | `256` | Quota check before launch |

`saveConfig` (used by `stet config set`) writes exactly these fourteen keys,
so any other keys in the file are dropped, and creates the file with mode
`0600`.

## Cost estimates

`src/cost.ts` computes cost locally from two constants:

| Constant | Value (USD) |
|---|---|
| `FARGATE_VCPU_PER_HOUR` | `0.04048` |
| `FARGATE_GB_PER_HOUR` | `0.004445` |

Hourly rate: `workers * (cpu * FARGATE_VCPU_PER_HOUR + memoryGb * FARGATE_GB_PER_HOUR)`.

| Figure | Workers term | Time |
|---|---|---|
| Printed estimate, `cost_estimate_per_hour` | requested `workers` | per hour |
| `maxCost` check | requested `workers` | 1 hour |
| `costAlert` check | chunk count | elapsed since launch |
| Printed actual cost | `min(workers, items.length)` | launch to collection |

Spot pricing is not modeled. All progress and cost lines go to stderr.
