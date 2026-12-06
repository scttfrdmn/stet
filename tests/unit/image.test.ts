import { describe, it, expect } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkerImage, parseArch, workerImageTag } from '../../src/image.js'
import { BurstSetupError } from '../../src/errors.js'

async function fixtureRoot(worker = 'worker-js', dockerfile = 'FROM node:20-slim\n'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'stet-root-'))
  await mkdir(join(root, 'dist'))
  await mkdir(join(root, 'docker'))
  await writeFile(join(root, 'dist', 'worker.cjs'), worker)
  await writeFile(join(root, 'docker', 'Dockerfile.worker'), dockerfile)
  return root
}

describe('parseArch', () => {
  it('defaults to amd64 and accepts arm64', () => {
    expect(parseArch(undefined)).toBe('amd64')
    expect(parseArch('arm64')).toBe('arm64')
  })
  it('rejects anything else', () => {
    expect(() => parseArch('x86_64')).toThrow(BurstSetupError)
  })
})

describe('workerImageTag', () => {
  const files = { dockerfile: Buffer.from('FROM node:20-slim\n'), worker: Buffer.from('w') }
  it('is base-<12 hex>-<arch> and deterministic', () => {
    expect(workerImageTag(files, 'amd64')).toMatch(/^base-[0-9a-f]{12}-amd64$/)
    expect(workerImageTag(files, 'amd64')).toBe(workerImageTag({ ...files }, 'amd64'))
  })
  it('differs by arch, worker and Dockerfile', () => {
    const t = workerImageTag(files, 'amd64')
    expect(workerImageTag(files, 'arm64')).toBe(t.replace(/amd64$/, 'arm64'))
    expect(workerImageTag({ ...files, worker: Buffer.from('w2') }, 'amd64')).not.toBe(t)
    expect(workerImageTag({ ...files, dockerfile: Buffer.from('FROM node:22-slim\n') }, 'amd64')).not.toBe(t)
  })
})

describe('buildWorkerImage', () => {
  it('stages the Dockerfile and worker and runs burst-core image build', async () => {
    const root = await fixtureRoot('console.log("worker")', 'FROM node:20-slim\nCOPY worker.cjs /app/\n')
    let args: string[] = []
    let staged: Record<string, string> = {}
    const tag = await buildWorkerImage({
      arch: 'arm64',
      root,
      burstCoreArgs: ['--profile', 'dev'],
      run: async (a) => {
        args = a
        const dir = a[a.indexOf('--build-dir') + 1]
        for (const f of await readdir(dir)) staged[f] = await readFile(join(dir, f), 'utf-8')
      },
    })
    expect(tag).toMatch(/^base-[0-9a-f]{12}-arm64$/)
    const dir = args[args.indexOf('--build-dir') + 1]
    expect(args).toEqual([
      'image', 'build', '--lang', 'typescript', '--env-hash', tag,
      '--build-dir', dir, '--arch', 'arm64', '--profile', 'dev',
    ])
    expect(staged).toEqual({
      Dockerfile: 'FROM node:20-slim\nCOPY worker.cjs /app/\n',
      'worker.cjs': 'console.log("worker")',
    })
    await expect(readdir(dir)).rejects.toThrow() // staging dir removed
  })

  it('fails with BurstSetupError when the worker was not built', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stet-root-'))
    await expect(buildWorkerImage({ arch: 'amd64', root, run: async () => {} })).rejects.toThrow(BurstSetupError)
  })
})
