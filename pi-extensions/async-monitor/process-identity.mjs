import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function isAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

// Shared by the standalone Node runner and Pi. Job creation time is not process birth time.
export async function readIdentity(pid) {
	if (!isAlive(pid)) return undefined;
	try {
		if (process.platform === "linux") {
			const raw = await readFile(`/proc/${pid}/stat`, "utf8");
			// The command may contain spaces and ')'. Field 22 is index 19 after it.
			const end = raw.lastIndexOf(")");
			if (end >= 0) return { pid, startTicks: raw.slice(end + 1).trim().split(/\s+/)[19] };
		} else if (process.platform === "darwin") {
			// lstart has second precision. Keep it stable across locales and time zones.
			const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
				env: { LC_ALL: "C", TZ: "UTC" },
				timeout: 1_000,
			});
			const startTime = stdout.trim().replace(/\s+/g, " ");
			if (startTime) return { pid, startTime };
		}
	} catch {
		// A failed lookup alone must never cause a permanent lost/completed result.
	}
	return isAlive(pid) ? { pid } : undefined;
}
