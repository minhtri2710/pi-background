import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workerExtensions } from "@minhtri2710/pi-durable-shared/worker-extensions";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import background from "./index.ts";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

/** A session with no entries: every anchor is on its branch. */
const tree = { getLeafId: () => null, getEntry: () => undefined, getBranch: () => [], getEntries: () => [] };

test("pi-background-cancel stops a running job of this session and refuses another session's", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const tools: Record<string, any> = {}, sent: unknown[] = [];
    background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {}, on: () => {}, sendMessage: (message: unknown) => sent.push(message) } as any);
    const ctx = (id: string) => ({ cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => id, getSessionFile: () => undefined } }) as any;
    const started = await tools["pi-background"].execute("t", { command: "sleep 30" }, undefined, undefined, ctx("s1"));
    const jobId = started.details.jobId;
    await assert.rejects(tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx("s2")), /Unknown background job .*: not a job of this session/);
    assert.match((await tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx("s1"))).content[0].text, /Cancelled/);
    const job = (globalThis as any)[Symbol.for("pi-background.process-state")].jobs.get(jobId);
    while (job.status === "running") await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(job.status, "cancelled");
    assert.match((await tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx("s1"))).content[0].text, /already cancelled/);
    assert.deepEqual(sent, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wakeAfter wakes the agent once with the latest output while the job runs, and never after it finished", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const tools: Record<string, any> = {}, sent: any[] = [], handlers: Record<string, any> = {};
    background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {}, on: (name: string, handler: any) => { handlers[name] = handler; }, sendMessage: (message: unknown, options: unknown) => sent.push([message, options]) } as any);
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "s1", getSessionFile: () => undefined } } as any;
    handlers.session_start({}, ctx);
    const slow = await tools["pi-background"].execute("t", { command: "echo first line; sleep 30", wakeAfter: 1, triggerOnCompletion: false, notifyOnCompletion: false }, undefined, undefined, ctx);
    const quick = await tools["pi-background"].execute("t", { command: "true", wakeAfter: 1, triggerOnCompletion: false, notifyOnCompletion: false }, undefined, undefined, ctx);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(sent.length, 1);
    const [message, options] = sent[0];
    assert.equal(message.details.jobId, slow.details.jobId);
    assert.match(message.content, /still running[\s\S]*first line/);
    assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
    assert.notEqual(quick.details.jobId, message.details.jobId);
    await tools["pi-background-cancel"].execute("t", { jobId: slow.details.jobId }, undefined, undefined, ctx);
    await settled(slow.details.jobId);
    await assert.rejects(tools["pi-background"].execute("t", { command: "true", wakeAfter: 0 }, undefined, undefined, ctx), /Invalid timeout/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const jobs = () => (globalThis as any)[Symbol.for("pi-background.process-state")].jobs;
const settled = async (jobId: string) => { const job = jobs().get(jobId); while (job?.status === "running") await new Promise((resolve) => setTimeout(resolve, 10)); return job; };
const load = (sendMessage: (...args: any[]) => void, appendEntry?: (type: string, data: unknown) => void) => {
  const tools: Record<string, any> = {}, handlers: Record<string, any> = {};
  background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {}, on: (name: string, handler: any) => { handlers[name] = handler; }, sendMessage, appendEntry } as any);
  return { tools, handlers };
};

