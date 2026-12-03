import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import background from "./index.ts";

test("pi-background-cancel stops a running job of this session and refuses another session's", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const tools: Record<string, any> = {}, sent: unknown[] = [];
    background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {}, on: () => {}, sendMessage: (message: unknown) => sent.push(message) } as any);
    const ctx = (id: string) => ({ cwd, sessionManager: { getSessionId: () => id, getSessionFile: () => undefined } }) as any;
    const started = await tools["pi-background"].execute("t", { command: "sleep 30" }, undefined, undefined, ctx("s1"));
    const jobId = started.details.jobId;
    await assert.rejects(tools["pi-background-cancel"].execute("t", { jobId }, undefined, undefined, ctx("s2")), /Unknown background job/);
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
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined } } as any;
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
    await assert.rejects(tools["pi-background"].execute("t", { command: "true", wakeAfter: 0 }, undefined, undefined, ctx), /Invalid timeout/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const jobs = () => (globalThis as any)[Symbol.for("pi-background.process-state")].jobs;
const settled = async (jobId: string) => { const job = jobs().get(jobId); while (job?.status === "running") await new Promise((resolve) => setTimeout(resolve, 10)); return job; };
const load = (sendMessage: (...args: any[]) => void) => {
  const tools: Record<string, any> = {}, handlers: Record<string, any> = {};
  background({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerMessageRenderer: () => {}, registerShortcut: () => {}, registerCommand: () => {}, on: (name: string, handler: any) => { handlers[name] = handler; }, sendMessage } as any);
  return { tools, handlers };
};

test("a job gets this session's PI_* variables only, and its log directory ignores itself in git", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  const stale = { PI_SESSION_FILE: process.env.PI_SESSION_FILE, PI_MODEL: process.env.PI_MODEL };
  process.env.PI_SESSION_FILE = "/stale/session.jsonl";
  process.env.PI_MODEL = "stale-model";
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, sessionManager: { getSessionId: () => "env", getSessionFile: () => undefined } } as any;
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
    const ctx = { cwd, sessionManager: { getSessionId: () => "term", getSessionFile: () => undefined } } as any;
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
    const ctx = { cwd, sessionManager: { getSessionId: () => "prune", getSessionFile: () => undefined } } as any;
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
    const ctx = (id: string) => ({ cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, sessionManager: { getSessionId: () => id, getSessionFile: () => undefined } }) as any;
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
    const rest = await Promise.all(Array.from({ length: 100 }, () => tools["pi-background"].execute("t", { command: "true", ...quiet }, undefined, undefined, ctx("active"))));
    for (const { details } of rest) await settled(details.jobId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(jobs().has(waiting.details.jobId));
    assert.ok(!jobs().has(first.details.jobId));
    await assert.rejects(access(firstLog));
    assert.equal(jobs().size, 100);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a job stopped because its session shut down leaves a notice in that session, without starting a turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const sent: any[] = [];
    const { tools, handlers } = load((message: unknown, options: unknown) => sent.push([message, options]));
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, sessionManager: { getSessionId: () => "reaped", getSessionFile: () => undefined } } as any;
    handlers.session_start({}, ctx);
    const other = { ...ctx, sessionManager: { getSessionId: () => "other", getSessionFile: () => undefined } };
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
    assert.equal(sent.length, 1);
    const [message, options] = sent[0];
    assert.equal(message.details.jobId, details.jobId);
    assert.equal(message.details.status, "cancelled");
    // Shown only to a job that asked to show its completion; the agent still reads it.
    assert.equal(message.display, false);
    assert.match(message.content, /stopped[\s\S]*session shut down \(quit\)[\s\S]*queued/);
    assert.deepEqual(options, { triggerTurn: false });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a start after shutdown or abort is refused and leaves no process or log behind", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools, handlers } = load(() => {});
    const ctx = { cwd, mode: "print", ui: { setStatus() {}, setWidget() {} }, sessionManager: { getSessionId: () => "late", getSessionFile: () => undefined } } as any;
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
    const ctx = { cwd, sessionManager: { getSessionId: () => "c1", getSessionFile: () => undefined } } as any;
    const started = await tools["pi-background"].execute("t", { command: "printf 'a\\302\\205b'", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    assert.equal((await settled(started.details.jobId)).output.trim(), "ab");
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    const render = (component: any) => component.render(200).join("\n");
    assert.doesNotThrow(() => tools["pi-background"].renderCall({}, theme));
    const failed = tools["pi-background"].renderResult({ content: [{ type: "text", text: "Invalid timeout" }] }, {}, theme, { isError: true });
    assert.match(render(failed), /Invalid timeout/);
    assert.doesNotMatch(render(failed), /running/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the cancel tool returns after the job has stopped, and a flood of output keeps only the tail", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-"));
  try {
    const { tools } = load(() => {});
    const ctx = { cwd, sessionManager: { getSessionId: () => "await", getSessionFile: () => undefined } } as any;
    const { details } = await tools["pi-background"].execute("t", { command: "trap '' TERM; echo ready; sleep 30" }, undefined, undefined, ctx);
    while (!jobs().get(details.jobId).capture.includes("ready")) await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    await tools["pi-background-cancel"].execute("t", { jobId: details.jobId }, undefined, undefined, ctx);
    // The tool waits out the SIGTERM grace instead of answering at once.
    assert.ok(Date.now() - started >= 1900);
    const flood = await tools["pi-background"].execute("t", { command: "yes x | head -c 1000000; echo END", notifyOnCompletion: false, triggerOnCompletion: false }, undefined, undefined, ctx);
    const done = await settled(flood.details.jobId);
    assert.ok(done.outputTruncated);
    assert.ok(done.capture.length <= 400 * 1024);
    assert.match(done.capture, /END\s*$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
