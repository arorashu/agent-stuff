import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DELIVERY_CLAIM_TTL_MS,
	STARTUP_GRACE_MS,
	STORE_VERSION,
	cancelJob,
	claimDelivery,
	createJob,
	deliveryPath,
	dequeuePending,
	exclusiveWriteJson,
	gcJobs,
	getProcessIdentity,
	isSameProcess,
	jobDirFor,
	listPendingJobs,
	makeJobId,
	markDelivered,
	pathExists,
	pendingMarkerPath,
	readJson,
	readOutputExcerpt,
	reconcileSession,
	removeStaleDeliveryFiles,
	sanitizeOutput,
	snapshotJob,
	writeResult,
	type JobMetadata,
	type JobResult,
	type RunnerState,
} from "../core.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
	const value = await mkdtemp(join(tmpdir(), "async-monitor-test-"));
	roots.push(value);
	return value;
}

function metadata(store: string, overrides: Partial<JobMetadata> = {}): JobMetadata {
	const id = overrides.id ?? makeJobId();
	const dir = jobDirFor(id, store);
	return {
		version: STORE_VERSION,
		id,
		kind: "dispatch",
		label: "test",
		cwd: process.cwd(),
		createdAt: new Date().toISOString(),
		ownerSessionId: "session-a",
		subscribers: ["session-a"],
		outputPath: join(dir, "output.log"),
		prompt: "input",
		command: process.execPath,
		args: ["-e", "process.stdin.resume(); setTimeout(() => process.exit(0), 20)"],
		...overrides,
	};
}

describe("process identity", () => {
	test("captures the platform start time of a live process", async () => {
		const identity = await getProcessIdentity(process.pid);
		expect(identity?.pid).toBe(process.pid);
		if (process.platform === "linux") expect(identity?.startTicks).toMatch(/^\d+$/);
		else expect(identity?.startTicks).toBeUndefined();
		if (process.platform === "darwin") expect(identity?.startTime).toMatch(/\d{2}:\d{2}:\d{2} \d{4}$/);
		expect(await isSameProcess(identity)).toBe(true);
		expect(await isSameProcess({ pid: 2_147_483_647, startTicks: "1" })).toBe(false);
	});
});

describe("job reconciliation", () => {
	if (process.platform === "darwin" || process.platform === "linux") {
		test("a reused PID ends a watch and cannot be cancelled as the original worker", async () => {
			const store = await root();
			const stale = process.platform === "linux"
				? { pid: process.pid, startTicks: "0" }
				: { pid: process.pid, startTime: "Thu Jan 1 00:00:00 1970" };
			expect(await isSameProcess(stale)).toBe(false);
			const watch = await createJob(metadata(store, { kind: "watch", watchedProcess: stale }), store);
			expect((await snapshotJob(watch)).status).toBe("completed");

			const data = metadata(store, { kind: "run" });
			const dir = await createJob(data, store);
			const state = { startedAt: data.createdAt, cancelViaFile: true };
			await writeFile(join(dir, "runner.json"), JSON.stringify({ ...state, ...await getProcessIdentity(process.pid) }));
			const job = (await listPendingJobs("session-a", store)).find((j) => j.dir === dir)!;
			expect(job.status).toBe("running");
			await writeFile(join(dir, "runner.json"), JSON.stringify({ ...state, ...stale }));
			await expect(cancelJob(job)).rejects.toThrow("not alive");
			expect(await pathExists(join(dir, "cancel-request.json"))).toBe(false);
			expect((await listPendingJobs("session-a", store)).find((j) => j.dir === dir)?.status).toBe("lost");
		});
	}

	test("leaves a live worker's terminal result for the worker to write", async () => {
		const store = await root();
		const data = metadata(store, { kind: "run" });
		const dir = await createJob(data, store);
		await writeFile(join(dir, "runner.json"), JSON.stringify({ pid: process.pid, startedAt: data.createdAt }));

		const job = await snapshotJob(dir);
		expect(job.status).toBe("running");
		await expect(cancelJob(job)).rejects.toThrow("legacy runner");
		expect(await writeResult(dir, {
			version: STORE_VERSION,
			jobId: data.id,
			status: "completed",
			completedAt: new Date().toISOString(),
			exitCode: 0,
		})).toBe(true);
		expect((await snapshotJob(dir)).status).toBe("completed");
	});

	test("reports a watched process running and then terminal exactly once", async () => {
		const store = await root();
		const child = spawn("node", ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		const watched = await getProcessIdentity(child.pid!);
		const data = metadata(store, { kind: "watch", watchedProcess: watched, command: undefined, args: undefined });
		const dir = await createJob(data, store);
		try {
			const [job] = await listPendingJobs("session-a", store);
			expect(job.status).toBe("running");
			await expect(cancelJob(job)).rejects.toThrow("observation-only");
		} finally {
			child.stdin.end();
			await closed;
		}
		const [first] = await listPendingJobs("session-a", store);
		const second = await snapshotJob(dir);
		expect(first.status).toBe("completed");
		expect(second.result).toEqual(first.result);
	});

	test("marks an absent dispatch runner lost after startup grace", async () => {
		const store = await root();
		const old = new Date(Date.now() - STARTUP_GRACE_MS - 1_000).toISOString();
		const data = metadata(store, { createdAt: old });
		const dir = await createJob(data, store);
		const snapshot = await snapshotJob(dir);
		expect(snapshot.status).toBe("lost");
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.summary).toContain("did not start");
	});
});

