import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { writeFile, mkdir, stat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { loadConfig, saveConfig, setConfigValue, validateConfig, type Config } from '../../src/config.js'
import { BurstSetupError } from '../../src/errors.js'

function tempDir(): string {
  return join(tmpdir(), `stet-test-${randomBytes(4).toString('hex')}`)
}

describe('loadConfig', () => {
  let dir: string
  let origPath: string | undefined

  beforeEach(async () => {
    dir = tempDir()
    await mkdir(dir, { recursive: true })
    origPath = process.env['BURST_CONFIG_PATH']
  })

  afterEach(() => {
    if (origPath === undefined) {
      delete process.env['BURST_CONFIG_PATH']
    } else {
      process.env['BURST_CONFIG_PATH'] = origPath
    }
  })

  it('returns defaults when file missing', async () => {
    process.env['BURST_CONFIG_PATH'] = join(dir, 'nonexistent.json')
    const cfg = await loadConfig()
    expect(cfg.region).toBe('us-east-1')
    expect(cfg.ecsCluster).toBe('burst-cluster')
  })

  it('reads snake_case disk format and converts to camelCase', async () => {
    const path = join(dir, 'config.json')
    process.env['BURST_CONFIG_PATH'] = path
    const disk = {
      region: 'eu-west-1',
      s3_bucket: 'my-bucket',
      ecs_cluster: 'my-cluster',
      ecr_base_uri: '123.dkr.ecr.eu-west-1.amazonaws.com',
      execution_role_arn: 'arn:aws:iam::123:role/exec',
      task_role_arn: 'arn:aws:iam::123:role/task',
    }
    await writeFile(path, JSON.stringify(disk))
    const cfg = await loadConfig()
    expect(cfg.region).toBe('eu-west-1')
    expect(cfg.s3Bucket).toBe('my-bucket')
    expect(cfg.ecsCluster).toBe('my-cluster')
    expect(cfg.ecrBaseUri).toBe('123.dkr.ecr.eu-west-1.amazonaws.com')
    expect(cfg.executionRoleArn).toBe('arn:aws:iam::123:role/exec')
    expect(cfg.taskRoleArn).toBe('arn:aws:iam::123:role/task')
  })

  it('respects BURST_CONFIG_PATH env var', async () => {
    const path = join(dir, 'custom.json')
    process.env['BURST_CONFIG_PATH'] = path
    await writeFile(path, JSON.stringify({ region: 'ap-southeast-1' }))
    const cfg = await loadConfig()
    expect(cfg.region).toBe('ap-southeast-1')
  })
})

describe('saveConfig', () => {
  let dir: string
  let origPath: string | undefined

  beforeEach(async () => {
    dir = tempDir()
    await mkdir(dir, { recursive: true })
    origPath = process.env['BURST_CONFIG_PATH']
  })

  afterEach(() => {
    if (origPath === undefined) {
      delete process.env['BURST_CONFIG_PATH']
    } else {
      process.env['BURST_CONFIG_PATH'] = origPath
    }
  })

  it('save / load roundtrip', async () => {
    const path = join(dir, 'config.json')
    process.env['BURST_CONFIG_PATH'] = path
    const cfg: Config = {
      region: 'us-west-2',
      s3Bucket: 'burst-us-west-2',
      ecsCluster: 'burst-cluster',
      ecrBaseUri: '123.dkr.ecr.us-west-2.amazonaws.com',
      executionRoleArn: 'arn:aws:iam::123:role/exec',
      taskRoleArn: 'arn:aws:iam::123:role/task',
      defaultCpu: 2,
      defaultMemoryGb: 4,
      defaultWorkers: 5,
      maxCostPerJob: 5.0,
      costAlertThreshold: 2.5,
      backend: 'fargate',
      spot: false,
      fargateQuotaVcpu: 256,
    }
    await saveConfig(cfg)
    const loaded = await loadConfig()
    expect(loaded.region).toBe('us-west-2')
    expect(loaded.s3Bucket).toBe('burst-us-west-2')
    expect(loaded.defaultCpu).toBe(2)
  })

  it('writes file with mode 0o600', async () => {
    const path = join(dir, 'config.json')
    process.env['BURST_CONFIG_PATH'] = path
    const cfg = await loadConfig()
    await saveConfig(cfg)
    const s = await stat(path)
    const mode = s.mode & 0o777
    expect(mode).toBe(0o600)
  })
})

describe('validateConfig', () => {
  it('throws BurstSetupError for missing region', () => {
    const cfg = { region: '' } as Config
    expect(() => validateConfig(cfg)).toThrow(BurstSetupError)
  })

  it('throws for missing s3Bucket', () => {
    const cfg = {
      region: 'us-east-1',
      s3Bucket: '',
      ecrBaseUri: 'x',
      executionRoleArn: 'y',
      taskRoleArn: 'z',
    } as unknown as Config
    expect(() => validateConfig(cfg)).toThrow(BurstSetupError)
  })

  it('passes for valid config', () => {
    const cfg = {
      region: 'us-east-1',
      s3Bucket: 'my-bucket',
      ecrBaseUri: '123.dkr.ecr.us-east-1.amazonaws.com',
      executionRoleArn: 'arn:aws:iam::123:role/exec',
      taskRoleArn: 'arn:aws:iam::123:role/task',
    } as unknown as Config
    expect(() => validateConfig(cfg)).not.toThrow()
  })
})

describe('stet config set', () => {
  let dir: string
  let path: string
  let origPath: string | undefined

  beforeEach(async () => {
    dir = tempDir()
    await mkdir(dir, { recursive: true })
    path = join(dir, 'config.json')
    origPath = process.env['BURST_CONFIG_PATH']
    process.env['BURST_CONFIG_PATH'] = path
  })

  afterEach(() => {
    if (origPath === undefined) delete process.env['BURST_CONFIG_PATH']
    else process.env['BURST_CONFIG_PATH'] = origPath
  })

  const readJson = async () => JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>

  it('changes one key, typed, and leaves the rest of the shared file alone', async () => {
    await writeFile(path, JSON.stringify({ region: 'us-east-1', s3_bucket: 'b', custom_key: 1 }))
    await setConfigValue('default_workers', '20')
    expect(await readJson()).toEqual({ region: 'us-east-1', s3_bucket: 'b', custom_key: 1, default_workers: 20 })
    expect((await loadConfig()).defaultWorkers).toBe(20)
  })

  it('parses each key by its type', async () => {
    await setConfigValue('default_cpu', '4')
    await setConfigValue('max_cost_per_job', '12.5')
    await setConfigValue('cost_alert_threshold', 'null')
    await setConfigValue('spot', 'true')
    await setConfigValue('backend', 'fargate')
    await setConfigValue('region', 'eu-west-1')
    expect(await readJson()).toEqual({
      default_cpu: 4,
      max_cost_per_job: 12.5,
      cost_alert_threshold: null,
      spot: true,
      backend: 'fargate',
      region: 'eu-west-1',
    })
  })

  it('accepts camelCase names for the same keys', async () => {
    await setConfigValue('defaultMemoryGb', '8')
    expect(await readJson()).toEqual({ default_memory_gb: 8 })
  })

  it('rejects unknown keys and badly typed values without writing', async () => {
    await writeFile(path, '{"region":"us-east-1"}')
    await expect(setConfigValue('nope', '1')).rejects.toThrow(/Unknown config key/)
    await expect(setConfigValue('default_workers', 'many')).rejects.toThrow(/positive integer/)
    await expect(setConfigValue('default_workers', '0')).rejects.toThrow(/positive integer/)
    await expect(setConfigValue('spot', 'yes')).rejects.toThrow(/true or false/)
    await expect(setConfigValue('backend', 'lambda')).rejects.toThrow(/fargate or ec2/)
    await expect(setConfigValue('max_cost_per_job', '-1')).rejects.toThrow(/number >= 0/)
    expect(await readJson()).toEqual({ region: 'us-east-1' })
  })

  it('creates the file with mode 0o600', async () => {
    await setConfigValue('region', 'us-east-2')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})

describe('saveConfig with a shared file', () => {
  it('keeps keys stet does not know', async () => {
    const dir = tempDir()
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'config.json')
    const origPath = process.env['BURST_CONFIG_PATH']
    process.env['BURST_CONFIG_PATH'] = path
    try {
      await writeFile(path, JSON.stringify({ region: 'us-east-1', custom_key: 'kept' }))
      await saveConfig(await loadConfig())
      expect(JSON.parse(await readFile(path, 'utf-8')).custom_key).toBe('kept')
    } finally {
      if (origPath === undefined) delete process.env['BURST_CONFIG_PATH']
      else process.env['BURST_CONFIG_PATH'] = origPath
    }
  })
})
