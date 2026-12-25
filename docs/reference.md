# pi-background reference

For people who already use pi-background and want the details. New here? Start with the [README](../README.md).

## Words used here

- **Job**: a shell command running on its own, with an id that starts `bg-`.
- **Worker**: an agent started by another extension (pi-swarm, pi-teamwork, pi-orchestrator), with its own conversation.
- **Agent dir**: Pi's settings folder, normally `~/.pi/agent`.

## Slow commands run with bash

On macOS and Linux this replaces Pi's `bash` tool; Windows keeps Pi's own. It is Pi's bash tool, with the same description, parameters, output schema, truncation, full-output file, exit codes, `PI_*` environment, `shellPath`/`shellCommandPrefix` settings, streaming and renderers, except for what happens at the timeout.

Every call has one: `timeout` when the call gives it, `bashTimeout` of `<agent dir>/pi-background.json` otherwise (seconds, default `120`, read at load; a value that is not a number above 0 stops the extension from loading and names the file). A command still running when it passes is not killed: it becomes a pi-background job, listed by `/bg` and `pi-background-list`, with its output so far and all later output in `.pi/tasks/<job-id>.log` (if Pi could not save a long output so far, the log says so and starts with the latest of it), a completion notice like any job's, and cancel with `pi-background-cancel`.

The call returns at once with the output so far, a note naming the job, its log and how to read and cancel it, and `background_job_id`/`background_log_path` in place of `exit_code` in its structured result; it is not an error. Esc on a call that still waits kills the command's whole process group, as Pi's bash does; once moved, the job follows the rules below (killed when its session ends unless reloaded with `surviveReload`, which a moved job does not set).

Output pipes stay open and drained after the call returns, so a process the command left running with `&` (a dev server, say) keeps writing without dying of `SIGPIPE`; it lives on outside any job, as with Pi's bash.

## Tools

`pi-background`: starts a shell command in its own process group and returns its job id immediately. Supports `name`, `description`, `timeout` (`0.1` to `2147483.647` seconds), `wakeAfter` (wakes the agent once with the latest 4 KB / 40 lines if still running), `notifyOnCompletion` (default `true`), `triggerOnCompletion` (default `true`), and `surviveReload` (default `false`).

`pi-background-cancel`: cancels a running job belonging to the current session by sending `SIGTERM` to its process group, then `SIGKILL` after a 2-second grace period (`SIGSTOP` then `SIGKILL` on macOS).

`pi-background-list` and `pi-background-log`: read-only. The list shows this session's jobs, running first, with id, name, status and log path; the log (`jobId`, optional `tail` lines, default 100) returns one job's status, exit code and latest output (live while it runs), marked as untrusted command data.

Use them for a quick look, not in a polling loop.

## Session tree

A job's result belongs to the branch it was started on: the launch records the session's leaf, and the completion is sent only while the session is on a branch that contains it (a compaction changes nothing), when Pi is idle or inside a run. Back on such a branch it may start a turn by itself. A busy session (compacting, or summarizing for `/tree`) is tried again every second. When two branches both contain the launch, the one that is current first gets the result, once.

A result that waits for its branch is announced once in a notification, and counted in the status line. `pi-background-list`, `pi-background-log` and `/bg` show it from any branch without delivering it. A `wakeAfter` reminder that falls due on another branch is dropped.

A completion sent into a running turn waits in Pi's queue and counts as delivered once the session holds its message. When a quit drops the queue, it is delivered on reopening. When an abort or the user takes it out of the queue, it is sent again after the next run that ends without an abort. A queue that an abort keeps is Pi's: a `/tree` before the next run lets Pi enter the message on the branch that run is on.

When the session is left (Pi exits, a switch or a fork), undelivered completions are written to the session as entries the model does not see, together with a notice for each job stopped by it; a reload writes the stop notices only. They are delivered when the session is resumed, on the branch each job was started on. A stop notice never starts a turn.

## Jobs screen

`/bg`, `ctrl+shift+j`, `ctrl+shift+k`: open an interactive pane showing this session's jobs, live output tail, scrolling (`PageUp`/`PageDown`, `Shift+Up`/`Shift+Down`, `G`/`End`), and cancel (`x`). While any job runs or a result waits for its branch, the status bar displays `bg N running · M waiting on another branch · /bg`, leaving out a part that is zero.

## Workers

Durable workers (pi-swarm workers, pi-teamwork tasks, the pi-orchestrator executor) get `pi-background` (`command`, optional `timeout`; returns a job id at once), `pi-background-log` (`jobId`, optional `tail` lines; returns status, exit code and the output tail), `pi-background-wait` (`jobId`, optional `timeout` seconds, default 600, max 3600, and `tail`; parks as a durable sleep without holding a process, then returns what the log tool returns, with a note if the job still runs) and `pi-background-cancel` (`jobId`). They are offered through `registerWorkerExtension` from `@minhtri2710/pi-durable-shared` when this extension loads, and withdrawn at `session_shutdown`.

On `/reload` they stay registered for a minute: the reloaded instance's registration replaces them without a gap, and when the reload disabled pi-background, they are withdrawn once that time passes. They run the same job machinery as the tools above, and a worker's `pi-background` call is gated like `bash` by pi-guards.

Nothing wakes a worker when a job ends: it waits with `pi-background-wait`, which parks the call until the job ends or a timeout passes, and peeks with `pi-background-log`. Jobs are real processes of this Pi, so after a restart a worker that asks about a job gets "job not found"; the job is never rerun.

Cancelling a job that already ended returns its final status, not an error. A worker sees only the jobs workers started in the current session, and the `/bg` pane lists them with the others.

## Logs and limits

Logs are written with mode `0600` (`O_CREAT | O_EXCL | O_NOFOLLOW`) inside `<cwd>/.pi/tasks/` (with an automatic `*` `.gitignore`), capped at 50 MiB per log; retained jobs in memory are capped at 100 (finished jobs with undelivered completions are kept until delivered); dropping a job beyond 100 also deletes its log file. Starting a job prunes week-old `bg-*.log` files left behind in `.pi/tasks/`.

## Environment and cleanup

Each job receives only the current session's `PI_*` environment variables (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`) and inherits the rest of Pi's process environment, matching Pi's `bash` tool.

Each job's `PATH` starts with `<agent dir>/bin`, where Pi keeps the tools it downloads (`rg`, `fd`), so a job finds the same ones Pi's own tools use. On macOS a cancel stops the job's process group (`SIGSTOP`) before `SIGKILL`, so a shell cannot start its next command in between.

Command output is treated as untrusted data and sanitized of control/format characters; running jobs of a session are killed when it ends: Pi exits, the session is switched or forked, or on `/reload` unless `surviveReload: true`. The cancel tool returns once the job has its final status and its log is closed.

## Working on pi-background

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test`.
