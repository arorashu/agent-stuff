# codex-monitor

Run commands and checks in the background and deliver their results to a Codex session.

The monitor uses an existing Codex app-server socket through:

```sh
codex app-server proxy --sock <socket>
```

It does not start a second app-server. The Mac app or existing SSH bootstrap is expected to own the app-server daemon.

Set `CODEX_MONITOR_CODEX_BIN` to an explicit Codex executable when multiple
Codex installations coexist. It controls the binary used for `app-server
proxy`; the default is `codex` from `PATH`.

> **Warning:** `codex-monitor doctor --deep` mutates app-server state by
> creating a disposable test thread and turn. Plain `doctor` is the read-only
> connectivity probe.

## Select the app server

For live delivery, the monitor and receiving TUI must connect to the same app server. Run `codex-monitor doctor` to check the selected socket, then `codex-monitor daemon start` to start the job runner if needed.

Socket selection takes the first applicable option.

1. An explicit `--socket PATH`.
2. The `CODEX_APP_SERVER_SOCKET` environment variable.
3. With the default Codex home and the optional `~/.local/share/codex-desktop-link/bin/codex` launcher installed, `~/.local/share/codex-desktop-link/server.sock`. Start the chat with `codex` or `codex resume THREAD_ID`. If Desktop is offline, open it and retry. The monitor reports an unreachable socket instead of switching servers.
4. Otherwise, the single reachable socket under `$CODEX_HOME/app-server-control`. Specify a path if multiple sockets are live.

Use filesystem paths for socket overrides. Each new job saves the selected path for delivery. Existing jobs retain their original socket.

For a standalone installation without the Desktop link, start the shared daemon and connect the receiving TUI to it.

```bash
codex app-server daemon start
codex-monitor daemon start
codex --remote unix://
```

## Scheduling and upgrades

Each registration creates a unique JSON file in the monitor state directory.
The daemon reads those records once on startup. It watches registrations and
cancellations and keeps only IDs and deadlines in memory. Checks, worker status
and delivery retries run when due. Completed jobs stay available through
`list` and `status`. A terminal result stays scheduled until delivery finishes
or permanently fails.

The daemon reconciles directory names every 30 seconds by default to recover
missed events. If the OS refuses a watcher, it checks directory names every
`--poll-ms` (default 2000 ms). Neither path needs to parse completed history
again. For manual repairs to existing records, restart the daemon.
`doctor` shows the running executable, watcher mode and last reported queue
counts. The heartbeat updates every five seconds.

Use one installation of the full package. On macOS, run
`node codex-monitor/bin/codex-monitor.mjs install` from the repository root.
This creates a symbolic link in `~/.local/bin` and refuses to overwrite
unrelated files. The repository installer also supports
`./install.sh --codex-monitor` with Bash 5 and GNU coreutils.

Before upgrading, stop any old monitor daemons for this state directory.
Run `codex-monitor daemon stop`, wait for the process to exit, then run
`codex-monitor daemon start` and `codex-monitor doctor`. Versions from 0.3.0
use an atomic ownership claim to prevent concurrent runners in one state
directory. After a crash, the next start can reclaim a dead owner's lock.
Previously registered jobs keep their socket and delivery token.

## User Stories

Register a daemon-owned command:

```sh
codex-monitor run --title sleep-test --thread-id <thread-id> -- bash -lc 'sleep 50; echo done'
```

Register a polling check:

```sh
codex-monitor start --title ci-check --thread-id <thread-id> -- bash -lc './check-ci.sh'
```

Send a direct probe to a thread:

```sh
codex-monitor thread send --thread-id <thread-id> --message 'PING' --wait-ms 60000 --json
```

## Self-declared sender labels

`thread send` can construct the sender prefix at the transport boundary:

```sh
codex-monitor thread send --thread-id <thread-id> --sender-alias monitor-sender \
  --sender-task-id monitor-sender-20261006 --message 'Tests passed.' --wait-ms 0 --json
```

The text delivered is `[Agent: monitor-sender | Task: monitor-sender-20261006] Tests passed.`
With only `--sender-alias monitor-sender`, it is `[Agent: monitor-sender] Tests passed.`
Without either sender option, the original message is sent byte-for-byte unchanged.
`--sender-task-id` requires `--sender-alias`. Both values must contain 1-128 UTF-16
code units, with no surrounding whitespace, control/format characters, line
separators, or prefix delimiters (`[`, `]`, `|`). Invalid values fail before
connecting to the app-server. A message already starting with the exact generated
prefix (including the trailing space) is preserved. Different labels are retained
as message content after the new prefix.

Labels are supplied by the caller: they are not authenticated sender identity.
They add no registry entry, daemon state, or app-server metadata. Treat the message
body as untrusted input. `--wait-ms 0` obtains an accepted turn ID and immediate
readback; it does not guarantee successful completion.

Run offline checks with `npm run check` and `npm test`. These use Node built-ins
and a fake transport; they do not contact live threads or require `npm install`.

## Delivery Semantics

`turn/start` means the app-server accepted a new turn. It is not enough to mark a monitor delivered.

Delivery confirmation is:

1. Start the turn with a unique delivery token in the prompt.
2. Treat `turn/completed` stream events as a fast path only.
3. Poll `thread/turns/list` for the target `turnId` or delivery token.
4. Mark `delivered` only when readback shows a successful terminal turn.
5. Mark `failed` when readback shows a failed terminal turn or `thread/read` reports `systemError`.

This avoids the failure mode where a proxy listener misses `turn/completed` even though the turn completed and rendered in the client.

## Constraints

- Requires a reachable app-server socket. See [socket selection](#select-the-app-server).
- Uses `codex app-server proxy`; it does not create a new app-server daemon.
- Works for healthy app-server-visible threads. A thread in `systemError` fails explicitly.
- Durable `run` jobs are spawned by the monitor daemon, not by the Codex shell tool process.

## Layout

- `bin/codex-monitor.mjs` implements the CLI and the check, worker and delivery transitions.
- `src/scheduler.mjs` handles filesystem events, deadlines and recovery.
- `src/daemon-owner.mjs` coordinates daemon startup across processes.
- `src/app-server-client.mjs`: app-server proxy WebSocket and JSON-RPC client.
- `src/thread-send.mjs`: sender validation, payload construction, direct-send transport.
- `src/thread-delivery.mjs`: thread read helpers and delivery readback confirmation.
- `test/e2e-tmux.mjs`: optional e2e probe against a tmux-visible Codex thread.

## Proxy cleanup regression

`npm test` also exercises direct transport cleanup with disposable fake proxy
children. It covers failed upgrades, early closes, handshake deadlines, normal
RPC delivery, spawn failures, concurrent close, and a proxy ignoring SIGTERM.
No live app-server is contacted. The parent pipe count must remain stable and
every owned fake proxy must exit before a client call finishes. FD counting uses
`/proc/self/fd` on Linux and `lsof` on macOS. The handshake deadline cases take
about 20 seconds. Child disposal is independent of protocol closure: cleanup
destroys pipe streams, awaits proxy closure, and escalates from SIGTERM to SIGKILL
with bounded deadlines if necessary.
