import { describe, it, expect, vi, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deserialize } from 'node:v8'
import { fileURLToPath } from 'node:url'
import { bundleFunction } from '../../src/bundle.js'
import { encodeTaskFile } from '../../src/serialize.js'
import { runWorkerTask, type WorkerStore } from '../../src/worker-task.js'
import { BurstError } from '../../src/errors.js'
import { map, mapTolerant, Pool } from '../../src/index.js'

const WORK = new URL('../fixtures/bundle/work.ts', import.meta.url)
const TLA = new URL('../fixtures/bundle/tla.ts', import.meta.url)

const OUTER = 3

/** Runs the bundle through the worker on items, like an ECS task would. */
async function runOnWorker(bundle: Buffer, items: unknown[]) {
  const objects = new Map<string, Buffer>()
  const store: WorkerStore = {
    async get(key) {
      const b = objects.get(key)
      if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      return b
    },
    async put(key, body) {
      objects.set(key, Buffer.from(body))
    },
  }
  const k = (s: string) => `sessions/ts-20260101-00000000/tasks/task-0000.${s}`
  objects.set(k('task'), encodeTaskFile(bundle, items))
  await runWorkerTask({ sessionId: 'ts-20260101-00000000', taskId: 'task-0000', store, log: () => {} })
  const result = objects.get(k('result'))
  return {
    status: objects.get(k('status'))?.toString(),
    error: objects.get(k('error'))?.toString(),
    payload: result ? (deserialize(result) as { results: unknown[]; errors: ({ message: string } | null)[] }) : undefined,
  }
}

describe('bundleFunction with a module reference', () => {
  it('bundles the module with its imports, constants and npm dependencies', async () => {
    const { bundle, hasNativeModules } = await bundleFunction({ module: WORK, export: 'score' })
    expect(hasNativeModules).toBe(false)
    const out = await runOnWorker(bundle, [1, 2, 255])
    expect(out.status).toBe('done')
    expect(out.payload?.results).toEqual(['3:01', '5:02', '511:ff'])
  }, 30000)

  it('runs in a separate Node process with nothing but the bundle', async () => {
    const { bundle } = await bundleFunction({ module: WORK, export: 'base' })
    const dir = await mkdtemp(join(tmpdir(), 'stet-bundle-'))
    const path = join(dir, 'bundle.mjs')
    await writeFile(path, bundle)
    const r = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import(${JSON.stringify(`file://${path}`)}); console.log(m.__fn('/a/b/c.txt'))`],
      { cwd: dir, encoding: 'utf-8' },
    )
    expect(r.stderr).toBe('')
    expect(r.stdout.trim()).toBe('c.txt')
  }, 30000)

  it('uses the default export when export is omitted, and accepts a path', async () => {
    const { bundle } = await bundleFunction({ module: fileURLToPath(WORK) })
    const out = await runOnWorker(bundle, [1, 2])
    expect(out.payload?.results).toEqual([100, 200])
  }, 30000)

  it('supports top-level await in the module', async () => {
    const { bundle } = await bundleFunction({ module: TLA, export: 'addBase' })
    const out = await runOnWorker(bundle, [1])
    expect(out.payload?.results).toEqual([1001])
  }, 30000)

  it('keeps per-item errors from a referenced function', async () => {
    const { bundle } = await bundleFunction({ module: WORK.href, export: 'fails' })
    const out = await runOnWorker(bundle, [1, 2, 3])
    expect(out.payload?.results).toEqual([1, null, 3])
    expect(out.payload?.errors[1]?.message).toBe('bad 2')
  }, 30000)

  it('rejects a missing export before anything runs', async () => {
    const err = (await bundleFunction({ module: WORK, export: 'nope' }).catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(BurstError)
    expect(err.message).toContain('nope')
    expect(err.message).toContain('work.ts')
  }, 30000)

  it('rejects an export that is not a function on the worker', async () => {
    const { bundle } = await bundleFunction({ module: WORK, export: 'notAFunction' })
    const out = await runOnWorker(bundle, [1])
    expect(out.status).toBe('failed')
    expect(out.error).toContain('does not export a function')
  }, 30000)

  it('rejects relative paths and missing files', async () => {
    await expect(bundleFunction({ module: './work.ts' })).rejects.toThrow(BurstError)
    await expect(bundleFunction({ module: '/nonexistent/work.ts' })).rejects.toThrow(BurstError)
    await expect(bundleFunction({ module: WORK, export: 'not valid' })).rejects.toThrow(BurstError)
  })
})

describe('bundleFunction with a plain function', () => {
  it('still bundles a self-contained function', async () => {
    const { bundle } = await bundleFunction(((x: number) => x * 7) as (...args: unknown[]) => unknown)
    const out = await runOnWorker(bundle, [1, 2])
    expect(out.payload?.results).toEqual([7, 14])
  }, 30000)

  it('names the cause when the function uses an outer variable', async () => {
    const { bundle } = await bundleFunction(((x: number) => x * OUTER) as (...args: unknown[]) => unknown)
    const out = await runOnWorker(bundle, [1])
    expect(out.payload?.errors[0]?.message).toContain('OUTER is not defined')
  }, 30000)
})

describe('map inside a worker', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('throws instead of starting a session from a worker', async () => {
    vi.stubEnv('BURST_SESSION_ID', 'ts-20260101-00000000')
    vi.stubEnv('BURST_TASK_ID', 'task-0003')
    await expect(map([1], (x: number) => x)).rejects.toThrow(/inside a stet worker/)
    await expect(mapTolerant([1], (x: number) => x)).rejects.toThrow(/inside a stet worker/)
    await expect(new Pool().map([1], (x: number) => x)).rejects.toThrow(/inside a stet worker/)
  })
})
