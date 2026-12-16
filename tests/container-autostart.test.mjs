import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainerAutostart } from "../lib/container-autostart.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "apfel-hafen-autostart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "container-autostart.json");
  return { path, store: createContainerAutostart(path) };
}

test("persists concurrent selections privately and supports deselection", async (t) => {
  const { path, store } = await fixture(t);
  await Promise.all([store.set("web", true), store.set("db", true)]);
  assert.deepEqual(await createContainerAutostart(path).selected(), new Set(["web", "db"]));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await store.set("web", false);
  assert.deepEqual(await store.selected(), new Set(["db"]));
});

test("only starts selected stopped containers, once per boot across service restarts", async (t) => {
  const { path, store } = await fixture(t);
  await Promise.all(["web", "db", "missing"].map((name) => store.set(name, true)));
  const containers = [
    { name: "web", status: "stopped" }, { name: "db", status: "running" }, { name: "other", status: "stopped" },
  ];
  const starts = [];
  const start = async ({ name }) => starts.push(name);
  await Promise.all([store.recover("boot-1", containers, start), store.recover("boot-1", containers, start)]);
  assert.deepEqual(await createContainerAutostart(path).recover("boot-1", containers, start), []);
  await store.recover("boot-2", containers, start);
  assert.deepEqual(starts, ["web", "web"]);
});

test("honors a budget denial without aborting the remaining starts", async (t) => {
  const { store } = await fixture(t);
  await Promise.all([store.set("large", true), store.set("small", true)]);
  const results = await store.recover("boot", [{ name: "large" }, { name: "small" }], async ({ name }) => {
    if (name === "large") throw new Error("RAM-Budget überschritten");
  });
  assert.deepEqual(results, [
    { name: "large", started: false, error: "RAM-Budget überschritten" },
    { name: "small", started: true },
  ]);
});
