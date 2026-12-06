import { createHash, randomBytes } from "node:crypto";
import {
	DescribeSecurityGroupsCommand,
	DescribeSubnetsCommand,
	DescribeVpcsCommand,
	EC2Client,
} from "@aws-sdk/client-ec2";
import {
	DeregisterTaskDefinitionCommand,
	DescribeTasksCommand,
	type DesiredStatus,
	ECSClient,
	ListTasksCommand,
	RegisterTaskDefinitionCommand,
	RunTaskCommand,
	type Task,
} from "@aws-sdk/client-ecs";
import {
	DeleteObjectsCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import type { Config } from "./config.js";
import {
	estimateCost,
	estimateCostPerHour,
	printActualCost,
	printChunks,
	printCompleted,
	printCostAlert,
	printCostEstimate,
	printProcessing,
	printProgress,
	printQuotaWarning,
	printStart,
	printSubmitted,
	printSubmitting,
} from "./cost.js";
import {
	BurstCostLimitError,
	BurstPartialError,
	BurstTimeoutError,
} from "./errors.js";
import { fargateVcpuQuota, workersWithinQuota } from "./quota.js";
import {
	type ItemError,
	decodeResultPayload,
	decodeTaskFile,
	encodeTaskFile,
} from "./serialize.js";
import { VERSION } from "./version.js";

/** How often the client reads the task status files. */
const STATUS_POLL_MS = 2000;
/** How often the client asks ECS whether unfinished tasks' workers are alive. */
const LIVENESS_CHECK_MS = 15000;

export interface SessionStatus {
	sessionId: string;
	status: SessionState;
	tasksTotal: number;
	tasksComplete: number;
	tasksFailed: number;
	workersActive: number;
	elapsedSeconds: number;
	costActual: number;
	costEstimatePerHour: number;
}

/** Generate session ID: ts-{yyyymmdd}-{random8hex} */
export function generateSessionId(): string {
	const now = new Date();
	const date =
		String(now.getUTCFullYear()) +
		String(now.getUTCMonth() + 1).padStart(2, "0") +
		String(now.getUTCDate()).padStart(2, "0");
	const rand = randomBytes(4).toString("hex");
	return `ts-${date}-${rand}`;
}

/** Zero-padded task ID: task-0000 */
export function taskId(index: number): string {
	return `task-${String(index).padStart(4, "0")}`;
}

export function chunkItems<T>(items: T[], n: number): T[][] {
	if (items.length === 0) return [];
	const chunkSize = Math.ceil(items.length / n);
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += chunkSize) {
		chunks.push(items.slice(i, i + chunkSize));
	}
	return chunks;
}

/** A session's status in its manifest (protocol.Status* in burst-core). */
export type SessionState =
	| "initializing"
	| "running"
	| "complete"
	| "failed"
	| "partial";

/**
 * sessions/{id}/manifest.json, with the field names of burst-core's
 * protocol.Manifest (ARCHITECTURE.md, Step 3). task_count is the number of
 * task files, as aji writes it.
 */
export interface Manifest {
	session_id: string;
	language: string;
	status: SessionState;
	tasks_total: number;
	tasks_complete: number;
	tasks_failed: number;
	workers_active: number;
	elapsed_seconds: number;
	cost_actual: number;
	cost_estimate_per_hour: number;
	created_at: string;
	updated_at: string;
	env_hash: string;
	library_version: string;
	workers_requested: number;
	workers_actual: number;
	cpu: number;
	memory_gb: number;
	backend: "fargate" | "ec2";
	spot: boolean;
	region: string;
	chunk_count: number;
	task_count: number;
}

function manifestKey(sessionId: string): string {
	return `sessions/${sessionId}/manifest.json`;
}

/** "sha256:<hex>" of the function bundle, the code the workers run. */
export function envHash(bundle: Buffer): string {
	return `sha256:${createHash("sha256").update(bundle).digest("hex")}`;
}

/** complete if no item failed, failed if every item failed, else partial. */
export function finalState(errors: readonly unknown[]): SessionState {
	const failed = errors.filter((e) => e !== null).length;
	if (failed === 0) return "complete";
	return failed === errors.length ? "failed" : "partial";
}

function isFinalState(status: unknown): boolean {
	return status === "complete" || status === "failed" || status === "partial";
}

async function writeManifest(
	s3: S3Client,
	bucket: string,
	m: Manifest,
): Promise<void> {
	await s3Put(s3, bucket, manifestKey(m.session_id), JSON.stringify(m));
}

