# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `map()`, `mapTolerant()`, `Pool.map()` and `Executor.map()` accept a module reference, `{ module, export }`, and bundle that module with all its imports, so the function can use module-level values, helpers and npm packages (#21)

- The build produces `dist/worker.cjs`, a self-contained worker (AWS SDK bundled in), and the package ships `docker/Dockerfile.worker` (#22)
- `stet image build [--arch amd64|arm64]` builds and pushes the worker image with `burst-core image build`; `stet setup` runs `burst-core setup` (with its flags) and then builds the image (#22)

### Changed

- Worker bundles are ES modules (top-level `await` and `import.meta` work); bundling errors such as a missing export are a `BurstError` before any AWS call (#21)
- `map()` called on a stet worker throws instead of starting a session (#21)

- The worker image tag is `base-<hash>-<arch>` (hash of the Dockerfile and worker) instead of a shared `base`, and `map()` looks up the image for its `arch`; a missing image is a `BurstSetupError` naming the command to run (#22)
- The worker image is based on `node:22-slim` (#22)
- A function that needs native `.node` modules fails with `BurstSetupError` before any AWS call instead of trying a Dockerfile the package does not ship (#22)
- `SessionStatus.status` uses the contract's `"initializing"` instead of `"pending"` (#34)

### Removed

- `Dockerfile.worker.native`, which copied a `dist/worker.cjs` the build never produced (#22)

### Fixed

- The quota check reads the Fargate vCPU quota from Service Quotas (Spot quota for `spot`), falling back to `fargate_quota_vcpu`; a quota that fits fewer workers prints the contract's two warning lines and uses fewer, and `BurstQuotaError` (with `actualWorkers` 0) is raised only when no worker fits (#30)
- `map()`, `mapTolerant()` and `Pool.map()` validate the config and the worker count, CPU and memory before any AWS call, so an unconfigured machine gets a `BurstSetupError` instead of AWS SDK errors (#31)
- `spot: true` launches on the `FARGATE_SPOT` capacity provider; it used to run on-demand (#32)
- Cost and progress lines match the contract's format (`🚀 Starting burst cluster with N workers`, `~$X.XX/hour`, `⏳ Progress: d/t tasks (12.3s elapsed)`, the two quota lines, ...), and `🚀 Submitting tasks...` is printed (#33)

- `BurstPartialError.results`/`.errors` and `mapTolerant()` have one entry per input item again: a failed chunk contributes one error per item, carrying the worker's `.error` text, and a legitimate `null` result counts as a success (#23)
- Workers run every item of a chunk and record per-item errors instead of failing the whole chunk on the first throw (#23)
- A worker whose ECS task stops without writing a status (OOM, image pull failure, crash) now fails its chunk with the ECS stop reason instead of hanging `map()`; a `RunTask` that starts no task fails its chunk at launch (#25)
- `BurstTimeoutError.status` reports the chunks done, failed and still running (#26)
- Failed sessions now delete their task objects, and every session deregisters its ECS task definition (#27)
- Aborting `signal` rejects with `signal.reason` as soon as it aborts, not at the next poll (#36)
- The `costAlert` warning is printed once per session (#39)
- `map([])` returns `[]` without any AWS call (#40)
- `Pool` passes the `arch` option to its sessions (#38)
- The session manifest has every contract field (`language`, `library_version`, `env_hash`, `created_at`, `updated_at`, `workers_requested`, `backend`, `spot`, `region`, `task_count`) and is kept up to date: `initializing` before the tasks are uploaded, `running` at launch, and `complete`, `partial` or `failed` with the task counts and actual cost when `map()` or `DetachedSession.collect()` finishes. `DetachedSession.status()` counts the status files of a running session. `cost_estimate_per_hour` uses the actual worker count (#34)

## [0.1.0] - 2026-04-02

### Added

- `map()`, `mapTolerant()`, `Pool.map()` and `Executor.map()` accept a module reference, `{ module, export }`, and bundle that module with all its imports, so the function can use module-level values, helpers and npm packages (#21)

- `map()` top-level convenience function — drop-in cloud parallel map for TypeScript
- `Pool` class — caches worker image and bundle across repeated calls
- `Executor` class — core execution engine with `BurstOptions` interface
- `attach()` — connect to a running `DetachedSession` for async workflows
- `Session` — full 7-step worker lifecycle (task upload → ECS launch → poll → collect → cleanup)
- `DetachedSession` — `status()`, `collect()`, `cleanup()` for detached workflows
- esbuild bundle strategy — user function + all imports compiled to CJS bundle embedded in task file (no per-job Docker build for pure-JS functions)
- Binary task file format: `[4b bundle len][bundle bytes][4b items len][v8.serialize(items)]`
- `node:v8` structured-clone serialization for task payloads and results
- Native module detection — falls back to environment-specific Docker image when `.node` files are present
- Pre-built `burst-workers-typescript:base` worker image for pure-JS jobs
- Cost estimation and display matching ARCHITECTURE.md format
- `BurstOptions`: `workers`, `cpu`, `memory`, `backend`, `spot`, `maxCost`, `costAlert`, `timeout`, `region`, `signal`
- Error class hierarchy: `BurstError`, `BurstPartialError`, `BurstQuotaError`, `BurstCostLimitError`, `BurstTimeoutError`, `BurstSetupError`
- Config file at `~/.burst/config.json` (snake_case on disk, camelCase in TypeScript), `BURST_CONFIG_PATH` env override
- `stet` CLI: `setup`, `status`, `session list/status/cleanup`, `config show/set`, `version`
- Dual ESM/CJS build via tsup
- 70 unit tests, 7 test files

[0.1.0]: https://github.com/scttfrdmn/stet/releases/tag/v0.1.0
