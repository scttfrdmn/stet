// Top-level await: needs an ESM bundle.
const base = await Promise.resolve(1000)

export function addBase(x: number): number {
  return x + base
}