/**
 * Writes the manifest with `changes` and a new updated_at and returns it.
 * Best effort, as in aji: a failed write only warns.
 */
async function updateManifest<M extends Partial<Manifest>>(
	s3: S3Client,
	bucket: string,
	sessionId: string,
	m: M,
	changes: Partial<Manifest>,
): Promise<M> {
	const next = { ...m, ...changes, updated_at: new Date().toISOString() };
	await s3Put(s3, bucket, manifestKey(sessionId), JSON.stringify(next)).catch(
		(err) =>
			stderrLine(`⚠ Could not update the manifest of ${sessionId}: ${err}`),
	);
	return next;
}

async function readManifest(
	s3: S3Client,
	bucket: string,
	sessionId: string,
): Promise<Partial<Manifest>> {
	const buf = await s3Get(s3, bucket, manifestKey(sessionId));
	return JSON.parse(buf.toString("utf-8")) as Partial<Manifest>;
}

function s3Client(cfg: Config): S3Client {
	const endpointUrl = process.env.AWS_ENDPOINT_URL;
	return new S3Client({
		region: cfg.region,
		forcePathStyle: true,
		...(endpointUrl ? { endpoint: endpointUrl } : {}),
	});
}

function ecsClient(cfg: Config): ECSClient {
	const endpointUrl = process.env.AWS_ENDPOINT_URL;
	return new ECSClient({
		region: cfg.region,
		...(endpointUrl ? { endpoint: endpointUrl } : {}),
	});
}

function ec2Client(cfg: Config): EC2Client {
	return new EC2Client({ region: cfg.region });
}

async function s3Get(
	s3: S3Client,
	bucket: string,
	key: string,
): Promise<Buffer> {
	const resp = await s3.send(
		new GetObjectCommand({ Bucket: bucket, Key: key }),
	);
	const chunks: Buffer[] = [];
	for await (const chunk of resp.Body as AsyncIterable<Uint8Array>) {
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

async function s3Put(
	s3: S3Client,
	bucket: string,
	key: string,
	body: Buffer | string,
): Promise<void> {
	const buf = typeof body === "string" ? Buffer.from(body) : body;
	await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buf }));
}

function isNotFound(err: unknown): boolean {
	const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
	return (
		e?.name === "NoSuchKey" ||
		e?.name === "NotFound" ||
		e?.$metadata?.httpStatusCode === 404
	);
}

/** Like s3Get, but null if the object does not exist. */
async function s3GetIfExists(
	s3: S3Client,
	bucket: string,
	key: string,
): Promise<Buffer | null> {
	try {
		return await s3Get(s3, bucket, key);
	} catch (err) {
		if (isNotFound(err)) return null;
		throw err;
	}
}

function taskKey(sessionId: string, index: number, suffix: string): string {
	return `sessions/${sessionId}/tasks/${taskId(index)}.${suffix}`;
}

function stderrLine(msg: string): void {
	process.stderr.write(`${msg}\n`);
}

/** Task status values that mean the worker has finished. */
function isTerminalStatus(status: string): boolean {
	// "partial" is not one of the contract's values, but aji writes it for a
	// task with some failed items, so treat it as finished if it appears.
	return status === "done" || status === "failed" || status === "partial";
}

function countStatuses(statuses: string[]): { done: number; failed: number } {
	let done = 0;
	let failed = 0;
	for (const s of statuses) {
		if (s === "done") done++;
		else if (s === "failed" || s === "partial") failed++;
	}
	return { done, failed };
}

/** Resolves after ms, or rejects with signal.reason as soon as it aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function toError(e: ItemError | null): Error | null {
	if (!e) return null;
	const err = new Error(e.message);
	err.name = e.name;
	if (e.stack) err.stack = e.stack;
	return err;
}

interface SessionTask {
	burstTaskId: string;
	lastStatus: string;
	stopCode?: string;
	stoppedReason?: string;
	containers: { reason?: string; exitCode?: number }[];
}

function sessionTaskFrom(t: Task): SessionTask {
	let burstTaskId = "";
	for (const co of t.overrides?.containerOverrides ?? []) {
		for (const kv of co.environment ?? []) {
			if (kv.name === "BURST_TASK_ID") burstTaskId = kv.value ?? "";
		}
	}
	return {
		burstTaskId,
		lastStatus: t.lastStatus ?? "",
		stopCode: t.stopCode,
		stoppedReason: t.stoppedReason,
		containers: (t.containers ?? []).map((c) => ({
			reason: c.reason,
			exitCode: c.exitCode,
		})),
	};
}

/**
 * The session's ECS tasks (desired status RUNNING or STOPPED), found by the
 * session's task definition family. ECS keeps stopped tasks for about an
 * hour, so older ones are not returned.
 */
