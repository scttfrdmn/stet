import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BurstSetupError } from "./errors.js";

export interface Config {
	region: string;
	s3Bucket: string;
	ecsCluster: string;
	ecrBaseUri: string;
	executionRoleArn: string;
	taskRoleArn: string;
	defaultCpu: number;
	defaultMemoryGb: number;
	defaultWorkers: number;
	maxCostPerJob: number;
	costAlertThreshold: number;
	backend: "fargate" | "ec2";
	spot: boolean;
	fargateQuotaVcpu: number;
}

/** On-disk JSON uses snake_case to match Go/Python config */
interface ConfigDisk {
	region?: string;
	s3_bucket?: string;
	ecs_cluster?: string;
	ecr_base_uri?: string;
	execution_role_arn?: string;
	task_role_arn?: string;
	default_cpu?: number;
	default_memory_gb?: number;
	default_workers?: number;
	max_cost_per_job?: number;
	cost_alert_threshold?: number;
	backend?: "fargate" | "ec2";
	spot?: boolean;
	fargate_quota_vcpu?: number;
}

const DEFAULTS: Config = {
	region: "us-east-1",
	s3Bucket: "",
	ecsCluster: "burst-cluster",
	ecrBaseUri: "",
	executionRoleArn: "",
	taskRoleArn: "",
	defaultCpu: 1,
	defaultMemoryGb: 2,
	defaultWorkers: 10,
	maxCostPerJob: 10.0,
	costAlertThreshold: 5.0,
	backend: "fargate",
	spot: false,
	fargateQuotaVcpu: 256,
};

function diskToConfig(d: ConfigDisk): Config {
	return {
		region: d.region ?? DEFAULTS.region,
		s3Bucket: d.s3_bucket ?? DEFAULTS.s3Bucket,
		ecsCluster: d.ecs_cluster ?? DEFAULTS.ecsCluster,
		ecrBaseUri: d.ecr_base_uri ?? DEFAULTS.ecrBaseUri,
		executionRoleArn: d.execution_role_arn ?? DEFAULTS.executionRoleArn,
		taskRoleArn: d.task_role_arn ?? DEFAULTS.taskRoleArn,
		defaultCpu: d.default_cpu ?? DEFAULTS.defaultCpu,
		defaultMemoryGb: d.default_memory_gb ?? DEFAULTS.defaultMemoryGb,
		defaultWorkers: d.default_workers ?? DEFAULTS.defaultWorkers,
		maxCostPerJob: d.max_cost_per_job ?? DEFAULTS.maxCostPerJob,
		costAlertThreshold: d.cost_alert_threshold ?? DEFAULTS.costAlertThreshold,
		backend: d.backend ?? DEFAULTS.backend,
		spot: d.spot ?? DEFAULTS.spot,
		fargateQuotaVcpu: d.fargate_quota_vcpu ?? DEFAULTS.fargateQuotaVcpu,
	};
}

function configToDisk(c: Config): ConfigDisk {
	return {
		region: c.region,
		s3_bucket: c.s3Bucket,
		ecs_cluster: c.ecsCluster,
		ecr_base_uri: c.ecrBaseUri,
		execution_role_arn: c.executionRoleArn,
		task_role_arn: c.taskRoleArn,
		default_cpu: c.defaultCpu,
		default_memory_gb: c.defaultMemoryGb,
		default_workers: c.defaultWorkers,
		max_cost_per_job: c.maxCostPerJob,
		cost_alert_threshold: c.costAlertThreshold,
		backend: c.backend,
		spot: c.spot,
		fargate_quota_vcpu: c.fargateQuotaVcpu,
	};
}

function configPath(): string {
	const env = process.env.BURST_CONFIG_PATH;
	if (env) return env;
	return join(homedir(), ".burst", "config.json");
}

export async function loadConfig(): Promise<Config> {
	const path = configPath();
	if (!existsSync(path)) {
		return { ...DEFAULTS };
	}
	const raw = await readFile(path, "utf-8");
	const disk = JSON.parse(raw) as ConfigDisk;
	return diskToConfig(disk);
}

