import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { serialize } from 'node:v8'
import { createHash } from 'node:crypto'
import { Session, DetachedSession, taskId, type SessionOptions } from '../../src/session.js'
import { BurstPartialError, BurstQuotaError, BurstTimeoutError } from '../../src/errors.js'
import { encodeTaskFile } from '../../src/serialize.js'
import type { Config } from '../../src/config.js'
import { estimateCostPerHour } from '../../src/cost.js'
import { VERSION } from '../../src/version.js'
import { installFakeAws, type FakeAws } from './helpers/fake-aws.js'

function makeConfig(): Config {
  return {
    region: 'us-east-1',
    s3Bucket: 'burst-test',
    ecsCluster: 'burst-cluster',
    ecrBaseUri: '123.dkr.ecr.us-east-1.amazonaws.com',
    executionRoleArn: 'arn:aws:iam::123:role/exec',
    taskRoleArn: 'arn:aws:iam::123:role/task',
    defaultCpu: 1,
    defaultMemoryGb: 2,
    defaultWorkers: 10,
    maxCostPerJob: 10.0,
    costAlertThreshold: 5.0,
    backend: 'fargate',
    spot: false,
    fargateQuotaVcpu: 256,
  }
}

function makeSession(overrides?: Partial<SessionOptions>): Session {
  return new Session({
    cfg: makeConfig(),
    workers: 2,
    cpu: 1,
    memoryGb: 2,
    timeout: 20,
    pollIntervalMs: 5,
    livenessIntervalMs: 20,
    ...overrides,
  } as SessionOptions)
}

const key = (sessionId: string, i: number, suffix: string) =>
  `sessions/${sessionId}/tasks/${taskId(i)}.${suffix}`

let fake: FakeAws
let stderr: string[]

beforeEach(() => {
  fake = installFakeAws()
  stderr = []
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => {
    stderr.push(String(s))
    return true
  }) as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Session.run with failed chunks', () => {
  it('gives a failed chunk one error per item, at its items\' positions', async () => {
    // 4 items, 2 chunks of 2. Chunk 0 fails as a whole, chunk 1 returns [30, null].
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      if (i === 0) {
        fake.put(key(sessionId, 0, 'error'), 'boom')
        fake.put(key(sessionId, 0, 'status'), 'failed')
      } else {
        fake.put(key(sessionId, 1, 'result'), serialize([30, null]))
        fake.put(key(sessionId, 1, 'status'), 'done')
      }
    }
    const err = await makeSession()
      .run([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(BurstPartialError)
    const pe = err as BurstPartialError
    expect(pe.results).toEqual([null, null, 30, null])
    expect(pe.errors.map((e) => e?.message ?? null)).toEqual(['boom', 'boom', null, null])
    expect(pe.failedCount).toBe(2)
    expect(pe.successCount).toBe(2)
  })

  it('keeps the other items of a chunk when some of its items failed', async () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      const payload =
        i === 0
          ? { results: [10, null], errors: [null, { name: 'TypeError', message: 'bad item' }] }
          : { results: [30, 40], errors: [null, null] }
      fake.put(key(sessionId, i, 'result'), serialize(payload))
      fake.put(key(sessionId, i, 'status'), i === 0 ? 'failed' : 'done')
    }
    const err = (await makeSession()
      .run([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)) as BurstPartialError

    expect(err).toBeInstanceOf(BurstPartialError)
    expect(err.results).toEqual([10, null, 30, 40])
    expect(err.errors[1]?.name).toBe('TypeError')
    expect(err.errors[1]?.message).toBe('bad item')
    expect(err.failedCount).toBe(1)
    expect(err.successCount).toBe(3)
  })

  it('deletes the task objects and deregisters the task definition before throwing', async () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      if (i === 0) {
        fake.put(key(sessionId, 0, 'status'), 'failed')
      } else {
        fake.put(key(sessionId, 1, 'result'), serialize([3]))
        fake.put(key(sessionId, 1, 'status'), 'done')
      }
    }
    let sessionId = ''
    const origOnRun = fake.onRunTask
    fake.onRunTask = (ev) => {
      sessionId = ev.sessionId
      return origOnRun(ev)
    }
    await expect(
      makeSession().run([1, 2], (x: unknown) => x, 'img', Buffer.from('b')),
    ).rejects.toBeInstanceOf(BurstPartialError)

    expect(fake.keys(`sessions/${sessionId}/`)).toEqual([`sessions/${sessionId}/manifest.json`])
    expect(fake.callNames('ecs')).toContain('DeregisterTaskDefinition')
    expect(stderr.join('')).toContain('Actual cost')
  })
})