async function listSessionTasks(
	ecs: ECSClient,
	cluster: string,
	sessionId: string,
): Promise<SessionTask[]> {
	const family = `burst-${sessionId}`;
	const arns = new Set<string>();
	for (const desiredStatus of ["RUNNING", "STOPPED"] as DesiredStatus[]) {
		let nextToken: string | undefined;
		do {
			const out = await ecs.send(
				new ListTasksCommand({ cluster, family, desiredStatus, nextToken }),
			);
			for (const arn of out.taskArns ?? []) arns.add(arn);
			nextToken = out.nextToken;
		} while (nextToken);
	}
	const all = [...arns];
	const tasks: SessionTask[] = [];
	for (let i = 0; i < all.length; i += 100) {
		const out = await ecs.send(
			new DescribeTasksCommand({ cluster, tasks: all.slice(i, i + 100) }),
		);
		for (const t of out.tasks ?? []) tasks.push(sessionTaskFrom(t));
	}
	return tasks;
}

/** e.g. "ECS task stopped: OutOfMemoryError: Container killed (exit 137)" */
function stoppedTaskReason(t: SessionTask): string {
	let detail = "";
	let exitCode: number | undefined;
	for (const c of t.containers) {
		if (!detail && c.reason) detail = c.reason;
		if (exitCode === undefined && c.exitCode !== undefined) {
			exitCode = c.exitCode;
		}
	}
	detail = detail || t.stoppedReason || t.stopCode || "no reason reported";
	const suffix = exitCode !== undefined ? ` (exit ${exitCode})` : "";
	return `ECS task stopped: ${detail}${suffix}`;
}

export interface SessionOptions {
	cfg: Config;
	workers: number;
	cpu: number;
	memoryGb: number;
	backend?: "fargate" | "ec2";
	spot?: boolean;
	maxCost?: number;
	costAlert?: number;
	timeout?: number;
	/** CPU architecture for ECS task ("amd64" or "arm64"). Defaults to "amd64". */
	arch?: string;
	/** @internal Status poll interval; tests shorten it. */
	pollIntervalMs?: number;
	/** @internal ECS liveness check interval; tests shorten it. */
	livenessIntervalMs?: number;
}

export class Session {
	private readonly _cfg: Config;
	private readonly _workers: number;
	private readonly _cpu: number;
	private readonly _memoryGb: number;
	private readonly _backend: "fargate" | "ec2";
	private readonly _spot: boolean;
	private readonly _maxCost?: number;
	private readonly _costAlert?: number;
	private readonly _timeout?: number;
	private readonly _arch: string;
	private readonly _pollIntervalMs: number;
	private readonly _livenessIntervalMs: number;

	constructor(options: SessionOptions) {
		this._cfg = options.cfg;
		this._workers = options.workers;
		this._cpu = options.cpu;
		this._memoryGb = options.memoryGb;
		this._backend = options.backend ?? "fargate";
		this._spot = options.spot ?? false;
		this._maxCost = options.maxCost;
		this._costAlert = options.costAlert;
		this._timeout = options.timeout;
		this._arch = options.arch ?? "amd64";
		this._pollIntervalMs = options.pollIntervalMs ?? STATUS_POLL_MS;
		this._livenessIntervalMs = options.livenessIntervalMs ?? LIVENESS_CHECK_MS;
	}

	async runTolerant<T, U>(
		items: T[],
		fn: (...args: unknown[]) => unknown,
		imageUri: string,
		bundle: Buffer,
		signal?: AbortSignal,
	): Promise<(U | null)[]> {
		try {
			const results = await this.run(
				items as unknown[],
				fn,
				imageUri,
				bundle,
				signal,
			);
			return results as (U | null)[];
		} catch (err) {
			if (err instanceof BurstPartialError) {
				return err.results as (U | null)[];
			}
			throw err;
		}
	}

