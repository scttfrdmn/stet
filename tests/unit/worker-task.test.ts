import { describe, it, expect, vi, afterEach } from 'vitest'
import { deserialize } from 'node:v8'
import { runWorkerTask, type WorkerStore } from '../../src/worker-task.js'
import { encodeTaskFile } from '../../src/serialize.js'
import { bundleFunction } from '../../src/bundle.js'
import { Session } from '../../src/session.js'
import { BurstPartialError } from '../../src/errors.js'
import type { Config } from '../../src/config.js'
import { installFakeAws } from './helpers/fake-aws.js'

const SID = 'ts-20260315-aabbccdd'
const k = (suffix: string) => `sessions/${SID}/tasks/task-0000.${suffix}`

function memoryStore(): WorkerStore & { objects: Map<string, Buffer>; text(key: string): string | undefined } {
  const objects = new Map<string, Buffer>()
  return {
    objects,
    text: (key) => objects.get(key)?.toString('utf-8'),
    async get(key) {
      const b = objects.get(key)
      if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      return b
    },
    async put(key, body) {
      objects.set(key, Buffer.from(body))
    },
  }
}

async function taskFor(fn: (x: number) => unknown, items: unknown[]) {
  const { bundle } = await bundleFunction(fn as (...args: unknown[]) => unknown)
  return encodeTaskFile(bundle, items)
}

describe('runWorkerTask', () => {
  it('writes results and status done when every item succeeds', async () => {
    const store = memoryStore()
    store.objects.set(k('task'), await taskFor((x) => x * 2, [1, 2, 3]))
    const code = await runWorkerTask({ sessionId: SID, taskId: 'task-0000', store, log: () => {} })
    expect(code).toBe(0)
    expect(store.text(k('status'))).toBe('done')
    expect(store.objects.has(k('error'))).toBe(false)
    expect(deserialize(store.objects.get(k('result'))!)).toEqual({ results: [2, 4, 6], errors: [null, null, null] })
  }, 15000)

  it('records per-item errors without losing the other items', async () => {
    const store = memoryStore()
    store.objects.set(
      k('task'),
      await taskFor(async (x) => {
        if (x === 2) throw new TypeError('two is bad')
        return x * 10
      }, [1, 2, 3]),
    )
    const code = await runWorkerTask({ sessionId: SID, taskId: 'task-0000', store, log: () => {} })
    expect(code).toBe(0)
    const payload = deserialize(store.objects.get(k('result'))!) as {
      results: unknown[]
      errors: ({ name: string; message: string } | null)[]
    }
    expect(payload.results).toEqual([10, null, 30])
    expect(payload.errors[0]).toBeNull()
    expect(payload.errors[1]).toMatchObject({ name: 'TypeError', message: 'two is bad' })
    expect(payload.errors[2]).toBeNull()
    expect(store.text(k('error'))).toBe('1 of 3 items failed: two is bad')
    expect(store.text(k('status'))).toBe('failed')
  }, 15000)

  it('marks the whole task failed when the bundle does not load', async () => {
    const store = memoryStore()
    store.objects.set(k('task'), encodeTaskFile(Buffer.from('module.exports = {}'), [1]))
    const code = await runWorkerTask({ sessionId: SID, taskId: 'task-0000', store, log: () => {} })
    expect(code).toBe(1)
    expect(store.text(k('status'))).toBe('failed')
    expect(store.text(k('error'))).toContain('does not export a function')
    expect(store.objects.has(k('result'))).toBe(false)
  })

  it('marks the whole task failed when the task file is missing', async () => {
    const store = memoryStore()
    const code = await runWorkerTask({ sessionId: SID, taskId: 'task-0000', store, log: () => {} })
    expect(code).toBe(1)
    expect(store.text(k('status'))).toBe('failed')
    expect(store.text(k('error'))).toBe('NoSuchKey')
  })
})

describe('Session.run with real workers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs a bundled function through the worker and returns one outcome per item', async () => {
    const fake = installFakeAws()
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
    const store: WorkerStore = {
      async get(key) {
        const b = fake.objects.get(key)
        if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
        return b
      },
      async put(key, body) {
        fake.put(key, body)
      },
    }
    fake.onRunTask = async ({ sessionId, taskId, task }) => {
      task.lastStatus = 'RUNNING'
      await runWorkerTask({ sessionId, taskId, store, log: () => {} })
      task.lastStatus = 'STOPPED'
    }
    const cfg: Config = {
      region: 'us-east-1',
      s3Bucket: 'burst-test',
      ecsCluster: 'burst-cluster',
      ecrBaseUri: '123.dkr.ecr.us-east-1.amazonaws.com',
      executionRoleArn: 'arn:aws:iam::123:role/exec',
      taskRoleArn: 'arn:aws:iam::123:role/task',
      defaultCpu: 1,
      defaultMemoryGb: 2,
      defaultWorkers: 3,
      maxCostPerJob: 10,
      costAlertThreshold: 5,
      backend: 'fargate',
      spot: false,
      fargateQuotaVcpu: 256,
    }
    const fn = (x: number) => {
      if (x % 4 === 0) throw new Error(`no multiples of four: ${x}`)
      return x * x
    }
    const { bundle } = await bundleFunction(fn as (...args: unknown[]) => unknown)
    const items = Array.from({ length: 10 }, (_, i) => i + 1)
    const session = new Session({ cfg, workers: 3, cpu: 1, memoryGb: 2, timeout: 30, pollIntervalMs: 5 } as never)

    const err = (await session.run(items, fn as never, 'img', bundle).catch((e: unknown) => e)) as BurstPartialError
    expect(err).toBeInstanceOf(BurstPartialError)
    expect(err.results).toEqual([1, 4, 9, null, 25, 36, 49, null, 81, 100])
    expect(err.errors.map((e) => e?.message ?? null)).toEqual([
      null, null, null, 'no multiples of four: 4', null, null, null, 'no multiples of four: 8', null, null,
    ])
    expect(err.failedCount).toBe(2)
    expect(err.successCount).toBe(8)

    // and an all-success run returns plain results
    const ok = await session.run([1, 2, 3], fn as never, 'img', bundle)
    expect(ok).toEqual([1, 4, 9])
  }, 30000)
})