describe('Session.runTolerant', () => {
  it('returns one entry per item, null where an item failed', async () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      if (i === 0) {
        fake.put(key(sessionId, 0, 'status'), 'failed')
      } else {
        fake.put(key(sessionId, 1, 'result'), serialize([3, 4]))
        fake.put(key(sessionId, 1, 'status'), 'done')
      }
    }
    const results = await makeSession().runTolerant([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(results).toEqual([null, null, 3, 4])
  })
})

describe('Session.run results', () => {
  it('treats a legitimate null result as a success', async () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      fake.put(key(sessionId, i, 'result'), serialize(i === 0 ? [null, 2] : [3, null]))
      fake.put(key(sessionId, i, 'status'), 'done')
    }
    const results = await makeSession().run([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(results).toEqual([null, 2, 3, null])
    expect(fake.callNames('ecs')).toContain('DeregisterTaskDefinition')
  })

  it('returns [] for empty input without calling AWS', async () => {
    const results = await makeSession().run([], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(results).toEqual([])
    expect(fake.calls).toEqual([])
  })
})

describe('Session.run timeout', () => {
  it('reports the chunk counts seen before the timeout', async () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      if (i < 2) {
        fake.put(key(sessionId, i, 'result'), serialize([i]))
        fake.put(key(sessionId, i, 'status'), 'done')
      }
    }
    const err = (await makeSession({ workers: 3, timeout: 0.2 })
      .run([1, 2, 3], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)) as BurstTimeoutError

    expect(err).toBeInstanceOf(BurstTimeoutError)
    expect(err.status.tasksTotal).toBe(3)
    expect(err.status.tasksComplete).toBe(2)
    expect(err.status.tasksFailed).toBe(0)
    expect(err.status.workersActive).toBe(1)
  })
})

