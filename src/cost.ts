export const FARGATE_VCPU_PER_HOUR = 0.04048;
export const FARGATE_GB_PER_HOUR = 0.004445;

export function estimateCostPerHour(
	cpu: number,
	memoryGb: number,
	workers: number,
): number {
	return (
		workers * (cpu * FARGATE_VCPU_PER_HOUR + memoryGb * FARGATE_GB_PER_HOUR)
	);
}

export function estimateCost(
	cpu: number,
	memoryGb: number,
	workers: number,
	hours: number,
): number {
	return estimateCostPerHour(cpu, memoryGb, workers) * hours;
}

function stderr(msg: string): void {
	process.stderr.write(`${msg}\n`);
}

// The lines below are the contract's cost and progress output
// (ARCHITECTURE.md, Cost Reporting Format), rendered as burst-core's
// internal/cost does: money with 2 decimals, elapsed as "12.3s" or "2m 5.0s".

/** e.g. "15.3s", "2m 4.5s" */
export function formatElapsed(seconds: number): string {
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const mins = Math.floor(seconds / 60);
	return `${mins}m ${(seconds - mins * 60).toFixed(1)}s`;
}

function elapsedText(elapsed: string | number): string {
	return typeof elapsed === "number" ? formatElapsed(elapsed) : elapsed;
}

export function printStart(workers: number): void {
	stderr(`🚀 Starting burst cluster with ${workers} workers`);
}

export function printCostEstimate(rate: number): void {
	stderr(`💰 Estimated cost: ~$${rate.toFixed(2)}/hour`);
}

export function printProcessing(total: number, workers: number): void {
	stderr(`📊 Processing ${total} items with ${workers} workers`);
}

/** avg is items per chunk; printed as a whole number, as in aji. */
export function printChunks(chunks: number, avg: number): void {
	stderr(
		`📦 Created ${chunks} chunks (avg ${Math.floor(avg)} items per chunk)`,
	);
}

export function printSubmitting(): void {
	stderr("🚀 Submitting tasks...");
}

export function printSubmitted(n: number): void {
	stderr(`✓ Submitted ${n} tasks`);
}

/** elapsed: seconds, or text already formatted. */
export function printProgress(
	done: number,
	total: number,
	elapsed: string | number,
): void {
	stderr(
		`⏳ Progress: ${done}/${total} tasks (${elapsedText(elapsed)} elapsed)`,
	);
}

export function printCompleted(elapsed: string | number): void {
	stderr(`✓ Completed in ${elapsedText(elapsed)}`);
}

export function printActualCost(cost: number): void {
	stderr(`💰 Actual cost: $${cost.toFixed(2)}`);
}

export function printQuotaWarning(
	req: number,
	reqVcpu: number,
	actual: number,
	actualVcpu: number,
): void {
	stderr(
		`⚠ Requested ${req} workers (${reqVcpu} vCPUs) but quota allows ${actual} workers (${actualVcpu} vCPUs)`,
	);
	stderr(
		`⚠ Using ${actual} workers instead. Request quota increase: https://console.aws.amazon.com/servicequotas/`,
	);
}

export function printCostAlert(threshold: number): void {
	stderr(
		`⚠ Estimated cost exceeds alert threshold of $${threshold.toFixed(2)}`,
	);
}