describe("exclusive durable commits", () => {
	test("publishes one complete winner under concurrent writes", async () => {
		const store = await root();
		const path = join(store, "winner.json");
		const outcomes = await Promise.all([
			exclusiveWriteJson(path, { winner: "a", payload: "x".repeat(10_000) }),
			exclusiveWriteJson(path, { winner: "b", payload: "y".repeat(10_000) }),
		]);
		expect(outcomes.filter(Boolean)).toHaveLength(1);
		const value = JSON.parse(await readFile(path, "utf8"));
		expect(["a", "b"]).toContain(value.winner);
		expect(value.payload).toHaveLength(10_000);
	});
});

describe("delivery claims", () => {
	test("allows one claimant and persists delivery once", async () => {
		const store = await root();
		const data = metadata(store);
		const dir = await createJob(data, store);
		const path = deliveryPath(dir, "session-a");
		expect(await claimDelivery(dir, "session-a", "one")).toBe(true);
		expect(await claimDelivery(dir, "session-a", "two")).toBe(false);
		expect(await markDelivered(dir, "session-a", "one")).toBe(true);
		const delivered = await readJson<any>(path);
		const inode = (await stat(path)).ino;
		expect(await markDelivered(dir, "session-a", "two")).toBe(false);
		expect(await stat(path)).toMatchObject({ ino: inode });
		expect(await readJson<any>(path)).toEqual(delivered);
		expect(await claimDelivery(dir, "session-a", "one")).toBe(false);
		expect(delivered?.state).toBe("delivered");
	});

	test("reclaims a stale claim only from a different extension instance", async () => {
		const store = await root();
		const data = metadata(store);
		const dir = await createJob(data, store);
		const old = new Date(Date.now() - DELIVERY_CLAIM_TTL_MS - 1_000);
		expect(await claimDelivery(dir, "session-a", "old", old)).toBe(true);
		expect(await claimDelivery(dir, "session-a", "old", new Date())).toBe(false);
		expect(await claimDelivery(dir, "session-a", "new", new Date())).toBe(true);
	});
});

