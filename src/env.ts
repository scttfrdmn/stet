import {
	DescribeImagesCommand,
	ECRClient,
	ImageNotFoundException,
	RepositoryNotFoundException,
} from "@aws-sdk/client-ecr";
import type { BundleResult } from "./bundle.js";
import type { Config } from "./config.js";
import { BurstSetupError } from "./errors.js";
import {
	WORKER_REPOSITORY,
	parseArch,
	readWorkerImageFiles,
	workerImageTag,
} from "./image.js";

export async function imageExists(
	ecr: ECRClient,
	repositoryName: string,
	imageTag: string,
): Promise<boolean> {
	try {
		const resp = await ecr.send(
			new DescribeImagesCommand({
				repositoryName,
				imageIds: [{ imageTag }],
			}),
		);
		return (resp.imageDetails?.length ?? 0) > 0;
	} catch (err) {
		if (
			err instanceof RepositoryNotFoundException ||
			err instanceof ImageNotFoundException ||
			(err as { name?: string }).name === "ImageNotFoundException" ||
			(err as { name?: string }).name === "RepositoryNotFoundException"
		) {
			return false;
		}
		throw err;
	}
}

/**
 * Returns the URI of the worker image for this stet build and arch, after
 * checking that it is in ECR. `stet setup` or `stet image build` creates it.
 */
export async function resolveWorkerImage(
	bundleResult: BundleResult,
	cfg: Config,
	arch?: string,
): Promise<string> {
	if (bundleResult.hasNativeModules) {
		throw new BurstSetupError(
			"bundle",
			"the function imports native (.node) modules, which cannot be bundled",
			"Use pure-JS dependencies; native module support is tracked in https://github.com/scttfrdmn/stet/issues/22",
		);
	}

	const a = parseArch(arch);
	const tag = workerImageTag(await readWorkerImageFiles(), a);
	const ecr = new ECRClient({ region: cfg.region });
	if (!(await imageExists(ecr, WORKER_REPOSITORY, tag))) {
		throw new BurstSetupError(
			"image",
			`Worker image ${WORKER_REPOSITORY}:${tag} not found in ECR`,
			`Run 'stet image build --arch ${a}' (or 'stet setup --arch ${a}')`,
		);
	}
	return `${cfg.ecrBaseUri}/${WORKER_REPOSITORY}:${tag}`;
}
