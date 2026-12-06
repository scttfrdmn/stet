/**
 * Tests that need the real build output (dist/worker.cjs, dist/cli.js).
 * They build once, here, so no other test file depends on dist/.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ECRClient } from '@aws-sdk/client-ecr'
import { resolveWorkerImage } from '../../src/env.js'
import { readWorkerImageFiles, workerImageTag } from '../../src/image.js'
import { BurstSetupError } from '../../src/errors.js'
import type { Config } from '../../src/config.js'

const ROOT = resolve(__dirname, '..', '..')

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, 'node_modules', 'tsup', 'dist', 'cli-default.js')], {
    cwd: ROOT,
    stdio: 'ignore',
  })
}, 120000)

afterEach(() => {
  vi.restoreAllMocks()
})

const cfg = { region: 'us-east-1', ecrBaseUri: '123.dkr.ecr.us-east-1.amazonaws.com' } as Config

describe('resolveWorkerImage', () => {
  it('returns the URI of this build\'s image for the arch', async () => {
    const send = vi.spyOn(ECRClient.prototype, 'send').mockResolvedValue({ imageDetails: [{}] } as never)
    const tag = workerImageTag(await readWorkerImageFiles(ROOT), 'arm64')
    const uri = await resolveWorkerImage({ bundle: Buffer.from(''), hash: '', hasNativeModules: false }, cfg, 'arm64')
    expect(uri).toBe(`123.dkr.ecr.us-east-1.amazonaws.com/burst-workers-typescript:${tag}`)
    const input = (send.mock.calls[0][0] as unknown as { input: Record<string, unknown> }).input
    expect(input).toEqual({ repositoryName: 'burst-workers-typescript', imageIds: [{ imageTag: tag }] })
  })

  it('names the command to run when the image is missing', async () => {
    vi.spyOn(ECRClient.prototype, 'send').mockRejectedValue(
      Object.assign(new Error('not found'), { name: 'ImageNotFoundException' }) as never,
    )
    const err = (await resolveWorkerImage(
      { bundle: Buffer.from(''), hash: '', hasNativeModules: false },
      cfg,
      'arm64',
    ).catch((e: unknown) => e)) as BurstSetupError
    expect(err).toBeInstanceOf(BurstSetupError)
    expect(err.step).toBe('image')
    expect(err.remediation).toContain('stet image build --arch arm64')
  })

  it('rejects native modules before calling ECR', async () => {
    const send = vi.spyOn(ECRClient.prototype, 'send')
    await expect(
      resolveWorkerImage({ bundle: Buffer.from(''), hash: '', hasNativeModules: true }, cfg),
    ).rejects.toThrow(BurstSetupError)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('built worker', () => {
  it('runs with plain node outside the package (AWS SDK bundled in)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stet-worker-'))
    await writeFile(join(dir, 'worker.cjs'), await readFile(join(ROOT, 'dist', 'worker.cjs')))
    const r = spawnSync(process.execPath, ['worker.cjs'], { cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf-8' })
    // No BURST_* variables: it must get as far as reading them, not fail to load.
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('Missing required environment variable: BURST_SESSION_ID')
  })
})

describe('stet CLI', () => {
  async function fakeBurstCore() {
    const dir = await mkdtemp(join(tmpdir(), 'stet-cli-'))
    await mkdir(join(dir, 'bin'))
    const script = `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/args.txt"
prev=""
for a in "$@"; do
  if [ "$prev" = "--build-dir" ]; then cp -R "$a" "${dir}/staged"; fi
  prev="$a"
done
`
    await writeFile(join(dir, 'bin', 'burst-core'), script)
    await chmod(join(dir, 'bin', 'burst-core'), 0o755)
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [join(ROOT, 'dist', 'cli.js'), ...args], {
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
        encoding: 'utf-8',
      })
    const calls = async () => (await readFile(join(dir, 'args.txt'), 'utf-8')).trim().split('\n')
    return { dir, run, calls }
  }

  it('setup runs burst-core setup with its flags, then builds the worker image', async () => {
    const fake = await fakeBurstCore()
    const r = fake.run('setup', '--region', 'us-west-2', '--arch', 'arm64')
    expect(r.status, r.stderr).toBe(0)
    const tag = workerImageTag(await readWorkerImageFiles(ROOT), 'arm64')
    const calls = await fake.calls()
    expect(calls[0]).toBe('setup --region us-west-2')
    expect(calls[1]).toMatch(
      new RegExp(`^image build --lang typescript --env-hash ${tag} --build-dir \\S+ --arch arm64 --region us-west-2$`),
    )
    expect(await readFile(join(fake.dir, 'staged', 'Dockerfile'), 'utf-8')).toBe(
      await readFile(join(ROOT, 'docker', 'Dockerfile.worker'), 'utf-8'),
    )
    expect((await readFile(join(fake.dir, 'staged', 'worker.cjs'))).equals(await readFile(join(ROOT, 'dist', 'worker.cjs')))).toBe(true)
    expect(r.stdout).toContain(`burst-workers-typescript:${tag} (arm64)`)
  })

  it('image build defaults to amd64', async () => {
    const fake = await fakeBurstCore()
    const r = fake.run('image', 'build')
    expect(r.status, r.stderr).toBe(0)
    expect((await fake.calls())[0]).toMatch(/--arch amd64$/)
  })

  it('image build rejects an unknown arch', async () => {
    const fake = await fakeBurstCore()
    const r = fake.run('image', 'build', '--arch', 'x86')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('unsupported arch')
  })
})
