import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import background from "./background.ts";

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