describe("pending observation and gc", () => {
	test("createJob enqueues and markDelivered dequeues", async () => {
		const store = await root();
		const data = metadata(store);
		const dir = await createJob(data, store);
		expect(await pathExists(pendingMarkerPath("session-a", data.id, store))).toBe(true);
		expect((await listPendingJobs("session-a", store)).map((job) => job.metadata.id)).toEqual([data.id]);
		await markDelivered(dir, "session-a", "one");
		expect(await pathExists(pendingMarkerPath("session-a", data.id, store))).toBe(false);
		expect(await listPendingJobs("session-a", store)).toEqual([]);
	});

	test("gc deletes old delivered jobs and keeps the rest", async () => {
		const store = await root();
		const old = metadata(store);
		const recent = metadata(store);
		const undelivered = metadata(store);
		const running = metadata(store);
		const oldDir = await createJob(old, store);
		const recentDir = await createJob(recent, store);
		const undeliveredDir = await createJob(undelivered, store);
		const runningDir = await createJob(running, store);
		const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
		await writeResult(oldDir, { version: STORE_VERSION, jobId: old.id, status: "completed", completedAt: twoDaysAgo });
		await writeResult(recentDir, { version: STORE_VERSION, jobId: recent.id, status: "completed", completedAt: new Date().toISOString() });
		await writeResult(undeliveredDir, { version: STORE_VERSION, jobId: undelivered.id, status: "failed", completedAt: twoDaysAgo });
		await markDelivered(oldDir, "session-a", "one");
		await markDelivered(recentDir, "session-a", "one");
		expect(await gcJobs(store)).toBe(1);
		expect(await pathExists(oldDir)).toBe(false);
		expect(await pathExists(recentDir)).toBe(true);
		expect(await pathExists(undeliveredDir)).toBe(true);
		expect(await pathExists(runningDir)).toBe(true);
	});

	test("reconcileSession indexes legacy jobs without pending markers", async () => {
		const store = await root();
		const data = metadata(store);
		const dir = await createJob(data, store);
		await dequeuePending("session-a", data.id, store);
		expect(await listPendingJobs("session-a", store)).toEqual([]);
		await reconcileSession("session-a", store);
		expect((await listPendingJobs("session-a", store)).map((job) => job.metadata.id)).toEqual([data.id]);
		expect(await pathExists(dir)).toBe(true);
	});

	test("drops stale delivery temp files", async () => {
		const store = await root();
		const data = metadata(store);
		const dir = await createJob(data, store);
		const tmp = join(dir, "deliveries", ".session-a.json.1.deadbeef.tmp");
		await writeFile(tmp, "{}");
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await utimes(tmp, old, old);
		await removeStaleDeliveryFiles(dir);
		expect(await pathExists(tmp)).toBe(false);
	});
});

