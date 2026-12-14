import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/codex-monitor.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/cleanup-proxy.mjs", import.meta.url));

test("doctor selects the receiving server without contacting a real Codex instance", (t) => {
  const home = mkdtempSync(join(tmpdir(), "monitor-discovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const link = join(home, ".local/share/codex-desktop-link");
  const desktop = join(link, "server.sock");
  const standalone = join(home, ".codex/app-server-control/app-server-control.sock");
  const alternate = join(home, "other");
  const other = join(alternate, "app-server-control/other.sock");
  const proxy = join(home, "fake-codex");
  // Only the files created below are reachable through this fake proxy.
  writeFileSync(proxy, '#!/bin/sh\n[ "$3" = --sock ] && [ -f "$4" ] || exit 1\nexec "$NODE" "$FIXTURE" normal\n', { mode: 0o700 });
  function touch(path) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  function doctor(extra = {}, args = []) {
    return spawnSync(process.execPath, [cli, "doctor", "--json", ...args], {
      env: { HOME: home, NODE: process.execPath, FIXTURE: fixture, CODEX_MONITOR_CODEX_BIN: proxy, ...extra },
      encoding: "utf8", timeout: 10000,
    });
  }
  function check(expected, extra, args) {
    const result = doctor(extra, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).socket, expected);
  }
  touch(standalone);
  check(standalone);
  touch(join(link, "bin/codex"));
  const offline = doctor();
  assert.equal(offline.status, 1);
  assert.ok(offline.stderr.includes(desktop));
  touch(desktop);
  check(desktop);
  check(desktop, { CODEX_HOME: join(home, ".codex") });
  check(standalone, { CODEX_APP_SERVER_SOCKET: standalone });
  check(desktop, { CODEX_APP_SERVER_SOCKET: standalone }, ["--socket", desktop]);
  touch(other);
  check(other, { CODEX_HOME: alternate });
});
