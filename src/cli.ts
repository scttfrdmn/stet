import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseCli } from "./cli-args.js";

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
  stet setup                      Provision AWS infrastructure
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

Flags after a command (--region, --profile, --json, ...) are passed to
burst-core unchanged.
`);
}

async function cmdSetup(args: string[]): Promise<void> {
	burstCore(["setup", ...args]);
}

async function cmdStatus(args: string[]): Promise<void> {
	burstCore(["status", ...args]);
}

async function cmdSession(args: string[]): Promise<void> {
	const [sub, ...rest] = args;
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

async function cmdConfig(args: string[]): Promise<void> {
	const [sub, key, value] = args;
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
	const action = parseCli(process.argv.slice(2));

	if (action.kind === "version") {
		process.stdout.write(`stet v${VERSION}\n`);
		return;
	}
	if (action.kind === "help") {
		printHelp();
		return;
	}

	const { command, args } = action;
	switch (command) {
		case "setup":
			await cmdSetup(args);
			break;
		case "status":
			await cmdStatus(args);
			break;
		case "session":
			await cmdSession(args);
			break;
		case "config":
			await cmdConfig(args);
			break;
		default:
			process.stderr.write(`Unknown command: ${command}\n`);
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
