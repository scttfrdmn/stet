// Worker functions for the bundling tests: they use a module-level constant,
// a helper from another file, an npm package and a CommonJS dependency.
import { toHex } from '@smithy/util-hex-encoding'
import { double } from './helper.js'
import cjs from './cjs-helper.cjs'

const OFFSET = 1

export function score(x: number): string {
  return `${double(x) + OFFSET}:${toHex(new Uint8Array([x]))}`
}

export function base(p: string): string {
  return cjs.base(p)
}

export function fails(x: number): number {
  if (x === 2) throw new RangeError(`bad ${x}`)
  return x
}

export const notAFunction = 42

export default async function hundred(x: number): Promise<number> {
  return x * 100
}
