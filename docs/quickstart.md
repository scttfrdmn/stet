# Quickstart

This walk-through assumes stet is installed and linked into your project, the
burst-core AWS setup is done, and the base worker image exists in ECR. See
[Installation](installation.md).

## Write a self-contained function

stet turns the function into a worker bundle by taking its source text
(`fn.toString()`) and running esbuild on a file that contains only that text.
Nothing else from your module comes along.

!!! warning
    The function must not reference variables, helper functions or imports
    defined outside its own body. Those names are undefined in the worker and
    the task fails with a `ReferenceError`. Requiring an npm package inside the
    body fails at bundle time, because esbuild resolves it from a temporary
    directory that has no `node_modules`.

```typescript
// Works: everything the function needs is inside it.
const square = (x: number) => x * x

// Fails on the worker: `factor` is not part of the bundle.
const factor = 3
const scale = (x: number) => x * factor
```

The function receives one item and may return a value or a promise. Items and
results travel through `node:v8` `serialize()`, so they must be
structured-clonable values (numbers, strings, plain objects, arrays, `Map`,
`Set`, `Date`, typed arrays and so on).

## Map it over items

```typescript
import { map } from 'stet'

const results = await map([1, 2, 3, 4, 5], x => x * x, {
  workers: 5,
  cpu: 1,
  memory: '2GB',
})
// [1, 4, 9, 16, 25]
```

`map` uses `min(workers, items.length)` workers. It splits the items into at
most that many contiguous chunks, launches one Fargate task per chunk, polls S3 every
2 seconds until every chunk reports `done` or `failed`, and returns the
results in input order. Options you leave out come from
`~/.burst/config.json`; see [`BurstOptions`](api.md#burstoptions).

## Progress and cost output

stet writes progress and cost lines to stderr. For the call above they look
like this (stet prefixes each line with a status symbol, omitted here):

```text
Starting 5 Fargate workers...
Estimated cost: $0.2469/hr
Processing 5 items across 5 workers
5 chunks (avg 1.0 items each)
5 tasks submitted
3/5 complete (<elapsed>s)
5/5 complete (<elapsed>s)
Completed in <elapsed>s
Actual cost: $<cost>
```

The hourly estimate is `workers * (cpu * 0.04048 + memoryGb * 0.004445)`
dollars. The actual cost applies that rate to the time between launching the
tasks and collecting the results. Both are estimates computed locally; stet
does not query AWS billing.

## Handle partial failures

If any chunk fails, `map` throws `BurstPartialError`. Its `results` array holds
the values from chunks that succeeded and `null` for chunks that failed.

```typescript
import { map, BurstPartialError } from 'stet'

const items = [1, 2, 3, 4]

try {
  const results = await map(items, x => {
    if (x === 3) throw new Error('bad item')
    return x * 10
  }, { workers: items.length })
  console.log(results)
} catch (err) {
  if (err instanceof BurstPartialError) {
    console.log(`${err.failedCount} failed, ${err.successCount} succeeded`)
    console.log(err.results) // [10, 20, null, 40]
  } else {
    throw err
  }
}
```

`mapTolerant` takes the same arguments and returns that array instead of
throwing:

```typescript
import { mapTolerant } from 'stet'

const items = [1, 2, 3, 4]

const results = await mapTolerant(items, x => {
  if (x === 3) throw new Error('bad item')
  return x * 10
}, { workers: items.length })
// [10, 20, null, 40]
```

Failure is tracked per chunk, not per item. If one item in a chunk throws, the
whole chunk fails, and a failed chunk contributes a single `null` however many
items it held, so positions after it shift. With `workers` at least
`items.length` each chunk holds one item and positions line up with the input.
The error message the worker wrote is not read back; `err.errors[i]` is a
generic `Error('Task i failed')`. `mapTolerant` still throws the other error
types (timeout, quota, cost limit, setup). After a partial failure stet leaves
the session's objects in S3.

## Limit cost and time

```typescript
import { map, BurstCostLimitError, BurstTimeoutError } from 'stet'

const items = Array.from({ length: 100 }, (_, i) => i)
const controller = new AbortController()

try {
  await map(items, x => x * x, {
    workers: 20,
    maxCost: 1.0,     // refuse to start if one hour at this size costs more than $1
    costAlert: 0.5,   // warn on stderr at each poll once the running estimate reaches $0.50
    timeout: 600,     // seconds
    signal: controller.signal,
  })
} catch (err) {
  if (err instanceof BurstCostLimitError) {
    console.log(`estimated $${err.estimatedCost} > limit $${err.limit}`)
  } else if (err instanceof BurstTimeoutError) {
    console.log(`session ${err.sessionId} timed out after ${err.timeoutSeconds}s`)
  } else {
    throw err
  }
}
```

The `maxCost` check compares the limit with the cost of one hour at the
requested size, and runs before stet uploads tasks or launches workers. Timeouts and aborts stop the wait, not the
workers: stet does not stop the ECS tasks and does not delete the session's
task objects in those cases. Clean up with `stet session cleanup <id>` or
[`DetachedSession.cleanup()`](api.md#cleanup-promisevoid). An abort rejects with
a plain `Error('Aborted')`, not a `BurstError`.

## Reuse a pool

`Pool` keeps the loaded config, the bundle and the resolved image URI between
calls. It re-bundles only when you pass a different function object, so pass
the same reference to get the cache:

```typescript
import { Pool } from 'stet'

const processItem = (x: number) => x + 1

const pool = new Pool({ workers: 10 })
const resultsA = await pool.map([1, 2, 3], processItem)
const resultsB = await pool.map([4, 5, 6], processItem)  // reuses cached bundle
await pool.shutdown()
```

Each `pool.map` call is still a separate session with its own workers.

## Attach to a session

```typescript
import { attach } from 'stet'

const ds = await attach('ts-20260315-aabbccdd')
const status = await ds.status()
const results = await ds.collect(300)
await ds.cleanup()
```

`attach` reads the session's objects from S3 by ID. Know its limits before
building on it:

- stet has no call that starts a session and returns without waiting; `map`
  always blocks until the results are in.
- stet writes `manifest.json` once, at launch, with status `running`, and
  does not update it. `status()` returns those launch-time values.
- A successful `map` deletes the session's task, status and result objects
  when it finishes. `collect()` on such a session finds no status objects and
  polls until its timeout, or forever if you pass none.
