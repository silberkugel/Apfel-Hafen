import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function createContainerAutostart(path) {
  let pending = Promise.resolve();
  const serialize = (operation) => {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };

  async function read() {
    try {
      const state = JSON.parse(await readFile(path, "utf8"));
      if (typeof state?.lastBootId !== "string" || !Array.isArray(state.containers)
        || state.containers.some((name) => typeof name !== "string" || !namePattern.test(name))) {
        throw new Error("Ungültiges Dateiformat.");
      }
      return state;
    } catch (error) {
      if (error.code === "ENOENT") return { lastBootId: "", containers: [] };
      throw new Error(`Container-Autostart konnte nicht gelesen werden: ${error.message}`, { cause: error });
    }
  }

  async function save(state) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  const selected = async () => new Set((await read()).containers);
  const set = (name, enabled) => serialize(async () => {
    if (!namePattern.test(name)) throw new Error("Der Containername ist ungültig.");
    const current = await read();
    const names = new Set(current.containers);
    if (names.has(name) === enabled) return;
    if (enabled) names.add(name);
    else names.delete(name);
    await save({ ...current, containers: [...names] });
  });

  async function recover(bootId, containers, start) {
    if (!bootId) throw new Error("Die Kennung des aktuellen Computerstarts fehlt.");
    const byName = new Map(containers.map((item) => [item.name, item]));
    const names = await serialize(async () => {
      const current = await read();
      if (current.lastBootId === bootId) return [];
      const eligible = current.containers.filter((name) => byName.has(name));
      // Record the boot before starting anything so a service restart cannot
      // undo a stop requested later during the same boot.
      await save({ ...current, lastBootId: bootId });
      return eligible;
    });
    const results = [];
    for (const name of names) {
      const container = byName.get(name);
      if (container.status === "running") continue;
      try {
        if (!(await selected()).has(name)) continue;
        await start(container);
        results.push({ name, started: true });
      } catch (error) {
        results.push({ name, started: false, error: error.message });
      }
    }
    return results;
  }

  return { selected, set, recover };
}
