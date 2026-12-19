import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createScheduler } from "../src/scheduler.mjs";
import { claimDaemon } from "../src/daemon-owner.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "monitor-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const monitorsDir = join(root, "monitors");
  const cancelDir = join(root, "cancel");
  await mkdir(monitorsDir);
  await mkdir(cancelDir);
  return { root, monitorsDir, cancelDir };
}

test("history is read once, due work and missed events survive reconciliation", async (t) => {
  const dirs = await fixture(t);
  for (let i = 0; i < 910; i++) await writeFile(join(dirs.monitorsDir, i + ".json"), "{}");
  let now = 100;
  const calls = [];
  const errors = [];
  const scheduler = createScheduler({
    ...dirs, now: () => now, pollMs: 2000, onError: e => errors.push(e),
    processMonitor: async id => {
      calls.push(id);
      if (id === "1") return now + 100000;
      if (id === "2" && !errors.length) throw new Error("temporary");
      return null;
    },
  });
  await scheduler.tick();
  assert.equal(calls.length, 910);
  assert.equal(errors.length, 1);
  calls.length = 0;
  now += 2000;
  await scheduler.tick();
  assert.deepEqual(calls, ["2"]);
  calls.length = 0;
  for (let i = 0; i < 10; i++) {
    now += 2000;
    await scheduler.tick();
  }
  assert.deepEqual(calls, []);
  assert.equal(scheduler.stats().scans, 1);
  await writeFile(join(dirs.monitorsDir, "new.json"), "{}");
  await writeFile(join(dirs.monitorsDir, ".partial.tmp"), "{}");
  await writeFile(join(dirs.cancelDir, "1.cancel"), "");
  now += 30000;
  await scheduler.tick();
  assert.deepEqual(calls.sort(), ["1", "new"]);
  assert.equal(scheduler.stats().pending, 1);
});

test("a failed file watcher falls back to polling and stop wakes a sleeping daemon", { timeout: 4000 }, async (t) => {
  const dirs = await fixture(t);
  const errors = [];
  const scheduler = createScheduler({
    ...dirs, pollMs: 25, watchDir() { throw new Error("unavailable"); },
    onError: e => errors.push(e),
    async processMonitor(id) { assert.equal(id, "late"); scheduler.stop(); },
  });
  t.after(scheduler.stop);
  const run = scheduler.run();
  await new Promise(resolve => setTimeout(resolve, 100));
  await writeFile(join(dirs.monitorsDir, "late.json"), "{}");
  await run;
  assert.equal(errors.length, 2);
  assert.equal(scheduler.stats().degraded, true);
  assert.ok(scheduler.stats().scans > 1);
});

test("only one daemon owns a home, including simultaneous stale-owner recovery", async (t) => {
  const { root } = await fixture(t);
  const lock = join(root, "daemon.lock");
  await mkdir(lock);
  await writeFile(join(lock, "9999999-stale"), "");
  const claim = () => claimDaemon(root, pid => pid === process.pid);
  const results = await Promise.allSettled(Array.from({ length: 10 }, claim));
  const winners = results.filter(r => r.status === "fulfilled");
  assert.equal(winners.length, 1);
  await assert.rejects(claim(), /already running/);
  await winners[0].value();
  const release = await claim();
  await release();
});

test("cancellation received during a check takes priority over the next deadline", {timeout: 2000}, async t => {
  const dirs = await fixture(t);
  await writeFile(join(dirs.monitorsDir, "test.json"), "{}");
  const callbacks = new Map();
  const errors = [];
  let calls = 0;
  const scheduler = createScheduler({
    ...dirs, pollMs: 2000, onError: e => errors.push(e),
    watchDir(dir, callback) {
      callbacks.set(dir, callback);
      return { on() {}, close() { callbacks.delete(dir); } };
    },
    async processMonitor() {
      if (++calls === 1) {
        callbacks.get(dirs.monitorsDir)("rename", "test.json");
        callbacks.get(dirs.cancelDir)("rename", "test.cancel");
        return Date.now() + 60000;
      }
      scheduler.stop();
    },
  });
  t.after(scheduler.stop);
  await scheduler.run();
  assert.deepEqual(errors, []);
  assert.equal(calls, 2);
  assert.equal(callbacks.size, 0);
});