	async run(
		items: unknown[],
		fn: (...args: unknown[]) => unknown,
		imageUri: string,
		bundle: Buffer,
		signal?: AbortSignal,
	): Promise<unknown[]> {
		if (items.length === 0) return [];
		signal?.throwIfAborted();

		// Cost limit check BEFORE any AWS calls
		const ratePerHour = estimateCostPerHour(
			this._cpu,
			this._memoryGb,
			this._workers,
		);
		if (this._maxCost !== undefined) {
			const estimatedHours = 1.0;
			const est = estimateCost(
				this._cpu,
				this._memoryGb,
				this._workers,
				estimatedHours,
			);
			if (est > this._maxCost) {
				throw new BurstCostLimitError(this._maxCost, est, []);
			}
		}

		const sessionId = generateSessionId();
		const s3 = s3Client(this._cfg);
		const ecs = ecsClient(this._cfg);
		const ec2 = ec2Client(this._cfg);

		// Fewer workers if the Fargate vCPU quota is short; BurstQuotaError
		// if not even one fits (nothing has been created yet).
		const wanted = Math.min(this._workers, items.length);
		const quota = await fargateVcpuQuota(this._cfg, this._spot);
		const actualWorkers = workersWithinQuota(wanted, this._cpu, quota);
		if (actualWorkers < wanted) {
			printQuotaWarning(
				wanted,
				wanted * this._cpu,
				actualWorkers,
				actualWorkers * this._cpu,
			);
		}
		const chunks = chunkItems(items, actualWorkers);
		const chunkCount = chunks.length;

		printStart(actualWorkers);
		printCostEstimate(ratePerHour);
		printProcessing(items.length, actualWorkers);
		printChunks(chunkCount, items.length / chunkCount);

		// Step 1: Write the manifest, before anything else is created
		const createdAt = new Date().toISOString();
		let manifest: Manifest = {
			session_id: sessionId,
			language: "typescript",
			status: "initializing",
			tasks_total: chunkCount,
			tasks_complete: 0,
			tasks_failed: 0,
			workers_active: 0,
			elapsed_seconds: 0,
			cost_actual: 0,
			cost_estimate_per_hour: estimateCostPerHour(
				this._cpu,
				this._memoryGb,
				actualWorkers,
			),
			created_at: createdAt,
			updated_at: createdAt,
			env_hash: envHash(bundle),
			library_version: VERSION,
			workers_requested: this._workers,
			workers_actual: actualWorkers,
			cpu: this._cpu,
			memory_gb: this._memoryGb,
			backend: this._backend,
			spot: this._spot,
			region: this._cfg.region,
			chunk_count: chunkCount,
			task_count: chunkCount,
		};
		await writeManifest(s3, this._cfg.s3Bucket, manifest);

		// Step 2: Upload tasks to S3
		printSubmitting();
		await Promise.all(
			chunks.map((chunk, i) => {
				const taskBuf = encodeTaskFile(bundle, chunk);
				return s3Put(
					s3,
					this._cfg.s3Bucket,
					taskKey(sessionId, i, "task"),
					taskBuf,
				);
			}),
		);

		manifest = await updateManifest(
			s3,
			this._cfg.s3Bucket,
			sessionId,
			manifest,
			{ status: "running", workers_active: actualWorkers },
		);

		// Step 3: Launch ECS workers
		const taskDefArn = await this._launchWorkers(
			ecs,
			ec2,
			s3,
			sessionId,
			imageUri,
			chunkCount,
		);
		printSubmitted(chunkCount);

		// Step 4: Poll until every chunk is done or failed
		const startTime = Date.now();
		const deadline =
			this._timeout !== undefined
				? startTime + this._timeout * 1000
				: undefined;

		let statuses: string[];
		try {
			statuses = await this._pollUntilDone(
				s3,
				sessionId,
				chunkCount,
				startTime,
				deadline,
				ratePerHour,
				signal,
				ecs,
			);
		} catch (err) {
			// Timeout or abort: the workers keep running and the session can
			// still be collected, so leave its objects and task definition.
			if (signal?.aborted) {
				stderrLine(
					`⚠ Aborted while waiting for session ${sessionId}; its workers keep running. Reattach with attach("${sessionId}").`,
				);
			}
			throw err;
		}

		// Step 5: Collect results, one result or error per item
		const { results, errors } = await this._collectResults(
			s3,
			sessionId,
			chunkCount,
			chunks.map((c) => c.length),
		);

		const elapsed = (Date.now() - startTime) / 1000;
		printCompleted(elapsed);
		const actualCost = estimateCost(
			this._cpu,
			this._memoryGb,
			actualWorkers,
			elapsed / 3600,
		);
		printActualCost(actualCost);

		const { done, failed } = countStatuses(statuses);
		await updateManifest(s3, this._cfg.s3Bucket, sessionId, manifest, {
			status: finalState(errors),
			tasks_complete: done,
			tasks_failed: failed,
			workers_active: 0,
			elapsed_seconds: (Date.now() - Date.parse(createdAt)) / 1000,
			cost_actual: actualCost,
		});

		// Step 6: Cleanup (keep the manifest), also when items failed
		await this._cleanupTasks(s3, sessionId, chunkCount).catch((err) =>
			stderrLine(`⚠ Could not delete task objects of ${sessionId}: ${err}`),
		);
		if (taskDefArn) {
			await ecs
				.send(
					new DeregisterTaskDefinitionCommand({ taskDefinition: taskDefArn }),
				)
				.catch((err) =>
					stderrLine(
						`⚠ Could not deregister task definition ${taskDefArn}: ${err}`,
					),
				);
		}

		if (errors.some((e) => e !== null)) {
			throw new BurstPartialError(results, errors);
		}
		return results;
	}

