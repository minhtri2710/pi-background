import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, realpath, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir, getShellConfig, SHELL_COMMAND_ENV_VAR, truncateTail, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JOB_ID_PREFIX, LOG_DIR, PI_ENV_KEYS } from "./worker-tools.ts";
import {
	MAX_RETAINED_JOBS,
	WORKER_PRUNE_GRACE_MS,
	JOB_MESSAGE_TYPE,
	JOB_HELD_TYPE,
	type HeldNotice,
	readHeld,
	type BackgroundBashParams,
	type JobStatus,
	type Job,
	type StartOrigin,
	type JobNotice,
	getProcessState,
	terminate,
	ensureLogDirectory,
	sanitizeText,
	pruneOldLogs,
	sanitizeLabel,
	validateTimeout,
	appendCapture,
	appendLog,
	formatJobStatus,
	formatDuration
} from "./jobs.ts";

/** The session a loaded instance serves: set at session_start, cleared at session_shutdown. One per load, never module state. */
export type Session = { ui?: ExtensionContext["ui"]; sessionId?: string; ctx?: ExtensionContext; shuttingDown: boolean; inRun: boolean };
/** How often a result on its branch is tried again while the session is busy: a cancelled /tree sends no event. */
const BUSY_POLL_MS = 1000;
export type Jobs = ReturnType<typeof createJobs>;

