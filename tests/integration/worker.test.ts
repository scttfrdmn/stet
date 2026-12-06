/**
 * The built worker (dist/worker.cjs) against the substrate S3 emulator:
 * the client writes tasks, real worker processes run them, the client
 * collects. Only ECS is simulated (by spawning the worker locally).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { S3Client } from '@aws-sdk/client-s3'
import {
  requireIntegration,
  startSubstrateServer,
  resetSubstrate,
  writeTestConfig,
  makeS3Client,
  createBucket,
  type SubstrateServer,
  type TestConfig,
} from './helpers.js'
import { Session, taskId } from '../../src/session.js'
import { BurstPartialError } from '../../src/errors.js'
import { bundleFunction } from '../../src/bundle.js'
import { loadConfig, type Config } from '../../src/config.js'

requireIntegration()

const ROOT = resolve(__dirname, '..', '..')
let substrate: SubstrateServer
let testConfig: TestConfig
let cfg: Config
let s3: S3Client
let workerDir: string

beforeAll(async () => {
  execFileSync(process.execPath, [join(ROOT, 'node_modules', 'tsup', 'dist', 'cli-default.js')], {
    cwd: ROOT,
    stdio: 'ignore',
  })
  // Run the worker from a directory with no node_modules, as in the image.
  workerDir = await mkdtemp(join(tmpdir(), 'stet-worker-'))
  await writeFile(join(workerDir, 'worker.cjs'), await readFile(join(ROOT, 'dist', 'worker.cjs')))

  substrate = await startSubstrateServer()
  testConfig = await writeTestConfig(substrate)
  cfg = await loadConfig()
  s3 = await makeS3Client(substrate, testConfig.region)
}, 120000)

afterAll(async () => {
  await substrate.cleanup()
})

beforeEach(async () => {
  await resetSubstrate(substrate)
  await createBucket(s3, testConfig.s3Bucket, testConfig.region)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Runs dist/worker.cjs for one task, with the env ECS would give it. */
function runWorker(sessionId: string, tid: string): Promise<number | null> {
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(process.execPath, ['worker.cjs'], {
      cwd: workerDir,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        BURST_SESSION_ID: sessionId,
        BURST_TASK_ID: tid,
        BURST_S3_BUCKET: testConfig.s3Bucket,
        BURST_REGION: testConfig.region,
        BURST_LANG: 'typescript',
        AWS_ENDPOINT_URL: process.env.AWS_ENDPOINT_URL,
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
      },
    })
    proc.on('error', reject)
    proc.on('close', resolvePromise)
  })
}

describe('dist/worker.cjs', () => {
  it('runs a map end to end with per-item errors', async () => {
    const fn = (x: number) => {
      if (x === 5) throw new RangeError('five is out of range')
      return { x, sq: x * x }
    }
    const { bundle } = await bundleFunction(fn as (...args: unknown[]) => unknown)
    const items = [1, 2, 3, 4, 5, 6, 7]
    const exitCodes: (number | null)[] = []

    const session = new Session({ cfg, workers: 3, cpu: 1, memoryGb: 2, timeout: 60 })
    vi.spyOn(session, '_launchWorkers').mockImplementation(async (_ecs, _ec2, _s3, sessionId, _uri, chunkCount) => {
      await Promise.all(
        Array.from({ length: chunkCount }, async (_, i) => {
          exitCodes[i] = await runWorker(sessionId, taskId(i))
        }),
      )
      return undefined
    })

    const err = (await session.run(items, fn as never, 'img', bundle).catch((e: unknown) => e)) as BurstPartialError
    expect(err).toBeInstanceOf(BurstPartialError)
    expect(err.results).toEqual([
      { x: 1, sq: 1 }, { x: 2, sq: 4 }, { x: 3, sq: 9 }, { x: 4, sq: 16 },
      null, { x: 6, sq: 36 }, { x: 7, sq: 49 },
    ])
    expect(err.errors[4]?.name).toBe('RangeError')
    expect(err.errors[4]?.message).toBe('five is out of range')
    expect(err.failedCount).toBe(1)
    expect(exitCodes).toEqual([0, 0, 0])
  }, 60000)

  it('runs a referenced module with its imports (ES module bundle)', async () => {
    const { bundle } = await bundleFunction({
      module: new URL('../fixtures/bundle/work.ts', import.meta.url),
      export: 'score',
    })
    const session = new Session({ cfg, workers: 2, cpu: 1, memoryGb: 2, timeout: 60 })
    vi.spyOn(session, '_launchWorkers').mockImplementation(async (_ecs, _ec2, _s3, sessionId, _uri, chunkCount) => {
      for (let i = 0; i < chunkCount; i++) await runWorker(sessionId, taskId(i))
      return undefined
    })
    const results = await session.run([1, 2, 255], (() => null) as never, 'img', bundle)
    expect(results).toEqual(['3:01', '5:02', '511:ff'])
  }, 60000)

  it('returns plain results when every item succeeds', async () => {
    const fn = async (s: string) => s.toUpperCase()
    const { bundle } = await bundleFunction(fn as (...args: unknown[]) => unknown)
    const session = new Session({ cfg, workers: 2, cpu: 1, memoryGb: 2, timeout: 60 })
    vi.spyOn(session, '_launchWorkers').mockImplementation(async (_ecs, _ec2, _s3, sessionId, _uri, chunkCount) => {
      for (let i = 0; i < chunkCount; i++) await runWorker(sessionId, taskId(i))
      return undefined
    })
    const results = await session.run(['a', 'b', 'c'], fn as never, 'img', bundle)
    expect(results).toEqual(['A', 'B', 'C'])
  }, 60000)
})