	async _launchWorkers(
		ecs: ECSClient,
		ec2: EC2Client,
		s3: S3Client,
		sessionId: string,
		imageUri: string,
		chunkCount: number,
	): Promise<string | undefined> {
		// Register a task definition with logging and arch support
		const family = `burst-${sessionId}`;
		const cpuArch = this._arch === "arm64" ? "ARM64" : "X86_64";
		const regOut = await ecs.send(
			new RegisterTaskDefinitionCommand({
				family,
				taskRoleArn: this._cfg.taskRoleArn,
				executionRoleArn: this._cfg.executionRoleArn,
				networkMode: "awsvpc",
				requiresCompatibilities: ["FARGATE"],
				cpu: String(this._cpu * 1024),
				memory: String(this._memoryGb * 1024),
				runtimePlatform: {
					cpuArchitecture: cpuArch,
					operatingSystemFamily: "LINUX",
				},
				containerDefinitions: [
					{
						name: "worker",
						image: imageUri,
						essential: true,
						environment: [
							{ name: "BURST_S3_BUCKET", value: this._cfg.s3Bucket },
							{ name: "BURST_REGION", value: this._cfg.region },
							{ name: "BURST_LANG", value: "typescript" },
						],
						logConfiguration: {
							logDriver: "awslogs",
							options: {
								"awslogs-group": "/burst/workers",
								"awslogs-region": this._cfg.region,
								"awslogs-stream-prefix": "burst",
								"awslogs-create-group": "true",
							},
						},
					},
				],
			}),
		);
		const taskDefArn = regOut.taskDefinition?.taskDefinitionArn;
		if (!taskDefArn) throw new Error("registerTaskDefinition returned no ARN");

		// Discover default VPC subnets and security group
		const vpcsOut = await ec2.send(
			new DescribeVpcsCommand({
				Filters: [{ Name: "isDefault", Values: ["true"] }],
			}),
		);
		const vpcId = vpcsOut.Vpcs?.[0]?.VpcId ?? "";
		const subnetsOut = await ec2.send(
			new DescribeSubnetsCommand({
				Filters: [{ Name: "vpc-id", Values: [vpcId] }],
			}),
		);
		const subnets = (subnetsOut.Subnets ?? [])
			.map((s) => s.SubnetId ?? "")
			.filter(Boolean);
		const sgsOut = await ec2.send(
			new DescribeSecurityGroupsCommand({
				Filters: [
					{ Name: "vpc-id", Values: [vpcId] },
					{ Name: "group-name", Values: ["default"] },
				],
			}),
		);
		const securityGroups = (sgsOut.SecurityGroups ?? [])
			.map((g) => g.GroupId ?? "")
			.filter(Boolean);

		// Launch one task per chunk with per-task env overrides
		for (let i = 0; i < chunkCount; i++) {
			const tid = taskId(i);
			const out = await ecs.send(
				new RunTaskCommand({
					cluster: this._cfg.ecsCluster,
					taskDefinition: taskDefArn,
					// Spot runs on the FARGATE_SPOT capacity provider that
					// burst-core setup attaches to the cluster; launchType and a
					// capacity provider strategy are mutually exclusive.
					...(this._spot
						? {
								capacityProviderStrategy: [
									{ capacityProvider: "FARGATE_SPOT", weight: 1 },
								],
							}
						: {
								launchType: this._backend === "fargate" ? "FARGATE" : "EC2",
							}),
					startedBy: sessionId,
					overrides: {
						containerOverrides: [
							{
								name: "worker",
								environment: [
									{ name: "BURST_SESSION_ID", value: sessionId },
									{ name: "BURST_TASK_ID", value: tid },
									{ name: "BURST_FUNCTION_NAME", value: "" },
								],
							},
						],
					},
					networkConfiguration:
						this._backend === "fargate"
							? {
									awsvpcConfiguration: {
										subnets,
										securityGroups,
										assignPublicIp: "ENABLED",
									},
								}
							: undefined,
				}),
			);
			if (!out.tasks?.length) {
				// No task was started, so no worker will ever report: fail the
				// chunk now instead of waiting for it.
				const f = out.failures?.[0];
				const reason = [f?.reason, f?.detail].filter(Boolean).join(": ");
				await s3Put(
					s3,
					this._cfg.s3Bucket,
					taskKey(sessionId, i, "error"),
					`ECS RunTask failed: ${reason || "no task started"}`,
				);
				await s3Put(
					s3,
					this._cfg.s3Bucket,
					taskKey(sessionId, i, "status"),
					"failed",
				);
			}
		}
		return taskDefArn;
	}

