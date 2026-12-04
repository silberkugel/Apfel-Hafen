import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRecreationLock, RECREATION_BUSY_MESSAGE } from "../lib/recreation-lock.mjs";

test("rejects a second recreation of the same container while the first runs", async () => {
  const lock = createRecreationLock();
  let release;
  const first = lock.run("evcc", () => new Promise((resolve) => { release = resolve; }));
  assert.equal(lock.isBusy("evcc"), true);
  await assert.rejects(lock.run("evcc", async () => "zweiter Lauf"), { message: RECREATION_BUSY_MESSAGE });
  assert.equal(await lock.run("andere", async () => "ok"), "ok");
  release("fertig");
  assert.equal(await first, "fertig");
  assert.equal(lock.isBusy("evcc"), false);
});

test("releases the lock when the recreation fails", async () => {
  const lock = createRecreationLock();
  await assert.rejects(lock.run("evcc", async () => { throw new Error("kaputt"); }), /kaputt/);
  assert.equal(lock.isBusy("evcc"), false);
});

test("replace, settings change and delete share the recreation lock", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /async function replaceContainer\(name\) \{\s*return recreationLock\.run\(name,/);
  assert.match(server, /async function updateContainerSettings\(name, input\) \{\s*return recreationLock\.run\(name,/);
  assert.match(server, /async function deleteContainer[\s\S]*?if \(recreationLock\.isBusy\(name\)\) throw new Error\(RECREATION_BUSY_MESSAGE\);/);
});
