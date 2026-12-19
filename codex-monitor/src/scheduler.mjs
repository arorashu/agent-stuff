import { watch } from "node:fs";
import { readdir } from "node:fs/promises";

// Registrations have unique, immutable IDs. The JSON files are authoritative.
// Keep only IDs and deadlines here, never a command, its environment or output.
export function createScheduler({ monitorsDir, cancelDir, pollMs, processMonitor,
  onError, watchDir = watch, now = Date.now }) {
  const known = new Set();
  const due = new Map();
  const watchers = [];
  let rescanAt = 0;
  let degraded = false;
  let wake;
  let stopped = false;
  let scans = 0;
  let inFlight = 0;

  function enqueue(id, cancel) {
    if (!id || id === "." || id === ".." || id.includes("/")) return;
    // Writes made by the daemon also generate events. Only a registration or
    // cancel request should interrupt the current deadline.
    if (!cancel && known.has(id)) return;
    if (!cancel) known.add(id);
    due.set(id, 0);
    wake?.();
  }

  function observe(dir, suffix, cancel) {
    const failed = (err) => {
      degraded = true;
      rescanAt = 0;
      wake?.();
      onError(err);
    };
    try {
      const watcher = watchDir(dir, (_event, name) => {
        if (!name) {
          rescanAt = 0;
          wake?.();
        } else if (name.endsWith(suffix)) {
          enqueue(name.slice(0, -suffix.length), cancel);
        }
      });
      watcher.on("error", failed);
      watchers.push(watcher);
    } catch (err) {
      failed(err);
    }
  }

  async function scan() {
    // Install watchers first, then reconcile. Dropped events never strand a
    // job. Fallback examines directory entries, not all the historical JSON.
    rescanAt = now() + (degraded ? pollMs : Math.min(30000, 15 * pollMs));
    scans++;
    for (const name of await readdir(monitorsDir)) {
      if (name.endsWith(".json")) enqueue(name.slice(0, -5), false);
    }
    for (const name of await readdir(cancelDir)) {
      if (name.endsWith(".cancel")) enqueue(name.slice(0, -7), true);
    }
  }

  async function tick() {
    if (now() >= rescanAt) {
      try {
        await scan();
      } catch (err) {
        rescanAt = now() + pollMs;
        onError(err);
      }
    }
    // Snapshot so reinsertion cannot run the same ID twice in one pass.
    for (const id of [...due.keys()]) {
      if (stopped) break;
      if (due.get(id) > now()) continue;
      due.delete(id);
      inFlight++;
      try {
        const next = await processMonitor(id);
        // A cancellation may have arrived while we awaited a check.
        if (next != null && !due.has(id)) due.set(id, next);
      } catch (err) {
        onError(err);
        if (!due.has(id)) due.set(id, now() + pollMs);
      } finally {
        inFlight--;
      }
    }
  }

  function stop() {
    stopped = true;
    wake?.();
  }

  async function run() {
    observe(monitorsDir, ".json", false);
    observe(cancelDir, ".cancel", true);
    try {
      while (!stopped) {
        await tick();
        if (stopped) break;
        let deadline = rescanAt;
        for (const when of due.values()) deadline = Math.min(deadline, when);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, deadline - now()));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    } finally {
      for (const watcher of watchers) watcher.close();
    }
  }

  return { run, stop, tick, stats: () => ({ known: known.size, pending: due.size + inFlight, scans, degraded }) };
}
