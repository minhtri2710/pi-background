import assert from "node:assert/strict";
import test from "node:test";
import { backgroundSection as section } from "./worker-tools.ts";

test("the pi-background section renders its hint only when the request offers pi-background", async () => {
  const input = (...names: string[]) => ({ agent: { tools: names.map((n) => ({ name: n })) } }) as never;
  assert.match(String(section.render(input("read", "pi-background"))), /pi-background-wait/);
  assert.equal(section.render(input("read")), undefined);
});
