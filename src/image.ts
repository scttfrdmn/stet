/**
 * The worker image: Node plus stet's bundled worker (dist/worker.cjs). One
 * image serves every pure-JS job, because the function travels in the task
 * file. Its tag hashes the Dockerfile and the worker, so each stet build gets
 * its own image, and includes the CPU architecture, since an image is built
 * for one platform.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BurstSetupError } from "./errors.js";

/** ECR repository of the TypeScript workers (`burst-workers-{lang}`). */
export const WORKER_REPOSITORY = "burst-workers-typescript";

export type Arch = "amd64" | "arm64";

export function parseArch(value: string | undefined): Arch {
	const arch = value ?? "amd64";
	if (arch !== "amd64" && arch !== "arm64") {
		throw new BurstSetupError(
			"arch",
			`unsupported arch "${arch}"`,
			'Use arch "amd64" or "arm64"',
		);
	}
	return arch;
}

export interface WorkerImageFiles {
	dockerfile: Buffer;
	worker: Buffer;
}

/** Root of the installed stet package (holds dist/ and docker/). */
export function packageRoot(): string {
	// src/image.ts in development, dist/index.{js,cjs} when installed: both
	// are one level below the package root.
	return dirname(dirname(fileURLToPath(import.meta.url)));
}

export async function readWorkerImageFiles(
	root: string = packageRoot(),
): Promise<WorkerImageFiles> {
	const workerPath = join(root, "dist", "worker.cjs");
	const dockerfilePath = join(root, "docker", "Dockerfile.worker");
	for (const path of [workerPath, dockerfilePath]) {
		if (!existsSync(path)) {
			throw new BurstSetupError(
				"image",
				`${path} not found`,
				"Reinstall stet, or run 'npm run build' in a stet checkout",
			);
		}
	}
	return {
		dockerfile: await readFile(dockerfilePath),
		worker: await readFile(workerPath),
	};
}

/** e.g. `base-3f2a9c01b7de-arm64` */
export function workerImageTag(files: WorkerImageFiles, arch: Arch): string {
	const hash = createHash("sha256")
		.update(files.dockerfile)
		.update("\0")
		.update(files.worker)
		.digest("hex")
		.slice(0, 12);
	return `base-${hash}-${arch}`;
}

export type BurstCoreRunner = (args: string[]) => Promise<void>;

export const runBurstCore: BurstCoreRunner = (args) =>
	new Promise<void>((resolve, reject) => {
		const proc = spawn("burst-core", args, { stdio: "inherit" });
		proc.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`burst-core ${args[0]} exited with code ${code}`));
		});
		proc.on("error", reject);
	});

export interface BuildWorkerImageOptions {
	arch: Arch;
	/** Extra burst-core flags, e.g. ["--profile", "dev"]. */
	burstCoreArgs?: string[];
	/** Package root to take the Dockerfile and worker from. */
	root?: string;
	run?: BurstCoreRunner;
}

/**
 * Builds the worker image for arch and pushes it to ECR with
 * `burst-core image build`. Returns the image tag.
 */
export async function buildWorkerImage(
	opts: BuildWorkerImageOptions,
): Promise<string> {
	const files = await readWorkerImageFiles(opts.root);
	const tag = workerImageTag(files, opts.arch);
	const dir = await mkdtemp(join(tmpdir(), "stet-image-"));
	try {
		await writeFile(join(dir, "Dockerfile"), files.dockerfile);
		await writeFile(join(dir, "worker.cjs"), files.worker);
		await (opts.run ?? runBurstCore)([
			"image",
			"build",
			"--lang",
			"typescript",
			"--env-hash",
			tag,
			"--build-dir",
			dir,
			"--arch",
			opts.arch,
			...(opts.burstCoreArgs ?? []),
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	return tag;
}
