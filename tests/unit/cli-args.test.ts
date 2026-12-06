import { describe, it, expect } from 'vitest'
import { parseCli } from '../../src/cli-args.js'

describe('parseCli', () => {
  it('passes flags after the command through unchanged', () => {
    expect(parseCli(['setup', '--region', 'us-west-2'])).toEqual({
      kind: 'command',
      command: 'setup',
      args: ['--region', 'us-west-2'],
    })
    expect(parseCli(['status', '--json'])).toEqual({ kind: 'command', command: 'status', args: ['--json'] })
    expect(parseCli(['session', 'cleanup', '--all', '--older-than', '7d'])).toEqual({
      kind: 'command',
      command: 'session',
      args: ['cleanup', '--all', '--older-than', '7d'],
    })
    expect(parseCli(['setup', '--profile=dev', '-v'])).toEqual({
      kind: 'command',
      command: 'setup',
      args: ['--profile=dev', '-v'],
    })
  })

  it('leaves --help after a command to the command', () => {
    expect(parseCli(['setup', '--help'])).toEqual({ kind: 'command', command: 'setup', args: ['--help'] })
  })

  it('handles stet\'s own help and version', () => {
    expect(parseCli([])).toEqual({ kind: 'help' })
    expect(parseCli(['--help'])).toEqual({ kind: 'help' })
    expect(parseCli(['-h'])).toEqual({ kind: 'help' })
    expect(parseCli(['--version'])).toEqual({ kind: 'version' })
    expect(parseCli(['-v'])).toEqual({ kind: 'version' })
    expect(parseCli(['version'])).toEqual({ kind: 'version' })
  })
})
