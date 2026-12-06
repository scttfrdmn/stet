import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import { ECRClient } from '@aws-sdk/client-ecr'
import { ECSClient } from '@aws-sdk/client-ecs'
import { map, Pool, BurstError, BurstSetupError } from '../../src/index.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stet-validate-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function spyAws() {
  return [ECRClient, S3Client, ECSClient].map((c) =>
    vi.spyOn(c.prototype, 'send').mockRejectedValue(new Error('no AWS in this test') as never),
  )
}

describe('before any AWS call', () => {
  it('map without a config file throws BurstSetupError', async () => {
    vi.stubEnv('BURST_CONFIG_PATH', join(dir, 'missing.json'))
    const sends = spyAws()
    const err = (await map([1], (x: number) => x).catch((e: unknown) => e)) as BurstSetupError
    expect(err).toBeInstanceOf(BurstSetupError)
    expect(err.step).toBe('config')
    expect(err.remediation).toContain('setup')
    for (const s of sends) expect(s).not.toHaveBeenCalled()
  })

  it('Pool.map without a config file throws BurstSetupError', async () => {
    vi.stubEnv('BURST_CONFIG_PATH', join(dir, 'missing.json'))
    const sends = spyAws()
    await expect(new Pool().map([1], (x: number) => x)).rejects.toBeInstanceOf(BurstSetupError)
    for (const s of sends) expect(s).not.toHaveBeenCalled()
  })

  it('rejects non-positive workers, cpu and memory', async () => {
    const path = join(dir, 'config.json')
    await writeFile(
      path,
      JSON.stringify({
        region: 'us-east-1',
        s3_bucket: 'b',
        ecr_base_uri: '123.dkr.ecr.us-east-1.amazonaws.com',
        execution_role_arn: 'arn:aws:iam::123:role/e',
        task_role_arn: 'arn:aws:iam::123:role/t',
      }),
    )
    vi.stubEnv('BURST_CONFIG_PATH', path)
    const sends = spyAws()
    await expect(map([1], (x: number) => x, { workers: 0 })).rejects.toThrow(/workers must be a positive integer/)
    await expect(map([1], (x: number) => x, { cpu: -1 })).rejects.toThrow(/cpu must be greater than 0/)
    await expect(map([1], (x: number) => x, { memory: '0GB' })).rejects.toThrow(/memory must be greater than 0/)
    await expect(map([1], (x: number) => x, { workers: 0 })).rejects.toBeInstanceOf(BurstError)
    for (const s of sends) expect(s).not.toHaveBeenCalled()
  })
})
