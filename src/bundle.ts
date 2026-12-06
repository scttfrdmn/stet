import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Message, Metafile } from "esbuild";
import { BurstError } from "./errors.js";

export interface BundleResult {
	bundle: Buffer;
	hash: string;
	hasNativeModules: boolean;
}

/**
 * A function named by the module that exports it. stet bundles that module
 * with everything it imports, so the function may use module-level values,
 * helpers and npm packages.
 *
 * ```ts
 * map(items, { module: new URL("./work.ts", import.meta.url), export: "score" })
 * ```
 */
export interface FnRef {
	/** The module: a `file:` URL (string or URL) or an absolute path. */
	module: string | URL;
	/** Name of the exported function. Defaults to `"default"`. */
	export?: string;
}

/** A function to map, or a reference to an exported one. */
export type MapFn<T, U> = ((item: T) => Promise<U> | U) | FnRef;

export function isFnRef(fn: unknown): fn is FnRef {
	return (
		typeof fn === "object" &&
		fn !== null &&
		"module" in fn &&
		(typeof (fn as FnRef).module === "string" ||
			(fn as FnRef).module instanceof URL)
	);
}

export function hashBuffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

export function detectNativeModules(metafile: Metafile): boolean {
	for (const output of Object.values(metafile.outputs)) {
		const inputs = Object.keys(output.inputs ?? {});
		if (inputs.some((p) => p.endsWith(".node"))) return true;
	}
	// Also check imports in outputs
	for (const output of Object.values(metafile.outputs)) {
		const imports = output.imports ?? [];
		if (imports.some((imp) => imp.path.endsWith(".node"))) return true;
	}
	return false;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The absolute file path of ref.module, or a BurstError. */
function modulePath(ref: FnRef): string {
	const m = ref.module;
	let path: string;
	if (m instanceof URL || m.startsWith("file:")) {
		path = fileURLToPath(m);
	} else if (isAbsolute(m)) {
		path = m;
	} else {
		throw new BurstError(
			`module must be a file: URL or an absolute path, got "${m}" (use new URL("${m}", import.meta.url))`,
		);
	}
	if (!existsSync(path)) {
		throw new BurstError(`module ${path} does not exist`);
	}
	return path;
}

function describe(fn: FnRef | ((...args: unknown[]) => unknown)): string {
	return isFnRef(fn)
		? `${String(fn.module)} (export ${fn.export ?? "default"})`
		: "the function";
}

/**
 * Builds the worker bundle: an ES module whose `__fn` export is the function.
 *
 * For a function value only its source text is bundled, so it must be
 * self-contained: outer variables, helpers and imports it uses are not
 * included. For an FnRef the whole module is bundled with esbuild, imports
 * and all.
 */
export async function bundleFunction(
	fn: ((...args: unknown[]) => unknown) | FnRef,
): Promise<BundleResult> {
	let entryContent: string;
	if (isFnRef(fn)) {
		const path = modulePath(fn);
		const name = fn.export ?? "default";
		if (name !== "default" && !IDENTIFIER.test(name)) {
			throw new BurstError(`export "${name}" is not a valid export name`);
		}
		entryContent = `export { ${name} as __fn } from ${JSON.stringify(path)};\n`;
	} else {
		entryContent = `export const __fn = (${fn.toString()});\n`;
	}

	const esbuild = await import("esbuild");
	const tempDir = await mkdtemp(join(tmpdir(), "stet-bundle-"));
	try {
		const entryPath = join(tempDir, "entry.mjs");
		const outPath = join(tempDir, "worker.bundle.mjs");
		await writeFile(entryPath, entryContent);

		let result: Awaited<ReturnType<typeof esbuild.build>>;
		try {
			result = await esbuild.build({
				entryPoints: [entryPath],
				bundle: true,
				platform: "node",
				// ESM keeps top-level await and import.meta working.
				format: "esm",
				target: "node20",
				outfile: outPath,
				metafile: true,
				logLevel: "silent",
				// Bundled CommonJS dependencies call require() for Node
				// built-ins, which an ES module does not have. A global avoids
				// clashing with a module's own top-level `require`.
				banner: {
					js: 'import { createRequire as __stetCreateRequire } from "node:module";\nglobalThis.require ??= __stetCreateRequire(import.meta.url);',
				},
				// Never needed on a worker, and not bundleable.
				external: ["esbuild"],
			});
		} catch (err) {
			const errors = (err as { errors?: Message[] }).errors ?? [];
			const detail = errors.length
				? errors
						.map(
							(e) =>
								`${e.text}${e.location ? ` (${e.location.file}:${e.location.line})` : ""}`,
						)
						.join("; ")
				: String(err);
			throw new BurstError(`Bundling ${describe(fn)} failed: ${detail}`);
		}

		const bundle = Buffer.from(await readFile(outPath));
		const hash = hashBuffer(bundle);
		if (!result.metafile) throw new Error("esbuild metafile missing");
		const hasNativeModules = detectNativeModules(result.metafile);

		return { bundle, hash, hasNativeModules };
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}