	/**
	 * Polls the chunks' status files until every chunk is done or failed and
	 * returns the final statuses. With an ECS client it also checks, every
	 * livenessIntervalMs, whether the worker of an unfinished chunk has stopped
	 * without reporting, and if so marks the chunk failed with the stop reason.
	 *
	 * Throws BurstTimeoutError at the deadline and signal.reason on abort.
	 */
	async _pollUntilDone(
		s3: S3Client,
		sessionId: string,
		chunkCount: number,
		startTime: number,
		deadline: number | undefined,
		ratePerHour: number,
		signal?: AbortSignal,
		ecs?: ECSClient,
	): Promise<string[]> {
		const statuses: string[] = Array.from({ length: chunkCount }, () => "");
		const liveness = { last: Date.now(), warned: false };
		let alerted = false;

		for (;;) {
			signal?.throwIfAborted();
			await this._refreshStatuses(s3, sessionId, statuses);
			if (
				ecs &&
				!statuses.every(isTerminalStatus) &&
				Date.now() - liveness.last >= this._livenessIntervalMs
			) {
				await this._checkLiveness(ecs, s3, sessionId, statuses, liveness);
				liveness.last = Date.now();
			}

			const now = Date.now();
			const elapsed = (now - startTime) / 1000;
			const { done, failed } = countStatuses(statuses);

			if (this._costAlert !== undefined && !alerted) {
				const costSoFar = estimateCost(
					this._cpu,
					this._memoryGb,
					chunkCount,
					elapsed / 3600,
				);
				if (costSoFar >= this._costAlert) {
					printCostAlert(this._costAlert);
					alerted = true;
				}
			}

			printProgress(done + failed, chunkCount, elapsed);

			if (done + failed >= chunkCount) return statuses;

			if (deadline !== undefined && now >= deadline) {
				const status: SessionStatus = {
					sessionId,
					status: "running",
					tasksTotal: chunkCount,
					tasksComplete: done,
					tasksFailed: failed,
					workersActive: chunkCount - done - failed,
					elapsedSeconds: elapsed,
					costActual: 0,
					costEstimatePerHour: ratePerHour,
				};
				throw new BurstTimeoutError(
					sessionId,
					(deadline - startTime) / 1000,
					status,
				);
			}

			let wait = this._pollIntervalMs;
			if (deadline !== undefined) {
				wait = Math.max(0, Math.min(wait, deadline - Date.now()));
			}
			await sleep(wait, signal);
		}
	}

	/**
	 * @internal Re-reads the status of every unfinished chunk; read errors
	 * leave it unfinished.
	 */
	async _refreshStatuses(
		s3: S3Client,
		sessionId: string,
		statuses: string[],
	): Promise<void> {
		await Promise.all(
			statuses.map(async (current, i) => {
				if (isTerminalStatus(current)) return;
				try {
					const buf = await s3GetIfExists(
						s3,
						this._cfg.s3Bucket,
						taskKey(sessionId, i, "status"),
					);
					if (buf) statuses[i] = buf.toString("utf-8").trim();
				} catch {
					// Transient S3 error: try again at the next poll
				}
			}),
		);
	}

