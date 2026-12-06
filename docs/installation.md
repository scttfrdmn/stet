# Installation

## Requirements

| Requirement | Version or detail | Needed for |
|---|---|---|
| Node.js | 20 or later (`engines.node` is `>=20`; CI tests 20 and 22) | Everything |
| burst-core CLI | in `PATH` | The `stet` CLI commands and native-module image builds |
| AWS credentials | environment variables or `~/.aws/credentials` | Any `map` call |
| burst-core AWS setup | `~/.burst/config.json` written by `burst-core setup` | Any `map` call |
| Worker image | `burst-workers-typescript:base` in your ECR registry | Pure-JS `map` calls |
| Default VPC | in the configured region | Fargate networking (stet launches tasks in the default VPC's subnets) |

## Install stet

!!! note
    stet is not published on npm yet; publishing is pending. `npm install stet`
    does not install this package. Install from source as below.

The repository has no `prepare` script, so `npm install github:scttfrdmn/stet`
would not build `dist/`. Clone and build instead:

```bash
git clone https://github.com/scttfrdmn/stet.git
cd stet
npm install
npm run build
```

Then use one of these to make it available to your project.

=== "npm link"

    ```bash
    # in the stet checkout
    npm link

    # in your project
    npm link stet
    ```

    `npm link` also puts the `stet` CLI on your `PATH`.

=== "Install from a path"

    ```bash
    # in your project
    npm install /path/to/stet
    ```

    The CLI is then available as `npx stet`.

Check the install:

```bash
npx stet version
# stet v0.1.0
```

The package is ESM-first (`"type": "module"`) and also ships a CommonJS build,
so both `import { map } from 'stet'` and `require('stet')` work.

## burst-core CLI

stet's own CLI forwards `setup`, `status` and `session` commands to the
`burst-core` binary and exits with an error if it is not on `PATH`. Install it
as described at
[burst-core.dev/installation](https://burst-core.dev/installation/).

## AWS setup

stet uses the S3 bucket, ECS cluster, ECR registry and IAM roles that
`burst-core setup` creates, read from `~/.burst/config.json` (or the path in
`BURST_CONFIG_PATH`). Follow [burst-core.dev/setup](https://burst-core.dev/setup/).
`stet setup` runs `burst-core setup` but forwards positional arguments only,
not flags, so run `burst-core setup` directly when you need options.

## Worker image

For functions without native modules, every `map` call checks ECR for the
image `{ecr_base_uri}/burst-workers-typescript:base` and throws
`BurstSetupError` (step `image`) if it is missing.

!!! warning
    This repository has no script or build target that produces that image:
    `npm run build` emits `dist/index.*` and `dist/cli.js` but not the worker
    entrypoint (`src/worker.ts`), and `stet setup` only runs `burst-core setup`.
    The error's remediation text says to run `stet setup`; check that the image
    exists in ECR before relying on it.

See [Architecture](architecture.md#worker-image) for what the worker expects.
