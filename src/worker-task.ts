/**
 * What an ECS worker does with one task, independent of how it reaches S3.
 * `src/worker.ts` wires it to the AWS SDK; tests drive it with an in-memory
 * store.
 */

import { randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ItemError,
	decodeTaskFile,
	encodeResultPayload,
} from "./serialize.js";

/** The S3 operations a worker needs, on keys in the session bucket. */
export interface WorkerStore {
	get(key: string): Promise<Buffer>;
	put(key: string, body: Buffer | string): Promise<void>;
}

export interface WorkerTask {
	sessionId: string;
	taskId: string;
	store: WorkerStore;
	/** Diagnostics (the container log); defaults to stderr. */
	log?: (msg: string) => void;
}

type ItemFn = (item: unknown) => unknown;

export function toItemError(err: unknown): ItemError {
	if (err instanceof Error) {
		return {
			name: err.name,
			message: err.message,
			...(err.stack ? { stack: err.stack } : {}),
		};
	}
	return { name: "Error", message: String(err) };
}

/**
 * Calls fn on every item, concurrently, and records each item's result or
 * error at its position. One failing item does not affect the others.
 */
export async function runItems(
	fn: ItemFn,
	items: unknown[],
): Promise<{ results: unknown[]; errors: (ItemError | null)[] }> {
	const results: unknown[] = items.map(() => null);
	const errors: (ItemError | null)[] = items.map(() => null);
	await Promise.all(
		items.map(async (item, i) => {
			try {
				results[i] = await fn(item);
			} catch (err) {
				errors[i] = toItemError(err);
			}
		}),
	);
	return { results, errors };
}

/** Loads the bundle (an ES module) and returns its `__fn` export. */
async function loadBundle(bundle: Buffer, path: string): Promise<ItemFn> {
	await writeFile(path, bundle);
	const mod = (await import(pathToFileURL(path).href)) as { __fn?: unknown };
	if (typeof mod.__fn !== "function") {
		throw new Error(
			`worker bundle does not export a function (got ${typeof mod.__fn})`,
		);
	}
	return mod.__fn as ItemFn;
}

/**
 * Runs one task: marks it running, runs every item, and writes `.result`
 * (per-item results and errors) and the final status. If any item failed it
 * also writes `.error` with a summary and sets the status to `failed`; the
 * client still reads the per-item outcome from `.result`.
 *
 * If the task fails as a whole (unreadable task file, bundle that does not
 * load, result that cannot be serialized), it writes `.error` and status
 * `failed` without a `.result`.
 *
 * Returns the process exit code: 0 if the items ran, 1 otherwise.
 */
export async function runWorkerTask(task: WorkerTask): Promise<number> {
	const { store, sessionId, taskId } = task;
	const log = task.log ?? ((msg: string) => process.stderr.write(`${msg}\n`));
	const key = (suffix: string) =>
		`sessions/${sessionId}/tasks/${taskId}.${suffix}`;

	await store.put(key("status"), "running");

	const bundlePath = join(
		tmpdir(),
		`stet-worker-${sessionId}-${taskId}-${randomBytes(4).toString("hex")}.mjs`,
	);
	try {
		const { bundle, items } = decodeTaskFile(await store.get(key("task")));
		const fn = await loadBundle(bundle, bundlePath);
		const { results, errors } = await runItems(fn, items);

		await store.put(key("result"), encodeResultPayload({ results, errors }));

		const failed = errors.filter((e): e is ItemError => e !== null);
		if (failed.length > 0) {
			await store.put(
				key("error"),
				`${failed.length} of ${items.length} items failed: ${failed[0].message}`,
			);
			await store.put(key("status"), "failed");
		} else {
			await store.put(key("status"), "done");
		}
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log(
			`stet worker: ${taskId} failed: ${err instanceof Error && err.stack ? err.stack : msg}`,
		);
		await markFailed(store, key, msg, log);
		return 1;
	} finally {
		await unlink(bundlePath).catch(() => undefined);
	}
}

/** Writes `.error` and status `failed`, best effort. */
async function markFailed(
	store: WorkerStore,
	key: (suffix: string) => string,
	msg: string,
	log: (msg: string) => void,
): Promise<void> {
	try {
		await store.put(key("error"), msg);
	} catch (err) {
		log(`stet worker: writing .error: ${String(err)}`);
	}
	try {
		await store.put(key("status"), "failed");
	} catch (err) {
		log(`stet worker: writing failed status: ${String(err)}`);
	}
}