describe('Session.run liveness', () => {
  it('fails a chunk whose ECS task stopped without writing a status', async () => {
    fake.onRunTask = ({ task }) => {
      task.lastStatus = 'STOPPED'
      task.stopCode = 'TaskFailedToStart'
      task.containers = [{ reason: 'CannotPullContainerError: pull access denied' }]
    }
    const err = (await makeSession({ workers: 1, timeout: 5 })
      .run([1, 2], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)) as BurstPartialError

    expect(err).toBeInstanceOf(BurstPartialError)
    expect(err.errors.map((e) => e?.message)).toEqual([
      'ECS task stopped: CannotPullContainerError: pull access denied',
      'ECS task stopped: CannotPullContainerError: pull access denied',
    ])
  })

  it('includes the exit code and falls back to the stopped reason', async () => {
    fake.onRunTask = ({ task }) => {
      task.lastStatus = 'STOPPED'
      task.stoppedReason = 'Essential container in task exited'
      task.containers = [{ exitCode: 137 }]
    }
    const err = (await makeSession({ workers: 1, timeout: 5 })
      .run([1], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)) as BurstPartialError
    expect(err.errors[0]?.message).toBe('ECS task stopped: Essential container in task exited (exit 137)')
  })

  it('leaves a running task alone', async () => {
    let sessionId = ''
    fake.onRunTask = (ev) => {
      sessionId = ev.sessionId
      ev.task.lastStatus = 'RUNNING'
      setTimeout(() => {
        fake.put(key(ev.sessionId, 0, 'result'), serialize([7]))
        fake.put(key(ev.sessionId, 0, 'status'), 'done')
      }, 100)
    }
    const results = await makeSession({ workers: 1 }).run([1], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(results).toEqual([7])
    expect(sessionId).not.toBe('')
    expect(fake.callNames('ecs')).toContain('DescribeTasks')
  })

  it('warns once and keeps polling when ECS cannot be queried', async () => {
    fake.ecsListError = Object.assign(new Error('not authorized to perform ecs:ListTasks'), {
      name: 'AccessDeniedException',
    })
    fake.onRunTask = (ev) => {
      setTimeout(() => {
        fake.put(key(ev.sessionId, 0, 'result'), serialize([1]))
        fake.put(key(ev.sessionId, 0, 'status'), 'done')
      }, 150)
    }
    await makeSession({ workers: 1 }).run([1], (x: unknown) => x, 'img', Buffer.from('b'))
    const warnings = stderr.filter((s) => s.includes('Cannot check ECS task state'))
    expect(warnings).toHaveLength(1)
  })
})

describe('Session.run abort', () => {
  it('rejects with signal.reason as soon as the signal aborts', async () => {
    const ac = new AbortController()
    fake.onRunTask = () => {
      setTimeout(() => ac.abort(), 20)
    }
    const started = Date.now()
    const err = await makeSession({ workers: 1, pollIntervalMs: 10_000 })
      .run([1], (x: unknown) => x, 'img', Buffer.from('b'), ac.signal)
      .catch((e: unknown) => e)
    expect(err).toBe(ac.signal.reason)
    expect((err as Error).name).toBe('AbortError')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(stderr.join('')).toMatch(/session ts-\d{8}-[0-9a-f]{8}/)
  })
})

describe('Session.run costAlert', () => {
  it('prints the alert once', async () => {
    fake.onRunTask = (ev) => {
      setTimeout(() => {
        fake.put(key(ev.sessionId, 0, 'result'), serialize([1]))
        fake.put(key(ev.sessionId, 0, 'status'), 'done')
      }, 100)
    }
    await makeSession({ workers: 1, costAlert: 0 }).run([1], (x: unknown) => x, 'img', Buffer.from('b'))
    const alerts = stderr.filter((s) => s.includes('⚠') && s.toLowerCase().includes('alert'))
    expect(alerts).toHaveLength(1)
  })
})

describe('DetachedSession.collect', () => {
  it('assembles per item, sizing failed chunks from their task files', async () => {
    const cfg = makeConfig()
    const sid = 'ts-20260315-aabbccdd'
    fake.put(
      `sessions/${sid}/manifest.json`,
      JSON.stringify({ session_id: sid, status: 'running', tasks_total: 2, chunk_count: 2, cpu: 1, memory_gb: 2 }),
    )
    fake.put(key(sid, 0, 'task'), encodeTaskFile(Buffer.from('b'), [1, 2, 3]))
    fake.put(key(sid, 0, 'status'), 'failed')
    fake.put(key(sid, 0, 'error'), 'worker crashed')
    fake.put(key(sid, 1, 'task'), encodeTaskFile(Buffer.from('b'), [4]))
    fake.put(key(sid, 1, 'result'), serialize([40]))
    fake.put(key(sid, 1, 'status'), 'done')

    const ds = new DetachedSession({ sessionId: sid, cfg })
    const err = (await ds.collect(5).catch((e: unknown) => e)) as BurstPartialError
    expect(err).toBeInstanceOf(BurstPartialError)
    expect(err.results).toEqual([null, null, null, 40])
    expect(err.errors.map((e) => e?.message ?? null)).toEqual([
      'worker crashed',
      'worker crashed',
      'worker crashed',
      null,
    ])
  })
})

describe('Session.run quota', () => {
  const finish = () => {
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      const i = Number(tid.slice(5))
      fake.put(key(sessionId, i, 'result'), serialize([i]))
      fake.put(key(sessionId, i, 'status'), 'done')
    }
  }

  it('uses fewer workers when the vCPU quota is short, with the two warning lines', async () => {
    fake.quotas['L-3032A538'] = 8
    finish()
    const results = await makeSession({ workers: 4, cpu: 4 }).run([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(fake.callNames('ecs').filter((n) => n === 'RunTask')).toHaveLength(2)
    expect(results).toEqual([0, 1])
    const text = stderr.join('')
    expect(text).toContain('⚠ Requested 4 workers (16 vCPUs) but quota allows 2 workers (8 vCPUs)')
    expect(text).toContain('⚠ Using 2 workers instead. Request quota increase: https://console.aws.amazon.com/servicequotas/')
  })

  it('throws BurstQuotaError before creating anything when no worker fits', async () => {
    fake.quotas['L-3032A538'] = 2
    const err = (await makeSession({ workers: 4, cpu: 4 })
      .run([1, 2], (x: unknown) => x, 'img', Buffer.from('b'))
      .catch((e: unknown) => e)) as BurstQuotaError
    expect(err).toBeInstanceOf(BurstQuotaError)
    expect(err.requestedWorkers).toBe(2)
    expect(err.actualWorkers).toBe(0)
    expect(err.quotaName).toBe('Fargate On-Demand vCPU resource count (L-3032A538)')
    expect(err.quotaValue).toBe(2)
    expect(fake.calls.filter((c) => c.service !== 'servicequotas')).toEqual([])
  })

  it('falls back to fargate_quota_vcpu from the config when Service Quotas cannot be read', async () => {
    fake.quotas = {}
    finish()
    const cfg = { ...makeConfig(), fargateQuotaVcpu: 4 }
    await makeSession({ cfg, workers: 2, cpu: 4 }).run([1, 2], (x: unknown) => x, 'img', Buffer.from('b'))
    expect(fake.callNames('ecs').filter((n) => n === 'RunTask')).toHaveLength(1)
  })
})

describe('Session.run spot', () => {
  it('launches on FARGATE_SPOT and checks the Spot quota', async () => {
    fake.onRunTask = ({ sessionId }) => {
      fake.put(key(sessionId, 0, 'result'), serialize([1]))
      fake.put(key(sessionId, 0, 'status'), 'done')
    }
    await makeSession({ workers: 1, spot: true }).run([1], (x: unknown) => x, 'img', Buffer.from('b'))
    const run = fake.calls.find((c) => c.name === 'RunTask')!
    expect(run.input.capacityProviderStrategy).toEqual([{ capacityProvider: 'FARGATE_SPOT', weight: 1 }])
    expect(run.input.launchType).toBeUndefined()
    const quota = fake.calls.find((c) => c.name === 'GetServiceQuota')!
    expect(quota.input.QuotaCode).toBe('L-36FBB829')
  })

  it('launches on-demand FARGATE without spot', async () => {
    fake.onRunTask = ({ sessionId }) => {
      fake.put(key(sessionId, 0, 'result'), serialize([1]))
      fake.put(key(sessionId, 0, 'status'), 'done')
    }
    await makeSession({ workers: 1 }).run([1], (x: unknown) => x, 'img', Buffer.from('b'))
    const run = fake.calls.find((c) => c.name === 'RunTask')!
    expect(run.input.launchType).toBe('FARGATE')
    expect(run.input.capacityProviderStrategy).toBeUndefined()
  })
})

describe('Session.run manifest', () => {
  const manifestOf = (sid: string) => JSON.parse(fake.text(`sessions/${sid}/manifest.json`) ?? 'null')

  /** The manifest statuses in the order they were written. */
  const manifestWrites = () =>
    fake.calls
      .filter((c) => c.service === 's3' && c.name === 'PutObject' && String(c.input.Key).endsWith('/manifest.json'))
      .map((c) => JSON.parse(Buffer.from(c.input.Body as Buffer).toString('utf-8')).status)

  it('writes every contract field, initializing before the tasks and running before the launch', async () => {
    let sid = ''
    let atLaunch: Record<string, unknown> = {}
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      sid = sessionId
      atLaunch = manifestOf(sessionId)
      const i = Number(tid.slice(5))
      fake.put(key(sessionId, i, 'result'), serialize([i]))
      fake.put(key(sessionId, i, 'status'), 'done')
    }
    await makeSession({ workers: 5, cpu: 2, memoryGb: 4 }).run([1, 2], (x: unknown) => x, 'img', Buffer.from('bundle'))

    // The first S3 write is the manifest, before any task file.
    const s3Puts = fake.calls.filter((c) => c.service === 's3' && c.name === 'PutObject').map((c) => String(c.input.Key))
    expect(s3Puts[0]).toBe(`sessions/${sid}/manifest.json`)
    expect(manifestWrites()).toEqual(['initializing', 'running', 'complete'])
    expect(atLaunch.status).toBe('running')
    expect(atLaunch.workers_active).toBe(2)

    const m = manifestOf(sid)
    expect(m).toMatchObject({
      session_id: sid,
      language: 'typescript',
      library_version: VERSION,
      env_hash: `sha256:${createHash('sha256').update('bundle').digest('hex')}`,
      status: 'complete',
      tasks_total: 2,
      tasks_complete: 2,
      tasks_failed: 0,
      workers_active: 0,
      workers_requested: 5,
      workers_actual: 2,
      cpu: 2,
      memory_gb: 4,
      backend: 'fargate',
      spot: false,
      region: 'us-east-1',
      chunk_count: 2,
      task_count: 2,
      cost_estimate_per_hour: estimateCostPerHour(2, 4, 2),
    })
    expect(Date.parse(m.created_at)).not.toBeNaN()
    expect(Date.parse(m.updated_at)).toBeGreaterThanOrEqual(Date.parse(m.created_at))
    expect(m.elapsed_seconds).toBeGreaterThanOrEqual(0)
    expect(m.cost_actual).toBeGreaterThanOrEqual(0)
  })

  it('ends partial when some items failed and failed when all did', async () => {
    let sid = ''
    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      sid = sessionId
      const i = Number(tid.slice(5))
      if (i === 0) {
        fake.put(key(sessionId, 0, 'error'), 'boom')
        fake.put(key(sessionId, 0, 'status'), 'failed')
      } else {
        fake.put(key(sessionId, 1, 'result'), serialize([3, 4]))
        fake.put(key(sessionId, 1, 'status'), 'done')
      }
    }
    await makeSession().run([1, 2, 3, 4], (x: unknown) => x, 'img', Buffer.from('b')).catch(() => {})
    expect(manifestOf(sid)).toMatchObject({ status: 'partial', tasks_complete: 1, tasks_failed: 1 })

    fake.onRunTask = ({ sessionId, taskId: tid }) => {
      sid = sessionId
      const i = Number(tid.slice(5))
      fake.put(key(sessionId, i, 'error'), 'boom')
      fake.put(key(sessionId, i, 'status'), 'failed')
    }
    await makeSession().run([1, 2], (x: unknown) => x, 'img', Buffer.from('b')).catch(() => {})
    expect(manifestOf(sid)).toMatchObject({ status: 'failed', tasks_complete: 0, tasks_failed: 2 })
  })

  it('stays running when the run times out, since the workers keep going', async () => {
    let sid = ''
    fake.onRunTask = ({ sessionId }) => {
      sid = sessionId
    }
    await makeSession({ workers: 1, timeout: 0.05 }).run([1], (x: unknown) => x, 'img', Buffer.from('b')).catch(() => {})
    expect(manifestOf(sid).status).toBe('running')
  })
})

