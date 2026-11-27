// Self-update support for Apfel-Hafen itself. The running bundle checks the
// published GitHub releases, downloads the matching archive with its SHA256
// sidecar, and swaps itself via a detached zsh script — the server cannot
// replace the files it is executing while keeping its own LaunchAgent alive.
// All network access is pinned to GitHub hosts; every byte is verified
// against the sidecar before it is ever unpacked.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { compareVersions, isVersionTag, parseVersionTag } from "./registry-tags.mjs";

export const APP_RELEASE_API = "https://api.github.com/repos/silberkugel/Apfel-Hafen/releases/latest";
export const appReleaseHosts = new Set(["api.github.com", "github.com", "objects.githubusercontent.com"]);

export function appArchiveName(version) {
  return `Apfel-Hafen-${version}-macos-arm64.zip`;
}

export function appUpdateAllowedUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.protocol === "https:" && appReleaseHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

export function releaseFromLatest(payload, currentVersion) {
  const tag = String(payload?.tag_name || "").replace(/^v/, "").trim();
  const base = { currentVersion, latest: null, available: false, archiveName: null, downloadUrl: null, checksumUrl: null, notesUrl: String(payload?.html_url || ""), publishedAt: String(payload?.published_at || "") };
  if (!isVersionTag(tag)) return base;
  const parsedCurrent = parseVersionTag(currentVersion);
  if (parsedCurrent && compareVersions(parseVersionTag(tag), parsedCurrent) !== 1) return { ...base, latest: tag };
  const assets = Array.isArray(payload?.assets) ? payload.assets : [];
  const archiveName = appArchiveName(tag);
  const zip = assets.find((asset) => asset?.name === archiveName && appUpdateAllowedUrl(asset?.browser_download_url));
  const sidecar = assets.find((asset) => asset?.name === `${archiveName}.sha256` && appUpdateAllowedUrl(asset?.browser_download_url));
  if (!zip || !sidecar) return { ...base, latest: tag, archiveName };
  return { ...base, latest: tag, available: true, archiveName, downloadUrl: String(zip.browser_download_url), checksumUrl: String(sidecar.browser_download_url) };
}

export function parseSha256Sidecar(text, archiveName) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) continue;
    if (!archiveName || basename(String(match[2]).trim()) === archiveName) return match[1].toLowerCase();
  }
  return null;
}

export async function fetchLatestAppRelease({ currentVersion, fetchImpl = fetch, timeoutMs = 12_000 }) {
  if (!appUpdateAllowedUrl(APP_RELEASE_API)) throw new Error("Die Versionsquelle ist nicht erlaubt.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(APP_RELEASE_API, {
      signal: controller.signal,
      redirect: "error",
      headers: { Accept: "application/vnd.github+json", "User-Agent": `Apfel-Hafen/${currentVersion}` },
    });
    if (!response.ok) throw new Error(`Die Versionsprüfung ist fehlgeschlagen (HTTP ${response.status}).`);
    return releaseFromLatest(await response.json(), currentVersion);
  } finally {
    clearTimeout(timer);
  }
}

// Streams the download while hashing, verifies against the sidecar, and only
// then keeps the file on disk; a mismatch is discarded immediately.
export async function downloadAndVerifyArchive({ url, expectedSha256, destination, fetchImpl = fetch }) {
  if (!appUpdateAllowedUrl(url)) throw new Error("Der Download zielt auf einen nicht erlaubten Host.");
  if (!/^[0-9a-f]{64}$/.test(String(expectedSha256 || ""))) throw new Error("Die erwartete Prüfsumme ist ungültig.");
  const response = await fetchImpl(url, { redirect: "error" });
  if (!response.ok) throw new Error(`Der Download ist fehlgeschlagen (HTTP ${response.status}).`);
  const hash = createHash("sha256");
  const chunks = [];
  for await (const chunk of response.body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(bytes);
    chunks.push(bytes);
  }
  const sha256 = hash.digest("hex");
  if (sha256 !== expectedSha256) {
    await rm(destination, { force: true });
    throw new Error("Die Prüfsumme der heruntergeladenen Version stimmt nicht — die Datei wurde verworfen.");
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, Buffer.concat(chunks), { mode: 0o600 });
  return { sha256, bytes: chunks.reduce((total, chunk) => total + chunk.length, 0) };
}

