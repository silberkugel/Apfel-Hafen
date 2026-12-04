import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  APP_RELEASE_API,
  appArchiveName,
  appUpdateAllowedUrl,
  buildSwapScript,
  downloadAndVerifyArchive,
  fetchLatestAppRelease,
  parseSha256Sidecar,
  releaseFromLatest,
  stageAppUpdate,
  verifyStagedVersion,
} from "../lib/app-update.mjs";

function jsonResponse(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload, text: async () => JSON.stringify(payload) };
}

function releasePayload(version) {
  const archive = appArchiveName(version);
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/silberkugel/Apfel-Hafen/releases/tag/v${version}`,
    published_at: "2026-11-26T10:00:00Z",
    assets: [
      { name: archive, browser_download_url: `https://github.com/silberkugel/Apfel-Hafen/releases/download/v${version}/${archive}` },
      { name: `${archive}.sha256`, browser_download_url: `https://github.com/silberkugel/Apfel-Hafen/releases/download/v${version}/${archive}.sha256` },
    ],
  };
}

test("app update downloads are pinned to the GitHub hosts", () => {
  assert.equal(appUpdateAllowedUrl(APP_RELEASE_API), true);
  assert.equal(appUpdateAllowedUrl("https://objects.githubusercontent.com/file.zip"), true);
  assert.equal(appUpdateAllowedUrl("http://github.com/file.zip"), false);
  assert.equal(appUpdateAllowedUrl("https://evil.example/file.zip"), false);
  assert.equal(appUpdateAllowedUrl("https://github.com.evil.example/file.zip"), false);
});

test("a newer release with archive and sidecar becomes available", () => {
  const result = releaseFromLatest(releasePayload("0.3.11"), "0.3.10");
  assert.equal(result.available, true);
  assert.equal(result.latest, "0.3.11");
  assert.equal(result.archiveName, "Apfel-Hafen-0.3.11-macos-arm64.zip");
  assert.match(result.downloadUrl, /^https:\/\/github\.com\//);
  assert.match(result.checksumUrl, /\.sha256$/);
});

test("no update is offered for current or older versions and without verified assets", () => {
  assert.equal(releaseFromLatest(releasePayload("0.3.10"), "0.3.10").available, false);
  assert.equal(releaseFromLatest(releasePayload("0.3.9"), "0.3.10").available, false);
  const foreign = releasePayload("0.3.11");
  foreign.assets[0].browser_download_url = "https://evil.example/Apfel-Hafen-0.3.11-macos-arm64.zip";
  const result = releaseFromLatest(foreign, "0.3.10");
  assert.equal(result.available, false, "Download von einem fremden Host macht kein Update");
  assert.equal(releaseFromLatest({ tag_name: "nightly" }, "0.3.10").available, false);
});

test("fetchLatestAppRelease refuses redirects and surfaces transport failures", async () => {
  let seen = null;
  const fetched = await fetchLatestAppRelease({ currentVersion: "0.3.10", fetchImpl: async (url, init) => { seen = { url, init }; return jsonResponse(releasePayload("0.3.11")); } });
  assert.equal(seen.url, APP_RELEASE_API);
  assert.equal(seen.init.redirect, "error");
  assert.equal(fetched.latest, "0.3.11");
  await assert.rejects(() => fetchLatestAppRelease({ currentVersion: "0.3.10", fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) }), /HTTP 403/);
});

test("the sha256 sidecar is matched by archive name", () => {
  const hash = "a".repeat(64);
  assert.equal(parseSha256Sidecar(`${hash}  Apfel-Hafen-0.3.11-macos-arm64.zip\n`, "Apfel-Hafen-0.3.11-macos-arm64.zip"), hash);
  assert.equal(parseSha256Sidecar(`${hash}  anderes.zip\n`, "Apfel-Hafen-0.3.11-macos-arm64.zip"), null);
  assert.equal(parseSha256Sidecar("kaputt\n", "Apfel-Hafen-0.3.11-macos-arm64.zip"), null);
});

test("downloadAndVerifyArchive keeps matching bytes and discards mismatches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "apfel-update-"));
  const payload = Buffer.from("released-apfel-hafen");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const fetchImpl = async () => ({ ok: true, status: 200, body: (async function* () { yield payload.slice(0, 6); yield payload.slice(6); })() });
  const destination = join(dir, "bundle.zip");
  const result = await downloadAndVerifyArchive({ url: "https://github.com/silberkugel/Apfel-Hafen/releases/download/v0.3.11/Apfel-Hafen-0.3.11-macos-arm64.zip", expectedSha256: sha256, destination, fetchImpl });
  assert.equal(result.sha256, sha256);
  assert.equal(result.bytes, payload.length);
  assert.equal((await readFile(destination)).toString(), payload.toString());
  const mode = (await stat(destination)).mode & 0o777;
  assert.equal(mode & 0o077, 0, "Archive werden nicht gruppen- oder welt-lesbar geschrieben");
  await assert.rejects(() => downloadAndVerifyArchive({ url: "https://github.com/x/y.zip", expectedSha256: "b".repeat(64), destination, fetchImpl }), /Prüfsumme/);
  await assert.rejects(() => stat(destination), /ENOENT/, "eine verworfene Datei bleibt nicht auf dem Datenträger");
  await assert.rejects(() => downloadAndVerifyArchive({ url: "https://evil.example/x.zip", expectedSha256: sha256, destination, fetchImpl }), /Host/);
});

