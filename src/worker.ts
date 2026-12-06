/**
 * ECS worker entrypoint: reads the task named by the BURST_* environment
 * variables from S3, runs it (see worker-task.ts) and exits.
 */

import {
	GetObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { type WorkerStore, runWorkerTask } from "./worker-task.js";

function requireEnv(name: string): string {
	const val = process.env[name];
	if (!val) throw new Error(`Missing required environment variable: ${name}`);
	return val;
}

function s3Store(s3: S3Client, bucket: string): WorkerStore {
	return {
		async get(key) {
			const resp = await s3.send(
				new GetObjectCommand({ Bucket: bucket, Key: key }),
			);
			const chunks: Buffer[] = [];
			for await (const chunk of resp.Body as AsyncIterable<Uint8Array>) {
				chunks.push(Buffer.from(chunk));
			}
			return Buffer.concat(chunks);
		},
		async put(key, body) {
			const buf = typeof body === "string" ? Buffer.from(body) : body;
			await s3.send(
				new PutObjectCommand({ Bucket: bucket, Key: key, Body: buf }),
			);
		},
	};
}

async function main(): Promise<number> {
	const sessionId = requireEnv("BURST_SESSION_ID");
	const taskId = requireEnv("BURST_TASK_ID");
	const bucket = requireEnv("BURST_S3_BUCKET");
	const region = process.env.BURST_REGION ?? "us-east-1";
	// Same endpoint handling as the client, so workers can run against an
	// S3-compatible emulator in tests.
	const endpoint = process.env.AWS_ENDPOINT_URL;
	const s3 = new S3Client({
		region,
		...(endpoint ? { endpoint, forcePathStyle: true } : {}),
	});
	return runWorkerTask({ sessionId, taskId, store: s3Store(s3, bucket) });
}

main().then(
	(code) => process.exit(code),
	(err) => {
		process.stderr.write(`Fatal worker error: ${err}\n`);
		process.exit(1);
	},
);