export function verifyStagedVersion(versionText, expectedVersion) {
  return String(versionText || "").trim().startsWith(`Apfel-Hafen ${expectedVersion}`);
}

// Generates the detached swap script: wait for the old server to exit, swap
// bundle, restart the LaunchAgent, health-check the new version and restore
// the backup automatically when the new server does not answer.
export function buildSwapScript({ pid, label, root, stagedBundle, backupRoot, version, port, supportDir }) {
  if (!/^[0-9]+$/.test(String(pid)) || !/^de\.apfel-hafen\.service$/.test(String(label))) throw new Error("Swap-Auftrag ungültig.");
  if (!String(root).startsWith("/") || !String(stagedBundle).startsWith("/") || !String(backupRoot).startsWith("/")) throw new Error("Swap-Pfade müssen absolut sein.");
  const expectedArchiveName = appArchiveName(version);
  return `#!/bin/zsh
set -u
LOG="${supportDir}/app-update.log"
log() { print -r -- "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >> "$LOG"; }
log "update-apfel-hafen pid=${pid} version=${version} start"
for i in {1..60}; do
  kill -0 ${pid} 2>/dev/null || break
  sleep 0.5
done
/bin/launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null
/bin/mv "${root}" "${backupRoot}"
/bin/mkdir -p "${root}"
/bin/cp -R "${stagedBundle}/." "${root}/"
log "bundle swapped to version ${version}; booting ${label}"
/bin/launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/${label}.plist"
healthy=0
for i in {1..40}; do
  if /usr/bin/curl -skf --max-time 3 "https://127.0.0.1:${port}/api/status" | /usr/bin/grep -q '"version":"${version}"'; then
    healthy=1; break
  fi
  sleep 1
done
if [[ "$healthy" == "1" ]]; then
  log "version ${version} antwortet; Sicherung behält ${backupRoot}"
else
  log "neue Version antwortet nicht — sichere Fassung wird zurückgesetzt"
  /bin/launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null
  /bin/rm -rf "${root}"
  /bin/mv "${backupRoot}" "${root}"
  /bin/launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/${label}.plist"
  log "Rollback abgeschlossen"
fi
`;
}

export async function stageAppUpdate({ version, downloadUrl, checksumUrl, supportDir, fetchImpl = fetch, runProcess, log = () => {} }) {
  const updateDir = join(supportDir, "app-update");
  const archivePath = join(updateDir, appArchiveName(version));
  await mkdir(updateDir, { recursive: true, mode: 0o700 });
  log(`Prüfsummen-Beigabe wird geladen … ${version}`);
  const sidecarResponse = await fetchImpl(checksumUrl, { redirect: "error" });
  if (!sidecarResponse.ok) throw new Error(`Die Prüfsummen-Beigabe konnte nicht geladen werden (HTTP ${sidecarResponse.status}).`);
  const expectedSha256 = parseSha256Sidecar(await sidecarResponse.text(), appArchiveName(version));
  if (!expectedSha256) throw new Error("Die Prüfsummen-Beigabe konnte nicht gelesen werden.");
  const { bytes } = await downloadAndVerifyArchive({ url: downloadUrl, expectedSha256, destination: archivePath, fetchImpl });
  log(`Archiv verifiziert (${bytes} Bytes); wird entpackt …`);
  const unpackDir = join(updateDir, `staged-${version}`);
  await rm(unpackDir, { recursive: true, force: true });
  await mkdir(unpackDir, { recursive: true, mode: 0o700 });
  const unpack = await runProcess("/usr/bin/ditto", ["-x", "-k", archivePath, unpackDir]);
  if (unpack?.code !== 0) throw new Error("Das Release-Archiv konnte nicht entpackt werden.");
  const stagedBundle = join(unpackDir, `Apfel-Hafen-${version}-macos-arm64`);
  const versionText = await readFile(join(stagedBundle, "VERSION.txt"), "utf8").catch(() => "");
  if (!verifyStagedVersion(versionText, version)) throw new Error("Die entpackte Fassung enthält nicht die erwartete Version.");
  return { archivePath, unpackDir, stagedBundle, expectedSha256 };
}