test("a job gets this session's PI_* variables only, and its log directory ignores itself in git", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  const stale = { PI_SESSION_FILE: process.env.PI_SESSION_FILE, PI_MODEL: process.env.PI_MODEL };
  process.env.PI_SESSION_FILE = "/stale/session.jsonl";
  process.env.PI_MODEL = "stale-model";
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "env", getSessionFile: () => undefined } } as any;
    const started = await tools["pi-background"].execute("t", { command: 'echo "$PI_SESSION_ID ${PI_SESSION_FILE-unset} ${PI_MODEL-unset}"', notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    assert.equal((await settled(started.details.jobId)).output.trim(), "env unset unset");
    assert.equal(await readFile(join(cwd, ".pi/tasks/.gitignore"), "utf8"), "*\n");
  } finally {
    for (const [key, value] of Object.entries(stale)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("cancel sends SIGTERM first and SIGKILL only to a job that ignores it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "term", getSessionFile: () => undefined } } as any;
    const run = async (command: string) => {
      const { details } = await tools["pi-background"].execute("t", { command }, undefined, undefined, ctx);
      while (!jobs().get(details.jobId).capture.includes("ready")) await new Promise((resolve) => setTimeout(resolve, 10));
      const started = Date.now();
      await tools["pi-background-cancel"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx);
      return { job: await settled(details.jobId), elapsed: Date.now() - started };
    };
    const graceful = await run("trap 'echo cleaned up; exit 0' TERM; echo ready; while :; do sleep 0.05; done");
    assert.equal(graceful.job.status, "cancelled");
    assert.match(graceful.job.output, /cleaned up/);
    const stubborn = await run("trap '' TERM; echo ready; sleep 30");
    assert.equal(stubborn.job.status, "cancelled");
    assert.ok(stubborn.elapsed >= 1900 && stubborn.elapsed < 5000, `killed after ${stubborn.elapsed}ms`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("starting a job removes week-old job logs an exited Pi left, and nothing else", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const dir = join(cwd, ".pi/tasks"), old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const stale = join(dir, "bg-00000000-0000-4000-8000-000000000000.log"), recent = join(dir, "bg-11111111-1111-4111-8111-111111111111.log"), other = join(dir, "notes.log");
    await mkdir(dir, { recursive: true });
    for (const path of [stale, recent, other]) await writeFile(path, "x");
    await utimes(stale, old, old);
    await utimes(other, old, old);
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "prune", getSessionFile: () => undefined } } as any;
    const started = await tools["pi-background"].execute("t", { command: "printf 'a\\342\\200\\213b\\001c'", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    // Output keeps its text and loses format and control characters.
    assert.equal((await settled(started.details.jobId)).output.trim(), "abc");
    await assert.rejects(access(stale));
    await access(recent);
    await access(other);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("pruning keeps a finished job whose completion was not delivered, deletes pruned logs, and a failed wake is not thrown", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    jobs().clear();
    const { tools, handlers } = load(() => { throw new Error("session gone"); });
    const ctx = (id: string) => ({ cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => id, getSessionFile: () => undefined } }) as any;
    handlers.session_start({}, ctx("active"));
    // Another session's completion waits for that session.
    const waiting = await tools["pi-background"].execute("t", { command: "true" }, undefined, undefined, ctx("other"));
    await settled(waiting.details.jobId);
    // sendMessage throws from the wake timer: the test fails on an uncaught exception.
    const woken = await tools["pi-background"].execute("t", { command: "sleep 0.5", wakeAfter: 0.1, notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx("active"));
    await settled(woken.details.jobId);
    const quiet = { notifyOnCompletion: false, triggerOnCompletion: false };
    const first = await tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx("active"));
    const firstLog = jobs().get(first.details.jobId).logPath;
    await settled(first.details.jobId);
    // A quiet job of another session has no notice to wait for, so it is pruned like any other.
    const elsewhere = await tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx("other"));
    await settled(elsewhere.details.jobId);
    const rest = await Promise.all(Array.from({ length: 100 }, () => tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx("active"))));
    for (const { details } of rest) await settled(details.jobId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(jobs().has(waiting.details.jobId));
    assert.ok(!jobs().has(first.details.jobId));
    assert.ok(!jobs().has(elsewhere.details.jobId));
    await assert.rejects(access(firstLog));
    assert.equal(jobs().size, 100);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a job stopped because its session shut down leaves a notice for that session, without starting a turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const sent: any[] = [];
    const session = SessionManager.inMemory(cwd);
    const { tools, handlers } = load((message: unknown, options: unknown) => sent.push([message, options]), (type, data) => session.appendCustomEntry(type, data));
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: session } as any;
    handlers.session_start({}, ctx);
    const other = { ...ctx, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "other", getSessionFile: () => undefined } };
    const start = (params: object, context = ctx) => tools["pi-background"].execute("t", params, undefined, undefined, context);
    const { details } = await start({ command: "echo queued; sleep 30", name: "lane", notifyOnCompletion: false });
    // None of these get a notice: a job a cancel is already stopping, a job started quiet, another session's job.
    const cancelling = await start({ command: "trap '' TERM; echo ready; sleep 30" });
    const quiet = await start({ command: "sleep 30", notifyOnCompletion: false, triggerOnCompletion: false });
    const elsewhere = await start({ command: "sleep 30" }, other);
    for (const id of [details.jobId, cancelling.details.jobId]) while (!jobs().get(id).capture.match(/queued|ready/)) await new Promise((resolve) => setTimeout(resolve, 10));
    await tools["pi-background-cancel"].execute("t", { jobId: cancelling.details.jobId }, undefined, undefined, ctx);
    await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
    // A second shutdown with no session started stops every job left, and still writes none of another session's.
    await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
    for (const id of [details.jobId, cancelling.details.jobId, quiet.details.jobId, elsewhere.details.jobId]) assert.equal((await settled(id)).status, "cancelled");
    // Nothing the model sees is written while the session is being left.
    assert.equal(sent.length, 0);
    jobs().clear();
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 1);
    const [message, options] = sent[0];
    assert.equal(message.details.jobId, details.jobId);
    assert.equal(message.details.status, "cancelled");
    // Shown only to a job that asked to show its completion; the agent still reads it.
    assert.equal(message.display, false);
    assert.match(message.content, /stopped[\s\S]*session shut down \(quit\)[\s\S]*queued/);
    assert.deepEqual(options, { deliverAs: "steer", triggerTurn: false });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a start after shutdown or abort is refused and leaves no process or log behind", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools, handlers } = load(() => {});
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "late", getSessionFile: () => undefined } } as any;
    handlers.session_start({}, ctx);
    const before = jobs().size;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(tools["pi-background"].execute("t", { command: "sleep 30" }, controller.signal, undefined, ctx), /aborted/);
    await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
    await assert.rejects(tools["pi-background"].execute("t", { command: "sleep 30" }, undefined, undefined, ctx), /shutting down/);
    assert.equal(jobs().size, before);
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual((await readdir(join(cwd, ".pi/tasks")).catch(() => [])).filter((name) => name.endsWith(".log")), []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("C1 controls are dropped from output, the start preview survives a missing command, and an error result is not shown as running", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "c1", getSessionFile: () => undefined } } as any;
    const started = await tools["pi-background"].execute("t", { command: "printf 'a\\302\\205b'", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    assert.equal((await settled(started.details.jobId)).output.trim(), "ab");
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const render = (component: any) => component.render(200).join("\n");
    assert.doesNotThrow(() => tools["pi-background"].renderCall({}, theme));
    assert.equal(tools["pi-background"].renderCall({ command: "echo hi" }, theme).render(200).length, 1);
    const failed = tools["pi-background"].renderResult({ content: [{ type: "text", text: "Invalid timeout" }] }, {}, theme, { isError: true });
    assert.equal(failed.render(200).length, 1);
    assert.match(render(failed), /Invalid timeout/);
    assert.doesNotMatch(render(failed), /running/);
    const running = tools["pi-background"].renderResult({ content: [], details: { jobId: "bg-1", status: "running", command: "sleep 1", logPath: "/tmp/x" } }, {}, theme, { isError: false });
    assert.equal(running.render(200).length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the cancel tool returns after the job has stopped, and a flood of output keeps only the tail", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "await", getSessionFile: () => undefined } } as any;
    const { details } = await tools["pi-background"].execute("t", { command: "trap '' TERM; echo ready; sleep 30" }, undefined, undefined, ctx);
    while (!jobs().get(details.jobId).capture.includes("ready")) await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    await tools["pi-background-cancel"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx);
    // The tool waits out the SIGTERM grace instead of answering at once.
    assert.ok(Date.now() - started >= 1900);
    const flood = await tools["pi-background"].execute("t", { command: "yes x | head -c 1000000; echo END", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    const done = await settled(flood.details.jobId);
    assert.ok(done.outputTruncated);
    assert.ok(done.output.length <= 400 * 1024);
    assert.match(done.output, /END\s*$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a multi-byte character cut at the end of a chunk is finished by its own stream, however the other stream interleaves", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "utf8", getSessionFile: () => undefined } } as any;
    // The euro sign is e2 82 ac: stdout gets its first two bytes, stderr a whole one, stdout the last byte.
    const started = await tools["pi-background"].execute("t", { command: 'printf "\\342\\202"; sleep 0.3; printf "\\342\\202\\254" >&2; sleep 0.3; printf "\\254"', notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    assert.equal((await settled(started.details.jobId)).output, "\u20ac\u20ac");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("when the cancel tool returns, the job has its final status, its log is closed and its capture buffer is released", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "final", getSessionFile: () => undefined } } as any;
    const { details } = await tools["pi-background"].execute("t", { command: "echo ready; sleep 30", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    while (!jobs().get(details.jobId).capture.includes("ready")) await new Promise((resolve) => setTimeout(resolve, 10));
    await tools["pi-background-cancel"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx);
    const job = jobs().get(details.jobId);
    assert.deepEqual([job.status, job.completionReady, job.logHandle, job.capture], ["cancelled", true, undefined, ""]);
    assert.match(job.output, /ready/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const loadFull = (sent: any[] = [], appendEntry?: (type: string, data: unknown) => void) => {
  const tools: Record<string, any> = {}, handlers: Record<string, any> = {}, renderers: Record<string, any> = {};
  background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: (name: string, render: any) => { renderers[name] = render; }, registerShortcut: () => {}, registerCommand: (name: string, command: any) => { tools[`/${name}`] = command; }, on: (name: string, handler: any) => { handlers[name] = handler; }, sendMessage: (...args: any[]) => sent.push(args), appendEntry } as any);
  return { tools, handlers, renderers };
};
const sessionCtx = (cwd: string, id: string, extra: object = {}) => ({ cwd, mode: "print", ui: { setStatus() {}, setWidget() {}, notify() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => id, getSessionFile: () => undefined }, ...extra }) as any;
const quiet = { notifyOnCompletion: false, triggerOnCompletion: false };
const until = async (test: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!test() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(test(), "condition not reached"); };

test("a cancel does not return while the job's log is still being closed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "gate");
    const { details } = await tools["pi-background"].execute("t", { command: "echo ready; sleep 30", ...quiet }, undefined, undefined, ctx);
    const job = jobs().get(details.jobId);
    await until(() => job.capture.includes("ready"));
    // The close is held at a gate the test controls, so the order is observed instead of timed.
    let reached = false, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const close = job.logHandle.close.bind(job.logHandle);
    job.logHandle.close = async () => { reached = true; await gate; return close(); };
    let returned = false;
    const cancelling = tools["pi-background-cancel"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx).then(() => { returned = true; });
    await until(() => reached);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(returned, false, "the cancel answered while the log was still open");
    release();
    await cancelling;
    assert.deepEqual([job.status, job.logHandle], ["cancelled", undefined]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a long error with control characters stays inside the /bg pane's frame", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "pane", { mode: "tui" });
    const { details } = await tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx);
    const job = await settled(details.jobId);
    job.status = "failed";
    job.error = `${"very long reason ".repeat(30)}\u001b[31m\nsecond line`;
    let pane: any;
    ctx.ui.custom = async (factory: any) => { pane = factory({ terminal: { rows: 30 }, requestRender() {} }, { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text }, { getKeys: () => ["x"], matches: () => false }, () => {}); };
    await tools["/bg"].handler("", ctx);
    try {
      const { visibleWidth } = await import("@earendil-works/pi-tui");
      for (const line of pane.render(80)) assert.ok(visibleWidth(line) <= 80, `${visibleWidth(line)} wide: ${JSON.stringify(line)}`);
      // The TUI may add its own reset codes when it cuts a line; the command's own escape is gone.
      assert.ok(!pane.render(80).join("\n").includes("\u001b[31m"));
    } finally { pane.dispose(); }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a job past its timeout fails with it, and its completion reaches the session with the result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const sent: any[] = [];
    const { tools, handlers } = loadFull(sent);
    const ctx = sessionCtx(cwd, "done");
    handlers.session_start({}, ctx);
    const slow = await tools["pi-background"].execute("t", { command: "sleep 30", timeout: 0.2 }, undefined, undefined, ctx);
    const quick = await tools["pi-background"].execute("t", { command: "echo fine", name: "q" }, undefined, undefined, ctx);
    await until(() => sent.length === 2);
    const byJob = Object.fromEntries(sent.map(([message, options]) => [message.details.jobId, { notice: message.details, options }]));
    assert.deepEqual([byJob[slow.details.jobId].notice.status, byJob[slow.details.jobId].notice.error], ["failed", "timeout"]);
    assert.deepEqual([byJob[quick.details.jobId].notice.status, byJob[quick.details.jobId].notice.exitCode], ["completed", 0]);
    assert.deepEqual(byJob[quick.details.jobId].options, { deliverAs: "steer", triggerTurn: true });
    assert.match(sent.find(([message]) => message.details.jobId === quick.details.jobId)[0].content, /fine/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a reload stops the jobs that did not ask to survive it, and leaves the ones that did", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools, handlers } = loadFull();
    const ctx = sessionCtx(cwd, "reload");
    handlers.session_start({}, ctx);
    const stays = await tools["pi-background"].execute("t", { command: "sleep 30", surviveReload: true, ...quiet }, undefined, undefined, ctx);
    const goes = await tools["pi-background"].execute("t", { command: "sleep 30", ...quiet }, undefined, undefined, ctx);
    await handlers.session_shutdown({ reason: "reload" }, ctx);
    assert.equal(jobs().get(goes.details.jobId).status, "cancelled");
    assert.equal(jobs().get(stays.details.jobId).status, "running");
    await tools["pi-background-cancel"].execute("t", { jobId: stays.details.jobId }, undefined, undefined, ctx);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a failed job's notice shows its exit code, with an error from the command cleaned of control characters", async () => {
  const { renderers } = loadFull();
  const theme = { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text };
  const keyHint = (id: string, desc: string) => `<${id}> ${desc}`;
  const notice = { jobId: "bg-1", command: "false", logPath: "/tmp/x\u001b[2Jy.log", logTruncated: false, status: "failed", exitCode: 3, error: "bad\u001b[31m thing", output: "", outputTruncated: false, finishedAt: 1 };
  const box = renderers["background-bash"]({ details: notice }, { expanded: false, outputPad: 0, keyHint }, theme);
  const text = box.render(120).join("\n");
  assert.match(text, /failed \[bg-1\] \(exit code 3\)/);
  assert.ok(!text.includes("\u001b"), JSON.stringify(text));
  assert.doesNotMatch(text, /to expand/, "no expand hint when there is no output");
  const collapsed = renderers["background-bash"]({ details: { ...notice, output: "line 1" } }, { expanded: false, outputPad: 0, keyHint }, theme).render(120).join("\n");
  assert.match(collapsed, /<app\.tools\.expand> to expand/);
  const expanded = renderers["background-bash"]({ details: { ...notice, output: "line 1" } }, { expanded: true, outputPad: 0, keyHint }, theme).render(120).join("\n");
  assert.match(expanded, /line 1/);
  assert.doesNotMatch(expanded, /to expand/);
});

test("a log directory that is a symlink is refused, and a log stops at 50 MiB while the job keeps its tail", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  const elsewhere = await mkdtemp(join(tmpdir(), "bg-elsewhere-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "bounds");
    await mkdir(join(cwd, ".pi"));
    await symlink(elsewhere, join(cwd, ".pi", "tasks"));
    await assert.rejects(tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx), /real directory/);
    assert.deepEqual(await readdir(elsewhere), []);
    await rm(join(cwd, ".pi", "tasks"));
    const { details } = await tools["pi-background"].execute("t", { command: "head -c 54000000 /dev/zero | tr '\\0' x; echo END", ...quiet }, undefined, undefined, ctx);
    const job = await settled(details.jobId);
    await until(() => job.completionReady);
    assert.equal(job.logTruncated, true);
    assert.equal((await stat(job.logPath)).size, 50 * 1024 * 1024);
    assert.match(job.output, /END\s*$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

/** A session `sess-a` of a fake Pi whose shellCommandPrefix sets CUSTOM_BG_PREFIX. */
async function sessionA() {
  const cwd = await mkdtemp(join(tmpdir(), "bg-fixes-"));
  const sent: any[] = [];
  const handlers: Record<string, Function> = {};
  const tools: Record<string, any> = {};
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; },
    registerTool: (tool: any) => { tools[tool.name] = tool; },
    registerCommand: () => {},
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    sendMessage: (message: unknown, options: unknown) => { sent.push({ message, options }); },
    getSettings: () => ({ shellCommandPrefix: "export CUSTOM_BG_PREFIX=yes_prefix" }),
  };
  const { default: background } = await import("./index.ts");
  background(pi as any);
  const ctx = {
    cwd,
    mode: "rpc",
    hasUI: true,
    ui: { setStatus: () => {}, notify: () => {} },
    isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "sess-a", getSessionFile: () => undefined },
  } as any;
  handlers.session_start({}, ctx);
  return { cwd, sent, handlers, tools, ctx };
}

test("a job's structuredContent names its job, and the shell command prefix and PATH reach it", async () => {
  const { cwd, tools, ctx } = await sessionA();
  try {
    const run = await tools["pi-background"].execute("t", { command: "echo $CUSTOM_BG_PREFIX:$PATH", ...quiet }, undefined, undefined, ctx);
    assert.ok(run.structuredContent);
    assert.equal(run.structuredContent.jobId, run.details.jobId);
    const job = jobs().get(run.details.jobId);
    await job.finished;
    assert.match(job.output, /yes_prefix:/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("binDir goes into the PATH key the environment has, whatever its case, and only once", async () => {
  const { cwd, tools, ctx } = await sessionA();
  const saved = process.env.PATH;
  try {
    const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
    const binDir = join(getAgentDir(), "bin");
    const pathOf = async (name: string) => {
      const run = await tools["pi-background"].execute("t", { command: `echo "[$(env | grep -i '^path=' | cut -d= -f1,2- | tr '\\n' ';')]"`, ...quiet }, undefined, undefined, ctx);
      const job = jobs().get(run.details.jobId);
      await job.finished;
      return /\[(.*)\]/.exec(job.output)?.[1];
    };
    delete process.env.PATH;
    process.env.Path = "/usr/bin:/bin";
    assert.equal(await pathOf("Path"), `Path=${binDir}:/usr/bin:/bin;`, "one key, in the case the environment has");
    process.env.Path = `/usr/bin:${binDir}`;
    assert.equal(await pathOf("Path"), `Path=/usr/bin:${binDir};`, "already present: unchanged");
  } finally {
    delete process.env.Path;
    process.env.PATH = saved;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("cancelling a job stops its wakeAfter timer", async () => {
  const { cwd, sent, tools, ctx } = await sessionA();
  try {
    const woken = await tools["pi-background"].execute("t", { command: "sleep 30", wakeAfter: 0.1, ...quiet }, undefined, undefined, ctx);
    const cancelled = await tools["pi-background-cancel"].execute("t", { jobId: woken.details.jobId }, undefined, undefined, ctx);
    assert.deepEqual(cancelled.structuredContent, { jobId: woken.details.jobId, status: "cancelled" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sent.some((item) => item.message?.details?.jobId === woken.details.jobId), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("one session shutting down leaves another session's job running", async () => {
  const { cwd, tools, handlers, ctx } = await sessionA();
  try {
    const other = await tools["pi-background"].execute("t", { command: "sleep 30", ...quiet }, undefined, undefined, sessionCtx(cwd, "sess-b"));
    await handlers.session_shutdown({ reason: "quit" }, ctx);
    assert.equal(jobs().get(other.details.jobId).status, "running");
    const { tools: t2, handlers: h2 } = loadFull();
    h2.session_start({}, sessionCtx(cwd, "sess-b"));
    await t2["pi-background-cancel"].execute("t", { jobId: other.details.jobId }, undefined, undefined, sessionCtx(cwd, "sess-b"));
    await h2.session_shutdown({ reason: "quit" }, sessionCtx(cwd, "sess-b"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a worker starts a job, reads its output and exit status, and cancels a running one; an unknown job is reported lost", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const sent: unknown[] = [];
    const { handlers } = load((message: unknown) => sent.push(message));
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "worker", getSessionFile: () => undefined } } as any;
    handlers.session_start({}, ctx);
    const extension = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!;
    const worker: Record<string, any> = Object.fromEntries(extension.tools!.map((tool: any) => [tool.name, tool]));
    const call = (name: string, args: object) => worker[name].execute(args, { env: { cwd } }, {});
    const text = (result: any) => result.output[0].text;
    const poll = async (jobId: string) => { for (;;) { const result = await call("pi-background-log", { jobId }); if (result.structuredOutput.status !== "running") return result; await new Promise((resolve) => setTimeout(resolve, 10)); } };

    const started = await call("pi-background", { command: "echo one; echo two; exit 3" });
    const done = await poll(started.structuredOutput.jobId);
    assert.equal(done.structuredOutput.status, "failed");
    assert.equal(done.structuredOutput.exitCode, 3);
    assert.match(text(done), /exit code 3[\s\S]*one\ntwo/);
    assert.equal(done.structuredOutput.output, "one\ntwo\n");
    assert.equal((await call("pi-background-log", { jobId: started.structuredOutput.jobId, tail: 1 })).structuredOutput.output, "two");

    const slow = await call("pi-background", { command: "echo going; sleep 30" });
    assert.equal(slow.structuredOutput.status, "running");
    const cancelled = await call("pi-background-cancel", { jobId: slow.structuredOutput.jobId });
    assert.equal(cancelled.structuredOutput.status, "cancelled");
    assert.equal(jobs().get(slow.structuredOutput.jobId).status, "cancelled");

    for (const name of ["pi-background-log", "pi-background-cancel"]) {
      const lost = await call(name, { jobId: "bg-00000000-0000-0000-0000-000000000000" });
      assert.equal(lost.isError, true);
      assert.match(text(lost), /job not found\. A job is lost on a Pi restart/);
    }
    // Cancelling a job that already ended answers with its final status, not an error, and changes nothing.
    const again = await call("pi-background-cancel", { jobId: started.structuredOutput.jobId });
    assert.equal(again.isError, undefined);
    assert.deepEqual(again.structuredOutput, { jobId: started.structuredOutput.jobId, status: "failed", exitCode: 3, logPath: done.structuredOutput.logPath });
    assert.match(text(again), /already failed \(exit code 3\); nothing to cancel/);
    assert.match(text(await call("pi-background-cancel", { jobId: slow.structuredOutput.jobId })), /already cancelled; nothing to cancel/);
    assert.deepEqual(sent, [], "a worker polls its jobs: no completion or wake-up reaches the session");
    // The session's own tool does not see a job of its own through a worker tool, and the other way round.
    const own = await load(() => {}).tools["pi-background"].execute("t", { command: "sleep 30" }, undefined, undefined, ctx);
    assert.equal((await call("pi-background-log", { jobId: own.details.jobId })).isError, true);
    await load(() => {}).tools["pi-background-cancel"].execute("t", { jobId: own.details.jobId }, undefined, undefined, ctx);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a worker's wait parks while the job runs, keeps its first deadline, and returns the result when the job ends or the timeout passes", async () => {
  // The harness parks and reruns are not run here: execute is called directly with the api a rerun would get.
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { handlers } = load(() => {});
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "waiter", getSessionFile: () => undefined } } as any;
    handlers.session_start({}, ctx);
    const extension = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!;
    const worker: Record<string, any> = Object.fromEntries(extension.tools!.map((tool: any) => [tool.name, tool]));
    let clock = 1_000_000;
    const wait = (args: object, checkpoint?: unknown) => worker["pi-background-wait"].execute(args, { env: { cwd }, now: () => clock, checkpoint }, {});
    const started = await worker["pi-background"].execute({ command: "sleep 1; echo finished" }, { env: { cwd } }, {});
    const jobId = started.structuredOutput.jobId;

    const park = await wait({ jobId, timeout: 60 });
    assert.deepEqual(park, { kind: "sleep", until: clock + 3000, checkpoint: { deadline: clock + 60_000 } });
    clock += 59_000;
    assert.deepEqual(await wait({ jobId, timeout: 60 }, park.checkpoint), { kind: "sleep", until: clock + 1000, checkpoint: { deadline: 1_060_000 } });
    clock += 1000;
    const late = await wait({ jobId, timeout: 60 }, park.checkpoint);
    assert.equal(late.structuredOutput.status, "running");
    assert.match(late.output[0].text, /Still running after 60s; wait again or cancel/);

    for (;;) { if (jobs().get(jobId).status !== "running") break; await new Promise((resolve) => setTimeout(resolve, 20)); }
    const done = await wait({ jobId, timeout: 60 }, park.checkpoint);
    assert.equal(done.structuredOutput.status, "completed");
    assert.equal(done.structuredOutput.output, "finished\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the worker tools are offered while the extension loads, stay through a reload, and are withdrawn at a real shutdown", async () => {
  const names = () => workerExtensions().filter((item) => item.name === "workers.ext.pi-background").length;
  const { handlers } = load(() => {});
  const ctx = { cwd: tmpdir(), mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "reg", getSessionFile: () => undefined } } as any;
  assert.equal(names(), 1);
  await handlers.session_shutdown({ reason: "reload" });
  assert.equal(names(), 1);
  await handlers.session_shutdown({ reason: "quit" });
  assert.equal(names(), 0);
  handlers.session_start({}, ctx);
  assert.equal(names(), 1);
  await handlers.session_shutdown({ reason: "quit" });
  assert.equal(names(), 0);
});

test("after a reload the worker tools are withdrawn unless a next instance registered its own", async (t) => {
  const registered = () => workerExtensions().filter((item) => item.name === "workers.ext.pi-background");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = load(() => {});
  await old.handlers.session_shutdown({ reason: "reload" });
  const next = load(() => {});
  const replacement = registered()[0];
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.deepEqual(registered(), [replacement], "the old instance's timer leaves the replacement");
  await next.handlers.session_shutdown({ reason: "reload" });
  assert.equal(registered().length, 1, "the tools stay through the grace");
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.equal(registered().length, 0, "no instance followed the reload: the tools are withdrawn");
});

test("end to end in a durable harness: a worker's pi-background-wait parks while its job runs, is woken when it ends, and does not block the worker's other tool call", { timeout: 60_000 }, async () => {
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const dir = await mkdtemp(join(tmpdir(), "bg-e2e-"));
  const { handlers } = load(() => {});
  const ctx = { cwd: dir, mode: "print", ui: { setStatus() {}, setWidget() {} }, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => "e2e", getSessionFile: () => undefined } } as any;
  handlers.session_start({}, ctx);
  let harness: Awaited<ReturnType<typeof Harness.open>> | undefined;
  try {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const extension = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!;
    registry.install(extension);
    harness = await Harness.open(await openNodeSqliteStorage(join(dir, "e2e.sqlite")), { models: () => models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? dir }) }, BACKGROUND_CONTEXT);
    harness.resume();
    // The job id exists only in the first tool result: the later turns read it from the transcript.
    const jobIdOf = (context: { messages: any[] }) => /bg-[0-9a-f-]{36}/.exec(JSON.stringify(context.messages))![0];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("pi-background", { command: "sleep 2; echo e2e-done" }), { stopReason: "toolUse" }),
      (context) => {
        const jobId = jobIdOf(context as any);
        return fauxAssistantMessage([fauxToolCall("pi-background-wait", { jobId, timeout: 30 }), fauxToolCall("pi-background-log", { jobId })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage("done"),
    ]);
    const model = faux.getModel();
    const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [extension] } }, BACKGROUND_CONTEXT);
    const started = Date.now();
    const submission = await worker.submit({ type: "input", content: "run the job and wait for it" }, BACKGROUND_CONTEXT);
    const outcome = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(outcome.status, "done");
    const elapsed = Date.now() - started;

    const messages = (await worker.context(BACKGROUND_CONTEXT)).messages as any[];
    const results = messages.filter((message) => message.role === "toolResult");
    const resultOf = (name: string) => results.find((message) => message.toolName === name);
    const waited = resultOf("pi-background-wait"), logged = resultOf("pi-background-log");
    assert.match(JSON.stringify(waited.content), /e2e-done/);
    assert.match(waited.content[0].text, /completed \(exit code 0\)/);
    assert.ok(elapsed >= 2000 && elapsed < 30_000, `the wait ended after the job (2s) and before its timeout (30s): ${elapsed}ms`);
    assert.match(JSON.stringify(logged.content), /running/, "the log call ran while the job was still running");
    // The context lists results in call order; the timestamps say when each was recorded.
    assert.ok(logged.timestamp < waited.timestamp && logged.durationMs < 1000 && waited.durationMs >= 2000, "the parked wait did not hold back the other call's result");
  } finally {
    await harness?.close(BACKGROUND_CONTEXT);
    await handlers.session_shutdown({ reason: "quit" });
    await rm(dir, { recursive: true, force: true });
  }
});

test("in a durable harness, a worker's wait and log of output near the result limit keep both the job header and the output's end", { timeout: 60_000 }, async () => {
  const { Harness, createRegistry, MemoryStorage } = await import("@earendil-works/pi-durable");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const dir = await mkdtemp(join(tmpdir(), "bg-limit-"));
  const { handlers } = load(() => {});
  handlers.session_start({}, sessionCtx(dir, "limit"));
  let harness: Awaited<ReturnType<typeof Harness.open>> | undefined;
  try {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const extension = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!;
    registry.install(extension);
    harness = await Harness.open(new MemoryStorage(), { models: () => models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? dir }) }, BACKGROUND_CONTEXT);
    harness.resume();
    const jobIdOf = (context: { messages: any[] }) => /bg-[0-9a-f-]{36}/.exec(JSON.stringify(context.messages))![0];
    // One 51,200-byte line that ends in the failure, then many short lines: the byte limit and the line limit.
    const command = "head -c 51195 /dev/zero | tr '\\0' x; echo ERROR-AT-END; seq 1 3000; echo LAST-LINE-FAILED; exit 7";
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("pi-background", { command: "head -c 51195 /dev/zero | tr '\\0' x; echo ERROR-AT-END; exit 7" }), { stopReason: "toolUse" }),
      (context) => fauxAssistantMessage(fauxToolCall("pi-background-wait", { jobId: jobIdOf(context as any), timeout: 30 }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("pi-background", { command }), { stopReason: "toolUse" }),
      (context) => { const ids = [...JSON.stringify((context as any).messages).matchAll(/bg-[0-9a-f-]{36}/g)].map((match) => match[0]); return fauxAssistantMessage(fauxToolCall("pi-background-wait", { jobId: ids.at(-1)!, timeout: 30, tail: 5000 }), { stopReason: "toolUse" }); },
      (context) => { const ids = [...JSON.stringify((context as any).messages).matchAll(/bg-[0-9a-f-]{36}/g)].map((match) => match[0]); return fauxAssistantMessage(fauxToolCall("pi-background-log", { jobId: ids.at(-1)!, tail: 5000 }), { stopReason: "toolUse" }); },
      fauxAssistantMessage("done"),
    ]);
    const model = faux.getModel();
    const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [extension] } }, BACKGROUND_CONTEXT);
    const outcome = await (await worker.submit({ type: "input", content: "run the jobs" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    assert.equal(outcome.status, "done");
    const results = ((await worker.context(BACKGROUND_CONTEXT)).messages as any[]).filter((message) => message.role === "toolResult" && message.toolName !== "pi-background");
    assert.equal(results.length, 3);
    for (const [result, end] of [[results[0], "ERROR-AT-END"], [results[1], "LAST-LINE-FAILED"], [results[2], "LAST-LINE-FAILED"]] as const) {
      const text = result.content.map((item: any) => item.text).join("\n");
      assert.match(text, /Background job bg-[0-9a-f-]{36} failed \(exit code 7\)/, `${result.toolName} keeps the header`);
      assert.match(text, /Log: .*\.log/);
      assert.match(text, new RegExp(`${end}\n---`), `${result.toolName} keeps the end of the output`);
      assert.doesNotMatch(text, /<harness>/, `${result.toolName} needs no truncation by the harness`);
    }
  } finally {
    await harness?.close(BACKGROUND_CONTEXT);
    await handlers.session_shutdown({ reason: "quit" });
    await rm(dir, { recursive: true, force: true });
  }
});

test("the main agent lists this session's jobs and reads one's output; another session's job is unknown", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = (id: string) => ({ cwd, isIdle: () => true, sessionManager: { ...tree, getSessionId: () => id, getSessionFile: () => undefined } }) as any;
    assert.equal(tools["pi-background-list"].annotations.readOnlyHint, true);
    assert.equal(tools["pi-background-log"].annotations.readOnlyHint, true);
    assert.deepEqual((await tools["pi-background-list"].execute("t", {}, undefined, undefined, ctx("list-a"))).structuredContent, { jobs: [] });
    const { details } = await tools["pi-background"].execute("t", { command: "echo hello-log", name: "greeter", ...quiet }, undefined, undefined, ctx("list-a"));
    const listed = await tools["pi-background-list"].execute("t", {}, undefined, undefined, ctx("list-a"));
    assert.equal(listed.structuredContent.jobs.length, 1);
    assert.equal(listed.structuredContent.jobs[0].jobId, details.jobId);
    assert.equal(listed.structuredContent.jobs[0].name, "greeter");
    assert.match(listed.content[0].text, new RegExp(details.jobId));
    assert.deepEqual((await tools["pi-background-list"].execute("t", {}, undefined, undefined, ctx("list-b"))).structuredContent, { jobs: [] });
    await settled(details.jobId);
    const log = await tools["pi-background-log"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx("list-a"));
    assert.match(log.content[0].text, /hello-log/);
    assert.match(log.content[0].text, /untrusted command data/);
    assert.equal(log.structuredContent.status, "completed");
    assert.equal(log.structuredContent.exitCode, 0);
    await assert.rejects(tools["pi-background-log"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx("list-b")), /Unknown background job/);
    await assert.rejects(tools["pi-background-log"].execute("t", { jobId: "bg-nope" }, undefined, undefined, ctx("list-a")), /Unknown background job/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a timeout that fires after the command exited, while its pipes settle, does not fail a finished job", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "late-timeout");
    // The shell exits at once; a background loop keeps the pipe busy for about 0.6s, so the job settles well after its 0.25s timeout.
    const { details } = await tools["pi-background"].execute("t", { command: "(for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 0.05; echo tick; done) & exit 0", timeout: 0.25, ...quiet }, undefined, undefined, ctx);
    const job = jobs().get(details.jobId);
    await until(() => job.status !== "running");
    assert.deepEqual([job.status, job.timedOut, job.exitCode], ["completed", false, 0]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a log read says what was dropped: the view, a log that hit its cap, or a log that failed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "notes");
    const { details } = await tools["pi-background"].execute("t", { command: "echo hi", ...quiet }, undefined, undefined, ctx);
    const job = jobs().get(details.jobId);
    await until(() => job.status !== "running");
    const read = async (tail?: number) => (await tools["pi-background-log"].execute("t", { jobId: details.jobId, tail }, undefined, undefined, ctx)).content[0].text as string;
    assert.doesNotMatch(await read(), /dropped|stops at|incomplete/);
    job.outputTruncated = true;
    assert.match(await read(), /dropped from this view; the log file has it/);
    job.logTruncated = true;
    const capped = await read();
    assert.match(capped, /dropped from this view\./);
    assert.doesNotMatch(capped, /the log file has it/);
    assert.match(capped, /stops at 50 MiB/);
    job.logTruncated = false;
    job.logError = "disk full";
    const failed = await read();
    assert.doesNotMatch(failed, /the log file has it/);
    assert.match(failed, /log file is incomplete: disk full/);
    job.logError = undefined;
    job.outputTruncated = false;
    job.logTruncated = true;
    const onlyLog = await read();
    assert.doesNotMatch(onlyLog, /dropped from this view/);
    assert.match(onlyLog, /stops at 50 MiB/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a worker's log read says what was dropped: the view, a log that hit its cap, or a log that failed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { handlers } = loadFull();
    handlers.session_start({}, sessionCtx(cwd, "worker-notes"));
    const extension = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!;
    const worker: Record<string, any> = Object.fromEntries(extension.tools!.map((tool: any) => [tool.name, tool]));
    const started = await worker["pi-background"].execute({ command: "echo hi" }, { env: { cwd } }, {});
    const job = await settled(started.structuredOutput.jobId);
    const read = async () => { const result = await worker["pi-background-log"].execute({ jobId: job.id }, { env: { cwd } }, {}); return { text: result.output[0].text as string, truncated: result.structuredOutput.truncated as boolean }; };
    assert.deepEqual(await read().then(({ text, truncated }) => [/dropped|stops at|incomplete/.test(text), truncated]), [false, false]);
    job.outputTruncated = true;
    assert.match((await read()).text, /dropped from this view; the log file has it/);
    job.logTruncated = true;
    const capped = await read();
    assert.doesNotMatch(capped.text, /the log file has it/);
    assert.match(capped.text, /stops at 50 MiB/);
    job.outputTruncated = false;
    const onlyLog = await read();
    assert.doesNotMatch(onlyLog.text, /dropped from this view/);
    assert.equal(onlyLog.truncated, true);
    job.logTruncated = false;
    job.outputTruncated = true;
    job.logError = "disk\u001b[31m full";
    const failed = await read();
    assert.doesNotMatch(failed.text, /the log file has it/);
    assert.match(failed.text, /log file is incomplete: disk\[31m full/);
    await handlers.session_shutdown({ reason: "quit" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const bashCtx = (cwd: string, id: string) => sessionCtx(cwd, id, { model: { provider: "p", id: "m" } });
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

test("bash: a command that ends within its timeout returns what Pi's bash returns, truncated output and failures included", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-bash-"));
  try {
    const { tools } = loadFull();
    const ctx = bashCtx(cwd, "same");
    const { createBashToolDefinition } = await import("@earendil-works/pi-coding-agent");
    const pi = createBashToolDefinition(cwd);
    const strip = (result: any) => ({ ...result, structuredContent: { ...result.structuredContent, wall_time_seconds: 0 } });
    for (const command of ["echo partial; exit 3", "true"]) {
      assert.deepEqual(strip(await tools.bash.execute("t", { command }, undefined, undefined, ctx)), strip(await pi.execute("t", { command }, undefined, undefined, ctx)), command);
    }
    // Stdout and stderr arrive on two pipes, so which of them the kernel delivers first differs between two runs of the same
    // command. Only that interleaving is normalized, to the one this command writes last: the single stderr line moves to the
    // end of the text and of the output. Everything else about the two results must match, as for the other commands.
    const mixed = "echo out; echo err >&2; echo $PI_SESSION_ID $PI_MODEL";
    const stderrLast = (result: any) => {
      const move = (text: string) => {
        const lines = text.split("\n"), at = lines.indexOf("err");
        assert.notEqual(at, -1, `stderr is kept: ${JSON.stringify(text)}`);
        assert.equal(lines.lastIndexOf("err"), at, `one stderr line: ${JSON.stringify(text)}`);
        const kept = lines.filter((_line, index) => index !== at);
        kept.splice(kept.length - 1, 0, "err");
        return kept.join("\n");
      };
      const content = result.content.map((block: any, index: number) => (index === 0 && block.type === "text" ? { ...block, text: move(block.text) } : block));
      return { ...result, content, structuredContent: { ...result.structuredContent, output: move(result.structuredContent.output) } };
    };
    const mixedResults = [strip(await tools.bash.execute("t", { command: mixed }, undefined, undefined, ctx)), strip(await pi.execute("t", { command: mixed }, undefined, undefined, ctx))];
    for (const result of mixedResults) assert.equal(result.structuredContent.output, result.content[0].text, "the output is the text itself");
    assert.deepEqual(stderrLast(mixedResults[0]), stderrLast(mixedResults[1]), mixed);
    const ours = await tools.bash.execute("t", { command: "seq 1 5000" }, undefined, undefined, ctx);
    const theirs: any = await pi.execute("t", { command: "seq 1 5000" }, undefined, undefined, ctx);
    assert.deepEqual(ours.details.truncation, theirs.details.truncation);
    assert.equal(await readFile(ours.details.fullOutputPath, "utf8"), await readFile(theirs.details.fullOutputPath, "utf8"));
    assert.deepEqual(strip(ours), strip({ ...theirs, details: { ...theirs.details, fullOutputPath: ours.details.fullOutputPath }, content: [{ type: "text", text: theirs.content[0].text.replace(theirs.details.fullOutputPath, ours.details.fullOutputPath) }] }));
    await assert.rejects(tools.bash.execute("t", { command: "true" }, undefined, undefined, { ...ctx, cwd: join(cwd, "missing") }), /Working directory does not exist/);
    assert.equal([...jobs().values()].filter((job: any) => job.sessionId === "same").length, 0, "a finished call leaves no job");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: a command past its timeout moves to the background, keeps running, and its completion arrives as a job's", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-bash-"));
  let jobId: string | undefined;
  let tools: Record<string, any> | undefined;
  let ctx: any;
  try {
    const sent: any[] = [];
    const loaded = loadFull(sent);
    tools = loaded.tools;
    const { handlers } = loaded;
    ctx = bashCtx(cwd, "moved");
    handlers.session_start({}, ctx);
    const abort = new AbortController();
    const begun = Date.now();
    const result = await tools.bash.execute("t", { command: "echo before; sleep 1.5; echo after; touch done", timeout: 0.5 }, abort.signal, undefined, ctx);
    jobId = result.structuredContent.background_job_id;
    assert.ok(Date.now() - begun < 1400, `returned after ${Date.now() - begun}ms`);
    assert.match(jobId!, /^bg-/);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.exit_code, undefined);
    assert.match(result.structuredContent.output, /before/);
    assert.match(result.content[0].text, new RegExp(`^before\\n\\n\\n\\[Still running after 0.5 seconds: moved to the background as job ${jobId}[\\s\\S]*pi-background-cancel`));
    // An Esc later in the turn no longer reaches a command that moved.
    abort.abort();
    const listed = await tools["pi-background-list"].execute("t", {}, undefined, undefined, ctx);
    assert.deepEqual(listed.details.jobs.map((job: any) => [job.jobId, job.status]), [[jobId, "running"]]);
    const job = await settled(jobId!);
    assert.deepEqual([job.status, job.exitCode], ["completed", 0]);
    await access(join(cwd, "done"));
    await until(() => sent.length === 1);
    const [message, options] = sent[0];
    assert.deepEqual([message.details.jobId, message.details.command], [jobId, "echo before; sleep 1.5; echo after; touch done"]);
    assert.match(message.content, /before\nafter/);
    assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
    assert.equal(await readFile(result.structuredContent.background_log_path, "utf8"), "before\nafter\n");
  } finally {
    if (jobId && tools && ctx) {
      await tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx).catch(() => {});
      await settled(jobId).catch(() => {});
    }
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: Esc kills the whole tree of a call that waits, and a session shutdown kills a command that moved", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-bash-"));
  try {
    const sent: any[] = [];
    const session = SessionManager.inMemory(cwd);
    const { tools, handlers } = loadFull(sent, (type, data) => session.appendCustomEntry(type, data));
    const ctx = sessionCtx(cwd, "esc", { model: { provider: "p", id: "m" }, sessionManager: session });
    handlers.session_start({}, ctx);
    const abort = new AbortController();
    const call = tools.bash.execute("t", { command: "sleep 30 & echo $! > child; echo waiting; sleep 30" }, abort.signal, undefined, ctx);
    await until(() => [...jobs().values()].some((job: any) => job.sessionId === session.getSessionId() && job.capture.includes("waiting")));
    abort.abort();
    await assert.rejects(call, /waiting\n\n\nCommand aborted/);
    const child = Number(await readFile(join(cwd, "child"), "utf8"));
    await until(() => gone(child));
    const moved = await tools.bash.execute("t", { command: "sleep 30 & echo $! > child2; sleep 30", timeout: 0.3 }, undefined, undefined, ctx);
    const child2 = Number(await readFile(join(cwd, "child2"), "utf8"));
    await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
    assert.equal((await settled(moved.structuredContent.background_job_id)).status, "cancelled");
    await until(() => gone(child2));
    handlers.session_start({}, ctx);
    assert.equal(sent.length, 1, "only the moved job leaves a stopped notice");
    assert.equal(sent[0][0].details.jobId, moved.structuredContent.background_job_id);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: a server or a subshell started with & outlives the call, and its writes after the call do not kill it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-bash-"));
  try {
    const { tools } = loadFull();
    const ctx = bashCtx(cwd, "amp");
    const late = await tools.bash.execute("t", { command: "(sleep 0.5; echo late; touch F) & echo started" }, undefined, undefined, ctx);
    assert.deepEqual([late.content[0].text, late.structuredContent.exit_code], ["started\n", 0]);
    await until(() => [...jobs().values()].every((job: any) => job.sessionId !== "amp"));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await access(join(cwd, "F"));
    const { createServer } = await import("node:net");
    const port = await new Promise<number>((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as any; probe.close(() => resolve(port)); }); });
    const served = await tools.bash.execute("t", { command: `python3 -u -m http.server ${port} --bind 127.0.0.1 & echo $! > server; sleep 1` }, undefined, undefined, ctx);
    assert.equal(served.structuredContent.exit_code, 0);
    const server = Number(await readFile(join(cwd, "server"), "utf8"));
    try {
      // Each request makes the server write a log line to the pipe it inherited from the call.
      for (let i = 0; i < 3; i++) {
        assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      assert.equal(gone(server), false);
    } finally {
      process.kill(server, "SIGKILL");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: the default timeout comes from pi-background.json and applies only when the call gives none; a bad value throws", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-bash-"));
  const agentDir = await mkdtemp(join(tmpdir(), "bg-agent-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    assert.match(loadFull().tools.bash.description, /120 seconds when none is given/);
    await writeFile(join(agentDir, "pi-background.json"), JSON.stringify({ bashTimeout: 0.3 }));
    const { tools } = loadFull();
    assert.match(tools.bash.description, /0\.3 seconds when none is given/);
    const ctx = bashCtx(cwd, "default");
    const defaulted = await tools.bash.execute("t", { command: "sleep 1; echo done" }, undefined, undefined, ctx);
    assert.match(defaulted.structuredContent.background_job_id, /^bg-/);
    const given = await tools.bash.execute("t", { command: "sleep 1; echo done" , timeout: 5 }, undefined, undefined, ctx);
    assert.deepEqual([given.content[0].text, given.structuredContent.exit_code, given.structuredContent.background_job_id], ["done\n", 0, undefined]);
    await settled(defaulted.structuredContent.background_job_id);
    await writeFile(join(agentDir, "pi-background.json"), JSON.stringify({ bashTimeout: "2m" }));
    assert.throws(() => loadFull(), /pi-background\.json: bashTimeout must be a number/);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    await rm(cwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("pruning protects finished worker jobs inside the 30s grace window and prunes them after", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-worker-prune-"));
  try {
    jobs().clear();
    const { tools, handlers } = loadFull();
    const ctx = bashCtx(cwd, "wp");
    handlers.session_start({}, ctx);
    const startTool: any = workerExtensions().find((item) => item.name === "workers.ext.pi-background")!.tools!.find((t: any) => t.name === "pi-background")!;
    const execApi = { env: { cwd } } as any;
    const oldWorker = (await startTool.execute({ command: "true" }, execApi, {} as any)).structuredOutput.jobId as string;
    const freshWorker = (await startTool.execute({ command: "true" }, execApi, {} as any)).structuredOutput.jobId as string;
    await settled(oldWorker);
    await settled(freshWorker);
    jobs().get(oldWorker).finishedAt = Date.now() - 31_000;
    const quiet = { notifyOnCompletion: false, triggerOnCompletion: false };
    const filler = await Promise.all(Array.from({ length: 100 }, () => tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx)));
    for (const { details } of filler) await settled(details.jobId);
    assert.ok(!jobs().has(oldWorker), "worker job past 30s grace is pruned");
    assert.ok(jobs().has(freshWorker), "freshly finished worker job stays protected");
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash omits background_log_path on logError, sanitizes logPath text, and aborts after realpath without launching", async () => {
  const base = await mkdtemp(join(tmpdir(), "bg-san-"));
  const bidiCwd = join(base, "dir\u200bname");
  const badLogCwd = join(base, "badlog");
  let movedId: string | undefined;
  let tools: Record<string, any> | undefined;
  let badCtx: any;
  try {
    await mkdir(bidiCwd, { recursive: true });
    await mkdir(badLogCwd, { recursive: true });
    await writeFile(join(badLogCwd, ".pi"), "not-a-dir");
    const sent: any[] = [];
    const loaded = loadFull(sent);
    tools = loaded.tools;
    const { handlers } = loaded;
    badCtx = bashCtx(badLogCwd, "badlog");
    handlers.session_start({}, badCtx);
    const moved = await tools.bash.execute("t", { command: "sleep 1; echo ok", timeout: 0.2 }, undefined, undefined, badCtx);
    movedId = moved.structuredContent.background_job_id;
    assert.equal(moved.structuredContent.background_log_path, undefined);
    assert.match(moved.content[0].text, /Could not create the log/);

    const bidiCtx = bashCtx(bidiCwd, "bidi");
    handlers.session_start({}, bidiCtx);
    const started = await tools["pi-background"].execute("t", { command: "echo hi", notifyOnCompletion: true, triggerOnCompletion: true }, undefined, undefined, bidiCtx);
    await settled(started.details.jobId);
    const listed = await tools["pi-background-list"].execute("t", {}, undefined, undefined, bidiCtx);
    assert.ok(!listed.content[0].text.includes("\u200b"));
    const logged = await tools["pi-background-log"].execute("t", { jobId: started.details.jobId }, undefined, undefined, bidiCtx);
    assert.ok(!logged.content[0].text.includes("\u200b"));
    await until(() => sent.some((entry) => entry[0].details.jobId === started.details.jobId));
    const bidiNotice = sent.find((entry) => entry[0].details.jobId === started.details.jobId)![0];
    assert.ok(!bidiNotice.content.includes("\u200b"));

    // Abort flipped right after the first check (so access/realpath complete before re-check).
    let reads = 0;
    const lateAbort = { get aborted() { return ++reads >= 2; }, addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
    const before = jobs().size;
    await assert.rejects(tools.bash.execute("t", { command: "echo should-not-run", timeout: 0.2 }, lateAbort, undefined, bidiCtx), /abort/i);
    assert.equal(jobs().size, before);
  } finally {
    if (movedId && tools && badCtx) {
      await tools["pi-background-cancel"].execute("t", { jobId: movedId }, undefined, undefined, badCtx).catch(() => {});
      await settled(movedId).catch(() => {});
    }
    await rm(base, { recursive: true, force: true });
  }
});

test("formatDuration formats seconds, minutes, and hours via formatElapsed", async () => {
  const { formatDuration } = await import("./jobs.ts");
  assert.equal(formatDuration({ startedAt: 1000, finishedAt: 46_000 }), "45s");
  assert.equal(formatDuration({ startedAt: 1000, finishedAt: 193_000 }), "3m12s");
  assert.equal(formatDuration({ startedAt: 1000, finishedAt: 3_901_000 }), "1h05m");
  assert.equal(formatDuration({ startedAt: 5000, finishedAt: 1000 }), "0s");
});

test("/bg pane skips timer redraws while idle and redraws when job output or status changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-idle-"));
  try {
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "idle-pane", { mode: "tui" });
    const { details } = await tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx);
    const job = await settled(details.jobId);
    let renders = 0;
    let pane: any;
    ctx.ui.custom = async (factory: any) => { pane = factory({ terminal: { rows: 30 }, requestRender() { renders++; } }, { fg: (_c: string, text: string) => text, bg: (_c: string, text: string) => text, bold: (text: string) => text }, { getKeys: () => ["x"], matches: () => false }, () => {}); };
    await tools["/bg"].handler("", ctx);
    try {
      pane.render(80);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(renders, 0, "idle finished job triggers no timer redraws");
      job.output += "updated\n";
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.equal(renders, 1, "changed output triggers one redraw");
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.equal(renders, 1, "steady again triggers no further redraws");
    } finally { pane.dispose(); }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: when truncated output moves to the background, the still-running note precedes Pi's truncation footer so the renderer shows it once", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-trunc-"));
  let jobId: string | undefined;
  let tools: Record<string, any> | undefined;
  let ctx: any;
  try {
    const loaded = loadFull();
    tools = loaded.tools;
    ctx = bashCtx(cwd, "trunc-moved");
    loaded.handlers.session_start({}, ctx);
    const result = await tools.bash.execute("t", { command: "seq 1 5000; sleep 5", timeout: 0.5 }, undefined, undefined, ctx);
    jobId = result.structuredContent.background_job_id;
    assert.ok(result.details?.truncation?.truncated);
    const fullOutputPath: string = result.details.fullOutputPath;
    const text: string = result.content[0].text;
    const noteIndex = text.indexOf(`[Still running after 0.5 seconds: moved to the background as job ${jobId}`);
    const footerIndex = text.indexOf(`Full output: ${fullOutputPath}`);
    assert.ok(noteIndex >= 0 && footerIndex > noteIndex, "still-running note precedes Pi's truncation footer");
    const { createBashToolDefinition, initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme();
    const piBash = createBashToolDefinition(cwd);
    const rendered = piBash.renderResult!(result, { expanded: true, isPartial: false }, undefined as any, { showImages: false, state: {} } as any);
    const renderedText = rendered.render(200).join("\n");
    assert.equal(renderedText.split(fullOutputPath).length - 1, 1, "truncation footer is rendered once");
    assert.match(renderedText, new RegExp(`Still running after 0\\.5 seconds: moved to the background as job ${jobId}`));
  } finally {
    if (jobId && tools && ctx) {
      await tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx).catch(() => {});
      await settled(jobId).catch(() => {});
    }
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: the log of a command that moved keeps the start of a long output, in order with what follows", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-long-"));
  try {
    const { tools, handlers } = loadFull();
    const ctx = bashCtx(cwd, "long-moved");
    handlers.session_start({}, ctx);
    const result = await tools.bash.execute("t", { command: "echo é-first; seq 1 90000; sleep 1.5; echo last", timeout: 1 }, undefined, undefined, ctx);
    const { background_job_id: jobId, background_log_path: logPath } = result.structuredContent;
    assert.match(await readFile(logPath, "utf8"), /^é-first\n1\n2\n/, "the log has the output so far when the call returns");
    await jobs().get(jobId).finished;
    assert.equal(await readFile(logPath, "utf8"), ["é-first", ...Array.from({ length: 90000 }, (_, index) => index + 1), "last", ""].join("\n"));
    await handlers.session_shutdown({ reason: "quit" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a child that ignores SIGTERM does not outlive a Pi that exits right after its job timed out", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-grace-"));
  const command = "(trap '' TERM; sleep 30) & wait";
  try {
    const script = `
      const { createJobs } = await import(${JSON.stringify(new URL("./job-manager.ts", import.meta.url).href)});
      const jobs = createJobs({ sendMessage() {} }, { sessionId: "s", shuttingDown: false });
      const job = await jobs.start({ command: ${JSON.stringify(command)}, timeout: 0.3 }, { cwd: ${JSON.stringify(cwd)}, sessionManager: { getLeafId: () => null, getSessionId: () => "s", getSessionFile: () => undefined } });
      await job.finished;
      console.log(job.pid);
      process.exit(0);`;
    const { spawnSync } = await import("node:child_process");
    const pi = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
    const pid = Number(pi.stdout.trim());
    assert.ok(pid > 0, pi.stderr);
    try {
      const deadline = Date.now() + 1000;
      while (!gone(-pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(gone(-pid), true, "the exit killed the group");
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch {}
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a tasks folder that already existed without a .gitignore gets one, and an existing one is kept", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-ignore-"));
  const file = join(cwd, ".pi/tasks/.gitignore");
  try {
    await mkdir(join(cwd, ".pi/tasks"), { recursive: true });
    const { tools } = loadFull();
    const ctx = sessionCtx(cwd, "ignore");
    const run = async () => settled((await tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx)).details.jobId);
    await run();
    assert.equal(await readFile(file, "utf8"), "*\n");
    await writeFile(file, "mine\n");
    await run();
    assert.equal(await readFile(file, "utf8"), "mine\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: when the output before the move could not be saved, the log says so and has the latest of it and all that follows", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-nosave-")), temp = process.env.TMPDIR;
  try {
    const { tools, handlers } = loadFull();
    const ctx = bashCtx(cwd, "nosave");
    handlers.session_start({}, ctx);
    process.env.TMPDIR = join(cwd, "missing");
    const result = await tools.bash.execute("t", { command: "echo first; seq 1 90000; sleep 1.5; echo later", timeout: 1 }, undefined, undefined, ctx)
      .finally(() => { if (temp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temp; });
    assert.equal(result.details.fullOutputPath, undefined);
    const { background_job_id: jobId, background_log_path: logPath } = result.structuredContent;
    assert.ok(logPath, result.content[0].text);
    await jobs().get(jobId).finished;
    const log = await readFile(logPath, "utf8");
    assert.match(log, /^\[The output before this was not saved\]\n/);
    assert.ok(log.endsWith("\n89999\n90000\nlater\n"), log.slice(-60));
    const read = (await tools["pi-background-log"].execute("t", { jobId, tail: 5 }, undefined, undefined, ctx)).content[0].text;
    assert.doesNotMatch(read, /the log file has it/);
    assert.match(read, /The start of the output is not in the log file/);
    await handlers.session_shutdown({ reason: "quit" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** An extension instance on a real session tree, which takes what the extension sends and appends as Pi does while idle. */
const onTree = (cwd: string, session = SessionManager.inMemory(cwd)) => {
  const sent: any[] = [], notices: string[] = [], status: (string | undefined)[] = [];
  const tools: Record<string, any> = {}, handlers: Record<string, any> = {};
  background({
    registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {},
    on: (name: string, handler: any) => { handlers[name] = handler; },
    appendEntry: (type: string, data: unknown) => session.appendCustomEntry(type, data),
    sendMessage: (message: any, options: any) => { sent.push([message, options]); session.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); },
  } as any);
  const state = { idle: true };
  const ctx = { cwd, mode: "print", ui: { setStatus: (_key: string, text?: string) => status.push(text), setWidget() {}, notify: (text: string) => notices.push(text) }, isIdle: () => state.idle, sessionManager: session } as any;
  handlers.session_start({}, ctx);
  const run = async (tool: string, params: object) => (await tools[tool].execute("t", params, undefined, undefined, ctx));
  const tree = (id: string) => { session.branch(id); handlers.session_tree({}, ctx); };
  return { session, sent, notices, status, tools, handlers, ctx, state, run, tree };
};
/** Two branches: what is launched on \x60launched\x60 is not on \x60other\x60. */
const fork = (session: SessionManager) => {
  const root = session.appendCustomEntry("mark"), launched = session.appendCustomEntry("mark");
  session.branch(root);
  const other = session.appendCustomEntry("mark");
  session.branch(launched);
  return { launched, other };
};

test("a result waits for its branch, says so once, stays readable, and is delivered once when the session is back and idle", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const pi = onTree(cwd);
    const { launched, other } = fork(pi.session);
    const { details: { jobId } } = await pi.run("pi-background", { command: "sleep 0.3; echo result", name: "lane" });
    pi.tree(other);
    await settled(jobId);
    await until(() => pi.notices.length === 1);
    assert.match(pi.notices[0], new RegExp(`${jobId} \\(lane\\) completed[\\s\\S]*another branch[\\s\\S]*/tree`));
    assert.equal(pi.status.at(-1), "bg 1 waiting on another branch · /bg");
    assert.match((await pi.run("pi-background-log", { jobId })).content[0].text, /result/);
    assert.match((await pi.run("pi-background-list", {})).content[0].text, /completed/);
    pi.handlers.agent_settled({}, pi.ctx);
    assert.equal(pi.sent.length, 0);
    assert.equal(pi.notices.length, 1);

    // A /tree that is cancelled sends no event: a busy session is asked again.
    pi.state.idle = false;
    pi.tree(launched);
    assert.equal(pi.sent.length, 0);
    pi.state.idle = true;
    await until(() => pi.sent.length === 1, 3000);
    assert.equal(pi.sent[0][0].details.jobId, jobId);
    assert.deepEqual(pi.sent[0][1], { deliverAs: "steer", triggerTurn: true });
    assert.equal(pi.status.at(-1), undefined);
    pi.tree(other);
    pi.tree(launched);
    assert.equal(pi.sent.length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("inside a run a result on its branch is sent at once, and a wake-up off its branch is dropped", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const pi = onTree(cwd);
    const { launched, other } = fork(pi.session);
    const slow = await pi.run("pi-background", { command: "sleep 30", wakeAfter: 0.2 });
    pi.tree(other);
    await new Promise((resolve) => setTimeout(resolve, 400));
    pi.tree(launched);
    assert.equal(pi.sent.length, 0);
    pi.handlers.agent_start({}, pi.ctx);
    pi.state.idle = false;
    const quick = await pi.run("pi-background", { command: "true" });
    await settled(quick.details.jobId);
    await until(() => pi.sent.length === 1);
    assert.equal(pi.sent[0][0].details.jobId, quick.details.jobId);
    await pi.run("pi-background-cancel", { jobId: slow.details.jobId });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a completion and a stop notice held at quit reach a resumed session on their branch only, once", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const first = onTree(cwd);
    const { launched, other } = fork(first.session);
    const done = await first.run("pi-background", { command: "sleep 0.3; echo held result", name: "done" });
    const cut = await first.run("pi-background", { command: "sleep 30" });
    first.tree(other);
    await settled(done.details.jobId);
    await until(() => first.notices.length === 1);
    await first.handlers.session_shutdown({ reason: "quit" });
    assert.equal(first.sent.length, 0);
    jobs().clear();

    const second = onTree(cwd, first.session);
    assert.equal(second.sent.length, 0);
    assert.equal(second.status.at(-1), "bg 2 waiting on another branch · /bg");
    assert.match((await second.run("pi-background-log", { jobId: done.details.jobId })).content[0].text, /completed[\s\S]*held result/);
    // Quitting again holds nothing twice.
    const entries = second.session.getEntries().length;
    await second.handlers.session_shutdown({ reason: "quit" });
    assert.equal(second.session.getEntries().length, entries);
    jobs().clear();

    const third = onTree(cwd, first.session);
    third.tree(launched);
    assert.deepEqual(third.sent.map(([message, options]) => [message.details.jobId, message.details.status, options.triggerTurn]), [
      [done.details.jobId, "completed", true],
      [cut.details.jobId, "cancelled", false],
    ]);
    assert.match(third.sent[0][0].content, /held result/);
    assert.match(third.sent[1][0].content, /was stopped/);
    await third.handlers.session_shutdown({ reason: "quit" });
    jobs().clear();
    // Delivered on one branch: a resume on any branch does not give it again.
    first.session.branch(other);
    const fourth = onTree(cwd, first.session);
    fourth.tree(launched);
    assert.equal(fourth.sent.length, 0);
    await fourth.handlers.session_shutdown({ reason: "quit" });
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a held entry that is malformed is skipped, and what is read back is cleaned and never names a file to delete", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const session = SessionManager.inMemory(cwd), named = join(cwd, "named"), jobId = "bg-00000000-0000-4000-8000-000000000000";
    await writeFile(named, "kept");
    const notice = { jobId, command: "true", cwd, logPath: named, status: "completed", output: "a\u001b]0;title\u0007b\u200bc", outputTruncated: false, logTruncated: false, finishedAt: 1 };
    const held = { sessionId: session.getSessionId(), anchor: null, startedAt: 0, notifyOnCompletion: true, triggerOnCompletion: true, triggerTurn: false, content: "held", notice };
    // One wrong value each, and an id of its own, so that no entry stands in for another.
    const wrong: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ sessionId: 1 }, {}], [{ content: 1 }, {}], [{}, { command: 1 }], [{}, { cwd: 1 }], [{}, { logPath: 1 }], [{}, { output: 1 }],
      [{}, { name: 1 }], [{}, { description: 1 }], [{}, { error: 1 }], [{}, { logError: 1 }],
      [{}, { jobId: "\u001b[2J" }], [{}, { jobId: ["bg-00000000-0000-4000-8000-000000000001"] }], [{}, { status: "running" }],
      [{ anchor: 1 }, {}], [{}, { exitCode: "0" }],
      [{ startedAt: "0" }, {}], [{ startedAt: undefined }, {}], [{}, { finishedAt: null }], [{}, { finishedAt: Infinity }],
      [{ notifyOnCompletion: 1 }, {}], [{ triggerOnCompletion: "false" }, {}], [{ triggerTurn: undefined }, {}], [{}, { outputTruncated: 0 }], [{}, { logTruncated: null }],
    ];
    const malformed = wrong.map(([entry, part], index) => ({ ...held, ...entry, notice: { ...notice, jobId: `bg-00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, ...part } }));
    for (const data of [undefined, null, 1, {}, { ...held, notice: null }, ...malformed]) session.appendCustomEntry("background-bash-held", data);
    session.appendCustomMessageEntry("background-bash", "no details", false);
    session.appendCustomEntry("background-bash-held", held);
    const pi = onTree(cwd, session);
    assert.deepEqual(pi.sent.map(([message]) => message.details.jobId), [jobId]);
    assert.doesNotMatch(pi.sent[0][0].details.output, /[\u001b\u0007\u200b]/);
    // Pruned like any delivered job, which leaves the file it names.
    const quietly = await Promise.all(Array.from({ length: 101 }, () => pi.run("pi-background", { command: "true", ...quiet })));
    for (const { details } of quietly) await settled(details.jobId);
    await until(() => !jobs().has(jobId));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await readFile(named, "utf8"), "kept");
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a fork that holds the launch and the held entry gets nothing, and the session it came from still gets the result once", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const first = onTree(cwd);
    const { launched, other } = fork(first.session);
    const { details: { jobId } } = await first.run("pi-background", { command: "sleep 0.3" });
    first.tree(other);
    await settled(jobId);
    await first.handlers.session_shutdown({ reason: "fork" });
    const copy = SessionManager.inMemory(cwd, undefined, structuredClone(first.session.getEntries()));
    assert.notEqual(copy.getSessionId(), first.session.getSessionId());
    assert.ok(copy.getEntry(launched) && copy.getEntries().some((entry) => entry.type === "custom" && entry.customType === "background-bash-held"));

    // The same process, which still has the job, and then a new one, which has the copied entry only.
    for (const restarted of [false, true]) {
      if (restarted) jobs().clear();
      const forked = onTree(cwd, copy);
      forked.tree(launched);
      assert.equal(forked.sent.length, 0);
      assert.match((await forked.run("pi-background-list", {})).content[0].text, /No background jobs/);
      await forked.handlers.session_shutdown({ reason: "resume" });
    }

    jobs().clear();
    const back = onTree(cwd, first.session);
    back.tree(launched);
    back.tree(other);
    back.tree(launched);
    assert.deepEqual(back.sent.map(([message]) => message.details.jobId), [jobId]);
    await back.handlers.session_shutdown({ reason: "quit" });
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a surviveReload job that finishes off its branch between two reloads is delivered once on return", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    const before = onTree(cwd);
    const { launched, other } = fork(before.session);
    const { details: { jobId } } = await before.run("pi-background", { command: "while [ ! -e go ]; do sleep 0.05; done; echo survived", surviveReload: true });
    before.tree(other);
    await before.handlers.session_shutdown({ reason: "reload" });
    const during = onTree(cwd, before.session);
    assert.equal(jobs().get(jobId).status, "running");
    await writeFile(join(cwd, "go"), "");
    await settled(jobId);
    await until(() => during.notices.length === 1);
    await during.handlers.session_shutdown({ reason: "reload" });
    const after = onTree(cwd, before.session);
    assert.equal(after.status.at(-1), "bg 1 waiting on another branch · /bg");
    after.tree(launched);
    after.tree(other);
    after.tree(launched);
    const sent = [before, during, after].flatMap((pi) => pi.sent);
    assert.deepEqual(sent.map(([message]) => [message.details.jobId, message.details.status]), [[jobId, "completed"]]);
    assert.match(sent[0][0].content, /survived/);
    await after.handlers.session_shutdown({ reason: "quit" });
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("of two branches that both hold the launch, only the first one current gets the result, also after a restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  try {
    for (const restarted of [false, true]) {
      let pi = onTree(cwd);
      const { launched, other } = fork(pi.session);
      const { details: { jobId } } = await pi.run("pi-background", { command: "sleep 0.3" });
      const left = pi.session.appendCustomEntry("mark");
      pi.session.branch(launched);
      const right = pi.session.appendCustomEntry("mark");
      pi.tree(other);
      await settled(jobId);
      await until(() => pi.notices.length === 1);
      if (restarted) {
        await pi.handlers.session_shutdown({ reason: "quit" });
        jobs().clear();
        pi = onTree(cwd, pi.session);
      }
      pi.tree(left);
      assert.deepEqual(pi.sent.map(([message]) => message.details.jobId), [jobId]);
      pi.tree(right);
      assert.equal(pi.sent.length, 1);
      await pi.handlers.session_shutdown({ reason: "quit" });
      jobs().clear();
      const resumed = onTree(cwd, pi.session);
      resumed.tree(right);
      assert.equal(resumed.sent.length, 0);
      await resumed.handlers.session_shutdown({ reason: "quit" });
    }
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the busy retry leaves no timer once nothing is owed, or after shutdown", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  const pending = new Set<unknown>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  // The retry is the only one-second timer here.
  t.mock.method(globalThis, "setTimeout", (run: () => void, ms?: number) => {
    const timer: NodeJS.Timeout = set(() => { pending.delete(timer); run(); }, ms);
    if (ms === 1000) pending.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer: NodeJS.Timeout) => { pending.delete(timer); clear(timer); });
  const wait = (ms: number) => new Promise((resolve) => set(resolve, ms));
  try {
    const pi = onTree(cwd);
    const busyResult = async () => {
      pi.state.idle = false;
      const { details: { jobId } } = await pi.run("pi-background", { command: "true" });
      await settled(jobId);
      await until(() => pending.size === 1);
    };
    await busyResult();
    pi.state.idle = true;
    await until(() => pi.sent.length === 1, 3000);
    await wait(1200);
    assert.equal(pending.size, 0);

    await busyResult();
    // A reload keeps the job's record, so a retry left behind would have something to send.
    await pi.handlers.session_shutdown({ reason: "reload" });
    assert.equal(pending.size, 0);
    pi.state.idle = true;
    await wait(1200);
    assert.equal(pi.sent.length, 1);
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("in a real Pi session a failed and an aborted run each settle, so a result still waits out a compaction after them", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-tree-"));
  const agentDir = join(cwd, "agent");
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }] });
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });
    let api: any, ctx: any;
    const events: string[] = [];
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
      extensionFactories: [(pi) => {
        background({ ...pi, registerTool: (tool: any) => { if (tool.name === "pi-background") api = tool; pi.registerTool(tool); } });
        pi.on("session_start", (_event, started) => { ctx = started; });
        pi.on("agent_start", () => { events.push("start"); });
        pi.on("agent_settled", () => { events.push("settled"); });
      }],
    });
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("a"), thinkingLevel: "off", resourceLoader, sessionManager: SessionManager.inMemory(cwd), settingsManager, noTools: "all" }));
    await session.bindExtensions({});
    const delivered = () => session!.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "background-bash").length;

    const failed = async () => {
      faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
      await session!.prompt("fail ".repeat(100));
    };
    const aborted = async () => {
      let requested = false;
      faux.setResponses([(_context, options) => new Promise((resolve) => {
        requested = true;
        options!.signal!.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
      })]);
      const running = session!.prompt("abort ".repeat(100));
      await until(() => requested);
      await session!.abort();
      await running;
    };
    for (const [index, run] of [failed, aborted].entries()) {
      // A finished turn, so that there is something to compact.
      faux.setResponses([fauxAssistantMessage("done ".repeat(100))]);
      await session.prompt("work ".repeat(100));
      events.length = 0;
      await run();
      assert.deepEqual(events, ["start", "settled"]);
      let release: () => void = () => {};
      const summary = () => new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { release = () => resolve(fauxAssistantMessage("summary")); });
      // A summary takes one request, or two when the cut splits a turn.
      faux.setResponses([summary, fauxAssistantMessage("summary")]);
      let requests = faux.state.callCount;
      const compacting = session.compact();
      await until(() => faux.state.callCount > requests);
      const { details: { jobId } } = await api.execute("t", { command: "true", triggerOnCompletion: false }, undefined, undefined, ctx);
      await settled(jobId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(delivered(), index);
      release();
      await compacting;
      await until(() => delivered() === index + 1, 3000);
    }
  } finally {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A real Pi session on `manager`, whose turns end when the test releases them. */
const realPi = async (cwd: string, manager: SessionManager, onSettled = async () => {}) => {
  const agentDir = join(cwd, "agent");
  const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }] });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  let api: any, ctx: any, release: (() => void) | undefined, held = false;
  const answer = (_context: unknown, options?: { signal?: AbortSignal }) => new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
    if (!held) return resolve(fauxAssistantMessage("done"));
    held = false;
    release = () => resolve(fauxAssistantMessage("done"));
    options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    extensionFactories: [(pi) => {
      pi.on("agent_settled", () => onSettled());
      background({ ...pi, registerTool: (tool: any) => { if (tool.name === "pi-background") api = tool; pi.registerTool(tool); } });
      pi.on("session_start", (_event, started) => { ctx = started; });
    }],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  faux.setResponses(Array.from({ length: 20 }, () => answer));
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("a"), thinkingLevel: "off", resourceLoader, sessionManager: manager, settingsManager, noTools: "all" });
  await session.bindExtensions({});
  const copies = () => manager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "background-bash").length;
  return {
    session, copies,
    /** Starts a turn that stays open until released or aborted. */
    async turn() {
      held = true;
      release = undefined;
      const running = session.prompt("work");
      await until(() => release !== undefined);
      return { running, release: () => release!() };
    },
    async job(command = "true") {
      const { details } = await api.execute("t", { command }, undefined, undefined, ctx);
      return details.jobId as string;
    },
    async finished(command?: string) {
      await settled(await this.job(command));
      await new Promise((resolve) => setTimeout(resolve, 100));
    },
    /** A whole turn, and what it leads to. */
    async prompt() {
      await session.prompt("next");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await until(() => session.isIdle);
    },
    /** As AgentSessionRuntime.dispose(). */
    async quit() {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
};
const onRealPi = (name: string, body: (cwd: string, manager: SessionManager) => Promise<void>) =>
  test(name, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bg-queued-"));
    try {
      await body(cwd, SessionManager.inMemory(cwd));
    } finally {
      jobs().clear();
      await rm(cwd, { recursive: true, force: true });
    }
  });
/** Reopens the session, which gets the result: once, however many turns follow. */
const reopenedOnce = async (cwd: string, manager: SessionManager) => {
  const pi = await realPi(cwd, manager);
  await until(() => pi.copies() === 1 && pi.session.isIdle);
  await pi.prompt();
  assert.equal(pi.copies(), 1);
  await pi.quit();
};

onRealPi("a result queued in a turn that takes it is delivered once", async (cwd, manager) => {
  const pi = await realPi(cwd, manager);
  const turn = await pi.turn();
  await pi.finished();
  assert.equal(pi.copies(), 0);
  turn.release();
  await turn.running;
  await pi.prompt();
  assert.equal(pi.copies(), 1);
  await pi.quit();
  await reopenedOnce(cwd, manager);
});

onRealPi("a result queued in a running turn when Pi quits arrives when the session is opened again", async (cwd, manager) => {
  for (const restarted of [true, false]) {
    const before = restarted ? 0 : 1;
    const pi = await realPi(cwd, manager);
    const turn = await pi.turn();
    await pi.finished();
    await pi.quit();
    await turn.running;
    assert.equal(pi.copies(), before);
    // A new process has the held entry only; a switch back in the same one still has the job.
    if (restarted) jobs().clear();
    const again = await realPi(cwd, manager);
    await until(() => again.copies() === before + 1 && again.session.isIdle);
    await again.prompt();
    assert.equal(again.copies(), before + 1);
    await again.quit();
  }
});

for (const [kept, abort] of [
  ["keeps", async (pi: Awaited<ReturnType<typeof realPi>>) => { await pi.session.abort(); }],
  // As Esc in the TUI does.
  ["drops", async (pi: Awaited<ReturnType<typeof realPi>>) => { pi.session.clearQueue(); await pi.session.abort(); }],
] as const) {
  for (const then of ["a turn", "a reload", "a quit"] as const) {
    onRealPi(`an abort that ${kept} Pi's queue, then ${then}: the queued result arrives once`, async (cwd, manager) => {
      const pi = await realPi(cwd, manager);
      const turn = await pi.turn();
      await pi.finished();
      await abort(pi);
      await turn.running;
      assert.equal(pi.copies(), 0);
      if (then === "a quit") {
        await pi.quit();
        jobs().clear();
        return reopenedOnce(cwd, manager);
      }
      if (then === "a reload") await pi.session.reload();
      await pi.prompt();
      assert.equal(pi.copies(), 1);
      await pi.prompt();
      assert.equal(pi.copies(), 1);
      await pi.quit();
      jobs().clear();
      await reopenedOnce(cwd, manager);
    });
  }
}

test("a result read back from the session and still queued is not sent again by a reload", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-queued-"));
  try {
    const session = SessionManager.inMemory(cwd), jobId = "bg-00000000-0000-4000-8000-000000000000";
    const notice = { jobId, command: "true", cwd, logPath: join(cwd, "log"), status: "completed", output: "", outputTruncated: false, logTruncated: false, finishedAt: 1 };
    session.appendCustomEntry("background-bash-held", { sessionId: session.getSessionId(), anchor: null, startedAt: 0, notifyOnCompletion: true, triggerOnCompletion: true, triggerTurn: true, content: "held", notice });
    // Sent into a running turn: Pi queues it, and the session holds nothing yet.
    const sent: unknown[] = [];
    const ctx = sessionCtx(cwd, "unused", { sessionManager: session, isIdle: () => false });
    for (let reload = 0; reload < 2; reload++) {
      const { handlers } = load((message) => sent.push(message));
      handlers.agent_start({}, ctx);
      handlers.session_start({}, ctx);
    }
    assert.equal(sent.length, 1);
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

onRealPi("a result that finishes while the run is settling is not sent twice", async (cwd, manager) => {
  let go: (() => Promise<void>) | undefined;
  const pi = await realPi(cwd, manager, async () => { const run = go; go = undefined; await run?.(); });
  go = () => pi.finished();
  await pi.prompt();
  await until(() => pi.copies() === 1 && pi.session.isIdle);
  await pi.prompt();
  assert.equal(pi.copies(), 1);
  await pi.quit();
});

onRealPi("a queued result the user takes out of Pi's queue arrives when that run ends", async (cwd, manager) => {
  const pi = await realPi(cwd, manager);
  const turn = await pi.turn();
  await pi.finished();
  pi.session.clearQueue();
  turn.release();
  await turn.running;
  await until(() => pi.copies() === 1 && pi.session.isIdle);
  await pi.quit();
});

test("a result the session holds by the time it is left is not held again", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-queued-"));
  try {
    const pi = onTree(cwd);
    // Queued, as in a running turn, and entered before the session is left.
    const queued: any[] = [];
    const first = load((message) => queued.push(message), (type, data) => pi.session.appendCustomEntry(type, data));
    const ctx = { ...pi.ctx, isIdle: () => false };
    first.handlers.session_start({}, ctx);
    first.handlers.agent_start({}, ctx);
    const { details } = await first.tools["pi-background"].execute("t", { command: "true" }, undefined, undefined, ctx);
    await until(() => queued.length === 1);
    pi.session.appendCustomMessageEntry(queued[0].customType, queued[0].content, queued[0].display, queued[0].details);
    const entries = pi.session.getEntries().length;
    await first.handlers.session_shutdown({ reason: "quit" });
    assert.equal(pi.session.getEntries().length, entries);
    assert.equal(jobs().get(details.jobId).completionSent, true);
  } finally {
    jobs().clear();
    await rm(cwd, { recursive: true, force: true });
  }
});

onRealPi("two results that finish while the run is settling arrive once each", async (cwd, manager) => {
  let go: (() => Promise<void>) | undefined;
  const pi = await realPi(cwd, manager, async () => { const run = go; go = undefined; await run?.(); });
  go = async () => { await pi.finished(); await pi.finished(); };
  await pi.prompt();
  await until(() => pi.copies() >= 2 && pi.session.isIdle);
  await pi.prompt();
  assert.equal(pi.copies(), 2);
  await pi.quit();
});
