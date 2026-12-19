import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const cli = fileURLToPath(new URL("../bin/codex-monitor.mjs", import.meta.url));
const loader = new URL("./fixtures/fake-transport-loader.mjs", import.meta.url).href;
const registration = `import { register } from 'node:module'; register(${JSON.stringify(loader)});`;
const base = ["--import", `data:text/javascript,${encodeURIComponent(registration)}`, cli];

async function until(fn) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(25);
  }
  assert.fail("Timed out waiting for " + fn);
}

test("real daemon recovers accepted delivery, discovers work, cancels and restarts without replay", { timeout: 30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "monitor-cli-"));
  const home = join(root, "state");
  const turns = join(root, "turns");
  const env = { HOME: root, PATH: process.env.PATH, CODEX_MONITOR_HOME: home,
    CODEX_APP_SERVER_SOCKET: join(root, "fake.sock"), TEST_TURNS: turns };
  const options = { env, cwd: root, encoding: "utf8" };
  const file = id => join(home, "monitors", id + ".json");
  const state = id => JSON.parse(readFileSync(file(id), "utf8"));
  function call(...args) {
    const result = spawnSync(process.execPath, [...base, ...args], { ...options, timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  let daemon;
  let errors = "";
  async function start() {
    daemon = spawn(process.execPath, [...base, "daemon", "run"], options);
    daemon.stderr.on("data", data => { errors += data; });
    await until(() => {
      try { return JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).pid === daemon.pid; }
      catch { return false; }
    });
  }
  async function stop(signal) {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode) return;
    const exited = once(daemon, "exit");
    daemon.kill(signal);
    await exited;
  }
  t.after(async () => {
    await stop("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(home, "monitors"), { recursive: true });
  writeFileSync(file("old"), JSON.stringify({ id: "old", monitor_state: "success", delivery_state: "delivered" }));
  writeFileSync(file("readback"), JSON.stringify({ id: "readback", monitor_state: "success", delivery_state: "accepted",
    delivery: { token: "known", turn_id: "existing-turn" }, thread_id: "already-sent" }));
  writeFileSync(file("expired"), JSON.stringify({ id: "expired", kind: "run", monitor_state: "pending",
    delivery_state: "none", thread_id: "expired", expires_at_ms: Date.now() - 1000, next_run_at_ms: Date.now() + 60000 }));
  await start();
  await until(() => state("expired").delivery_state === "delivered");
  assert.equal(state("expired").monitor_state, "timeout");
  assert.equal(state("expired").worker_wrapper_pid, undefined);
  await until(() => state("readback").delivery_state === "delivered");
  function submit(kind, title, code, interval = "0.4") {
    const result = call(kind, "--thread-id", title, "--title", title, "--interval", interval, "--", process.execPath, "-e", code);
    return result.match(/registered (\S+)/)[1];
  }
  const check = submit("start", "check", "process.exit(0)");
  const run = submit("run", "worker", "console.log('local only')");
  const pending = submit("start", "cancelled", "process.exit(10)", "600");
  await until(() => state(pending).attempts >= 1);
  call("cancel", pending);
  await until(() => state(pending).monitor_state === "cancelled");
  await until(() => state(check).delivery_state === "delivered" && state(run).delivery_state === "delivered");
  await stop("SIGKILL");
  await start();
  const resumed = submit("start", "restart", "process.exit(20)");
  await until(() => state(resumed).delivery_state === "delivered");
  assert.equal(state(resumed).monitor_state, "failure");
  assert.deepEqual(readFileSync(turns, "utf8").trim().split("\n").sort(), ["check", "expired", "restart", "worker"]);
  assert.equal(JSON.parse(call("list", "--json")).length, 7);
  assert.equal(JSON.parse(call("doctor", "--json")).daemon.executable, cli);
  await stop("SIGTERM");
  assert.equal(daemon.exitCode, 0);
  // macOS sandboxes can deny FSEvents even when the directory is readable.
  for (const line of errors.split("\n").filter(s => s.startsWith("daemon error:"))) {
    assert.match(line, /(?:EPERM|EMFILE|ENOSPC).*watch/);
  }
});
