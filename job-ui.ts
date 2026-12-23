import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { paneFrame } from "@minhtri2710/pi-durable-shared/pane-frame";
import { tailWindow, terminalLines } from "./job-output-preview.ts";
import { JOB_MESSAGE_TYPE, type Job, type JobNotice, type JobMessageDetails, sanitizeText, previewCommand, formatJobStatus, formatDuration } from "./jobs.ts";
import { type Jobs } from "./job-manager.ts";

/** The user's view of jobs: the notice renderer, and the /bg pane with its shortcuts. */
export function registerJobUi(pi: ExtensionAPI, jobs: Jobs) {
	const { cancel, sessionJobs } = jobs;
	pi.registerMessageRenderer<JobMessageDetails>(JOB_MESSAGE_TYPE, (message, { expanded, outputPad, keyHint }, theme) => {
		const details = message.details;
		if (!details) return undefined;
		const safeName = details.name ? sanitizeText(details.name) : undefined;
		const safeId = sanitizeText(details.jobId);
		if (details.status === "running") {
			const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
			box.addChild(new Text(`${theme.fg("warning", "●")} ${safeName ? `"${safeName}"` : "Background command"} "${previewCommand(details.command)}" still running${theme.fg("dim", ` [${safeId}]`)}`, 0, 0));
			return box;
		}
		const notice = details as JobNotice;
		const icon = notice.status === "completed" ? theme.fg("success", "●") : theme.fg("error", "●");
		let text = `${icon} ${safeName ? `"${safeName}"` : "Background command"} "${previewCommand(notice.command)}" ${notice.status}`;
		if (safeId) text += theme.fg("dim", ` [${safeId}]`);
		if ((notice.status === "completed" || notice.status === "failed") && notice.exitCode !== undefined) {
			text += theme.fg("dim", ` (exit code ${notice.exitCode})`);
		}
		if (notice.description) text += `\n${theme.fg("dim", sanitizeText(notice.description))}`;
		if (notice.error) text += `\n${theme.fg("error", sanitizeText(notice.error))}`;
		text += `\n${theme.fg("dim", `Log: ${sanitizeText(notice.logPath)}${notice.logTruncated ? " (truncated)" : ""}`)}`;
		if (notice.logError) text += `\n${theme.fg("warning", `Log unavailable: ${sanitizeText(notice.logError)}`)}`;
		if (expanded && notice.output) {
			text += `\n${theme.fg("dim", sanitizeText(notice.output))}`;
			if (notice.outputTruncated) text += `\n${theme.fg("warning", "(output truncated)")}`;
		} else if (!expanded && notice.output) {
			text += `\n${keyHint("app.tools.expand", "to expand")}`;
		}
		const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
		box.addChild(new Text(text, 0, 0));
		return box;
	});

	const browseJobs = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("The background job pane requires interactive mode.", "error");
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		if (sessionJobs(sessionId).length === 0) {
			ctx.ui.notify("No background jobs.", "info");
			return;
		}

		await ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => {
				let selectedId = sessionJobs(sessionId)[0]?.id;
				let scroll = 0;
				const selectedJob = (list: Job[]) => list.find((job) => job.id === selectedId) ?? list[0];
				const snapshot = (list: Job[], job: Job | undefined) => ({
					summary: list.map((item) => `${item.id}:${item.status}:${formatDuration(item)}`).join("|"),
					jobId: job?.id,
					output: job ? (job.status === "running" ? job.capture : job.output) : undefined,
					flags: job ? `${Number(job.outputTruncated)}:${Number(job.logTruncated)}:${job.error ?? ""}:${job.exitCode ?? ""}` : "",
				});
				let last = snapshot(sessionJobs(sessionId), selectedJob(sessionJobs(sessionId)));
				// Running output changes without an event the pane can hook, so redraw on a short tick only when state changed.
				const timer = setInterval(() => {
					const list = sessionJobs(sessionId);
					const next = snapshot(list, selectedJob(list));
					if (next.summary === last.summary && next.jobId === last.jobId && next.output === last.output && next.flags === last.flags) return;
					last = next;
					tui.requestRender();
				}, 250);
				timer.unref?.();
				const move = (delta: number) => {
					const list = sessionJobs(sessionId);
					const index = list.indexOf(selectedJob(list)!);
					selectedId = list[Math.max(0, Math.min(list.length - 1, index + delta))]?.id;
					scroll = 0;
				};
				const statusIcon = (job: Job) => {
					switch (job.status) {
						case "running":
							return theme.fg("warning", "●");
						case "completed":
							return theme.fg("success", "✓");
						case "failed":
							return theme.fg("error", "✗");
						default:
							return theme.fg("dim", "○");
					}
				};

				return {
					render(width: number): string[] {
						const list = sessionJobs(sessionId);
						const job = selectedJob(list);
						last = snapshot(list, job);
						const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9));
						const frame = paneFrame(width, theme), { inner } = frame;
						const row = (text: string, selected = false) => frame.row(text, { selected });
						const rule = (heading = "") => frame.rule(sanitizeText(heading).replace(/\s+/g, " "));
						const running = list.filter((item) => item.status === "running").length;
						const lines = [frame.top(`Background jobs · ${running} running · ${list.length} total`)];
						if (!job) {
							lines.push(row(theme.fg("dim", "No background jobs.")));
						} else {
							const listRows = Math.min(list.length, 5);
							const listStart = Math.max(0, Math.min(list.indexOf(job) - 2, list.length - listRows));
							for (const item of list.slice(listStart, listStart + listRows)) {
								const selected = item === job;
								const name = previewCommand(item.name ?? item.command, 40);
								const label = `${statusIcon(item)} ${selected ? theme.fg("accent", theme.bold(name)) : name} ${theme.fg("dim", `${formatDuration(item)} · ${item.id.slice(-8)}`)}`;
								lines.push(row(selected ? `${theme.fg("accent", "▶")} ${label}` : `  ${label}`, selected));
							}
							lines.push(rule(`${formatJobStatus(job)} · ${formatDuration(job)}`));
							lines.push(row(theme.fg("dim", `$ ${previewCommand(job.command, inner)}`)));
							const output = job.status === "running" ? job.capture : job.output;
							// Only the rows on screen or scrolled to: a 50KB capture is not wrapped for every repaint.
							const outputLines = terminalLines(output, inner, height + scroll);
							// Configurable keys come from the user's keybindings; the hint wraps so a narrow pane keeps every key.
							const keys = (id: Parameters<typeof keybindings.getKeys>[0]) => keybindings.getKeys(id).join("/");
							const hintFor = (position: string) =>
								wrapTextWithAnsi(
									theme.fg(
										"dim",
										`${position}j/k job · ${keys("tui.select.pageUp")}/${keys("tui.select.pageDown")} scroll · G end · ${job.status === "running" ? "x cancel · " : ""}${keys("tui.select.cancel")} close`
									), inner);
							// The pane grows with output up to the terminal limit instead of padding a fixed height; the room is
							// sized with the longest position prefix, so the hint's final wrap never overflows it.
							const outputHeight = Math.max(3, Math.min(outputLines.length, height - lines.length - 3 - Number(job.outputTruncated || job.logTruncated) - hintFor(`↑${outputLines.length} lines · `).length));
							const view = tailWindow(outputLines, outputHeight, scroll);
							scroll = view.scroll;
							const position = scroll > 0 ? `↑${scroll} lines · ` : "";
							const hint = hintFor(position || (job.status === "running" ? "following · " : ""));
							const body = view.lines.length > 0 ? view.lines : [theme.fg("dim", "(no output yet)")];
							for (let index = 0; index < outputHeight; index++) lines.push(row(body[index] ?? ""));
							lines.push(rule());
							for (const line of hint) lines.push(row(line));
							if (job.outputTruncated || job.logTruncated) lines.push(row(theme.fg("warning", `Pane shows the latest 50KB; full log: ${sanitizeText(job.logPath)}`)));
						}
						lines.push(frame.bottom());
						return lines;
					},
					handleInput(data: string): void {
						const list = sessionJobs(sessionId);
						const job = selectedJob(list);
						const page = Math.max(1, Math.floor(tui.terminal.rows / 2));
						if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q")) {
							done();
							return;
						}
						if (matchesKey(data, "j") || keybindings.matches(data, "tui.select.down") || matchesKey(data, "ctrl+shift+j")) move(1);
						else if (matchesKey(data, "k") || keybindings.matches(data, "tui.select.up") || matchesKey(data, "ctrl+shift+k")) move(-1);
						else if (keybindings.matches(data, "tui.select.pageUp") || matchesKey(data, "shift+up")) scroll += matchesKey(data, "shift+up") ? 1 : page;
						else if (keybindings.matches(data, "tui.select.pageDown") || matchesKey(data, "shift+down")) scroll = Math.max(0, scroll - (matchesKey(data, "shift+down") ? 1 : page));
						else if (matchesKey(data, "shift+g") || matchesKey(data, "end")) scroll = 0;
						else if (matchesKey(data, "x") && job) cancel(job);
						else return;
						tui.requestRender();
					},
					invalidate() {},
					dispose() {
						clearInterval(timer);
					},
				};
			},
			{ overlay: true, overlayOptions: { anchor: "top-right", width: "60%", minWidth: 60, maxHeight: "90%", margin: 1 } },
		);
	};

	// Shortcuts fire only while the editor has focus, so open dialogs and selectors keep their own keys.
	for (const key of ["ctrl+shift+j", "ctrl+shift+k"] as const) {
		pi.registerShortcut(key, { description: "Open the background job pane", handler: browseJobs });
	}
	pi.registerCommand("bg", { description: "Browse background jobs", handler: (_args, ctx) => browseJobs(ctx) });
}