describe("output safety", () => {
	test("strips terminal and bidi controls while preserving text lines", () => {
		const raw = "ok\n\x1b[31mred\x1b[0m\n\x1b]777;notify;bad\x07tail\u202eevil\x00";
		const safe = sanitizeOutput(raw);
		expect(safe).toBe("ok\nred\ntailevil");
		expect(safe).not.toContain("\x1b");
	});

	test("keeps a bounded tail and advertises truncation", async () => {
		const store = await root();
		const path = join(store, "output.log");
		await writeFile(path, Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n"));
		const excerpt = await readOutputExcerpt(path, 1_000, 3);
		expect(excerpt.truncated).toBe(true);
		expect(excerpt.text).toContain("line-19");
		expect(excerpt.text).not.toContain("line-0\n");
		expect(excerpt.shownLines).toBe(3);
	});
});

describe("detached runner", () => {
	test("owns child output and commits one terminal result", async () => {
		const store = await root();
		const data = metadata(store, {
			args: [
				"-e",
				"let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{console.log('got:'+s);setTimeout(()=>process.exit(0),50)})",
			],
			prompt: "hello",
		});
		const dir = await createJob(data, store);
		const runnerPath = join(import.meta.dir, "..", "runner.mjs");
		const runner = spawn("node", [runnerPath, "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => {
			runner.once("error", reject);
			runner.once("close", (code) => code === 0 ? resolve() : reject(new Error(`runner exit ${code}`)));
		});
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("completed");
		expect(result?.exitCode).toBe(0);
		expect(await readFile(data.outputPath, "utf8")).toContain("got:hello");
	});

	test("runs a worker-owned command", async () => {
		const store = await root();
		const data = metadata(store, {
			kind: "run",
			command: "/bin/sh",
			args: ["-lc", "echo durable-run"],
			timeoutSeconds: 2,
			prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("completed");
		expect(await readFile(data.outputPath, "utf8")).toContain("durable-run");
	});

	test("times out worker-owned commands", async () => {
		const store = await root();
		const data = metadata(store, {
			kind: "run",
			command: "/bin/sh",
			args: ["-lc", "trap '' TERM; while :; do sleep 1; done"],
			timeoutSeconds: 0.1,
			prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("timeout");
		expect(result?.exitCode).toBe(124);
	});

	test("polls exit 10 until exit 0 fires", async () => {
		const store = await root();
		const counter = join(store, "counter");
		const command = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; [ $n -lt 3 ] && exit 10; echo fired`;
		const data = metadata(store, {
			kind: "check",
			command: "/bin/sh",
			args: ["-lc", command],
			timeoutSeconds: 3,
			intervalSeconds: 0.1,
			checkTimeoutSeconds: 1,
			prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("completed");
		expect(result?.attempts).toBe(3);
		expect(await readFile(data.outputPath, "utf8")).toContain("fired");
	});

	test("treats exit 20 as terminal polling failure", async () => {
		const store = await root();
		const data = metadata(store, {
			kind: "check", command: "/bin/sh", args: ["-lc", "echo terminal-failure; exit 20"],
			timeoutSeconds: 2, intervalSeconds: 0.1, checkTimeoutSeconds: 1, prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("failed");
		expect(result?.exitCode).toBe(20);
	});

	test("fails after three consecutive per-check timeouts", async () => {
		const store = await root();
		const data = metadata(store, {
			kind: "check", command: "/bin/sh", args: ["-lc", "sleep 5"],
			timeoutSeconds: 2, intervalSeconds: 0.05, checkTimeoutSeconds: 0.05, prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("failed");
		expect(result?.attempts).toBe(3);
	});

	test("times out a polling condition that stays pending", async () => {
		const store = await root();
		const data = metadata(store, {
			kind: "check", command: "/bin/sh", args: ["-lc", "exit 10"],
			timeoutSeconds: 0.8, intervalSeconds: 0.1, checkTimeoutSeconds: 1, prompt: undefined,
		});
		const dir = await createJob(data, store);
		const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], { stdio: "ignore" });
		await new Promise<void>((resolve, reject) => { runner.once("error", reject); runner.once("close", () => resolve()); });
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect(result?.status).toBe("timeout");
		expect((result?.attempts ?? 0) >= 2).toBe(true);
	});

	for (const kind of ["run", "check"] as const) {
		test(`cancels an active ${kind} via its job directory`, async () => {
			const store = await root();
			const data = metadata(store, {
				kind,
				args: ["-e", kind === "run" ? "setTimeout(() => {}, 10000)" : "process.exit(10)"],
				intervalSeconds: 30,
				timeoutSeconds: 10,
			});
			const dir = await createJob(data, store);
			const runner = spawn("node", [join(import.meta.dir, "..", "runner.mjs"), "--job", dir], {
				detached: true, stdio: "ignore",
			});
			const closed = new Promise<number | null>((resolve, reject) => {
				runner.once("error", reject);
				runner.once("close", resolve);
			});
			try {
				// For a check, wait until the first pending attempt has exited.
				for (let i = 0; i < 200; i++) {
					const state = await readJson<RunnerState>(join(dir, "runner.json"));
					if (state?.childPid && (kind === "run" || !(await isSameProcess({ pid: state.childPid })))) break;
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				const job = await snapshotJob(dir);
				expect(job.status).toBe("running");
				expect(job.runner?.childPid).toBeDefined();
				expect(job.runner).toMatchObject({ ...await getProcessIdentity(runner.pid!), cancelViaFile: true });
				expect(await cancelJob(job)).toContain("Cancellation requested");
				expect(await pathExists(join(dir, "cancel-request.json"))).toBe(true);
				expect(await closed).toBe(0);
				const result = (await snapshotJob(dir)).result;
				expect(result?.status).toBe("cancelled");
				if (kind === "check") expect(result?.attempts).toBe(1);
				expect(await isSameProcess({ pid: job.runner!.childPid! })).toBe(false);
			} finally {
				if (runner.exitCode === null && runner.signalCode === null) runner.kill();
				await closed;
			}
		}, 7000);
	}

	test("cancels the owned process group and records cancellation", async () => {
		const store = await root();
		const data = metadata(store, { args: ["-e", "setInterval(()=>console.log('alive'),20)"] });
		const dir = await createJob(data, store);
		const runnerPath = join(import.meta.dir, "..", "runner.mjs");
		const runner = spawn("node", [runnerPath, "--job", dir], {
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
			env: { ...process.env, PI_ASYNC_MONITOR_RUNNER_DEBUG: "1" },
		});
		let stderr = "";
		runner.stderr.on("data", (data) => stderr += data);
		for (let i = 0; i < 100 && !(await readJson(join(dir, "runner.json"))); i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
			runner.once("error", reject);
			runner.once("close", (code, signal) => resolve({ code, signal }));
		});
		process.kill(-runner.pid!, "SIGTERM");
		const outcome = await closed;
		const result = await readJson<JobResult>(join(dir, "result.json"));
		expect({ result: result?.status, outcome, stderr }).toMatchObject({ result: "cancelled", outcome: { signal: null } });
	});
});
