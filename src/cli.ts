import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const VERSION = "0.1.0";

function requireBurstCore(): void {
	const paths = (process.env.PATH ?? "").split(":");
	const found = paths.some((p) => existsSync(join(p, "burst-core")));
	if (!found) {
		process.stderr.write("Error: 'burst-core' not found in PATH\n");
		process.stderr.write(
			"Install burst-core: https://github.com/scttfrdmn/burst-core\n",
		);
		process.exit(1);
	}
}

function burstCore(args: string[]): void {
	requireBurstCore();
	execFileSync("burst-core", args, { stdio: "inherit" });
}

function printHelp(): void {
	process.stdout.write(`stet v${VERSION} — cloud bursting for TypeScript

Usage:
  stet setup [--arch amd64|arm64] Provision AWS infrastructure (burst-core setup)
                                  and build the worker image
  stet image build [--arch ...]   Build and push the worker image for an arch
  stet status                     Show burst cluster status
  stet session list               List active sessions
  stet session status <id>        Show session status
  stet session cleanup <id>       Clean up session resources
  stet config show                Show current config
  stet config set <key> <value>   Set a config value
  stet version                    Print version

Options:
  --help     Show this help
  --version  Print version
`);
}

/** Value of `--name value` or `--name=value` in args. */
function flagValue(args: string[], name: string): string | undefined {
	for (let i = 0; i < args.length; i++) {
		if (args[i] === name) return args[i + 1];
		if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
	}
	return undefined;
}

/** args without `--name value` / `--name=value`. */
function withoutFlag(args: string[], name: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === name) {
			i++;
			continue;
		}
		if (args[i].startsWith(`${name}=`)) continue;
		out.push(args[i]);
	}
	return out;
}

/** The burst-core flags that select the AWS account and region. */
function awsFlags(args: string[]): string[] {
	const out: string[] = [];
	for (const name of ["--region", "--profile"]) {
		const v = flagValue(args, name);
		if (v !== undefined) out.push(name, v);
	}
	return out;
}

/** The arguments after the command word, exactly as given. */
function argsAfter(cmd: string): string[] {
	const argv = process.argv.slice(2);
	return argv.slice(argv.indexOf(cmd) + 1);
}

async function buildImage(args: string[]): Promise<void> {
	const { buildWorkerImage, parseArch, WORKER_REPOSITORY } = await import(
		"./image.js"
	);
	requireBurstCore();
	const arch = parseArch(flagValue(args, "--arch"));
	const tag = await buildWorkerImage({ arch, burstCoreArgs: awsFlags(args) });
	process.stdout.write(`Worker image ${WORKER_REPOSITORY}:${tag} (${arch})\n`);
}

async function cmdSetup(): Promise<void> {
	// Flags go to burst-core verbatim, except --arch, which is stet's.
	const args = argsAfter("setup");
	burstCore(["setup", ...withoutFlag(args, "--arch")]);
	await buildImage(args);
}

async function cmdImage(positionals: string[]): Promise<void> {
	if (positionals[0] !== "build") {
		process.stderr.write("Usage: stet image build [--arch amd64|arm64]\n");
		process.exit(1);
	}
	await buildImage(argsAfter("build"));
}

async function cmdStatus(positionals: string[]): Promise<void> {
	burstCore(["status", ...positionals]);
}

async function cmdSession(positionals: string[]): Promise<void> {
	const [sub, ...rest] = positionals;
	switch (sub) {
		case "list":
			burstCore(["session", "list", ...rest]);
			break;
		case "status":
			if (!rest[0]) {
				process.stderr.write("Usage: stet session status <session-id>\n");
				process.exit(1);
			}
			burstCore(["session", "status", ...rest]);
			break;
		case "cleanup":
			if (!rest[0]) {
				process.stderr.write("Usage: stet session cleanup <session-id>\n");
				process.exit(1);
			}
			burstCore(["session", "cleanup", ...rest]);
			break;
		default:
			process.stderr.write(`Unknown session subcommand: ${sub}\n`);
			process.stderr.write("Use: list, status, cleanup\n");
			process.exit(1);
	}
}

async function cmdConfig(positionals: string[]): Promise<void> {
	const [sub, key, value] = positionals;
	const { loadConfig, saveConfig } = await import("./config.js");
	const cfg = await loadConfig();

	switch (sub) {
		case "show":
			process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
			break;
		case "set":
			if (!key || value === undefined) {
				process.stderr.write("Usage: stet config set <key> <value>\n");
				process.exit(1);
			}
			(cfg as unknown as Record<string, unknown>)[key] = value;
			await saveConfig(cfg);
			process.stdout.write(`Set ${key} = ${value}\n`);
			break;
		default:
			process.stderr.write(`Unknown config subcommand: ${sub}\n`);
			process.exit(1);
	}
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		options: {
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "v" },
		},
		allowPositionals: true,
		strict: false,
	});

	if (values.version) {
		process.stdout.write(`stet v${VERSION}\n`);
		return;
	}

	if (values.help || positionals.length === 0) {
		printHelp();
		return;
	}

	const [cmd, ...rest] = positionals;

	switch (cmd) {
		case "setup":
			await cmdSetup();
			break;
		case "image":
			await cmdImage(rest);
			break;
		case "status":
			await cmdStatus(rest);
			break;
		case "session":
			await cmdSession(rest);
			break;
		case "config":
			await cmdConfig(rest);
			break;
		case "version":
			process.stdout.write(`stet v${VERSION}\n`);
			break;
		default:
			process.stderr.write(`Unknown command: ${cmd}\n`);
			printHelp();
			process.exit(1);
	}
}

main().catch((err) => {
	process.stderr.write(
		`Error: ${err instanceof Error ? err.message : String(err)}\n`,
	);
	process.exit(1);
});