	/**
	 * Marks every unfinished chunk whose ECS task has stopped as failed,
	 * writing the stop reason as its `.error`. If ECS cannot be queried (for
	 * example no ecs:ListTasks permission), warns once and leaves the chunks
	 * to the status files and the timeout.
	 */
	private async _checkLiveness(
		ecs: ECSClient,
		s3: S3Client,
		sessionId: string,
		statuses: string[],
		state: { warned: boolean },
	): Promise<void> {
		let tasks: SessionTask[];
		try {
			tasks = await listSessionTasks(ecs, this._cfg.ecsCluster, sessionId);
		} catch (err) {
			if (!state.warned) {
				const msg = err instanceof Error ? err.message : String(err);
				stderrLine(
					`⚠ Cannot check ECS task state (${msg}); waiting on S3 status files only`,
				);
				state.warned = true;
			}
			return;
		}
		const byTaskId = new Map<string, SessionTask[]>();
		for (const t of tasks) {
			if (!t.burstTaskId) continue;
			const list = byTaskId.get(t.burstTaskId) ?? [];
			list.push(t);
			byTaskId.set(t.burstTaskId, list);
		}

		const bucket = this._cfg.s3Bucket;
		for (let i = 0; i < statuses.length; i++) {
			if (isTerminalStatus(statuses[i])) continue;
			const ts = byTaskId.get(taskId(i));
			if (!ts?.length || ts.some((t) => t.lastStatus !== "STOPPED")) continue;
			try {
				// The worker may have written its status just before it exited.
				const current = await s3GetIfExists(
					s3,
					bucket,
					taskKey(sessionId, i, "status"),
				);
				const text = current?.toString("utf-8").trim() ?? "";
				if (isTerminalStatus(text)) {
					statuses[i] = text;
					continue;
				}
				await s3Put(
					s3,
					bucket,
					taskKey(sessionId, i, "error"),
					stoppedTaskReason(ts[ts.length - 1]),
				);
				await s3Put(s3, bucket, taskKey(sessionId, i, "status"), "failed");
				statuses[i] = "failed";
			} catch {
				// Cannot tell or cannot write: try again at the next check
			}
		}
	}

	/**
	 * Downloads every chunk's outcome and flattens it to one result and one
	 * error per item, in item order. A chunk that failed as a whole (no
	 * `.result`) contributes one error per item carrying its `.error` text.
	 * chunkSizes gives the item count of each chunk; without it the count is
	 * read from the chunk's `.task` object.
	 */
	async _collectResults(
		s3: S3Client,
		sessionId: string,
		chunkCount: number,
		chunkSizes?: number[],
	): Promise<{ results: unknown[]; errors: (Error | null)[] }> {
		const bucket = this._cfg.s3Bucket;
		const chunks = await Promise.all(
			Array.from({ length: chunkCount }, async (_, i) => {
				const resultBuf = await s3GetIfExists(
					s3,
					bucket,
					taskKey(sessionId, i, "result"),
				);
				if (resultBuf) {
					const p = decodeResultPayload(resultBuf);
					return { results: p.results, errors: p.errors.map(toError) };
				}
				const text = async (suffix: string) =>
					(await s3GetIfExists(s3, bucket, taskKey(sessionId, i, suffix)))
						?.toString("utf-8")
						.trim() ?? "";
				const status = await text("status");
				if (status !== "failed" && status !== "partial") {
					throw new Error(
						`Result of ${taskId(i)} in session ${sessionId} is missing (status: ${status || "none"})`,
					);
				}
				const errText = (await text("error")) || "task failed";
				let n = chunkSizes?.[i];
				if (n === undefined) {
					const taskBuf = await s3Get(
						s3,
						bucket,
						taskKey(sessionId, i, "task"),
					);
					n = decodeTaskFile(taskBuf).items.length;
				}
				return {
					results: Array.from({ length: n }, () => null as unknown),
					errors: Array.from({ length: n }, () => new Error(errText)),
				};
			}),
		);
		return {
			results: chunks.flatMap((c) => c.results),
			errors: chunks.flatMap((c) => c.errors),
		};
	}

	async _cleanupTasks(
		s3: S3Client,
		sessionId: string,
		chunkCount: number,
	): Promise<void> {
		const keys: { Key: string }[] = [];
		for (let i = 0; i < chunkCount; i++) {
			keys.push({ Key: taskKey(sessionId, i, "task") });
			keys.push({ Key: taskKey(sessionId, i, "result") });
			keys.push({ Key: taskKey(sessionId, i, "status") });
			keys.push({ Key: taskKey(sessionId, i, "error") });
		}
		// Delete in batches of 1000 (S3 limit)
		for (let i = 0; i < keys.length; i += 1000) {
			const batch = keys.slice(i, i + 1000);
			await s3.send(
				new DeleteObjectsCommand({
					Bucket: this._cfg.s3Bucket,
					Delete: { Objects: batch },
				}),
			);
		}
	}
}

export class DetachedSession {
	readonly sessionId: string;
	private readonly _cfg: Config;

	constructor(options: { sessionId: string; cfg: Config }) {
		this.sessionId = options.sessionId;
		this._cfg = options.cfg;
	}