test("the staged bundle must carry the expected version", () => {
  assert.equal(verifyStagedVersion("Apfel-Hafen 0.3.11\nNode.js 24.14.0\n", "0.3.11"), true);
  assert.equal(verifyStagedVersion("Apfel-Hafen 0.3.10", "0.3.11"), false);
  assert.equal(verifyStagedVersion("", "0.3.11"), false);
});

test("stageAppUpdate verifies the sidecar, unpacks and validates VERSION.txt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "apfel-stage-"));
  const version = "0.3.11";
  const payload = Buffer.from("fake-release-bytes");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const archive = appArchiveName(version);
  const fetchImpl = async (url) => {
    if (url.endsWith(".sha256")) return { ok: true, status: 200, text: async () => `${sha256}  ${archive}\n` };
    return { ok: true, status: 200, body: (async function* () { yield payload; })() };
  };
  const runProcess = async (program, args) => {
    assert.equal(program, "/usr/bin/ditto");
    const bundleDir = join(args[args.length - 1], `Apfel-Hafen-${version}-macos-arm64`);
    await mkdir(bundleDir, { recursive: true });
    await writeFile(join(bundleDir, "VERSION.txt"), "Apfel-Hafen 0.3.10\n");
    return { code: 0 };
  };
  await assert.rejects(() => stageAppUpdate({ version, downloadUrl: "https://github.com/a/b.zip", checksumUrl: "https://github.com/a/b.zip.sha256", supportDir: dir, fetchImpl, runProcess }), /erwartete Version/);
  const goodRun = async (program, args) => {
    const bundleDir = join(args[args.length - 1], `Apfel-Hafen-${version}-macos-arm64`);
    await mkdir(bundleDir, { recursive: true });
    await writeFile(join(bundleDir, "VERSION.txt"), `Apfel-Hafen ${version}\nNode.js 24.14.0\n`);
    return { code: 0 };
  };
  const staged = await stageAppUpdate({ version, downloadUrl: `https://github.com/a/${archive}`, checksumUrl: `https://github.com/a/${archive}.sha256`, supportDir: dir, fetchImpl, runProcess: goodRun });
  assert.equal(staged.expectedSha256, sha256);
  assert.equal((await readFile(staged.archivePath)).toString(), payload.toString());
});

test("the swap script stops the service, swaps, health-checks and rolls back", () => {
  const script = buildSwapScript({ pid: "4242", label: "de.apfel-hafen.service", root: "/Applications/Apfel-Hafen.app/Contents/Resources/server", stagedBundle: "/Users/me/Library/Application Support/Apfel-Hafen/app-update/staged-0.3.11/Apfel-Hafen-0.3.11-macos-arm64", backupRoot: "/Applications/.apfel-hafen-backup-0.3.10", version: "0.3.11", port: 4173, supportDir: "/Users/me/Library/Application Support/Apfel-Hafen" });
  assert.match(script, /^#!\/bin\/zsh/);
  assert.match(script, /launchctl bootout "gui\/\$\(id -u\)\/de\.apfel-hafen\.service"/);
  assert.match(script, /launchctl bootstrap "gui\/\$\(id -u\)"/);
  assert.match(script, /curl -skf .*https:\/\/127\.0\.0\.1:4173\/api\/status.*"version":"0\.3\.11"/);
  assert.match(script, /Rollback abgeschlossen/);
  assert.match(script, /\[\$\(date -u \+%Y-%m-%dT%H:%M:%SZ\)\]/, "jede Swap-Protokollzeile trägt einen ISO-Zeitstempel");
  assert.match(script, /Sicherung behält/);
  assert.throws(() => buildSwapScript({ pid: "4242", label: "evil; rm -rf /", root: "/x", stagedBundle: "/y", backupRoot: "/z", version: "0.3.11", port: 4173, supportDir: "/s" }), /ungültig/);
});

test("0.3.10 update endpoints stay authenticated, local and confirmed", async () => {
  const [server, client] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
  ]);
  assert.match(server, /pathname === "\/api\/app\/update-check"[\s\S]{0,120}if \(!currentSession\(req\)\) return json\(res, 401/);
  assert.match(server, /pathname === "\/api\/app\/update"[\s\S]{0,400}requireLocalOrigin\(req\)[\s\S]{0,200}body\.confirm !== true/);
  assert.match(server, /keine aktuelle Freigabe gefunden/);
  assert.match(server, /stageAppUpdate\(\{ version: check\.latest, downloadUrl: check\.downloadUrl, checksumUrl: check\.checksumUrl, supportDir: support, runProcess \}\)/, "getauscht wird nur die frisch geprüfte, verifizierte Fassung");
  assert.match(client, /request\("\/api\/app\/update-check"\)/);
  assert.match(client, /\/api\/app\/update[\s\S]*confirm: true/, "die Oberfläche bestätigt das Update ausdrücklich");
});