describe('DetachedSession.status', () => {
  const sid = 'ts-20260315-aabbccdd'

  it('counts the status files while the session runs', async () => {
    const created = new Date(Date.now() - 30_000).toISOString()
    fake.put(
      `sessions/${sid}/manifest.json`,
      JSON.stringify({ session_id: sid, status: 'running', tasks_total: 3, chunk_count: 3, tasks_complete: 0, tasks_failed: 0, workers_active: 3, cost_actual: 0, cost_estimate_per_hour: 1.5, created_at: created }),
    )
    fake.put(key(sid, 0, 'status'), 'done')
    fake.put(key(sid, 1, 'status'), 'failed')
    fake.put(key(sid, 2, 'status'), 'running')

    const st = await new DetachedSession({ sessionId: sid, cfg: makeConfig() }).status()
    expect(st).toMatchObject({ sessionId: sid, status: 'running', tasksTotal: 3, tasksComplete: 1, tasksFailed: 1, costEstimatePerHour: 1.5 })
    expect(st.elapsedSeconds).toBeGreaterThanOrEqual(30)
  })

  it('reports a finished session from its manifest', async () => {
    fake.put(
      `sessions/${sid}/manifest.json`,
      JSON.stringify({ session_id: sid, status: 'partial', tasks_total: 2, chunk_count: 2, tasks_complete: 1, tasks_failed: 1, workers_active: 0, elapsed_seconds: 12.5, cost_actual: 0.02, cost_estimate_per_hour: 1.5 }),
    )
    const st = await new DetachedSession({ sessionId: sid, cfg: makeConfig() }).status()
    expect(st).toEqual({
      sessionId: sid,
      status: 'partial',
      tasksTotal: 2,
      tasksComplete: 1,
      tasksFailed: 1,
      workersActive: 0,
      elapsedSeconds: 12.5,
      costActual: 0.02,
      costEstimatePerHour: 1.5,
    })
    expect(fake.calls.filter((c) => String(c.input.Key).endsWith('.status'))).toEqual([])
  })

  it('collect writes the final status', async () => {
    fake.put(
      `sessions/${sid}/manifest.json`,
      JSON.stringify({ session_id: sid, status: 'running', tasks_total: 1, chunk_count: 1, cpu: 1, memory_gb: 2, elapsed_seconds: 0, cost_actual: 0 }),
    )
    fake.put(key(sid, 0, 'task'), encodeTaskFile(Buffer.from('b'), [1]))
    fake.put(key(sid, 0, 'result'), serialize([10]))
    fake.put(key(sid, 0, 'status'), 'done')

    expect(await new DetachedSession({ sessionId: sid, cfg: makeConfig() }).collect(5)).toEqual([10])
    expect(JSON.parse(fake.text(`sessions/${sid}/manifest.json`) ?? '')).toMatchObject({
      status: 'complete',
      tasks_complete: 1,
      tasks_failed: 0,
      workers_active: 0,
    })
  })
})
