import { mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Acquire by atomically renaming a non-empty directory. A live owner's
// directory cannot be replaced. Reapers only unlink the precise stale token
// they observed, even if another contender already took over.
export async function claimDaemon(stateDir, alive) {
  const lock = join(stateDir, "daemon.lock");
  const candidate = await mkdtemp(join(stateDir, ".owner-"));
  const token = process.pid + "-" + basename(candidate);
  try {
    await writeFile(join(candidate, token), "", { mode: 0o600 });
    for (;;) {
      try {
        await rename(candidate, lock);
        return async () => unlink(join(lock, token));
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY"].includes(err.code)) throw err;
      }
      const owners = await readdir(lock);
      if (owners.length > 1) throw new Error("invalid daemon lock");
      if (!owners.length) continue;
      const [owner] = owners;
      const pid = Number(owner.split("-")[0]);
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid daemon owner");
      if (alive(pid)) throw new Error("daemon already running pid=" + pid);
      await unlink(join(lock, owner)).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
    }
  } finally {
    await rm(candidate, { recursive: true, force: true });
  }
}
