# pi-background

Background shell jobs for Pi. Starts long-running commands without blocking the agent, saves output to `.pi/tasks/<job-id>.log`, and delivers completion notices or an optional mid-run wake.

## Install

```sh
pi install <path to this directory>
```

## Tools and controls

- `pi-background`: starts a shell command in its own process group and returns its job id immediately. Supports `name`, `description`, `timeout` (`0.1` to `2147483.647` seconds), `wakeAfter` (wakes the agent once with the latest 4 KB / 40 lines if still running), `notifyOnCompletion` (default `true`), `triggerOnCompletion` (default `true`), and `surviveReload` (default `false`).
- `pi-background-cancel`: cancels a running job belonging to the current session by sending `SIGTERM` to its process group, then `SIGKILL` after a 2-second grace period (`SIGSTOP` then `SIGKILL` on macOS).
- `pi-background-list` and `pi-background-log`: read-only. The list shows this session's jobs, running first, with id, name, status and log path; the log (`jobId`, optional `tail` lines, default 100) returns one job's status, exit code and latest output (live while it runs), marked as untrusted command data. Use them for a quick look, not in a polling loop.
- Durable workers (pi-swarm workers, pi-teamwork tasks, the pi-orchestrator executor) get `pi-background` (`command`, optional `timeout`; returns a job id at once), `pi-background-log` (`jobId`, optional `tail` lines; returns status, exit code and the output tail), `pi-background-wait` (`jobId`, optional `timeout` seconds, default 600, max 3600, and `tail`; parks as a durable sleep without holding a process, then returns what the log tool returns, with a note if the job still runs) and `pi-background-cancel` (`jobId`). They are offered through `registerWorkerExtension` from `@minhtri2710/pi-durable-shared` (>= 3.0.0) when this extension loads, and withdrawn at `session_shutdown`. On `/reload` they stay registered for 5 seconds: the reloaded instance's registration replaces them without a gap, and when the reload disabled pi-background, they are withdrawn once that time passes. They run the same job machinery as the tools above, and a worker's `pi-background` call is gated like `bash` by pi-guards. Nothing wakes a worker when a job ends: it waits with `pi-background-wait`, which parks the call until the job ends or a timeout passes, and peeks with `pi-background-log`. Jobs are real processes of this Pi, so after a restart a worker that asks about a job gets "job not found (lost on restart)"; the job is never rerun. A worker sees only the jobs workers started in the current session, and the `/bg` pane lists them with the others.
- `/bg`, `ctrl+shift+j`, `ctrl+shift+k`: open an interactive pane showing this session's jobs, live output tail, scrolling (`PageUp`/`PageDown`, `Shift+Up`/`Shift+Down`, `G`/`End`), and cancel (`x`). While any job runs, the status bar displays `bg N running · /bg`.

## Storage and safety

- Logs are written with mode `0600` (`O_CREAT | O_EXCL | O_NOFOLLOW`) inside `<cwd>/.pi/tasks/` (with an automatic `*` `.gitignore`), capped at 50 MiB per log; retained jobs in memory are capped at 100 (finished jobs with undelivered completions are kept until delivered); dropping a job beyond 100 also deletes its log file. Starting a job prunes week-old `bg-*.log` files left behind in `.pi/tasks/`.
- Each job receives only the current session's `PI_*` environment variables (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`) and inherits the rest of Pi's process environment, matching Pi's `bash` tool.
- Each job's `PATH` starts with `<agent dir>/bin`, where Pi keeps the tools it downloads (`rg`, `fd`), so a job finds the same ones Pi's own tools use. On macOS a cancel stops the job's process group (`SIGSTOP`) before `SIGKILL`, so a shell cannot start its next command in between.
- Command output is treated as untrusted data and sanitized of control/format characters; running jobs of a session are killed when it ends: Pi exits, the session is switched or forked, or on `/reload` unless `surviveReload: true`. The cancel tool returns once the job has its final status and its log is closed.

Run checks with `npm run typecheck && npm test`.
