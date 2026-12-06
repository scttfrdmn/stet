import {
	GetServiceQuotaCommand,
	ServiceQuotasClient,
} from "@aws-sdk/client-service-quotas";
import type { Config } from "./config.js";
import { BurstQuotaError } from "./errors.js";

/** Service Quotas codes of the Fargate vCPU quotas (as in burst-core). */
export const QUOTA_FARGATE_ON_DEMAND_VCPU = "L-3032A538";
export const QUOTA_FARGATE_SPOT_VCPU = "L-36FBB829";

const QUOTA_NAMES: Record<string, string> = {
	[QUOTA_FARGATE_ON_DEMAND_VCPU]: `Fargate On-Demand vCPU resource count (${QUOTA_FARGATE_ON_DEMAND_VCPU})`,
	[QUOTA_FARGATE_SPOT_VCPU]: `Fargate Spot vCPU resource count (${QUOTA_FARGATE_SPOT_VCPU})`,
};

export interface VcpuQuota {
	/** Display name and code, as reported in BurstQuotaError.quotaName. */
	name: string;
	/** vCPUs; 0 means unknown (no limit is applied). */
	value: number;
}

async function getQuota(
	client: ServiceQuotasClient,
	code: string,
): Promise<number> {
	const out = await client.send(
		new GetServiceQuotaCommand({ ServiceCode: "fargate", QuotaCode: code }),
	);
	const value = out.Quota?.Value;
	if (value === undefined) throw new Error(`quota ${code} has no value`);
	return value;
}

/**
 * The Fargate vCPU quota that limits a job's workers: the Spot quota for a
 * Spot job if it can be read, otherwise the on-demand quota (aji's
 * fargateVCPUQuota). If Service Quotas cannot be read (for example no
 * servicequotas:GetServiceQuota permission), falls back to
 * `fargate_quota_vcpu` from the config file.
 */
export async function fargateVcpuQuota(
	cfg: Config,
	spot: boolean,
): Promise<VcpuQuota> {
	const endpoint = process.env.AWS_ENDPOINT_URL;
	const client = new ServiceQuotasClient({
		region: cfg.region,
		...(endpoint ? { endpoint } : {}),
	});
	if (spot) {
		try {
			return {
				name: QUOTA_NAMES[QUOTA_FARGATE_SPOT_VCPU],
				value: await getQuota(client, QUOTA_FARGATE_SPOT_VCPU),
			};
		} catch {
			// fall through to the on-demand quota
		}
	}
	try {
		return {
			name: QUOTA_NAMES[QUOTA_FARGATE_ON_DEMAND_VCPU],
			value: await getQuota(client, QUOTA_FARGATE_ON_DEMAND_VCPU),
		};
	} catch {
		return {
			name: "fargate_quota_vcpu (~/.burst/config.json)",
			value: cfg.fargateQuotaVcpu > 0 ? cfg.fargateQuotaVcpu : 0,
		};
	}
}

/**
 * How many of `requested` workers of `cpu` vCPUs fit in the quota. A quota
 * of 0 is unknown and allows all of them. Throws BurstQuotaError (with
 * actualWorkers 0) if not even one fits.
 */
export function workersWithinQuota(
	requested: number,
	cpu: number,
	quota: VcpuQuota,
): number {
	if (quota.value <= 0 || cpu <= 0) return requested;
	const fit = Math.floor(quota.value / cpu);
	if (fit >= requested) return requested;
	if (fit < 1) {
		throw new BurstQuotaError(requested, 0, quota.name, quota.value);
	}
	return fit;
}