/**
 * The config file as a raw JSON object, or {} if it does not exist. The
 * file is shared with burst-core and the other burst libraries, so writers
 * must keep keys they do not know.
 */
async function readRawConfig(path: string): Promise<Record<string, unknown>> {
	if (!existsSync(path)) return {};
	const raw = JSON.parse(await readFile(path, "utf-8")) as unknown;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new BurstSetupError(
			"config",
			`${path} is not a JSON object`,
			"Fix the file or run 'burst-core setup'",
		);
	}
	return raw as Record<string, unknown>;
}

async function writeRawConfig(
	path: string,
	disk: Record<string, unknown>,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(disk, null, 2)}\n`, { mode: 0o600 });
}

/** Writes every field of cfg, keeping any other keys already in the file. */
export async function saveConfig(cfg: Config): Promise<void> {
	const path = configPath();
	const disk = { ...(await readRawConfig(path)), ...configToDisk(cfg) };
	await writeRawConfig(path, disk);
}

type ValueKind =
	| "string"
	| "positiveInt"
	| "nonNegativeOrNull"
	| "bool"
	| "backend";

/** The keys `stet config set` accepts, by on-disk name, and their types. */
const SETTABLE: Record<keyof ConfigDisk, ValueKind> = {
	region: "string",
	s3_bucket: "string",
	ecs_cluster: "string",
	ecr_base_uri: "string",
	execution_role_arn: "string",
	task_role_arn: "string",
	default_cpu: "positiveInt",
	default_memory_gb: "positiveInt",
	default_workers: "positiveInt",
	max_cost_per_job: "nonNegativeOrNull",
	cost_alert_threshold: "nonNegativeOrNull",
	backend: "backend",
	spot: "bool",
	fargate_quota_vcpu: "nonNegativeOrNull",
};

/** camelCase field name -> on-disk key, e.g. defaultWorkers -> default_workers */
function diskKeyFor(key: string): keyof ConfigDisk | undefined {
	if (key in SETTABLE) return key as keyof ConfigDisk;
	const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
	return snake in SETTABLE ? (snake as keyof ConfigDisk) : undefined;
}

function parseValue(key: string, kind: ValueKind, raw: string): unknown {
	const bad = (want: string) =>
		new Error(`Invalid value for ${key}: "${raw}" (want ${want})`);
	switch (kind) {
		case "string":
			return raw;
		case "positiveInt": {
			if (!/^\d+$/.test(raw) || Number(raw) < 1)
				throw bad("a positive integer");
			return Number(raw);
		}
		case "nonNegativeOrNull": {
			if (raw === "null") return null;
			const n = Number(raw);
			if (raw.trim() === "" || !Number.isFinite(n) || n < 0) {
				throw bad("a number >= 0, or null");
			}
			return n;
		}
		case "bool":
			if (raw === "true") return true;
			if (raw === "false") return false;
			throw bad("true or false");
		case "backend":
			if (raw === "fargate" || raw === "ec2") return raw;
			throw bad("fargate or ec2");
	}
}

/**
 * Sets one key in the config file (`stet config set`), parsed to its JSON
 * type. Every other key, including ones stet does not know, is left as is.
 * Returns the on-disk key and the value written.
 */
export async function setConfigValue(
	key: string,
	raw: string,
): Promise<{ key: string; value: unknown }> {
	const diskKey = diskKeyFor(key);
	if (!diskKey) {
		throw new Error(
			`Unknown config key: ${key} (one of ${Object.keys(SETTABLE).join(", ")})`,
		);
	}
	const value = parseValue(diskKey, SETTABLE[diskKey], raw);
	const path = configPath();
	const disk = await readRawConfig(path);
	disk[diskKey] = value;
	await writeRawConfig(path, disk);
	return { key: diskKey, value };
}

export function validateConfig(cfg: Config): void {
	const required: Array<keyof Config> = [
		"region",
		"s3Bucket",
		"ecrBaseUri",
		"executionRoleArn",
		"taskRoleArn",
	];
	for (const field of required) {
		if (!cfg[field]) {
			throw new BurstSetupError(
				"config",
				`Missing required field: ${field}`,
				"Run 'stet setup' to configure the burst environment",
			);
		}
	}
}
