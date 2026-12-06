import {
	type BundleResult,
	type FnRef,
	type MapFn,
	isFnRef,
} from "./bundle.js";
import type { Config } from "./config.js";
import {
	type BurstOptions,
	assertNotInWorker,
	parseMemoryGb,
	validateResources,
} from "./executor.js";
import { Session } from "./session.js";

export class Pool {
	private readonly _options: BurstOptions;
	private _shutdown = false;
	private _cfg: Config | null = null;
	private _imageUri: string | null = null;
	private _bundleResult: BundleResult | null = null;
	/** The function or module reference the cached bundle was built from. */
	private _lastFn: unknown = null;

	constructor(options?: BurstOptions) {
		this._options = options ?? {};
	}

	async map<T, U>(items: T[], fn: MapFn<T, U>): Promise<U[]> {
		if (this._shutdown) {
			throw new Error("Pool has been shut down");
		}
		assertNotInWorker();
		if (items.length === 0) return [];

		if (!this._cfg) {
			const { loadConfig, validateConfig } = await import("./config.js");
			const cfg = await loadConfig();
			const merged = this._options.region
				? { ...cfg, region: this._options.region }
				: cfg;
			validateConfig(merged);
			this._cfg = merged;
		}

		const cfg = this._cfg;
		const workers = this._options.workers ?? cfg.defaultWorkers;
		const cpu = this._options.cpu ?? cfg.defaultCpu;
		const memoryGb = this._options.memory
			? parseMemoryGb(this._options.memory)
			: cfg.defaultMemoryGb;
		validateResources(workers, cpu, memoryGb);

		// Re-bundle only if fn changed (a module reference compares by value)
		const fnCast = fn as ((...args: unknown[]) => unknown) | FnRef;
		const fnKey = isFnRef(fnCast)
			? `${String(fnCast.module)}#${fnCast.export ?? "default"}`
			: fnCast;
		if (!this._bundleResult || this._lastFn !== fnKey) {
			const { bundleFunction } = await import("./bundle.js");
			this._bundleResult = await bundleFunction(fnCast);
			this._lastFn = fnKey;

			// Invalidate image cache on new bundle
			this._imageUri = null;
		}

		if (!this._imageUri) {
			const { resolveWorkerImage } = await import("./env.js");
			this._imageUri = await resolveWorkerImage(
				this._bundleResult,
				cfg,
				this._options.arch,
			);
		}

		const session = new Session({
			cfg,
			workers,
			cpu,
			memoryGb,
			backend: this._options.backend ?? cfg.backend,
			spot: this._options.spot ?? cfg.spot,
			maxCost: this._options.maxCost,
			costAlert: this._options.costAlert,
			timeout: this._options.timeout,
			arch: this._options.arch,
		});

		const results = await session.run(
			items as unknown[],
			fnCast as (...args: unknown[]) => unknown,
			this._imageUri,
			this._bundleResult.bundle,
			this._options.signal,
		);
		return results as U[];
	}

	async shutdown(): Promise<void> {
		this._shutdown = true;
	}
}