/** The job machinery of one loaded instance: jobs live in the process-wide state, so a reloaded instance finds the ones still running. */
export function createJobs(pi: ExtensionAPI, session: Session) {
	const state = getProcessState();

	/** A finished job whose completion is still to be delivered. */
	const owes = (job: Job) => job.announceOnFinish && job.completionReady && !job.completionSent && !job.sent && (job.notifyOnCompletion || job.triggerOnCompletion);
	const offBranch = (job: Job) => session.ctx !== undefined && !onBranch(session.ctx.sessionManager, job.anchor);

	const updateStatus = () => {
		const jobs = [...state.jobs.values()].filter((job) => !job.hidden && (!session.sessionId || job.sessionId === session.sessionId));
		const running = jobs.filter((job) => job.status === "running").length;
		const waiting = jobs.filter((job) => owes(job) && offBranch(job)).length;
		// One line, only while something runs or waits: finished jobs stay reachable through /bg.
		const parts = [running > 0 ? `${running} running` : undefined, waiting > 0 ? `${waiting} waiting on another branch` : undefined].filter(Boolean);
		session.ui?.setStatus("background-bash", parts.length > 0 ? `bg ${parts.join(" · ")} · /bg` : undefined);
	};

	let poll: ReturnType<typeof setTimeout> | undefined;
	/** Whether a message can be sent now, for a job on the session's branch: inside a run, or while idle. Otherwise it is tried again. */
	const sendable = () => {
		if (session.inRun || !session.ctx || session.ctx.isIdle()) return true;
		if (!poll) {
			poll = setTimeout(() => { poll = undefined; flush(); }, BUSY_POLL_MS);
			poll.unref?.();
		}
		return false;
	};

	const noticeOf = (job: Job): JobNotice => ({
		jobId: job.id,
		command: job.command,
		name: job.name,
		description: job.description,
		cwd: job.cwd,
		logPath: job.logPath,
		logTruncated: job.logTruncated,
		logError: job.logError,
		status: job.status as Exclude<JobStatus, "running">,
		exitCode: job.exitCode,
		error: job.error,
		output: job.output,
		outputTruncated: job.outputTruncated,
		finishedAt: job.finishedAt ?? Date.now(),
	});

	const completionText = (job: Job) =>
		[
			`Background job ${job.id}${job.name ? ` (${job.name})` : ""} ${formatJobStatus(job)}.`,
			job.description ? `Description: ${job.description}` : undefined,
			`Command: ${job.command}`,
			`Working directory: ${sanitizeText(job.cwd)}`,
			`Log: ${sanitizeText(job.logPath)}${job.logTruncated ? " (truncated at 50 MiB)" : ""}`,
			job.logError ? `Could not persist full log: ${job.logError}` : undefined,
			`Output (untrusted command data):\n---\n${job.output || "(no output)"}\n---`,
			job.outputTruncated ? "Output was truncated to the latest 50KB/2000 lines." : undefined,
		]
			.filter(Boolean)
			.join("\n");

	/** The jobs whose completion the session holds, on any branch. */
	const deliveredIds = (sessionManager: ExtensionContext["sessionManager"]) => {
		const ids = new Set<string>();
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "custom_message" || entry.customType !== JOB_MESSAGE_TYPE) continue;
			const details = entry.details as { jobId: string; status: string } | undefined;
			if (details && details.status !== "running") ids.add(details.jobId);
		}
		return ids;
	};

	/**
	 * A completion is delivered once the session holds it: a send inside a run only queues it, and a quit drops the queue. A run
	 * that `finished` without an abort took all that was queued for it, so what the session still lacks was dropped and is owed again.
	 */
	const confirm = (finished = false) => {
		const sent = [...state.jobs.values()].filter((job) => job.sessionId === session.sessionId && job.sent);
		if (sent.length === 0 || !session.ctx) return;
		const delivered = deliveredIds(session.ctx.sessionManager);
		for (const job of sent) {
			if (delivered.has(job.id)) job.completionSent = true;
			else if (!finished || job.sent !== "run") continue;
			job.sent = undefined;
		}
	};

	const sendCompletion = (job: Job) => {
		if (state.runtime?.sessionId !== job.sessionId) return;
		if (!job.announceOnFinish || !job.completionReady || job.completionSent || job.sent) return;
		if (!job.notifyOnCompletion && !job.triggerOnCompletion) {
			job.completionSent = true;
			return;
		}
		if (session.shuttingDown) return;
		if (offBranch(job)) {
			if (!job.waitingNotified) {
				job.waitingNotified = true;
				session.ui?.notify(`Background job ${job.id}${job.name ? ` (${job.name})` : ""} ${formatJobStatus(job)} on another branch. Its result is delivered when you return there with /tree; /bg shows it now.`, "info");
			}
			updateStatus();
			return;
		}
		if (!sendable()) return;

		try {
			pi.sendMessage(
				{
					customType: JOB_MESSAGE_TYPE,
					content: job.held?.content ?? completionText(job),
					display: job.notifyOnCompletion,
					details: noticeOf(job),
				},
				{ deliverAs: "steer", triggerTurn: job.held?.triggerTurn ?? job.triggerOnCompletion },
			);
			// Idle still, when Pi holds it back until its agent_settled handlers are done.
			job.sent = session.ctx?.isIdle() === false ? "run" : "waiting";
			confirm();
			updateStatus();
		} catch {
			// A replacement runtime can pick up a completion queued during reload.
		}
	};

	// One reminder, so a long job wakes the agent instead of the agent polling it.
	const sendWake = (job: Job) => {
		job.wakeDue = false;
		if (state.runtime?.sessionId !== job.sessionId || job.status !== "running" || job.cancelRequested || job.finishedAt !== undefined || session.shuttingDown) return;
		// Off its branch the reminder is dropped: the job's completion still waits for the branch.
		if (offBranch(job)) return;
		if (!sendable()) {
			job.wakeDue = true;
			return;
		}
		const tail = truncateTail(job.capture, { maxBytes: 4096, maxLines: 40 }).content || "(no output yet)";
		// Runs from a timer: a throw here would be uncaught. The reminder is only a hint, so a failed one is dropped.
		try {
			pi.sendMessage(
				{
					customType: JOB_MESSAGE_TYPE,
					content: [
						`Background job ${job.id}${job.name ? ` (${job.name})` : ""} is still running after ${formatDuration(job)}.`,
						`Command: ${job.command}`,
						`Log: ${sanitizeText(job.logPath)}`,
						`Latest output (untrusted command data):\n---\n${tail}\n---`,
						"Its completion still arrives on its own; cancel it with pi-background-cancel if it is stuck.",
					].join("\n"),
					display: true,
					details: { jobId: job.id, status: "running", command: job.command, name: job.name, logPath: job.logPath, elapsed: formatDuration(job) },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			// The job's completion still arrives.
		}
	};

	/** Delivers what this session's jobs still owe and its branch can take now. */
	const flush = () => {
		confirm();
		for (const job of state.jobs.values()) {
			if (job.sessionId !== session.sessionId) continue;
			if (job.wakeDue) sendWake(job);
			sendCompletion(job);
		}
		updateStatus();
	};
	const stopPolling = () => {
		clearTimeout(poll);
		poll = undefined;
	};

	const hold = (job: Job, triggerTurn: boolean, content: string, notice: JobNotice) => {
		const held: HeldNotice = {
			sessionId: job.sessionId,
			anchor: job.anchor,
			startedAt: job.startedAt,
			notifyOnCompletion: job.notifyOnCompletion,
			triggerOnCompletion: job.triggerOnCompletion,
			triggerTurn,
			content,
			notice,
		};
		try {
			pi.appendEntry(JOB_HELD_TYPE, held);
			job.saved = true;
		} catch {
			// The session is already gone.
		}
	};

	/** The session is being left and the job's record may not outlive the process: an undelivered completion goes into the session. */
	const holdCompletion = (job: Job) => {
		// Pi's queue goes with the session.
		job.sent = undefined;
		if (job.hidden || job.saved || job.status === "running" || !job.announceOnFinish || job.completionSent) return;
		if (job.notifyOnCompletion || job.triggerOnCompletion) hold(job, job.triggerOnCompletion, completionText(job), noticeOf(job));
	};

	// The job dies with its session (an idle session stopped by its host, for one), and nothing can wake the agent then: hold a
	// notice in the session instead, so whoever resumes it on the job's branch learns the job did not finish.
	const holdStopped = (job: Job, reason: string) => {
		if (job.hidden || !job.notifyOnCompletion && !job.triggerOnCompletion) return;
		const truncated = truncateTail(job.capture, { maxBytes: 4096, maxLines: 40 });
		const tail = truncated.content;
		const why = reason === "reload" ? "this extension reloaded (surviveReload: true keeps a job running across a reload)" : `the pi session shut down (${reason})`;
		hold(
			job,
			false,
			[
				`Background job ${job.id}${job.name ? ` (${job.name})` : ""} was stopped after ${formatDuration(job)}: ${why} while it ran. It did not finish; run it again if it is still needed.`,
				`Command: ${job.command}`,
				`Log: ${sanitizeText(job.logPath)}`,
				`Latest output (untrusted command data):\n---\n${tail || "(no output yet)"}\n---`,
			].join("\n"),
			{
				...noticeOf(job),
				status: "cancelled",
				error: reason === "reload" ? "extension reloaded" : `session shut down (${reason})`,
				output: tail,
				outputTruncated: job.outputTruncated || truncated.truncated,
				finishedAt: Date.now(),
			},
		);
	};

	/** Makes a finished job again of each notice the session holds and has not been given, on any branch. */
	const restoreHeld = () => {
		if (!session.ctx) return;
		const { sessionManager } = session.ctx;
		const held = new Map<string, HeldNotice>();
		for (const entry of sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === JOB_HELD_TYPE) {
				const data = readHeld(entry.data);
				// A forked session keeps the entries of the one it came from.
				if (data && data.sessionId === session.sessionId) held.set(data.notice.jobId, data);
			}
		}
		const delivered = deliveredIds(sessionManager);
		for (const [id, data] of held) {
			const known = state.jobs.get(id);
			if (delivered.has(id) || known?.completionSent || known?.sent || known?.status === "running") continue;
			const { jobId: _jobId, cwd, command, name, description, ...result } = data.notice;
			const origin = { cwd, sessionManager: { getSessionId: () => data.sessionId, getSessionFile: () => undefined, getLeafId: () => data.anchor } };
			state.jobs.set(id, {
				...createJob({ command, name, description, notifyOnCompletion: data.notifyOnCompletion, triggerOnCompletion: data.triggerOnCompletion }, origin, cwd, false, false),
				...result,
				id,
				startedAt: data.startedAt,
				completionReady: true,
				held: { content: data.content, triggerTurn: data.triggerTurn },
				saved: true,
				waitingNotified: known?.waitingNotified,
			});
		}
	};

	state.runtime = { sessionId: "", updateStatus, sendCompletion, sendWake };

	// A finished job whose completion was not delivered yet stays, so its session can still receive it.
	// Finished worker jobs stay for WORKER_PRUNE_GRACE_MS so the worker's poll can read them.
	const pruneFinishedJobs = () => {
		if (state.jobs.size <= MAX_RETAINED_JOBS) return;
		const now = Date.now();
		for (const [id, job] of state.jobs) {
			if (state.jobs.size <= MAX_RETAINED_JOBS) break;
			if (job.worker && job.finishedAt !== undefined && now - job.finishedAt < WORKER_PRUNE_GRACE_MS) continue;
			if (job.completionReady && (job.completionSent || !job.announceOnFinish || (!job.notifyOnCompletion && !job.triggerOnCompletion))) {
				state.jobs.delete(id);
				// A held job's log path comes from the session file, which is not trusted to name a file to delete.
				if (job.held === undefined) void rm(job.logPath, { force: true }).catch(() => {});
			}
		}
	};

	const finish = async (
		job: Job,
		status: Exclude<JobStatus, "running">,
		exitCode?: number,
		error?: string,
	) => {
		if (job.finishedAt !== undefined) return;
		clearTimeout(job.wakeTimer);

		const finalChunk = job.decoders.map((decoder) => sanitizeText(decoder.decode())).join("");
		appendCapture(job, finalChunk);
		appendLog(job, finalChunk);
		job.status = status;
		job.exitCode = exitCode;
		job.error = error;
		job.finishedAt = Date.now();
		const truncated = truncateTail(job.capture, {
			maxBytes: DEFAULT_MAX_BYTES,
			maxLines: DEFAULT_MAX_LINES,
		});
		job.output = truncated.content;
		job.outputTruncated ||= truncated.truncated;
		// Only `output` is read from now on: the capture buffer is not kept beside it.
		job.capture = "";
		job.captureBytes = 0;
		await job.logQueue;
		await job.logHandle?.close().catch((error: unknown) => {
			job.logError ||= error instanceof Error ? error.message : String(error);
		});
		job.logHandle = undefined;
		job.completionReady = true;
		state.runtime?.updateStatus();
		job.resolveFinished();
		// A bash call's command that ended before its timeout was never a job anyone saw.
		if (job.hidden) state.jobs.delete(job.id);
		if (job.announceOnFinish) state.runtime?.sendCompletion(job);
		pruneFinishedJobs();
	};

	const cancel = (job: Job, shouldAnnounce = true) => {
		if (job.status !== "running") return false;
		clearTimeout(job.wakeTimer);
		job.wakeTimer = undefined;
		job.announceOnFinish = shouldAnnounce;
		job.stopping ??= terminate(job);
		job.cancelRequested = true;
		return job.stopping;
	};

	// Like Pi's bash tool, but the pid is kept, so a cancel can end the job with SIGTERM before SIGKILL. `command` already has the shell command prefix.
	const run = (job: Job, effectiveCommand: string, env: NodeJS.ProcessEnv, timeout: number | undefined) =>
		new Promise<number>((resolve, reject) => {
			const shell = getShellConfig(shellSettings().shellPath);
			const transport = shell.commandTransport ?? "argv";
			const stdin = transport === "stdin";
			const child = spawn(shell.shell, transport === "argv" ? [...shell.args, effectiveCommand] : shell.args, {
				cwd: job.cwd,
				detached: process.platform !== "win32",
				env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: effectiveCommand } : env,
				stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			if (stdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(effectiveCommand);
			}
			// A paused stream is quiet because nobody reads it, not because the command is done: idle must not settle then.
			let paused = false;
			job.logPause = (pause: boolean) => {
				paused = pause;
				if (pause) { child.stdout?.pause(); child.stderr?.pause(); }
				else { child.stdout?.resume(); child.stderr?.resume(); if (exitCode !== undefined) armIdle(); }
			};
			job.pid = child.pid;
			const timer = timeout === undefined ? undefined : setTimeout(() => {
				job.timedOut = true;
				void (job.stopping ??= terminate(job));
			}, timeout * 1000);
			timer?.unref?.();
			let exitCode: number | undefined;
			let idle: ReturnType<typeof setTimeout> | undefined;
			let settled = false;
			const settle = (error?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearTimeout(idle);
				// Drained, not destroyed: a process the command left running in the background would die of SIGPIPE at its next write.
				job.logPause = undefined;
				for (const stream of [child.stdout, child.stderr]) {
					if (!stream) continue;
					stream.removeAllListeners("data");
					stream.on("data", () => {});
					stream.on("error", () => {});
					stream.resume();
					// A pipe is a socket: unref'd, a process still holding it does not keep Pi running.
					(stream as Partial<Socket>).unref?.();
				}
				if (error) reject(error);
				else resolve(exitCode ?? 1);
			};
			// A background process can hold the pipes after the shell exits: finish once they are quiet, as Pi does.
			const armIdle = () => {
				clearTimeout(idle);
				idle = setTimeout(() => { if (!paused) settle(); }, 100);
				idle.unref?.();
			};
			const onData = (stream: 0 | 1) => (data: Buffer) => {
				if (exitCode !== undefined) armIdle();
				if (job.finishedAt !== undefined) return;
				job.onRaw?.(data);
				const text = sanitizeText(job.decoders[stream].decode(data, { stream: true }));
				appendCapture(job, text);
				if (!job.hidden) appendLog(job, text);
			};
			child.stdout?.on("data", onData(0));
			child.stderr?.on("data", onData(1));
			child.once("error", (error) => settle(error));
			child.once("exit", (code, signal) => {
				exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
				// The command is done: a timeout firing in the idle window below would mark a finished job as timed out.
				clearTimeout(timer);
				armIdle();
			});
			child.once("close", () => settle());
		});

	const shellSettings = () => (pi.getSettings?.() ?? {}) as { shellPath?: string; shellCommandPrefix?: string };

	const refusal = (signal?: AbortSignal) => {
		if (session.shuttingDown) return new Error("The session is shutting down");
		if (signal?.aborted) return new Error("Start aborted");
	};

	const createJob = (params: BackgroundBashParams, ctx: StartOrigin, canonicalCwd: string, worker: boolean, hidden: boolean): Job => {
		const id = `${JOB_ID_PREFIX}${randomUUID()}`;
		const job: Job = {
			id,
			command: params.command,
			sessionId: ctx.sessionManager.getSessionId(),
			anchor: ctx.sessionManager.getLeafId(),
			name: sanitizeLabel(params.name),
			description: sanitizeLabel(params.description),
			cwd: ctx.cwd,
			worker,
			hidden,
			logPath: join(canonicalCwd, ...LOG_DIR, `${id}.log`),
			logQueue: Promise.resolve(),
			logBytes: 0,
			logPendingBytes: 0,
			logTruncated: false,
			startedAt: Date.now(),
			status: "running",
			output: "",
			capture: "",
			captureBytes: 0,
			outputTruncated: false,
			timedOut: false,
			cancelRequested: false,
			announceOnFinish: !worker && !hidden,
			notifyOnCompletion: params.notifyOnCompletion ?? true,
			triggerOnCompletion: params.triggerOnCompletion ?? true,
			surviveReload: params.surviveReload ?? false,
			completionSent: false,
			completionReady: false,
			decoders: [new TextDecoder(), new TextDecoder()],
			finished: Promise.resolve(),
			resolveFinished: () => {},
		};
		job.finished = new Promise<void>((resolve) => { job.resolveFinished = resolve; });
		return job;
	};

	/** Creates the job's log at job.logPath, in <cwd>/.pi/tasks; a failure is left in job.logError. */
	const openLog = async (job: Job) => {
		try {
			const logDir = dirname(job.logPath);
			await ensureLogDirectory(dirname(logDir));
			await ensureLogDirectory(logDir);
			await writeFile(join(logDir, ".gitignore"), "*\n", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
			// Best effort: a log that cannot be removed never stops a job from starting.
			await pruneOldLogs(logDir, new Set([...state.jobs.values()].map((item) => item.logPath))).catch(() => {});
			job.logHandle = await open(job.logPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
		} catch (error: unknown) {
			job.logError = error instanceof Error ? error.message : String(error);
		}
	};

	/** Runs the job to its end and records how it ended; resolves with the shell's exit code as run() does. */
	const launch = (job: Job, command: string, env: NodeJS.ProcessEnv, timeout: number | undefined) => {
		state.jobs.set(job.id, job);
		updateStatus();
		const running = run(job, command, env, timeout);
		void running
			.then((exitCode) => {
				if (job.finishedAt !== undefined) return;
				if (job.cancelRequested) {
					void finish(job, "cancelled", undefined, "cancelled");
				} else if (job.timedOut) {
					void finish(job, "failed", undefined, "timeout");
				} else if (exitCode === 0) {
					void finish(job, "completed", 0);
				} else {
					void finish(job, "failed", exitCode ?? undefined);
				}
			})
			.catch((error: unknown) => {
				if (job.finishedAt !== undefined) return;
				const message = error instanceof Error ? error.message : String(error);
				if (job.cancelRequested) {
					void finish(job, "cancelled", undefined, "cancelled");
				} else {
					void finish(job, "failed", undefined, message);
				}
			});
		return running;
	};

	const start = async (params: BackgroundBashParams, ctx: StartOrigin, signal?: AbortSignal, worker = false): Promise<Job> => {
		validateTimeout(params.timeout);
		validateTimeout(params.wakeAfter);
		const canonicalCwd = await realpath(ctx.cwd);
		const early = refusal(signal);
		if (early) throw early;
		const job = createJob(params, ctx, canonicalCwd, worker, false);
		await openLog(job);
		if (job.logError) throw new Error(`Could not create job log: ${job.logError}`);
		const late = refusal(signal);
		if (late) {
			await job.logHandle?.close().catch(() => {});
			await rm(job.logPath, { force: true }).catch(() => {});
			throw late;
		}

		// As Pi's bash tool does: what this session does not set must not leak from the environment Pi started in.
		const env: NodeJS.ProcessEnv = { ...process.env };
		for (const key of PI_ENV_KEYS) delete env[key];
		const binDir = join(getAgentDir(), "bin");
		// As Pi's getShellEnv: the PATH key in whatever case the platform spells it, and binDir only once.
		const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
		const currentPath = env[pathKey] ?? "";
		if (!currentPath.split(delimiter).includes(binDir)) env[pathKey] = currentPath ? `${binDir}${delimiter}${currentPath}` : binDir;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (ctx.model) {
			env.PI_PROVIDER = ctx.model.provider;
			env.PI_MODEL = ctx.model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;

		if (params.wakeAfter !== undefined) {
			job.wakeTimer = setTimeout(() => state.runtime?.sendWake(job), params.wakeAfter * 1000);
			job.wakeTimer.unref?.();
		}
		const { shellCommandPrefix } = shellSettings();
		void launch(job, shellCommandPrefix ? `${shellCommandPrefix}\n${params.command}` : params.command, env, params.timeout);
		return job;
	};

	const sessionJobs = (sessionId: string) =>
		[...state.jobs.values()]
			.filter((job) => !job.hidden && job.sessionId === sessionId)
			.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);

	return { state, updateStatus, sendCompletion, sendWake, confirm, flush, stopPolling, holdCompletion, holdStopped, restoreHeld, cancel, shellSettings, refusal, createJob, openLog, launch, start, sessionJobs };
}
