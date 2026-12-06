import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  FARGATE_VCPU_PER_HOUR,
  FARGATE_GB_PER_HOUR,
  estimateCostPerHour,
  estimateCost,
  printStart,
  printCostEstimate,
  printActualCost,
  printProcessing,
  printChunks,
  printSubmitting,
  printSubmitted,
  printProgress,
  printCompleted,
  printQuotaWarning,
  printCostAlert,
  formatElapsed,
} from '../../src/cost.js'

describe('constants', () => {
  it('FARGATE_VCPU_PER_HOUR', () => {
    expect(FARGATE_VCPU_PER_HOUR).toBe(0.04048)
  })
  it('FARGATE_GB_PER_HOUR', () => {
    expect(FARGATE_GB_PER_HOUR).toBe(0.004445)
  })
})

describe('estimateCostPerHour', () => {
  it('single worker, 1 vCPU, 2 GB', () => {
    const rate = estimateCostPerHour(1, 2, 1)
    expect(rate).toBeCloseTo(FARGATE_VCPU_PER_HOUR + 2 * FARGATE_GB_PER_HOUR, 8)
  })

  it('scales linearly with workers', () => {
    const single = estimateCostPerHour(1, 1, 1)
    const ten = estimateCostPerHour(1, 1, 10)
    expect(ten).toBeCloseTo(single * 10, 8)
  })

  it('zero workers is zero cost', () => {
    expect(estimateCostPerHour(1, 2, 0)).toBe(0)
  })
})

describe('estimateCost', () => {
  it('zero hours is zero cost', () => {
    expect(estimateCost(1, 2, 10, 0)).toBe(0)
  })

  it('one hour matches estimateCostPerHour', () => {
    expect(estimateCost(2, 4, 5, 1)).toBeCloseTo(estimateCostPerHour(2, 4, 5), 8)
  })

  it('half hour is half cost', () => {
    const full = estimateCost(1, 2, 3, 1)
    const half = estimateCost(1, 2, 3, 0.5)
    expect(half).toBeCloseTo(full / 2, 8)
  })
})

describe('print functions write to stderr', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('printStart writes to stderr', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    printStart(5)
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('5'))
  })

})

describe('contract output lines', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function lines(f: () => void): string[] {
    const out: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((t: string) => {
      out.push(String(t))
      return true
    }) as never)
    f()
    vi.restoreAllMocks()
    return out
  }

  it('match ARCHITECTURE.md byte for byte', () => {
    expect(lines(() => printStart(5))).toEqual(['🚀 Starting burst cluster with 5 workers\n'])
    expect(lines(() => printCostEstimate(2.8))).toEqual(['💰 Estimated cost: ~$2.80/hour\n'])
    expect(lines(() => printProcessing(1000, 50))).toEqual(['📊 Processing 1000 items with 50 workers\n'])
    expect(lines(() => printChunks(3, 10 / 3))).toEqual(['📦 Created 3 chunks (avg 3 items per chunk)\n'])
    expect(lines(() => printSubmitting())).toEqual(['🚀 Submitting tasks...\n'])
    expect(lines(() => printSubmitted(50))).toEqual(['✓ Submitted 50 tasks\n'])
    expect(lines(() => printProgress(3, 50, 12.34))).toEqual(['⏳ Progress: 3/50 tasks (12.3s elapsed)\n'])
    expect(lines(() => printCompleted(125))).toEqual(['✓ Completed in 2m 5.0s\n'])
    expect(lines(() => printActualCost(0.1))).toEqual(['💰 Actual cost: $0.10\n'])
    expect(lines(() => printQuotaWarning(20, 80, 16, 64))).toEqual([
      '⚠ Requested 20 workers (80 vCPUs) but quota allows 16 workers (64 vCPUs)\n',
      '⚠ Using 16 workers instead. Request quota increase: https://console.aws.amazon.com/servicequotas/\n',
    ])
    expect(lines(() => printCostAlert(5))).toEqual(['⚠ Estimated cost exceeds alert threshold of $5.00\n'])
  })

  it('formats elapsed time like burst-core', () => {
    expect(formatElapsed(0)).toBe('0.0s')
    expect(formatElapsed(59.94)).toBe('59.9s')
    expect(formatElapsed(60)).toBe('1m 0.0s')
    expect(formatElapsed(3725.5)).toBe('62m 5.5s')
  })
})
