import { access, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { createBashToolDefinition, getAgentDir, type BashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_TIMEOUT_MS, MAX_TIMEOUT_SECONDS, CONFIG_FILE, readBashTimeout, type Job, killGroup, sanitizeText, appendLog, seedLog } from "./jobs.ts";
import { type Jobs, type Session } from "./job-manager.ts";

type Moved = { job?: Job; seedLog?: ReturnType<typeof seedLog> };

/** Pi's bash tool, with a command past its timeout moved to the background as a job instead of killed. */
export function registerBash(pi: ExtensionAPI, jobs: Jobs, session: Session) {
	const { createJob, launch, openLog, refusal, shellSettings, updateStatus } = jobs;
	/**
	 * A bash call's command, run as a hidden job: the call waits for it as Pi's bash does, and when the timeout passes first, the
	 * job gets its log and becomes a normal background job instead of being killed. `moved` names that job once it happened, and has
	 * `seedLog` when the job no longer holds its whole output: the log then begins with the full output Pi's bash saved.
	 */
	const bashOperations = (ctx: ExtensionContext, display: string, timeoutSeconds: number, moved: Moved): BashOperations => ({
		exec: async (command, cwd, { onData, signal, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			try {
				await access(cwd);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			}
			const early = refusal();
			if (early) throw early;
			const { sessionManager, model, thinkingLevel } = ctx;
			const canonicalCwd = await realpath(cwd);
			if (signal?.aborted) throw new Error("aborted");
			const late = refusal();
			if (late) throw late;
			const job = createJob({ command: display }, { cwd, sessionManager, model, thinkingLevel }, canonicalCwd, false, true);
			job.onRaw = onData;
			let outcome: "waiting" | "moving" | "exited" | "moved" = "waiting";
			return new Promise((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const onAbort = () => {
					clearTimeout(timer);
					if (outcome === "exited" || outcome === "moved" || job.pid === undefined) return;
					job.cancelRequested = true;
					killGroup(job.pid);
				};
				timer = setTimeout(async () => {
					const stopped = () => signal?.aborted || job.cancelRequested || session.shuttingDown;
					if (outcome !== "waiting" || stopped()) return;
					outcome = "moving";
					await openLog(job);
					// The command ended, or is being stopped, while its log was being made: the call returns its result, and nothing moved.
					if (outcome !== "moving" || stopped()) {
						if (outcome === "moving") outcome = "waiting";
						await job.logHandle?.close().catch(() => {});
						job.logHandle = undefined;
						await rm(job.logPath, { force: true }).catch(() => {});
						return;
					}
					outcome = "moved";
					signal?.removeEventListener("abort", onAbort);
					job.onRaw = undefined;
					if (job.outputTruncated) moved.seedLog = seedLog(job);
					else appendLog(job, job.capture);
					job.hidden = false;
					job.announceOnFinish = true;
					updateStatus();
					moved.job = job;
					resolve({ exitCode: 0 });
				}, timeoutSeconds * 1000);
				timer.unref?.();
				signal?.addEventListener("abort", onAbort, { once: true });
				launch(job, command, env ?? process.env, undefined).then(
					(exitCode) => {
						if (outcome === "moved") return;
						outcome = "exited";
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						if (signal?.aborted) reject(new Error("aborted"));
						else resolve({ exitCode });
					},
					(error: unknown) => {
						if (outcome === "moved") return;
						outcome = "exited";
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						reject(signal?.aborted ? new Error("aborted") : error);
					},
				);
			});
		},
	});

	// Pi's bash, but a command past its timeout moves to the background instead of being killed. Windows keeps Pi's bash.
	if (process.platform !== "win32") {
		const configFile = join(getAgentDir(), CONFIG_FILE);
		const defaultTimeout = readBashTimeout(configFile);
		const piBash = createBashToolDefinition(process.cwd());
		const baseOutput = piBash.outputSchema as ReturnType<typeof Type.Object>;
		const { exit_code: _exitCode, ...outputFields } = baseOutput.properties as Record<string, any>;
		// Pi's own renderers are inherited for the slots an override leaves out, so this copy's are not passed.
		const { renderCall: _renderCall, renderResult: _renderResult, ...definition } = piBash;
		pi.registerTool({
			...definition,
			description: `${piBash.description} A command still running after its timeout (${defaultTimeout} seconds when none is given) is not killed: it moves to the background as a pi-background job, and the call\
 returns its output so far with the job id.`,
			promptGuidelines: [
				...(piBash.promptGuidelines ?? []),
				"A bash command still running after its timeout moves to the background as a pi-background job: its completion" +
					" arrives as a message on its own. Do not poll it or start it again; read it with pi-background-log and stop it" +
					" with pi-background-cancel.",
			],
			parameters: Type.Object({
				command: Type.String({ description: "Shell command to execute" }),
				timeout: Type.Optional(Type.Number({ description: `Seconds to wait before the command moves to the background (default ${defaultTimeout})` })),
			}),
			outputSchema: Type.Object({
				...outputFields,
				exit_code: Type.Optional(Type.Number({ description: "Absent when the command moved to the background" })),
				background_job_id: Type.Optional(Type.String({ description: "The pi-background job the command became, when it ran past its timeout" })),
				background_log_path: Type.Optional(Type.String({ description: "That job's log: its output so far and all that follows" })),
			}),
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const timeout = params.timeout ?? defaultTimeout;
				if (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > MAX_TIMEOUT_MS) {
					throw new Error(`Invalid timeout: use a number of seconds above 0 and at most ${MAX_TIMEOUT_SECONDS}`);
				}
				const { shellCommandPrefix } = shellSettings();
				const moved: Moved = {};
				const bash = createBashToolDefinition(ctx.cwd, { commandPrefix: shellCommandPrefix, operations: bashOperations(ctx, params.command, timeout, moved) });
				let fullOutputPath: string | undefined;
				const result = await bash.execute(toolCallId, { command: params.command, timeout }, signal, onUpdate, ctx)
					.then((done) => { fullOutputPath = done.details?.fullOutputPath; return done; })
					.finally(() => moved.seedLog?.(fullOutputPath));
				const job = moved.job;
				if (!job) return result;
				const note = [
					`[Still running after ${timeout} seconds: moved to the background as job ${job.id}, not killed. Its output so far is above; its completion arrives as a message on its own, so do not poll it or\
 run it again. Read its latest output with pi-background-log (jobId ${job.id}) and stop it with pi-background-cancel`,
					job.logError ? `Could not create the log: ${sanitizeText(job.logError)}` : `Log: ${sanitizeText(job.logPath)}`,
				].filter(Boolean).join(". ") + "]";
				const details = result.details as { truncation?: { truncated?: boolean }; fullOutputPath?: string; fullOutputError?: string } | undefined;
				const footerMarker = details?.truncation?.truncated ? details.fullOutputPath ?? details.fullOutputError : undefined;
				const withNote = (text: string) => {
					if (footerMarker && text.endsWith("]")) {
						const footerStart = text.lastIndexOf("\n\n[");
						if (footerStart !== -1 && text.slice(footerStart).includes(footerMarker)) {
							return `${text.slice(0, footerStart)}\n\n${note}${text.slice(footerStart)}`;
						}
					}
					return `${text}\n\n${note}`;
				};
				const at = result.content.findIndex((block) => block.type === "text");
				const content = at < 0
					? [...result.content, { type: "text" as const, text: note }]
					: result.content.map((block, index) => (index === at && block.type === "text" ? { ...block, text: withNote(block.text) } : block));
				const { exit_code: _code, ...structured } = result.structuredContent as Record<string, unknown>;
				return {
					...result,
					content,
					structuredContent: {
						...structured,
						background_job_id: job.id,
						...(job.logError ? {} : { background_log_path: job.logPath }),
					},
				};
			},
		});
	}
}
