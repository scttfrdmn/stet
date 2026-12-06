import type { BundleResult, FnRef, MapFn } from "./bundle.js";
import type { Config } from "./config.js";
import { estimateCost, estimateCostPerHour } from "./cost.js";
import { BurstCostLimitError, BurstError } from "./errors.js";
import { Session } from "./session.js";

export interface BurstOptions {
	workers?: number;
	cpu?: number;
	memory?: string;
	backend?: "fargate" | "ec2";
	spot?: boolean;
	maxCost?: number;
	costAlert?: number;
	timeout?: number;
	region?: string;
	signal?: AbortSignal;
	/** CPU architecture for ECS task ("amd64" or "arm64"). Defaults to "amd64". */
	arch?: string;
}

/**
 * Throws if called on a stet worker. A referenced module is imported there to
 * get the function; if importing it calls map(), the worker would start new
 * sessions of its own.
 */
export function assertNotInWorker(): void {
	const taskId = process.env.BURST_TASK_ID;
	if (taskId && process.env.BURST_SESSION_ID) {
		throw new BurstError(
			`stet map() was called inside a stet worker (${process.env.BURST_SESSION_ID} ${taskId}). Put the function you pass to map() in a module that does not call map() when it is imported.`,
		);
	}
}

export function parseMemoryGb(memory: string): number {
	const upper = memory.toUpperCase().trim();
	if (upper.endsWith("GB")) {
		return Number.parseFloat(upper.slice(0, -2));
	}
	if (upper.endsWith("MB")) {
		const mb = Number.parseFloat(upper.slice(0, -2));
		return Math.max(1, Math.ceil(mb / 1024));
	}
	// Plain number assumed to be GB
	return Number.parseFloat(memory);
}

export class Executor {
	private readonly _options: BurstOptions;
	private _shutdown = false;

	constructor(options?: BurstOptions) {
		this._options = options ?? {};
	}

	async map<T, U>(
		fn: MapFn<T, U>,
		items: T[],
		overrides?: BurstOptions,
	): Promise<U[]> {
		if (this._shutdown) {
			throw new Error("Executor has been shut down");
		}
		assertNotInWorker();
		if (items.length === 0) return [];

		const opts = { ...this._options, ...overrides };

		const { loadConfig } = await import("./config.js");
		let cfg: Config = await loadConfig();
		if (opts.region) {
			cfg = { ...cfg, region: opts.region };
		}

		const { bundleFunction } = await import("./bundle.js");
		const { resolveWorkerImage } = await import("./env.js");

		const workers = opts.workers ?? cfg.defaultWorkers;
		const cpu = opts.cpu ?? cfg.defaultCpu;
		const memoryGb = opts.memory
			? parseMemoryGb(opts.memory)
			: cfg.defaultMemoryGb;

		// Cost limit check BEFORE any AWS calls
		if (opts.maxCost !== undefined) {
			const rate = estimateCostPerHour(cpu, memoryGb, workers);
			const est = estimateCost(cpu, memoryGb, workers, 1.0);
			if (est > opts.maxCost) {
				throw new BurstCostLimitError(opts.maxCost, est, []);
			}
		}

		const bundleResult: BundleResult = await bundleFunction(
			fn as ((...args: unknown[]) => unknown) | FnRef,
		);
		const imageUri = await resolveWorkerImage(bundleResult, cfg, opts.arch);

		const session = new Session({
			cfg,
			workers,
			cpu,
			memoryGb,
			backend: opts.backend ?? cfg.backend,
			spot: opts.spot ?? cfg.spot,
			maxCost: opts.maxCost,
			costAlert: opts.costAlert,
			timeout: opts.timeout,
			arch: opts.arch,
		});

		const results = await session.run(
			items as unknown[],
			fn as (...args: unknown[]) => unknown,
			imageUri,
			bundleResult.bundle,
			opts.signal,
		);
		return results as U[];
	}

	async mapTolerant<T, U>(
		fn: MapFn<T, U>,
		items: T[],
		overrides?: BurstOptions,
	): Promise<(U | null)[]> {
		if (this._shutdown) {
			throw new Error("Executor has been shut down");
		}
		assertNotInWorker();
		if (items.length === 0) return [];

		const opts = { ...this._options, ...overrides };

		const { loadConfig } = await import("./config.js");
		let cfg: Config = await loadConfig();
		if (opts.region) {
			cfg = { ...cfg, region: opts.region };
		}

		const { bundleFunction } = await import("./bundle.js");
		const { resolveWorkerImage } = await import("./env.js");

		const workers = opts.workers ?? cfg.defaultWorkers;
		const cpu = opts.cpu ?? cfg.defaultCpu;
		const memoryGb = opts.memory
			? parseMemoryGb(opts.memory)
			: cfg.defaultMemoryGb;

		const bundleResult: BundleResult = await bundleFunction(
			fn as ((...args: unknown[]) => unknown) | FnRef,
		);
		const imageUri = await resolveWorkerImage(bundleResult, cfg, opts.arch);

		const session = new Session({
			cfg,
			workers,
			cpu,
			memoryGb,
			backend: opts.backend ?? cfg.backend,
			spot: opts.spot ?? cfg.spot,
			maxCost: opts.maxCost,
			costAlert: opts.costAlert,
			timeout: opts.timeout,
			arch: opts.arch,
		});

		return session.runTolerant<T, U>(
			items,
			fn as (...args: unknown[]) => unknown,
			imageUri,
			bundleResult.bundle,
			opts.signal,
		);
	}

	async shutdown(): Promise<void> {
		this._shutdown = true;
	}
}