	/**
	 * The session's status from its manifest. While the session has not
	 * finished, the task counts come from the chunks' status files and the
	 * elapsed time from created_at, as in aji.
	 */
	async status(): Promise<SessionStatus> {
		const s3 = s3Client(this._cfg);
		const m = await readManifest(s3, this._cfg.s3Bucket, this.sessionId);
		const total = m.chunk_count ?? m.tasks_total ?? 0;
		let complete = m.tasks_complete ?? 0;
		let failed = m.tasks_failed ?? 0;
		let elapsed = m.elapsed_seconds ?? 0;
		if (!isFinalState(m.status)) {
			const statuses = Array.from({ length: total }, () => "");
			await this._session(m)._refreshStatuses(s3, this.sessionId, statuses);
			({ done: complete, failed } = countStatuses(statuses));
			const created = Date.parse(m.created_at ?? "");
			if (!Number.isNaN(created)) elapsed = (Date.now() - created) / 1000;
		}
		return {
			sessionId: m.session_id ?? this.sessionId,
			status: m.status ?? "running",
			tasksTotal: m.tasks_total ?? total,
			tasksComplete: complete,
			tasksFailed: failed,
			workersActive: m.workers_active ?? 0,
			elapsedSeconds: elapsed,
			costActual: m.cost_actual ?? 0,
			costEstimatePerHour: m.cost_estimate_per_hour ?? 0,
		};
	}

	private _session(m: Partial<Manifest>, timeout?: number): Session {
		return new Session({
			cfg: this._cfg,
			workers: m.chunk_count ?? m.tasks_total ?? 1,
			cpu: m.cpu ?? 1,
			memoryGb: m.memory_gb ?? 1,
			timeout,
		});
	}

	/**
	 * Waits for the session's chunks (with the same ECS liveness checks as
	 * map) and returns one result per item, in item order. Throws
	 * BurstPartialError if any item failed and BurstTimeoutError after
	 * `timeout` seconds.
	 */
	async collect(timeout?: number, signal?: AbortSignal): Promise<unknown[]> {
		const s3 = s3Client(this._cfg);
		const manifest = await readManifest(s3, this._cfg.s3Bucket, this.sessionId);
		const totalChunks = manifest.chunk_count ?? manifest.tasks_total ?? 0;
		const ratePerHour = manifest.cost_estimate_per_hour ?? 0;

		const startTime = Date.now();
		const deadline =
			timeout !== undefined ? startTime + timeout * 1000 : undefined;

		const sess = this._session(manifest, timeout);
		const statuses = await sess._pollUntilDone(
			s3,
			this.sessionId,
			totalChunks,
			startTime,
			deadline,
			ratePerHour,
			signal,
			ecsClient(this._cfg),
		);

		const { results, errors } = await sess._collectResults(
			s3,
			this.sessionId,
			totalChunks,
		);

		// The final status and counts. elapsed_seconds and cost_actual are
		// left as they are: when the workers ran is not known here.
		if (!isFinalState(manifest.status)) {
			const { done, failed } = countStatuses(statuses);
			await updateManifest(s3, this._cfg.s3Bucket, this.sessionId, manifest, {
				status: finalState(errors),
				tasks_complete: done,
				tasks_failed: failed,
				workers_active: 0,
			});
		}
		if (errors.some((e) => e !== null)) {
			throw new BurstPartialError(results, errors);
		}
		return results;
	}

	async cleanup(): Promise<void> {
		const s3 = s3Client(this._cfg);
		// List all objects under the session prefix
		const prefix = `sessions/${this.sessionId}/`;
		const keys: { Key: string }[] = [];

		let continuationToken: string | undefined;
		do {
			const resp = await s3.send(
				new ListObjectsV2Command({
					Bucket: this._cfg.s3Bucket,
					Prefix: prefix,
					ContinuationToken: continuationToken,
				}),
			);
			for (const obj of resp.Contents ?? []) {
				if (obj.Key) keys.push({ Key: obj.Key });
			}
			continuationToken = resp.NextContinuationToken;
		} while (continuationToken);

		if (keys.length === 0) return;

		// Delete in batches of 1000
		for (let i = 0; i < keys.length; i += 1000) {
			const batch = keys.slice(i, i + 1000);
			await s3.send(
				new DeleteObjectsCommand({
					Bucket: this._cfg.s3Bucket,
					Delete: { Objects: batch },
				}),
			);
		}
	}
}

export async function attach(
	sessionId: string,
	cfg?: Config,
): Promise<DetachedSession> {
	const resolvedCfg = cfg ?? (await (await import("./config.js")).loadConfig());
	return new DetachedSession({ sessionId, cfg: resolvedCfg });
}
