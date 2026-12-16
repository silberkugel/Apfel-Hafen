import { createServer } from "node:https";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { extname, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { arch, cpus, homedir, loadavg, release, totalmem, uptime } from "node:os";
import { fileURLToPath } from "node:url";
import { disabledFromLaunchctl, launchAgentPlist, programFromLaunchctl } from "./lib/autostart.mjs";
import { parseContainers } from "./lib/container-parser.mjs";
import { buildCreateArgs, editableContainerSettings, imageDigestFromInspect, mergeSecretVariables, pinnedImage, replacementSummary } from "./lib/recreate-args.mjs";
import { buildNewContainerArgs, parseImageNames, validateContainerDraft, validateContainerSettings } from "./lib/container-create.mjs";
import { dockerHubSearchInput, shouldPullImage, updateCheckResult } from "./lib/image-policy.mjs";
import { imageProjectPath, imageVersion, latestStableTag, openCodeImageResult, openCodeSearchInput, parseComposeOpenCodeImages } from "./lib/opencode-source.mjs";
import { createRecreationLock, RECREATION_BUSY_MESSAGE } from "./lib/recreation-lock.mjs";
import { findNewerVersion, isVersionTag, listRegistryTags, parseImageReference, registryManifestDigest, withTag } from "./lib/registry-tags.mjs";
import { localListenHost, normalizeListenHost, requestMatchesOrigin } from "./lib/network-settings.mjs";
import { installCustomCertificate, loadTlsCertificate, removeCustomCertificate } from "./lib/tls-certificates.mjs";
import { prepareApplicationData } from "./lib/app-paths.mjs";
import { cleanupLaunchdService, createLaunchdService, executeLaunchdAction, findLaunchdService, listLaunchdServices, updateLaunchdService } from "./lib/launchd-services.mjs";
import { OperationStore } from "./lib/operation-store.mjs";
import { currentMcpProtocolVersion, dispatchMcpPayload, mcpBearerAuthorized, validMcpToken, validateModernMcpHeaders } from "./lib/mcp-server.mjs";
import { buildImageArgs, builderActionArgs, imageActionArgs, parseImages, parseRegistryList, registryAction, safeLogOptions, validateImageReference } from "./lib/container-operations.mjs";
import { cpuTotals, cpuUsage, parseContainerDiskUsage, parseContainerStats, parseContainerSystemStatus, parseMemoryPressure, parseSwapUsage, parseThermalState, parseVmStat, recommendations } from "./lib/technology-metrics.mjs";
import { assertStartAllowed, budgetRecommendations, committedMemoryBytes, containerMemoryBytes, parseBuilderMemory, resolveMemoryBudget, trackHighUsage } from "./lib/memory-budget.mjs";
import { analyzeCompose, composeRuntimeDraft } from "./lib/compose-analysis.mjs";
import { createComposePlan, preflightComposePlan } from "./lib/compose-plan.mjs";
import { recoveryActions, restoreStopSource, safeStackSummary, stackManifest, stackRecovery, verifyStackManifest } from "./lib/stack-safety.mjs";
import { acquireServiceLock, installServiceLogContext, releaseServiceLock, serviceRuntimePaths } from "./lib/service-runtime.mjs";
import { createGuestReadCache, createGuestReadGuard, guestReadPaths, guestReadRateLimited } from "./lib/guest-read-guard.mjs";
import { buildSwapScript, fetchLatestAppRelease, stageAppUpdate } from "./lib/app-update.mjs";
import { createContainerAutostart } from "./lib/container-autostart.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const logContext = installServiceLogContext();
const runtimePaths = serviceRuntimePaths();
const appPaths = await prepareApplicationData(root);
const appVersion = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
const appBuild = (await readFile(join(root, "BUILD-ID.txt"), "utf8").catch(() => "development")).trim() || "development";
const isDev = process.argv.includes("--dev");
const port = Number(process.env.PORT || (isDev ? 4174 : 4173));
const sessionCookieName = isDev ? "apfel_dev_session" : "__Host-apfel_session";
const sessionCookieAttributes = isDev
  ? "HttpOnly; SameSite=Strict; Path=/"
  : "Secure; HttpOnly; SameSite=Strict; Path=/";
const containerCliCandidates = ["/usr/local/bin/container", "/opt/homebrew/bin/container", "/usr/bin/container"];
const containerCli = containerCliCandidates.find((candidate) => existsSync(candidate)) || "/usr/local/bin/container";
const pamHelper = join(root, "auth", "pam-auth");
const checkedUpdates = new Map();
const recreationLock = createRecreationLock();
const memoryHighUsageStreaks = new Map();
let builderMemoryCache = { bytes: 0, at: 0 };
const imageSearchCache = new Map();
const sessions = new Map();
const loginAttempts = new Map();
const operationStore = new OperationStore(join(appPaths.base, "operations.json"), containerCli);
await operationStore.load();
let systemStoppedByUser = false;
let previousHostCpu = null;
let previousContainerStats = new Map();
const technologySnapshotCache = { value: null, createdAt: 0, pending: null };
// Guest reads spawn CLI/launchctl subprocesses per request; a per-address
// rate limit bounds the fan-out and a short cache serves repeated polls.
const guestReadGuard = createGuestReadGuard({ windowMs: 60_000, maxRequests: 30 });
const guestContainersCache = createGuestReadCache({ ttlMs: 5_000 });
const guestLaunchdCache = createGuestReadCache({ ttlMs: 15_000 });
// Self-update state: the release check is cached briefly and re-verified
// immediately before any swap, mirroring the container replace flow.
let appUpdateCheck = null;
let appUpdateRunning = false;
const sessionDurationMs = 30 * 60 * 1000;
const mcpTokenPath = runtimePaths.mcpToken;
const mcpToken = await (async () => {
  if (process.env.APFEL_HAFEN_MCP_TOKEN) return String(process.env.APFEL_HAFEN_MCP_TOKEN);
  try {
    const tokenFile = await stat(mcpTokenPath);
    if ((tokenFile.mode & 0o077) !== 0) {
      console.error(`Apfel-Hafen: MCP token file must have mode 0600: ${mcpTokenPath}`);
      return "";
    }
    return (await readFile(mcpTokenPath, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") console.error(`Apfel-Hafen: MCP token could not be read: ${error.message}`);
    return "";
  }
})();
const serviceLabel = "de.apfel-hafen.service";
const serviceDomain = `gui/${process.getuid()}`;
const launchAgentPath = join(homedir(), "Library", "LaunchAgents", `${serviceLabel}.plist`);
const serviceLogDir = join(homedir(), "Library", "Logs", "Apfel-Hafen");
const managedByApp = process.env.APFEL_HAFEN_MANAGED_BY_APP === "1";
const bundledNode = join(root, "runtime", "node");
const expectedNode = existsSync(bundledNode) ? bundledNode : process.execPath;
const expectedServer = join(root, "server.mjs");
const serviceLock = await acquireServiceLock(runtimePaths.lock, logContext);
if (!serviceLock.acquired) {
  const ownerPid = Number(serviceLock.owner?.pid);
  console.log(`Apfel-Hafen läuft bereits${ownerPid > 0 ? ` (PID ${ownerPid})` : ""}. Es wird keine zweite Instanz gestartet.`);
  process.exit(0);
}
let serviceLockReleased = false;
function releaseInstanceLock() {
  if (serviceLockReleased) return;
  serviceLockReleased = true;
  releaseServiceLock(serviceLock);
}
process.once("exit", releaseInstanceLock);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    releaseInstanceLock();
    process.exit(0);
  });
}
const settingsPath = appPaths.settings;
const containerAutostart = createContainerAutostart(join(appPaths.base, "container-autostart.json"));
const backupLocationMarker = ".apfel-hafen-backup-location";
const defaultSettings = { volumeBasePath: join(homedir(), "ContainerVolumes"), backupBasePath: appPaths.backups, listenHost: localListenHost, memoryBudgetMb: 0 };
const englishMessages = new Map([
  ["Die Administrationseinstellungen konnten nicht gelesen werden.", "Administration settings could not be read."],
  ["Bitte einen gültigen absoluten Volume-Pfad angeben.", "Enter a valid absolute volume path."],
  ["Bitte einen gültigen absoluten Sicherungspfad angeben.", "Enter a valid absolute backup path."],
  ["Das Sicherungsziel ist nicht verfügbar. Bitte das externe Laufwerk verbinden oder in den Systemeinstellungen einen anderen Sicherungspfad wählen.", "The backup destination is unavailable. Connect the external drive or choose another backup path in system settings."],
  ["Ungültige Einstellung für den Netzwerkzugriff.", "Invalid network access setting."],
  ["Das Zertifikat ist ungültig.", "The certificate is invalid."],
  ["Der private Schlüssel ist ungültig.", "The private key is invalid."],
  ["Zertifikat und privater Schlüssel passen nicht zusammen.", "The certificate and private key do not match."],
  ["Das Zertifikat ist noch nicht gültig.", "The certificate is not valid yet."],
  ["Das Zertifikat ist abgelaufen.", "The certificate has expired."],
  ["Der Ordnerdialog konnte nicht geöffnet werden.", "The folder picker could not be opened."],
  ["Der Autostart-Status konnte nicht gelesen werden.", "The automatic startup status could not be read."],
  ["Benutzername oder Passwort ist ungültig.", "The username or password is invalid."],
  ["Der lokale Anmeldehelfer fehlt.", "The local authentication helper is missing."],
  ["Benutzername oder Passwort ist nicht korrekt.", "The username or password is incorrect."],
  ["Nur macOS-Administratoren dürfen sich anmelden.", "Only macOS administrators may sign in."],
  ["Apple Container CLI wurde unter /usr/local/bin/container nicht gefunden.", "Apple Container CLI was not found at /usr/local/bin/container."],
  ["Die öffentliche Image-Suche ist zurzeit nicht erreichbar.", "Public image search is currently unavailable."],
  ["Container wurde erstellt und gestartet.", "The container was created and started."],
  ["Container wurde erstellt.", "The container was created."],
  ["Container ist nicht mehr vorhanden.", "The container no longer exists."],
  ["Image-Referenz fehlt.", "The image reference is missing."],
  ["Einstellungen wurden übernommen.", "Settings were applied."],
  ["Einstellungen wurden übernommen und der Container wurde wieder gestartet.", "Settings were applied and the container was started again."],
  ["Der eingegebene Containername stimmt nicht überein.", "The entered container name does not match."],
  ["Container und zugehörige Volume-Daten wurden gelöscht.", "The container and its associated volume data were deleted."],
  ["Container wurde gelöscht.", "The container was deleted."],
  ["Image-Referenz oder bisheriger Digest fehlt.", "The image reference or previous digest is missing."],
  ["Lokales Image ist aktuell. Für lokale Images ist kein Registry-Update verfügbar.", "The local image is current. Registry updates are not available for local images."],
  ["Kein Image-Update verfügbar.", "No image update is available."],
  ["Image-Update ist verfügbar.", "An image update is available."],
  ["Bitte das Update unmittelbar vor dem Ersetzen erneut prüfen.", "Check for updates again immediately before replacing the container."],
  ["Für diesen Container wurde kein neuer Image-Digest gefunden.", "No new image digest was found for this container."],
  ["Der Container hat sich seit der Update-Prüfung verändert. Bitte erneut prüfen.", "The container changed after the update check. Check again."],
  ["Container wurde mit dem neuen Image neu erstellt.", "The container was recreated with the new image."],
  ["Für diesen Container läuft bereits eine Änderung. Bitte warten, bis sie abgeschlossen ist.", "A change is already running for this container. Wait until it has finished."],
  ["Container wurde neu gestartet.", "The container was restarted."],
  ["Die Konsole ist nur für laufende Container verfügbar.", "The console is only available for running containers."],
  ["Das Terminalfenster konnte nicht geöffnet werden.", "The Terminal window could not be opened."],
  ["Systemprotokoll wurde mit Root-Freigabe im Terminal geöffnet.", "The system log was opened in Terminal with root authorization."],
  ["Systemprotokolle dürfen nur von der lokalen Oberfläche geöffnet werden.", "System logs may be opened only from the local interface."],
  ["macOS benötigt für Live-Systemprotokolle eine zusätzliche Root-Freigabe. Bitte im Terminal öffnen.", "macOS requires additional root authorization for live system logs. Open them in Terminal."],
  ["Unbekannte Aktion.", "Unknown action."],
  ["Anfrage ist zu groß.", "The request is too large."],
  ["Anmeldung ist nur von der lokalen Oberfläche erlaubt.", "Sign-in is allowed only from the local interface."],
  ["Zu viele Anmeldeversuche. Bitte fünf Minuten warten.", "Too many sign-in attempts. Wait five minutes."],
  ["Zu viele Anfragen. Bitte kurz warten.", "Too many requests. Wait a moment."],
  ["Abmeldung ist nur von der lokalen Oberfläche erlaubt.", "Sign-out is allowed only from the local interface."],
  ["Bitte als macOS-Administrator anmelden.", "Sign in as a macOS administrator."],
  ["Einstellungen dürfen nur von der lokalen Oberfläche geändert werden.", "Settings may be changed only from the local interface."],
  ["Container-Einstellungen dürfen nur von der lokalen Oberfläche geändert werden.", "Container settings may be changed only from the local interface."],
  ["Ungültige Autostart-Einstellung.", "Invalid automatic startup setting."],
  ["Der Ordnerdialog darf nur von der lokalen Oberfläche geöffnet werden.", "The folder picker may be opened only from the local interface."],
  ["Container dürfen nur von der lokalen Oberfläche erstellt werden.", "Containers may be created only from the local interface."],
  ["Container dürfen nur von der lokalen Oberfläche gelöscht werden.", "Containers may be deleted only from the local interface."],
  ["Verwaltungsaktionen sind nur von der lokalen Oberfläche erlaubt.", "Administrative actions are allowed only from the local interface."],
  ["Bereinigungen sind nur von der lokalen Oberfläche erlaubt.", "Cleanup actions are allowed only from the local interface."],
  ["Die Bereinigung wurde nicht bestätigt.", "The cleanup action was not confirmed."],
  ["Gestoppte Container wurden bereinigt.", "Stopped containers were cleaned up."],
  ["Ungenutzte Images wurden bereinigt.", "Unused images were cleaned up."],
  ["Nicht referenzierte Volumes wurden bereinigt.", "Unreferenced volumes were cleaned up."],
  ["Containername stimmt nicht überein.", "The container name does not match."],
  ["Container ist nicht mehr vorhanden. Bitte Liste aktualisieren.", "The container no longer exists. Refresh the list."],
  ["Aktion wurde ausgeführt.", "The action was completed."],
  ["Nicht gefunden.", "Not found."],
  ["Frontend läuft im Entwicklungsmodus auf Port 5173.", "The frontend is running in development mode on port 5173."],
  ["Die Containerliste hat ein unerwartetes Format.", "The container list has an unexpected format."],
  ["Der Digest des geladenen Images konnte nicht ermittelt werden.", "The digest of the pulled image could not be determined."],
  ["Container-ID oder Image fehlt in der Sicherung.", "The container ID or image is missing from the backup."],
  ["Zusätzliche Gruppen können noch nicht sicher rekonstruiert werden.", "Supplemental groups cannot yet be reconstructed safely."],
  ["Sysctl-Einstellungen können noch nicht sicher rekonstruiert werden.", "Sysctl settings cannot yet be reconstructed safely."],
  ["Eine Mount-Konfiguration ist unvollständig.", "A mount configuration is incomplete."],
  ["Der globale Volume-Pfad muss absolut sein.", "The global volume path must be absolute."],
  ["Der Volume-Unterordner muss relativ sein.", "The volume subfolder must be relative."],
  ["Der Volume-Unterordner liegt außerhalb des globalen Pfads.", "The volume subfolder is outside the global path."],
  ["Der Containername darf nur Buchstaben, Zahlen, Punkt, Unterstrich und Bindestrich enthalten.", "The container name may contain only letters, numbers, periods, underscores, and hyphens."],
  ["Bitte eine gültige Image-Referenz angeben.", "Enter a valid image reference."],
  ["Es sind höchstens 128 Variablen erlaubt.", "A maximum of 128 variables is allowed."],
  ["Es sind höchstens 32 Portfreigaben erlaubt.", "A maximum of 32 port mappings is allowed."],
  ["Als Protokoll ist nur TCP oder UDP erlaubt.", "Only TCP or UDP is allowed as a protocol."],
  ["Es sind höchstens 16 Volumes erlaubt.", "A maximum of 16 volumes is allowed."],
  ["Der Container-Pfad eines Volumes muss absolut sein.", "A volume's container path must be absolute."],
  ["Der Host-Pfad eines Volumes muss absolut sein.", "A volume's host path must be absolute."],
  ["Ein Container mit diesem Namen ist bereits vorhanden.", "A container with this name already exists."],
  ["Das Startintervall muss zwischen 1 Sekunde und 365 Tagen liegen.", "The start interval must be between 1 second and 365 days."],
  ["Es sind höchstens 32 kalenderbasierte Startzeiten erlaubt.", "A maximum of 32 calendar-based start times is allowed."],
  ["Der Wochentag der Startzeit ist ungültig.", "The start time weekday is invalid."],
  ["Kalenderbasierte Startzeiten benötigen eine gültige Uhrzeit.", "Calendar-based start times require a valid time."],
  ["Dieser LaunchAgent enthält Startregeln, die nicht verlustfrei bearbeitet werden können.", "This LaunchAgent contains launch rules that cannot be edited without data loss."],
  ["Ungültiges Stack-Format.", "Invalid stack format."],
  ["Die Stack-Konfiguration wurde außerhalb von Apfel-Hafen verändert.", "The stack configuration was changed outside of Apfel-Hafen."],
]);

function requestLanguage(req) {
  const selected = String(req.headers["x-app-language"] || "").toLowerCase();
  if (selected === "de" || selected === "en") return selected;
  return String(req.headers["accept-language"] || "").toLowerCase().startsWith("de") ? "de" : "en";
}

function englishMessage(message) {
  if (englishMessages.has(message)) return englishMessages.get(message);
  return String(message)
    .replace(/^(.+) ist ungültig\.$/, "$1 is invalid.")
    .replace(/^(.+) muss zwischen 1 und 65535 liegen\.$/, "$1 must be between 1 and 65535.")
    .replace(/^CPU-Anzahl muss zwischen 1 und 256 liegen\.$/, "CPU count must be between 1 and 256.")
    .replace(/^CPU-Anzahl muss eine ganze Zahl sein\.$/, "CPU count must be a whole number.")
    .replace(/^Arbeitsspeicher \(MB\) muss zwischen 64 und 1048576 liegen\.$/, "Memory (MB) must be between 64 and 1048576.")
    .replace(/^Arbeitsspeicher \(MB\) muss eine ganze Zahl sein\.$/, "Memory (MB) must be a whole number.")
    .replace(/^Der Variablenname „(.+)“ ist ungültig oder doppelt\.$/, "The variable name ‘$1’ is invalid or duplicated.")
    .replace(/^Der Wert von „(.+)“ ist zu lang\.$/, "The value of ‘$1’ is too long.")
    .replace(/^Der externe Port (.+) ist bereits belegt\.$/, "External port $1 is already in use.")
    .replace(/^Der Container konnte nicht gestartet werden\. Er bleibt für die Fehlersuche erhalten; öffne beim Container „Startprotokoll anzeigen“\. Ursache: /, "The container could not be started. It remains available for troubleshooting; choose ‘Show startup log’ for the container. Cause: ")
    .replace(/^Der Container konnte nicht gestartet werden und wurde zurückgerollt\. Ursache: /, "The container could not be started and was rolled back. Cause: ")
    .replace(/^Sicherheitsprüfung fehlgeschlagen; der vorhandene Container wurde nicht verändert\. Ursache: /, "The safety check failed; the existing container was not changed. Cause: ")
    .replace(/^Ersetzen wurde vor dem Löschen abgebrochen: /, "Replacement was canceled before deletion: ")
    .replace(/^Das Update ist fehlgeschlagen; der vorherige Container wurde automatisch wiederhergestellt\. Ursache: /, "The update failed; the previous container was restored automatically. Cause: ")
    .replace(/^Update und automatische Wiederherstellung sind fehlgeschlagen\. Die Sicherung liegt unter (.+)\. Ursache: /, "The update and automatic recovery failed. The backup is stored at $1. Cause: ")
    .replace(/^Änderung wurde vor dem Löschen abgebrochen: /, "The change was canceled before deletion: ")
    .replace(/^Die Änderung ist fehlgeschlagen; der vorherige Container wurde automatisch wiederhergestellt\. Ursache: /, "The change failed; the previous container was automatically restored. Cause: ")
    .replace(/^Änderung und automatische Wiederherstellung sind fehlgeschlagen\. Die Sicherung liegt unter (.+)\. Ursache: /, "The change and automatic recovery failed. The backup is stored at $1. Cause: ")
    .replace(/^Der Autostart konnte nicht aktiviert werden\./, "Automatic startup could not be enabled.")
    .replace(/^Der Autostart konnte nicht deaktiviert werden\./, "Automatic startup could not be disabled.")
    .replace(/^Arbeitsspeicher-Budget überschritten: Budget (.+), verpfändet (.+), angefragt (.+); es fehlen (.+)\. Optionen: (.+)\.$/, "Memory budget exceeded: budget $1, committed $2, requested $3, short by $4. Options: $5.")
    .replace(/^Ungültiges Arbeitsspeicher-Budget\. /, "Invalid memory budget. ")
    .replace(/ Prüfe mit „container system status“, ob der Apple-Containerdienst für diesen Benutzer läuft\.$/, " Check with ‘container system status’ whether the Apple container service is running for this user.");
}

async function readSettings() {
  try {
    const stored = JSON.parse(await readFile(settingsPath, "utf8"));
    return { ...defaultSettings, ...stored, listenHost: normalizeListenHost(stored.listenHost), memoryBudgetMb: Number.isInteger(Number(stored.memoryBudgetMb)) && Number(stored.memoryBudgetMb) > 0 ? Number(stored.memoryBudgetMb) : 0 };
  } catch (error) {
    if (error.code === "ENOENT") return { ...defaultSettings };
    throw new Error("Die Administrationseinstellungen konnten nicht gelesen werden.");
  }
}

async function saveSettings(settings) {
  await mkdir(appPaths.base, { recursive: true });
  await writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

async function setVolumeBasePath(value) {
  const volumeBasePath = String(value || "").trim();
  if (!isAbsolute(volumeBasePath) || volumeBasePath.length > 500) throw new Error("Bitte einen gültigen absoluten Volume-Pfad angeben.");
  await mkdir(volumeBasePath, { recursive: true });
  const settings = { ...(await readSettings()), volumeBasePath: resolve(volumeBasePath) };
  await saveSettings(settings);
  return settings;
}

async function setBackupBasePath(value) {
  const backupBasePath = String(value || "").trim();
  if (!isAbsolute(backupBasePath) || backupBasePath.length > 500) throw new Error("Bitte einen gültigen absoluten Sicherungspfad angeben.");
  const resolvedPath = resolve(backupBasePath);
  if (resolvedPath === resolve(appPaths.backups)) {
    await mkdir(resolvedPath, { recursive: true, mode: 0o700 });
  } else {
    const directoryAvailable = await stat(resolvedPath).then((item) => item.isDirectory()).catch(() => false);
    if (!directoryAvailable) throw new Error("Das Sicherungsziel ist nicht verfügbar. Bitte das externe Laufwerk verbinden oder in den Systemeinstellungen einen anderen Sicherungspfad wählen.");
  }
  const probe = join(resolvedPath, `.apfel-hafen-write-test-${randomBytes(6).toString("hex")}`);
  try { await writeFile(probe, "ok", { mode: 0o600 }); } finally { await rm(probe, { force: true }).catch(() => {}); }
  await writeFile(join(resolvedPath, backupLocationMarker), "Apfel-Hafen backup destination\n", { mode: 0o600 });
  const settings = { ...(await readSettings()), backupBasePath: resolvedPath };
  await saveSettings(settings);
  return settings;
}

async function requireBackupBasePath(settings) {
  const backupBasePath = resolve(settings.backupBasePath || appPaths.backups);
  const directoryAvailable = await stat(backupBasePath).then((item) => item.isDirectory()).catch(() => false);
  if (!directoryAvailable) throw new Error("Das Sicherungsziel ist nicht verfügbar. Bitte das externe Laufwerk verbinden oder in den Systemeinstellungen einen anderen Sicherungspfad wählen.");
  const marker = join(backupBasePath, backupLocationMarker);
  const markerAvailable = await stat(marker).then((item) => item.isFile()).catch(() => false);
  if (!markerAvailable && backupBasePath === resolve(appPaths.backups)) {
    await writeFile(marker, "Apfel-Hafen backup destination\n", { mode: 0o600 });
    return backupBasePath;
  }
  if (!markerAvailable) throw new Error("Das Sicherungsziel ist nicht verfügbar. Bitte das externe Laufwerk verbinden oder in den Systemeinstellungen einen anderen Sicherungspfad wählen.");
  return backupBasePath;
}

async function selectVolumeBasePath(language) {
  const prompt = language === "en" ? "Select the global folder for container volumes" : "Globalen Ordner für Container-Volumes auswählen";
  const result = await runProcess("/usr/bin/osascript", [
    "-e", `POSIX path of (choose folder with prompt ${JSON.stringify(prompt)})`,
  ], "", 300_000);
  if (result.code !== 0) {
    if (/User canceled/i.test(result.stderr)) return { canceled: true };
    throw new Error(result.stderr || "Der Ordnerdialog konnte nicht geöffnet werden.");
  }
  return { canceled: false, volumeBasePath: resolve(result.stdout) };
}

async function selectBackupBasePath(language) {
  const prompt = language === "en" ? "Select the global folder for Apfel-Hafen backups" : "Globalen Ordner für Apfel-Hafen-Sicherungen auswählen";
  const result = await runProcess("/usr/bin/osascript", ["-e", `POSIX path of (choose folder with prompt ${JSON.stringify(prompt)})`], "", 300_000);
  if (result.code !== 0) {
    if (/User canceled/i.test(result.stderr)) return { canceled: true };
    throw new Error(result.stderr || "Der Ordnerdialog konnte nicht geöffnet werden.");
  }
  return { canceled: false, backupBasePath: resolve(result.stdout) };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function openContainerConsole(name) {
  const { containers } = await currentState();
  const selected = containers.find((container) => container.name === name);
  if (!selected) throw new Error("Container ist nicht mehr vorhanden.");
  if (selected.status !== "running") throw new Error("Die Konsole ist nur für laufende Container verfügbar.");

  const consoleCommands = ["sh", "bash", "ash", "python3", "python"];
  const execPrefix = `${shellQuote(containerCli)} exec --interactive --tty ${shellQuote(name)}`;
  const command = `${consoleCommands.map((executable) => `exec ${execPrefix} ${shellQuote(executable)}`).join(" || ")} || { printf '%s\\n' 'Dieser Container enthält keine unterstützte interaktive Shell oder Python-Konsole.'; exit 1; }`;
  const result = await runProcess("/usr/bin/osascript", ["-e", `tell application "Terminal" to do script ${JSON.stringify(command)}`]);
  if (result.code !== 0) throw new Error(result.stderr || "Das Terminalfenster konnte nicht geöffnet werden.");
  return { message: "Terminalfenster wurde geöffnet." };
}

async function openContainerLogs(name) {
  const { containers } = await currentState();
  if (!containers.some((container) => container.name === name)) throw new Error("Container ist nicht mehr vorhanden.");

  const [bootResult, outputResult] = await Promise.allSettled([
    runContainer(["logs", "--boot", name]),
    runContainer(["logs", "-n", "200", name]),
  ]);
  const readableLog = (result) => {
    const value = result.status === "fulfilled" ? result.value : result.reason?.message;
    return String(value || "").slice(-100_000);
  };
  return { name, bootLog: readableLog(bootResult), outputLog: readableLog(outputResult) };
}

async function openSystemLogsTerminal() {
  const command = `sudo ${shellQuote(containerCli)} system logs --follow`;
  const result = await runProcess("/usr/bin/osascript", ["-e", `tell application "Terminal" to activate`, "-e", `tell application "Terminal" to do script ${JSON.stringify(command)}`]);
  if (result.code !== 0) throw new Error(result.stderr || "Das Terminalfenster konnte nicht geöffnet werden.");
  return { message: "Systemprotokoll wurde mit Root-Freigabe im Terminal geöffnet." };
}

function runProcess(program, args, input = "", timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, timeout });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

function streamContainerLogs(req, res, name, options, system = false) {
  if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
  const { tail, boot } = safeLogOptions(options);
  if (!system && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) throw new Error("Invalid container ID.");
  const args = system ? ["system", "logs", "--follow"] : ["logs", "--follow", "-n", String(tail), ...(boot ? ["--boot"] : []), name];
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const child = spawn(containerCli, args, { shell: false });
  const send = (event, value) => !res.destroyed && !res.writableEnded && res.write(`event: ${event}\ndata: ${JSON.stringify(String(value))}\n\n`);
  child.stdout.on("data", (data) => send("log", data));
  child.stderr.on("data", (data) => send("log", data));
  child.on("error", (error) => { send("error", error.message); res.end(); });
  child.on("close", (code) => { send("end", code); res.end(); });
  const timer = setTimeout(() => child.kill("SIGTERM"), 10 * 60 * 1000);
  const sessionTimer = setInterval(() => { if (!currentSession(req)) { child.kill("SIGTERM"); res.end(); } }, 5000);
  res.on("close", () => { clearTimeout(timer); clearInterval(sessionTimer); if (!child.killed) child.kill("SIGTERM"); });
}

async function autostartStatus() {
  if (managedByApp) return { enabled: true, installed: true, running: true, configuredForCurrentInstallation: true, updatePending: false, managedByApp: true };
  const disabledResult = await runProcess("/bin/launchctl", ["print-disabled", serviceDomain]);
  if (disabledResult.code !== 0) throw new Error(disabledResult.stderr || "Der Autostart-Status konnte nicht gelesen werden.");
  const runningResult = await runProcess("/bin/launchctl", ["print", `${serviceDomain}/${serviceLabel}`]);
  const running = runningResult.code === 0;
  const activeProgram = running ? programFromLaunchctl(runningResult.stdout) : "";
  const installed = existsSync(launchAgentPath);
  const configuredResult = installed ? await runProcess("/usr/bin/plutil", ["-extract", "ProgramArguments.0", "raw", launchAgentPath]) : { code: 1, stdout: "" };
  const configuredProgram = configuredResult.code === 0 ? configuredResult.stdout : "";
  return { enabled: installed && !disabledFromLaunchctl(disabledResult.stdout, serviceLabel), installed, running, configuredForCurrentInstallation: installed && configuredProgram === expectedNode, updatePending: running && activeProgram !== expectedNode, managedByApp: false };
}

async function setAutostart(enabled) {
  if (managedByApp) throw new Error("Der Hintergrunddienst wird von der Apfel-Hafen-App verwaltet.");
  if (enabled) {
    await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    await mkdir(serviceLogDir, { recursive: true });
    await writeFile(launchAgentPath, launchAgentPlist({ label: serviceLabel, nodePath: expectedNode, serverPath: expectedServer, stdoutPath: join(serviceLogDir, "service.log"), stderrPath: join(serviceLogDir, "service-error.log") }), { mode: 0o644 });
    await chmod(launchAgentPath, 0o644);
  }
  const action = enabled ? "enable" : "disable";
  const result = await runProcess("/bin/launchctl", [action, `${serviceDomain}/${serviceLabel}`]);
  if (result.code !== 0) throw new Error(result.stderr || `Der Autostart konnte nicht ${enabled ? "aktiviert" : "deaktiviert"} werden.`);
  return autostartStatus();
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf("=");
    return separator < 0 ? [part, ""] : [part.slice(0, separator), decodeURIComponent(part.slice(separator + 1))];
  }));
}

function currentSession(req) {
  const token = cookies(req)[sessionCookieName];
  const session = token ? sessions.get(token) : null;
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return session;
}

function requireLocalOrigin(req) {
  if (isDev && req.headers.origin === "http://127.0.0.1:5173") return true;
  return requestMatchesOrigin(req.headers.origin, req.headers.host);
}

// Login rate limiting. Keyed by source address AND username so one account
// cannot exhaust the limit for another (local DoS), and only failed attempts
// count: a successful login clears the bucket, so normal log-in/log-out cycles
// never self-lock. Stale entries are pruned opportunistically to bound memory.
const loginWindowMs = 5 * 60 * 1000;
const loginMaxFailures = 5;

function loginRateLimitKey(req, username) {
  return `${req.socket.remoteAddress || "local"}|${username}`;
}

function recentLoginFailures(key, now) {
  return (loginAttempts.get(key) || []).filter((time) => now - time < loginWindowMs);
}

function loginAttemptAllowed(key) {
  return recentLoginFailures(key, Date.now()).length < loginMaxFailures;
}

// Coarse second gate keyed by address alone: the per-user bucket alone lets a
// caller on the LAN (listenHost 0.0.0.0) vary the username and spawn pam-auth
// subprocesses without bound. Every attempt that reaches PAM counts here.
const loginAddressWindowMs = 5 * 60 * 1000;
const loginAddressMaxAttempts = 30;
const loginAttemptsByAddress = new Map();

function loginAddressAllowed(address, now = Date.now()) {
  return (loginAttemptsByAddress.get(address) || []).filter((time) => now - time < loginAddressWindowMs).length < loginAddressMaxAttempts;
}

function recordLoginAttempt(address, now = Date.now()) {
  const fresh = (loginAttemptsByAddress.get(address) || []).filter((time) => now - time < loginAddressWindowMs);
  fresh.push(now);
  loginAttemptsByAddress.set(address, fresh);
  if (loginAttemptsByAddress.size > 1000) {
    for (const [stored, times] of loginAttemptsByAddress) {
      const kept = times.filter((time) => now - time < loginAddressWindowMs);
      if (kept.length) loginAttemptsByAddress.set(stored, kept);
      else loginAttemptsByAddress.delete(stored);
    }
  }
}

function recordLoginFailure(key) {
  const now = Date.now();
  loginAttempts.set(key, [...recentLoginFailures(key, now), now]);
  if (loginAttempts.size > 1000) {
    for (const [storedKey, times] of loginAttempts) {
      const fresh = times.filter((time) => now - time < loginWindowMs);
      if (fresh.length) loginAttempts.set(storedKey, fresh);
      else loginAttempts.delete(storedKey);
    }
  }
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

async function authenticateAdministrator(username, password) {
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(username) || typeof password !== "string" || !password || password.length > 1024) {
    throw new Error("Benutzername oder Passwort ist ungültig.");
  }
  if (!existsSync(pamHelper)) throw new Error("Der lokale Anmeldehelfer fehlt.");

  const authentication = await runProcess(pamHelper, [username], password);
  if (authentication.code !== 0) throw new Error("Benutzername oder Passwort ist nicht korrekt.");

  const membership = await runProcess("/usr/bin/dsmemberutil", ["checkmembership", "-U", username, "-G", "admin"]);
  // Same generic message as a PAM failure, so a valid non-admin account cannot
  // be used as a password-verification oracle (user enumeration).
  if (membership.code !== 0 || !/is a member/i.test(membership.stdout)) throw new Error("Benutzername oder Passwort ist nicht korrekt.");

  const userRecord = await runProcess("/usr/bin/dscl", [".", "-read", `/Users/${username}`, "RealName"]);
  const displayName = userRecord.code === 0
    ? userRecord.stdout.replace(/^RealName:\s*/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" ")
    : username;
  return { username, displayName: displayName || username };
}

function runContainerOnce(args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(containerCli, args, { shell: false, timeout });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", (error) => {
      if (error.code === "ENOENT") reject(new Error("Apple Container CLI wurde unter /usr/local/bin/container nicht gefunden."));
      else reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error((stderr || stdout || `container wurde mit Status ${code} beendet.`).trim()));
    });
  });
}

let containerSystemRecovery = null;

async function recoverContainerSystem() {
  if (!containerSystemRecovery) {
    containerSystemRecovery = runContainerOnce(["system", "start"], 120_000)
      .finally(() => { containerSystemRecovery = null; });
  }
  return containerSystemRecovery;
}

async function runContainer(args, timeout = 120_000) {
  try {
    return await runContainerOnce(args, timeout);
  } catch (error) {
    if (systemStoppedByUser || args[0] === "system" || !/apiserver|connection|connect|not running|operation not permitted/i.test(error.message)) throw error;
    await recoverContainerSystem();
    return runContainerOnce(args, timeout);
  }
}

async function currentState() {
  const output = await runContainer(["list", "--all", "--format", "json"]);
  return { records: JSON.parse(output || "[]"), containers: parseContainers(output) };
}

function stackFile(name) {
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(String(name || ""))) throw new Error("Der Stack-Name ist ungültig.");
  return join(appPaths.stacks, `${name}.json`);
}

async function readStack(name) {
  return JSON.parse(await readFile(stackFile(name), "utf8"));
}

async function writeStack(manifest) {
  await writeFile(stackFile(manifest.stackName), JSON.stringify(manifest, null, 2), { mode: 0o600 });
}

async function listStacks() {
  const names = await readdir(appPaths.stacks).catch(() => []);
  const manifests = await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => readStack(name.slice(0, -5)).catch(() => null)));
  const { containers } = await currentState();
  const byName = new Map(containers.map((item) => [item.name, item]));
  return manifests.filter(Boolean).map((manifest) => {
    const { integrity, recovery } = stackRecovery(manifest, containers);
    return {
      ...safeStackSummary(manifest),
      integrity,
      running: manifest.services.filter((service) => byName.get(service.containerName)?.status === "running").length,
      total: manifest.services.length,
      recovery,
    };
  });
}

async function diagnoseStack(name) {
  const manifest = await readStack(name);
  const integrity = verifyStackManifest(manifest);
  const { containers } = await currentState();
  const byName = new Map(containers.map((item) => [item.name, item]));
  const settings = await readSettings();
  const volumePath = join(settings.volumeBasePath, manifest.stackName);
  const volumeAvailable = await stat(volumePath).then((item) => item.isDirectory()).catch(() => false);
  const services = manifest.services.map((service) => ({
    service: service.service, containerName: service.containerName,
    status: byName.get(service.containerName)?.status || "missing",
  }));
  const actions = integrity.valid ? recoveryActions(manifest, containers) : [];
  return { checkedAt: new Date().toISOString(), integrity, volumeAvailable, desiredState: manifest.desiredState, services, actions, healthy: integrity.valid && services.every((item) => item.status !== "missing") && actions.length === 0 };
}

async function backupStack(name) {
  const manifest = await readStack(name);
  const settings = await readSettings();
  const backupBasePath = await requireBackupBasePath(settings);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(backupBasePath, "stacks", name, stamp);
  await mkdir(target, { recursive: true, mode: 0o700 });
  await writeFile(join(target, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  const volumeSource = join(settings.volumeBasePath, name);
  if (await stat(volumeSource).then((item) => item.isDirectory()).catch(() => false)) await cp(volumeSource, join(target, "volumes"), { recursive: true });
  return { message: `Stack „${name}“ wurde gesichert.`, backup: { id: stamp, createdAt: new Date().toISOString(), includesVolumes: existsSync(join(target, "volumes")) } };
}

async function listStackBackups(name) {
  stackFile(name);
  const settings = await readSettings();
  const backupBasePath = await requireBackupBasePath(settings);
  const folder = join(backupBasePath, "stacks", name);
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && /^[0-9T-]+Z$/.test(entry.name)).map((entry) => ({ id: entry.name })).sort((a, b) => b.id.localeCompare(a.id));
}

async function restoreLatestStackBackup(name) {
  const backups = await listStackBackups(name);
  if (!backups.length) throw new Error("Für diesen Stack ist noch keine Sicherung vorhanden.");
  const settings = await readSettings();
  const backupBasePath = await requireBackupBasePath(settings);
  const backupPath = join(backupBasePath, "stacks", name, backups[0].id);
  const restored = JSON.parse(await readFile(join(backupPath, "manifest.json"), "utf8"));
  const integrity = verifyStackManifest(restored);
  if (!integrity.valid) throw new Error(`Die Sicherung ist beschädigt: ${integrity.reason}`);
  const volumeTarget = join(settings.volumeBasePath, name);
  const rollbackPath = `${volumeTarget}.rollback-${randomBytes(6).toString("hex")}`;
  const hadVolumes = await stat(volumeTarget).then((item) => item.isDirectory()).catch(() => false);
  // The on-disk manifest may itself be tampered — exactly the case restore
  // exists for — and stackAction refuses to act on such a manifest. Stop the
  // stack from the on-disk manifest while it is trustworthy, otherwise from
  // the verified backup manifest.
  const stopSource = restoreStopSource(await readStack(name).catch(() => null), restored);
  for (const service of [...stopSource.services].reverse()) await runContainer(["stop", service.containerName]).catch((error) => {
    if (!/already|not running|running/i.test(error.message)) throw error;
  });
  try {
    if (hadVolumes) await rename(volumeTarget, rollbackPath);
    if (existsSync(join(backupPath, "volumes"))) await cp(join(backupPath, "volumes"), volumeTarget, { recursive: true });
    await writeStack(restored);
    if (restored.desiredState === "running") await stackAction(name, "start");
    if (hadVolumes) await rm(rollbackPath, { recursive: true, force: true });
    return { message: `Stack „${name}“ wurde aus der Sicherung ${backups[0].id} wiederhergestellt.`, stack: safeStackSummary(restored) };
  } catch (error) {
    await rm(volumeTarget, { recursive: true, force: true }).catch(() => {});
    if (hadVolumes) await rename(rollbackPath, volumeTarget).catch(() => {});
    throw new Error(`Wiederherstellung fehlgeschlagen; der vorherige Datenstand wurde zurückgesetzt. Ursache: ${error.message}`);
  }
}

async function recoverManagedStacks() {
  const stacks = await listStacks().catch(() => []);
  for (const stack of stacks) for (const action of stack.recovery || []) {
    await runContainer([action.action, action.containerName]).catch((error) => console.error(`Apfel-Hafen: Wiederanlauf ${action.containerName}: ${error.message}`));
  }
}

async function recoverContainersAfterComputerRestart() {
  const boot = await runProcess("/usr/sbin/sysctl", ["-n", "kern.boottime"]);
  const seconds = boot.code === 0 && boot.stdout.match(/sec\s*=\s*(\d+)/)?.[1];
  if (!seconds) throw new Error("macOS-Startzeit konnte nicht ermittelt werden.");
  const selected = await containerAutostart.selected();
  const { containers } = selected.size ? await currentState() : { containers: [] };
  const results = await containerAutostart.recover(`macos-${seconds}`, containers, async ({ name }) => {
    const current = (await currentState()).containers.find((item) => item.name === name);
    if (!current) throw new Error("Container ist nicht mehr vorhanden.");
    if (current.status === "running") return;
    if (!containerMemoryBytes(current)) throw new Error("RAM-Limit für die Budgetprüfung fehlt.");
    await executeLifecycle("start", current);
  });
  for (const result of results) {
    if (result.started) console.log(`Apfel-Hafen: Container-Autostart für ${result.name} erfolgreich.`);
    else console.error(`Apfel-Hafen: Container-Autostart für ${result.name}: ${result.error}`);
  }
}

function runtimePort(value) {
  const match = String(value).match(/^(?:(\d+):)?(\d+)(?:\/(tcp|udp))?$/i);
  if (!match || !match[1]) throw new Error(`Die Portfreigabe „${value}“ ist nicht ausführbar.`);
  return { hostPort: Number(match[1]), containerPort: Number(match[2]), protocol: (match[3] || "tcp").toLowerCase() };
}

async function installStack(body) {
  const options = { envSource: body.env, profiles: Array.isArray(body.profiles) ? body.profiles : [], stackName: body.stackName };
  const plan = createComposePlan(body.compose, options);
  if (body.planId !== plan.planId) throw new Error("Der Compose-Inhalt wurde nach der Vorabprüfung verändert. Bitte erneut prüfen.");
  const { containers } = await currentState();
  const preflight = preflightComposePlan(plan, containers);
  if (!preflight.ready) throw new Error("Die Vorabprüfung meldet Konflikte. Der Stack wurde nicht verändert.");
  const manifest = stackManifest(plan, composeRuntimeDraft(body.compose, options));
  const settings = await readSettings();
  await assertMemoryBudgetForStart(manifest.services.reduce((sum, service) => sum + (Number(service.memoryMb) || 0) * 1024 ** 2, 0));
  const created = [];
  const networks = [...new Set(manifest.services.map((service) => service.network).filter(Boolean))];
  try {
    for (const network of networks) await runContainer(["network", "create", network]).catch((error) => {
      if (!/already|exists/i.test(error.message)) throw error;
    });
    for (const service of manifest.services) {
      const draft = validateContainerDraft({
        name: service.containerName, image: service.image, cpus: service.cpus, memoryMb: service.memoryMb,
        network: service.network, start: false, variables: service.variables,
        ports: service.ports.map(runtimePort),
        volumes: service.volumes.map((volume) => ({ subpath: `${manifest.stackName}/${volume.source}`, destination: volume.target, readOnly: volume.readOnly })),
      }, settings.volumeBasePath, containers.flatMap((item) => item.ports));
      for (const volume of draft.volumes) await mkdir(volume.source, { recursive: true });
      await runContainer(buildNewContainerArgs(draft), 600_000);
      created.push(service.containerName);
      await runContainer(["start", service.containerName]);
      if (service.healthcheck?.test?.[0] === "CMD") {
        let healthy = false;
        let lastError = null;
        const retries = Math.min(20, Math.max(1, Number(service.healthcheck.retries) || 5));
        for (let attempt = 0; attempt < retries; attempt += 1) {
          try { await runContainer(["exec", service.containerName, ...service.healthcheck.test.slice(1)], 30_000); healthy = true; break; }
          catch (error) { lastError = error; await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000)); }
        }
        if (!healthy) throw new Error(`Healthcheck für „${service.service}“ fehlgeschlagen: ${lastError?.message || "unbekannter Fehler"}`);
      }
    }
    await writeStack(manifest);
    invalidateTechnologySnapshot();
    return { message: `Stack „${manifest.stackName}“ wurde mit ${manifest.services.length} Diensten gestartet.`, stack: safeStackSummary(manifest) };
  } catch (error) {
    for (const name of created.reverse()) await runContainer(["delete", "--force", name]).catch(() => {});
    invalidateTechnologySnapshot();
    throw new Error(`Der Stack wurde nicht vollständig gestartet; neu angelegte Container wurden zurückgerollt. Ursache: ${error.message}`);
  }
}

async function stackAction(name, action) {
  const manifest = await readStack(name);
  // Refuse to act on a manifest whose checksum no longer matches: a tampered
  // file must not be able to steer which containers are started or stopped.
  const integrity = verifyStackManifest(manifest);
  if (!integrity.valid) throw new Error(integrity.reason);
  const order = action === "stop" ? [...manifest.services].reverse() : manifest.services;
  const command = action === "stop" ? "stop" : "start";
  if (action === "start") {
    const { containers } = await currentState();
    const toStart = manifest.services.filter((service) => !containers.some((item) => item.name === service.containerName && item.status === "running"));
    await assertMemoryBudgetForStart(toStart.reduce((sum, service) => sum + (Number(service.memoryMb) || 0) * 1024 ** 2, 0));
  }
  for (const service of order) await runContainer([command, service.containerName]).catch((error) => {
    if (!/already|not running|running/i.test(error.message)) throw error;
  });
  manifest.desiredState = action === "stop" ? "stopped" : "running";
  manifest.lastActionAt = new Date().toISOString();
  await writeStack(manifest);
  invalidateTechnologySnapshot();
  return { message: `Stack „${name}“ wurde ${action === "stop" ? "gestoppt" : "gestartet"}.`, stack: safeStackSummary(manifest) };
}

async function commandOutput(program, args) {
  try {
    const result = await runProcess(program, args, "", 15_000);
    return [result.stdout, result.stderr].filter(Boolean).join("\n");
  } catch (error) {
    return `Error: ${error.message}`;
  }
}

function kilobytesFromDu(output) {
  const value = Number(String(output || "").trim().split(/\s+/, 1)[0]);
  return Number.isFinite(value) ? value * 1024 : null;
}

async function technologySnapshot() {
  let currentCpu = cpuTotals(cpus());
  const cpuBaseline = previousHostCpu || currentCpu;
  if (!previousHostCpu) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    currentCpu = cpuTotals(cpus());
  }
  const cpuPercent = cpuUsage(cpuBaseline, currentCpu);
  previousHostCpu = currentCpu;

  const [vmStatOutput, pressureOutput, swapOutput, thermalOutput, macosVersion, diskInfo, statusResult, listResult, statsResult, containerDiskResult] = await Promise.all([
    commandOutput("/usr/bin/vm_stat", []),
    commandOutput("/usr/bin/memory_pressure", ["-Q"]),
    commandOutput("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    commandOutput("/usr/bin/pmset", ["-g", "therm"]),
    commandOutput("/usr/bin/sw_vers", ["-productVersion"]),
    statfs("/"),
    runContainerOnce(["system", "status", "--format", "json"], 20_000).then((output) => ({ ok: true, output })).catch((error) => ({ ok: false, error: error.message })),
    runContainerOnce(["list", "--all", "--format", "json"], 20_000).then((output) => ({ ok: true, output })).catch((error) => ({ ok: false, error: error.message })),
    runContainerOnce(["stats", "--no-stream", "--format", "json"], 30_000).then((output) => ({ ok: true, output })).catch((error) => ({ ok: false, error: error.message })),
    runContainerOnce(["system", "df", "--format", "json"], 30_000).then((output) => ({ ok: true, output })).catch((error) => ({ ok: false, error: error.message })),
  ]);
  let containerAppRoot = join(homedir(), "Library", "Application Support", "com.apple.container");
  if (statusResult.ok) {
    try { containerAppRoot = JSON.parse(statusResult.output).appRoot || containerAppRoot; } catch {}
  }
  const [snapshotDiskOutput, contentDiskOutput] = await Promise.all([
    commandOutput("/usr/bin/du", ["-sk", join(containerAppRoot, "snapshots")]),
    commandOutput("/usr/bin/du", ["-sk", join(containerAppRoot, "content")]),
  ]);

  const memory = parseMemoryPressure(pressureOutput, parseVmStat(vmStatOutput, totalmem()));
  memory.swapUsedBytes = parseSwapUsage(swapOutput);
  const [budgetSettings, builderBytes] = await Promise.all([readSettings(), builderCommittedBytes()]);
  const diskTotalBytes = Number(diskInfo.blocks) * Number(diskInfo.bsize);
  const diskFreeBytes = Number(diskInfo.bavail) * Number(diskInfo.bsize);
  const disk = {
    totalBytes: diskTotalBytes,
    freeBytes: diskFreeBytes,
    usedBytes: Math.max(0, diskTotalBytes - diskFreeBytes),
    usedPercent: diskTotalBytes ? Math.round(((diskTotalBytes - diskFreeBytes) / diskTotalBytes) * 100) : 0,
  };
  const configuredContainers = listResult.ok ? parseContainers(listResult.output) : [];
  const sampledAt = Date.now();
  const parsedStats = statsResult.ok ? parseContainerStats(statsResult.output, previousContainerStats, sampledAt) : { stats: [], next: new Map() };
  previousContainerStats = parsedStats.next;
  const statsById = new Map(parsedStats.stats.map((item) => [item.id, item]));
  const items = configuredContainers.map((container) => {
    const measured = statsById.get(container.name) || {
      cpuPercent: container.status === "running" ? null : 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      networkRxBytes: 0,
      networkTxBytes: 0,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      networkRxBytesPerSecond: 0,
      networkTxBytesPerSecond: 0,
      blockReadBytesPerSecond: 0,
      blockWriteBytesPerSecond: 0,
      numProcesses: 0,
    };
    return { ...container, ...measured, memoryLimitBytes: measured.memoryLimitBytes || container.memoryInBytes || 0 };
  });
  const containerDisk = containerDiskResult.ok ? parseContainerDiskUsage(containerDiskResult.output) : { resources: [], sizeBytes: 0, reclaimableBytes: 0 };
  const snapshot = {
    sampledAt: new Date(sampledAt).toISOString(),
    host: {
      memory,
      cpu: { usedPercent: cpuPercent, loadAverage: loadavg(), logicalCores: cpus().length },
      gpu: { available: false, reason: "unsupportedSystemMetric" },
      neuralEngine: { available: false, reason: "notExposedToContainers" },
      disk,
      thermal: parseThermalState(thermalOutput),
      system: { uptimeSeconds: uptime(), macosVersion: macosVersion.trim(), kernelRelease: release(), architecture: arch() },
    },
    containers: {
      systemRunning: statusResult.ok && parseContainerSystemStatus(statusResult.output),
      systemStatus: statusResult.ok ? statusResult.output : "",
      error: statusResult.ok ? "" : statusResult.error,
      total: items.length,
      running: items.filter((item) => item.status === "running").length,
      cpuPercent: Math.round(items.reduce((sum, item) => sum + (item.cpuPercent || 0), 0) * 10) / 10,
      memoryUsageBytes: items.reduce((sum, item) => sum + (item.memoryUsageBytes || 0), 0),
      memoryLimitBytes: items.reduce((sum, item) => sum + (item.memoryLimitBytes || 0), 0),
      items,
      disk: containerDisk,
      storage: {
        appRoot: containerAppRoot,
        snapshotsBytes: kilobytesFromDu(snapshotDiskOutput),
        imagesBytes: kilobytesFromDu(contentDiskOutput),
        externalMoveSupported: false,
        reason: "appleContainerExternalAppRootUnreliable",
      },
      statsError: statsResult.ok ? "" : statsResult.error,
      diskError: containerDiskResult.ok ? "" : containerDiskResult.error,
    },
  };
  const memoryBudget = resolveMemoryBudget({ memoryBudgetMb: budgetSettings.memoryBudgetMb, totalBytes: totalmem() });
  snapshot.memoryBudget = {
    budgetBytes: memoryBudget.budgetBytes,
    automaticBudgetBytes: memoryBudget.automaticBudgetBytes,
    usesCustomBudget: memoryBudget.usesCustomBudget,
    builderCommittedBytes: builderBytes,
    committedBytes: committedMemoryBytes({ containers: items, builderBytes }),
    usedBytes: items.reduce((sum, item) => sum + (item.memoryUsageBytes || 0), 0),
    highUsage: trackHighUsage(items, memoryHighUsageStreaks),
  };
  snapshot.recommendations = [...recommendations(snapshot), ...budgetRecommendations(snapshot.memoryBudget)];
  return snapshot;
}

async function cachedTechnologySnapshot() {
  if (technologySnapshotCache.value && Date.now() - technologySnapshotCache.createdAt < 3_000) return technologySnapshotCache.value;
  if (!technologySnapshotCache.pending) {
    technologySnapshotCache.pending = technologySnapshot()
      .then((value) => {
        technologySnapshotCache.value = value;
        technologySnapshotCache.createdAt = Date.now();
        return value;
      })
      .finally(() => { technologySnapshotCache.pending = null; });
  }
  return technologySnapshotCache.pending;
}

function invalidateTechnologySnapshot() {
  technologySnapshotCache.createdAt = 0;
  // Admin changes must be visible to guest polls immediately, not TTL-late.
  guestContainersCache.invalidate("containers");
}

function mcpContainerName(args) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((key) => key !== "name")) {
    throw new Error("Exactly one container name must be provided.");
  }
  const name = String(args.name || "");
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) throw new Error("The container name is invalid.");
  return name;
}

async function invokeMcpTool(tool, args) {
  const startedAt = Date.now();
  const name = tool === "list_containers" ? "" : mcpContainerName(args);
  try {
    if (tool === "list_containers") {
      if (Object.keys(args).length) throw new Error("This tool does not accept arguments.");
      const { containers } = await currentState();
      return { containers, refreshedAt: new Date().toISOString() };
    }

    if (tool === "get_container_status") {
      const { containers } = await currentState();
      const container = containers.find((item) => item.name === name);
      if (!container) throw new Error("Container does not exist.");
      return { container, refreshedAt: new Date().toISOString() };
    }
    if (tool === "get_container_logs") return openContainerLogs(name);
    if (tool === "check_image_update") return checkUpdate(name);

    if (["start_container", "stop_container", "restart_container"].includes(tool)) {
      const { containers } = await currentState();
      const selected = containers.find((item) => item.name === name);
      if (!selected) throw new Error("Container does not exist.");
      const action = tool.replace("_container", "");
      const output = await executeLifecycle(action, selected);
      return { ok: true, name, action, message: output || "Action completed." };
    }

    throw new Error("Unknown MCP tool.");
  } finally {
    console.log(JSON.stringify({ event: "mcp_tool_call", tool, container: name || undefined, durationMs: Date.now() - startedAt, at: new Date().toISOString() }));
  }
}

async function imageNames() {
  return parseImageNames(await runContainer(["image", "list", "--format", "json"]));
}

async function dockerHubTagMetadata(reference) {
  const value = String(reference || "").replace(/^docker\.io\//, "");
  if (value.includes("@")) return null;
  const match = value.match(/^([^/]+)\/([^/:]+):([^/:]+)$/);
  if (!match) return null;
  const [, namespace, repository, tag] = match;
  const url = new URL(`https://hub.docker.com/v2/namespaces/${encodeURIComponent(namespace)}/repositories/${encodeURIComponent(repository)}/tags/${encodeURIComponent(tag)}`);
  try {
    const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": `Apfel-Hafen/${appVersion}` }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const body = await response.json();
    return { version: String(body.name || tag), releasedAt: body.last_updated || body.tag_last_pushed || null };
  } catch {
    return null;
  }
}

async function searchImages(query) {
  const input = dockerHubSearchInput(query);
  if (!input) return [];
  const cacheKey = `${input.query}|${input.directReference?.reference || ""}`;
  const cached = imageSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < 5 * 60 * 1000) return cached.results;

  const url = new URL("https://hub.docker.com/v2/search/repositories/");
  url.searchParams.set("query", input.query);
  url.searchParams.set("page_size", "12");
  let body;
  try {
    const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Apfel-Hafen/1.0" }, signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error("Die öffentliche Image-Suche ist zurzeit nicht erreichbar.");
    body = await response.json();
  } catch (error) {
    if (input.directReference) return [input.directReference];
    throw error;
  }
  const searchedResults = (Array.isArray(body.results) ? body.results : []).map((item) => {
    const rawName = String(item.repo_name || [item.namespace, item.name].filter(Boolean).join("/") || item.name || "").replace(/^docker\.io\//, "");
    const official = Boolean(item.is_official) || rawName.startsWith("library/");
    const repository = official ? rawName.replace(/^library\//, "") : rawName;
    return {
      source: "dockerhub",
      name: repository,
      reference: official ? `docker.io/library/${repository}:latest` : `docker.io/${repository}:latest`,
      description: String(item.short_description || item.description || "").slice(0, 240),
      official,
      version: "latest",
      releasedAt: null,
      pulls: Number(item.pull_count || 0),
      stars: Number(item.star_count || 0),
    };
  }).filter((item) => item.name && !item.name.includes(" "));
  const baseResults = input.directReference
    ? [input.directReference, ...searchedResults.filter((item) => item.reference !== input.directReference.reference)]
    : searchedResults;
  const results = await Promise.all(baseResults.map(async (item) => ({ ...item, ...(await dockerHubTagMetadata(item.reference) || {}) })));
  imageSearchCache.set(cacheKey, { createdAt: Date.now(), results });
  return results;
}

async function openCodeFetch(path, { optional = false, text = false } = {}) {
  const url = new URL(path, "https://gitlab.opencode.de/api/v4/");
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: text ? "text/plain" : "application/json", "User-Agent": `Apfel-Hafen/${appVersion}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(`OpenCode ist zurzeit nicht erreichbar: ${error.message}`);
  }
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`OpenCode antwortet mit HTTP ${response.status}.`);
  return text ? response.text() : response.json();
}

async function openCodeProject(path) {
  return openCodeFetch(`projects/${encodeURIComponent(path)}`, { optional: true });
}

async function openCodeTag(path, name) {
  if (!name) return null;
  return openCodeFetch(`projects/${encodeURIComponent(path)}/repository/tags/${encodeURIComponent(name)}`, { optional: true });
}

async function openCodeCompose(project, ref) {
  for (const file of ["docker-compose.yaml", "docker-compose.yml", "compose.yaml", "compose.yml"]) {
    const path = `projects/${project.id}/repository/files/${encodeURIComponent(file)}/raw?ref=${encodeURIComponent(ref)}`;
    const contents = await openCodeFetch(path, { optional: true, text: true });
    if (contents) return contents;
  }
  return "";
}

async function openCodeComposeSource(query) {
  const input = openCodeSearchInput(query);
  if (!input?.projectPath) throw new Error("Bitte eine vollständige OpenCode-Projektadresse oder einen Projektpfad angeben.");
  const project = await openCodeProject(input.projectPath);
  if (!project) throw new Error("Das OpenCode-Projekt wurde nicht gefunden oder ist nicht öffentlich.");
  const tags = await openCodeFetch(`projects/${project.id}/repository/tags?per_page=20`);
  const latest = latestStableTag(Array.isArray(tags) ? tags : []);
  const ref = latest?.name || project.default_branch || "main";
  let compose = "";
  let composeName = "";
  for (const file of ["docker-compose.yaml", "docker-compose.yml", "compose.yaml", "compose.yml"]) {
    compose = await openCodeFetch(`projects/${project.id}/repository/files/${encodeURIComponent(file)}/raw?ref=${encodeURIComponent(ref)}`, { optional: true, text: true }) || "";
    if (compose) { composeName = file; break; }
  }
  if (!compose) throw new Error("Im Stammverzeichnis des OpenCode-Projekts wurde keine Compose-Datei gefunden.");
  let env = "";
  let envName = "";
  for (const file of [".env.example", ".env.sample", "env.sample", "example.env"]) {
    env = await openCodeFetch(`projects/${project.id}/repository/files/${encodeURIComponent(file)}/raw?ref=${encodeURIComponent(ref)}`, { optional: true, text: true }) || "";
    if (env) { envName = file; break; }
  }
  const openTalk = input.projectPath.toLowerCase() === "opentalk/ot-setup";
  return {
    compose, composeName, env, envName, projectName: project.name_with_namespace || project.path_with_namespace, projectUrl: project.web_url, ref,
    adapter: openTalk ? {
      id: "opentalk-original", label: "OpenTalk Originalprojekt", defaultProfiles: ["core"],
      notice: "OpenTalk benötigt zusätzliche Konfigurationsdateien, Host-Ordner, DNS, TLS und UDP-Freigaben. Apfel-Hafen prüft diese Anforderungen und verhindert eine unvollständige Installation.",
    } : null,
  };
}

async function openCodeProjectImages(project) {
  const [tags, repositories] = await Promise.all([
    openCodeFetch(`projects/${project.id}/repository/tags?per_page=20`),
    openCodeFetch(`projects/${project.id}/registry/repositories?per_page=20`),
  ]);
  const latest = latestStableTag(Array.isArray(tags) ? tags : []);
  if (Array.isArray(repositories) && repositories.length) {
    return repositories.map((repository) => openCodeImageResult({
      reference: `${repository.location}:${latest?.name || "latest"}`,
      project,
      tag: latest,
    }));
  }

  const ref = latest?.name || project.default_branch || "main";
  const compose = await openCodeCompose(project, ref);
  const references = parseComposeOpenCodeImages(compose);
  return Promise.all(references.map(async (reference) => {
    const path = imageProjectPath(reference);
    const version = imageVersion(reference);
    const component = await openCodeProject(path);
    const componentTag = component ? await openCodeTag(path, version) : null;
    return openCodeImageResult({
      reference,
      project: component,
      tag: componentTag,
      sourceProject: project,
      sourceVersion: latest?.name || ref,
    });
  }));
}

async function searchOpenCodeImages(query) {
  const input = openCodeSearchInput(query);
  if (!input) return [];
  const cacheKey = `opencode|${input.projectPath || input.query}`;
  const cached = imageSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < 5 * 60 * 1000) return cached.results;

  let projects;
  if (input.projectPath) {
    const project = await openCodeProject(input.projectPath);
    projects = project ? [project] : [];
  } else {
    const url = new URL("projects", "https://gitlab.opencode.de/api/v4/");
    url.searchParams.set("search", input.query);
    url.searchParams.set("simple", "true");
    url.searchParams.set("order_by", "last_activity_at");
    url.searchParams.set("sort", "desc");
    url.searchParams.set("per_page", "8");
    projects = await openCodeFetch(`${url.pathname.replace("/api/v4/", "")}${url.search}`);
  }

  const projectList = Array.isArray(projects) ? projects : [];
  const settled = input.projectPath
    ? await Promise.all(projectList.map(async (project) => ({ status: "fulfilled", value: await openCodeProjectImages(project) })))
    : await Promise.allSettled(projectList.map(openCodeProjectImages));
  const uniqueResults = new Map();
  for (const result of settled.flatMap((entry) => entry.status === "fulfilled" ? entry.value : [])) {
    if (!uniqueResults.has(result.reference)) uniqueResults.set(result.reference, result);
  }
  const results = [...uniqueResults.values()].slice(0, 24);
  imageSearchCache.set(cacheKey, { createdAt: Date.now(), results });
  return results;
}

async function createContainer(input) {
  const { records, containers } = await currentState();
  const settings = await readSettings();
  const occupiedPorts = containers.flatMap((container) => container.ports);
  const draft = validateContainerDraft(input, settings.volumeBasePath, occupiedPorts);
  if (records.some((item) => String(item.id || item.configuration?.id) === draft.name)) throw new Error("Ein Container mit diesem Namen ist bereits vorhanden.");
  if (draft.start) await assertMemoryBudgetForStart(draft.memoryMb * 1024 ** 2);
  for (const volume of draft.volumes) await mkdir(volume.source, { recursive: true });
  await runContainer(buildNewContainerArgs(draft), 600_000);
  await containerAutostart.set(draft.name, draft.startOnBoot);
  try {
    if (draft.start) await runContainer(["start", draft.name]);
  } catch (error) {
    throw new Error(`Der Container konnte nicht gestartet werden. Er bleibt für die Fehlersuche erhalten; öffne beim Container „Startprotokoll anzeigen“. Ursache: ${error.message}`);
  }
  invalidateTechnologySnapshot();
  return { message: draft.start ? "Container wurde erstellt und gestartet." : "Container wurde erstellt." };
}

async function deleteContainer(name, input) {
  const { records, containers } = await currentState();
  const selected = containers.find((container) => container.name === name);
  const record = records.find((item) => String(item.id || item.configuration?.id) === name);
  if (!selected || !record) throw new Error("Container ist nicht mehr vorhanden.");
  if (input?.confirmation !== name) throw new Error("Der eingegebene Containername stimmt nicht überein.");
  if (recreationLock.isBusy(name)) throw new Error(RECREATION_BUSY_MESSAGE);

  const settings = await readSettings();
  const removableSources = (record.configuration?.mounts || []).map((mount) => String(mount.source || "")).filter((source) => {
    if (!source || !isAbsolute(source)) return false;
    const relation = relative(resolve(settings.volumeBasePath), resolve(source));
    return relation && !relation.startsWith("..") && !isAbsolute(relation);
  });
  await runContainer(["delete", ...(selected.status === "running" ? ["--force"] : []), name]);
  await containerAutostart.set(name, false);
  if (input?.deleteVolumes) {
    for (const source of removableSources) await rm(source, { recursive: true, force: true });
  }
  checkedUpdates.delete(name);
  invalidateTechnologySnapshot();
  return { message: input?.deleteVolumes ? "Container und zugehörige Volume-Daten wurden gelöscht." : "Container wurde gelöscht." };
}

async function checkUpdate(name) {
  const { records, containers } = await currentState();
  const selected = containers.find((container) => container.name === name);
  const record = records.find((item) => (item.id || item.configuration?.id) === name);
  if (!selected || !record) throw new Error("Container ist nicht mehr vorhanden.");
  if (!selected.image || !selected.digest) throw new Error("Image-Referenz oder bisheriger Digest fehlt.");

  if (shouldPullImage(selected.image)) {
    await runContainer(["image", "pull", "--progress", "plain", selected.image], 600_000);
  }
  const newDigest = imageDigestFromInspect(await runContainer(["image", "inspect", selected.image]));
  let check = updateCheckResult(selected.image, selected.digest, newDigest);
  let image = selected.image;
  let digest = newDigest;

  if (!check.available) {
    const versionUpdate = await findVersionTagUpdate(selected.image);
    if (versionUpdate) {
      const candidateDigest = await registryManifestDigest(versionUpdate.image);
      if (candidateDigest && candidateDigest !== selected.digest) {
        image = versionUpdate.image;
        digest = candidateDigest;
        check = { available: true, message: `Image-Update ist verfügbar: ${selected.image} → ${image}.` };
      }
    }
  }

  const result = {
    ...check,
    oldDigest: selected.digest,
    newDigest: digest,
    image: selected.image,
    newImage: image,
    summary: replacementSummary(record),
    checkedAt: Date.now(),
  };
  checkedUpdates.set(name, result);
  return result;
}

/**
 * Findet für gepinnte Versions-Tags (z. B. v0.13.2) eine neuere
 * Veröffentlichung derselben Hauptversion in der Registry. Reine
 * Digest-Referenzen verraten die laufende Version nicht und erhalten
 * keinen Vorschlag; steht zusätzlich ein Tag dabei, zählt dieses.
 * Liefert null, wenn die Registry nicht unterstützt wird, nicht
 * erreichbar ist oder keine neuere Version existiert.
 */
async function findVersionTagUpdate(image) {
  const parsed = parseImageReference(image);
  if (!parsed) return null;
  let tags;
  try {
    tags = await listRegistryTags(image);
  } catch {
    return null;
  }
  if (!tags?.length) return null;

  // Reine Digest-Referenzen verraten die laufende Version nicht; ein Vorschlag
  // wäre geraten und könnte Hauptversionen überspringen. Nur das Tag zählt.
  let candidateTag = null;
  if (isVersionTag(parsed.tag)) {
    candidateTag = findNewerVersion(parsed.tag, tags);
  }
  if (!candidateTag) return null;
  const candidateImage = withTag(image, candidateTag);
  if (!candidateImage || candidateImage === image) return null;
  return { image: candidateImage, tag: candidateTag };
}

async function saveBackup(name, record, update) {
  const settings = await readSettings();
  const backupBasePath = await requireBackupBasePath(settings);
  const backupDir = join(backupBasePath, name.replace(/[^a-z0-9._-]/gi, "_"));
  await mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(backupDir, `${stamp}.json`);
  await writeFile(backupPath, JSON.stringify({ createdAt: new Date().toISOString(), update, container: record }, null, 2), { mode: 0o600 });
  return backupPath;
}

async function replaceContainer(name) {
  return recreationLock.run(name, () => replaceContainerLocked(name));
}

async function replaceContainerLocked(name) {
  const update = checkedUpdates.get(name);
  if (!update || Date.now() - update.checkedAt > 60 * 60 * 1000) throw new Error("Bitte das Update unmittelbar vor dem Ersetzen erneut prüfen.");
  if (!update.available) throw new Error("Für diesen Container wurde kein neuer Image-Digest gefunden.");

  const { records, containers } = await currentState();
  const selected = containers.find((container) => container.name === name);
  const record = records.find((item) => (item.id || item.configuration?.id) === name);
  if (!selected || !record) throw new Error("Container ist nicht mehr vorhanden.");
  if (selected.digest !== update.oldDigest) throw new Error("Der Container hat sich seit der Update-Prüfung verändert. Bitte erneut prüfen.");

  const wasRunning = selected.status === "running";
  if (wasRunning) await assertMemoryBudgetForStart(containerMemoryBytes(selected), [selected.name]);
  const backupPath = await saveBackup(name, record, update);
  const replacementImage = update.newImage || update.image;
  if (replacementImage !== update.image && shouldPullImage(replacementImage)) {
    await runContainer(["image", "pull", "--progress", "plain", replacementImage], 600_000);
  }
  const newArgs = buildCreateArgs(record, replacementImage);
  const rollbackArgs = buildCreateArgs(record, pinnedImage(update.image, update.oldDigest));
  const preflightName = `${name}-update-test-${Date.now().toString(36)}`;
  const preflightArgs = buildCreateArgs(record, replacementImage, preflightName);
  let oldDeleted = false;

  try {
    try {
      await runContainer(preflightArgs, 600_000);
      await runContainer(["delete", preflightName]);
    } catch (preflightError) {
      await runContainer(["delete", "--force", preflightName]).catch(() => {});
      throw new Error(`Sicherheitsprüfung fehlgeschlagen; der vorhandene Container wurde nicht verändert. Ursache: ${preflightError.message}`);
    }
    if (wasRunning) await runContainer(["stop", name]);
    await runContainer(["delete", name]);
    oldDeleted = true;
    await runContainer(newArgs, 600_000);
    if (wasRunning) await runContainer(["start", name]);
    checkedUpdates.delete(name);
    return { message: "Container wurde mit dem neuen Image neu erstellt.", backupPath };
  } catch (replacementError) {
    if (!oldDeleted) throw new Error(`Ersetzen wurde vor dem Löschen abgebrochen: ${replacementError.message}`);
    try {
      await runContainer(["delete", "--force", name]).catch(() => {});
      await runContainer(rollbackArgs, 600_000);
      if (wasRunning) await runContainer(["start", name]);
      throw new Error(`Das Update ist fehlgeschlagen; der vorherige Container wurde automatisch wiederhergestellt. Ursache: ${replacementError.message}`);
    } catch (rollbackError) {
      if (/automatisch wiederhergestellt/.test(rollbackError.message)) throw rollbackError;
      throw new Error(`Update und automatische Wiederherstellung sind fehlgeschlagen. Die Sicherung liegt unter ${backupPath}. Ursache: ${rollbackError.message}`);
    }
  }
}

async function containerSettings(name) {
  const { records } = await currentState();
  const record = records.find((item) => String(item.id || item.configuration?.id) === name);
  if (!record) throw new Error("Container ist nicht mehr vorhanden.");
  return editableContainerSettings(record);
}

async function updateContainerSettings(name, input) {
  return recreationLock.run(name, () => updateContainerSettingsLocked(name, input));
}

async function updateContainerSettingsLocked(name, input) {
  const { records, containers } = await currentState();
  const selected = containers.find((container) => container.name === name);
  const record = records.find((item) => String(item.id || item.configuration?.id) === name);
  if (!selected || !record) throw new Error("Container ist nicht mehr vorhanden.");

  const occupiedPorts = containers.filter((container) => container.name !== name).flatMap((container) => container.ports);
  const settings = validateContainerSettings(input, occupiedPorts);
  // Secret fields render masked in the dialog; an untouched masked field must
  // keep its stored value instead of silently wiping the secret on replace.
  const mergedVariables = mergeSecretVariables(settings.variables, record.configuration?.initProcess?.environment);
  const wasRunning = selected.status === "running";
  if (wasRunning) await assertMemoryBudgetForStart(settings.memoryMb * 1024 ** 2, [selected.name]);
  const image = String(record.configuration?.image?.reference || selected.image || "");
  if (!image) throw new Error("Image-Referenz fehlt.");
  const backupPath = await saveBackup(name, record, { type: "settings", requestedAt: new Date().toISOString() });
  const createArgs = buildCreateArgs(record, image, null, { ...settings, variables: mergedVariables });
  const rollbackImage = selected.digest ? pinnedImage(image, selected.digest) : image;
  const rollbackArgs = buildCreateArgs(record, rollbackImage);
  const preflightName = `${name}-settings-test-${Date.now().toString(36)}`;
  const preflightArgs = buildCreateArgs(record, image, preflightName, { ...settings, variables: mergedVariables });
  let oldDeleted = false;

  try {
    try {
      await runContainer(preflightArgs, 600_000);
      await runContainer(["delete", preflightName]);
    } catch (preflightError) {
      await runContainer(["delete", "--force", preflightName]).catch(() => {});
      throw new Error(`Sicherheitsprüfung fehlgeschlagen; der vorhandene Container wurde nicht verändert. Ursache: ${preflightError.message}`);
    }
    if (wasRunning) await runContainer(["stop", name]);
    await runContainer(["delete", name]);
    oldDeleted = true;
    await runContainer(createArgs, 600_000);
    if (wasRunning) await runContainer(["start", name]);
    checkedUpdates.delete(name);
    invalidateTechnologySnapshot();
    return { message: wasRunning ? "Einstellungen wurden übernommen und der Container wurde wieder gestartet." : "Einstellungen wurden übernommen.", backupPath };
  } catch (changeError) {
    if (!oldDeleted) throw new Error(`Änderung wurde vor dem Löschen abgebrochen: ${changeError.message}`);
    try {
      await runContainer(["delete", "--force", name]).catch(() => {});
      await runContainer(rollbackArgs, 600_000);
      if (wasRunning) await runContainer(["start", name]);
      throw new Error(`Die Änderung ist fehlgeschlagen; der vorherige Container wurde automatisch wiederhergestellt. Ursache: ${changeError.message}`);
    } catch (rollbackError) {
      if (/automatisch wiederhergestellt/.test(rollbackError.message)) throw rollbackError;
      throw new Error(`Änderung und automatische Wiederherstellung sind fehlgeschlagen. Die Sicherung liegt unter ${backupPath}. Ursache: ${rollbackError.message}`);
    }
  }
}

async function builderCommittedBytes() {
  if (Date.now() - builderMemoryCache.at < 5_000) return builderMemoryCache.bytes;
  const output = await runContainer(["builder", "status"], 20_000).catch(() => "");
  builderMemoryCache = { bytes: parseBuilderMemory(output), at: Date.now() };
  return builderMemoryCache.bytes;
}

// Apple's CLI accepts start requests beyond the physical memory silently and
// macOS pays with swap thrash and OOM kills — so Apfel-Hafen gates starts
// against its own committed-memory budget before running anything.
async function assertMemoryBudgetForStart(requestedBytes, excludeNames = []) {
  if (!Number.isFinite(requestedBytes) || requestedBytes <= 0) return;
  const [settings, { containers }, builderBytes] = await Promise.all([readSettings(), currentState(), builderCommittedBytes()]);
  const budget = resolveMemoryBudget({ memoryBudgetMb: settings.memoryBudgetMb, totalBytes: totalmem() });
  const committedBytes = committedMemoryBytes({ containers, builderBytes, excludeNames });
  assertStartAllowed({ budgetBytes: budget.budgetBytes, committedBytes, requestedBytes });
}

async function executeLifecycle(action, selected) {
  invalidateTechnologySnapshot();
  if (action === "start") {
    await assertMemoryBudgetForStart(containerMemoryBytes(selected), [selected.name]);
    return runContainer(["start", selected.name]);
  }
  if (action === "stop") return runContainer(["stop", selected.name]);
  if (action === "restart") {
    await assertMemoryBudgetForStart(containerMemoryBytes(selected), [selected.name]);
    if (selected.status === "running") await runContainer(["stop", selected.name]);
    await runContainer(["start", selected.name]);
    return "Container wurde neu gestartet.";
  }
  throw new Error("Unbekannte Aktion.");
}

function json(res, status, body, headers = {}) {
  if (res.czLanguage === "en" && body && typeof body === "object") {
    body = { ...body };
    if (typeof body.error === "string") body.error = englishMessage(body.error);
    if (typeof body.message === "string") body.message = englishMessage(body.message);
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

// Defense-in-depth headers on every response. The strict `script-src 'self'`
// CSP is only possible because the former inline language-detection script was
// moved to public/lang-init.js (a same-origin classic script).
function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
}

async function readBody(req) {
  // Byte-genaue Obergrenze: Content-Length ist nur ein Hinweis, ohne ihn greift 1 MB.
  // Anmeldungen tragen winzige Zugangsdaten und erhalten das kleinste Budget vor dem Parsen.
  const url = String(req.url || "");
  const limit = url.startsWith("/api/compose/analyze")
    ? 2_200_000
    : url === "/api/auth/login"
      ? 16_384
      : Number(req.headers["content-length"] || 0) > 0
        ? Math.max(Number(req.headers["content-length"]), 65_536)
        : 1_048_576;
  const chunks = [];
  let received = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += bytes.length;
    if (received > limit) throw new Error("Anfrage ist zu groß.");
    chunks.push(bytes);
  }
  // Join bytes before decoding: per-chunk toString could tear multi-byte UTF-8 characters apart.
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// Unauthenticated callers may see a redacted overview (names + status) but never
// the high-value recon: image references, host volume paths, published ports,
// absolute program/plist/log paths, argument lists and PIDs.
function redactContainers(containers) {
  return containers.map(({ name, status }) => ({ name, status }));
}

function redactLaunchdServices(services) {
  return services.map(({ id, label, kind, scope, loaded, state, running }) => ({
    id, label, kind, scope, loaded, state, running,
  }));
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === "GET" && !currentSession(req) && guestReadPaths.has(pathname) && guestReadRateLimited(guestReadGuard, req)) {
      return json(res, 429, { error: "Zu viele Anfragen. Bitte kurz warten." }, { "Retry-After": "60" });
    }
    const snapshotMatch = pathname.match(/^\/api\/(?:system\/logs|containers\/([^/]+)\/logs)\/snapshot$/);
    if (req.method === "GET" && snapshotMatch) {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const url = new URL(req.url, "https://localhost");
      const { tail, boot } = safeLogOptions({ tail: url.searchParams.get("tail") || 200, boot: url.searchParams.get("boot") === "1" });
      const name = snapshotMatch[1] ? decodeURIComponent(snapshotMatch[1]) : "";
      if (name && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) throw new Error("Invalid container ID.");
      const output = await runContainerOnce(name ? ["logs", "-n", String(tail), ...(boot ? ["--boot"] : []), name] : ["system", "logs", "--last", "5m"], 30_000);
      return json(res, 200, { output: output.slice(-500_000) });
    }
    if (req.method === "GET" && pathname === "/api/auth/session") {
      const session = currentSession(req);
      return json(res, 200, session
        ? { authenticated: true, username: session.username, displayName: session.displayName, expiresAt: session.expiresAt }
        : { authenticated: false });
    }
    if (req.method === "GET" && pathname === "/api/status") {
      const status = { version: appVersion, build: appBuild, protocol: "HTTPS", certificateSource: activeTls.status.source };
      if (currentSession(req)) {
        status.listenHost = (await readSettings()).listenHost;
        status.containerCli = containerCli;
      }
      return json(res, 200, status);
    }
    if (req.method === "GET" && pathname === "/api/technology/overview") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, await cachedTechnologySnapshot());
    }
    if (req.method === "POST" && pathname === "/api/technology/prune") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Bereinigungen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      const action = String(body.action || "");
      if (!['containers', 'images', 'volumes'].includes(action) || body.confirmation !== action) return json(res, 400, { error: "Die Bereinigung wurde nicht bestätigt." });
      const args = action === "containers" ? ["prune"] : action === "images" ? ["image", "prune", "--all"] : ["volume", "prune"];
      const output = await runContainer(args, 300_000);
      invalidateTechnologySnapshot();
      const messages = {
        containers: "Gestoppte Container wurden bereinigt.",
        images: "Ungenutzte Images wurden bereinigt.",
        volumes: "Nicht referenzierte Volumes wurden bereinigt.",
      };
      return json(res, 200, { ok: true, message: messages[action], output });
    }
    if (req.method === "GET" && pathname === "/api/system/overview") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const [version, status, diskUsage, builder, registries, stats] = await Promise.allSettled([
        runContainerOnce(["--version"], 10_000),
        runContainerOnce(["system", "status"], 20_000),
        runContainerOnce(["system", "df"], 30_000),
        runContainerOnce(builderActionArgs("status"), 20_000),
        runContainerOnce(["registry", "list", "--format", "json"], 20_000),
        runContainerOnce(["stats", "--no-stream", "--format", "json"], 20_000),
      ]);
      const settled = (result) => result.status === "fulfilled" ? { output: result.value, error: "" } : { output: "", error: result.reason.message };
      return json(res, 200, {
        cliPath: containerCli,
        cliAvailable: existsSync(containerCli),
        version: settled(version), status: settled(status), diskUsage: settled(diskUsage), builder: settled(builder), stats: settled(stats),
        registries: registries.status === "fulfilled" ? parseRegistryList(registries.value) : [],
        registriesError: registries.status === "rejected" ? registries.reason.message : "",
      });
    }
    if (req.method === "POST" && pathname === "/api/system/action") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Systemaktionen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const action = String((await readBody(req)).action || "");
      if (!["start", "stop"].includes(action)) return json(res, 400, { error: "Unbekannte Systemaktion." });
      systemStoppedByUser = action === "stop";
      const output = await runContainerOnce(["system", action], 120_000);
      invalidateTechnologySnapshot();
      return json(res, 200, { ok: true, message: action === "start" ? "Apple-Container-System wurde gestartet." : "Apple-Container-System wurde gestoppt.", output });
    }
    if (req.method === "GET" && pathname === "/api/system/logs/stream") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 409, { error: "macOS benötigt für Live-Systemprotokolle eine zusätzliche Root-Freigabe. Bitte im Terminal öffnen." });
    }
    if (req.method === "POST" && pathname === "/api/system/logs/terminal") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Systemprotokolle dürfen nur von der lokalen Oberfläche geöffnet werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, await openSystemLogsTerminal());
    }
    if (req.method === "POST" && pathname === "/api/auth/login") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Anmeldung ist nur von der lokalen Oberfläche erlaubt." });
      const body = await readBody(req);
      const username = String(body.username || "");
      const password = String(body.password || "");
      body.password = "";
      const rateKey = loginRateLimitKey(req, username);
      const address = req.socket.remoteAddress || "local";
      if (!loginAttemptAllowed(rateKey) || !loginAddressAllowed(address)) return json(res, 429, { error: "Zu viele Anmeldeversuche. Bitte fünf Minuten warten." });
      recordLoginAttempt(address);
      let administrator;
      try {
        administrator = await authenticateAdministrator(username, password);
      } catch (error) {
        recordLoginFailure(rateKey);
        // Answer directly: the generic API catch hides error details from
        // unauthenticated callers, but the login feedback must stay visible.
        return json(res, 401, { error: error.message });
      }
      clearLoginFailures(rateKey);
      const token = randomBytes(32).toString("base64url");
      const session = { ...administrator, expiresAt: Date.now() + sessionDurationMs };
      sessions.set(token, session);
      return json(res, 200, { authenticated: true, ...session }, {
        "Set-Cookie": `${sessionCookieName}=${token}; ${sessionCookieAttributes}; Max-Age=${sessionDurationMs / 1000}`,
      });
    }
    if (req.method === "POST" && pathname === "/api/auth/logout") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Abmeldung ist nur von der lokalen Oberfläche erlaubt." });
      const token = cookies(req)[sessionCookieName];
      if (token) sessions.delete(token);
      return json(res, 200, { authenticated: false }, { "Set-Cookie": `${sessionCookieName}=; ${sessionCookieAttributes}; Max-Age=0` });
    }
    if (req.method === "GET" && pathname === "/api/containers") {
      // Admin reads stay uncached; guests get the redacted view from a
      // short-lived shared cache so repeated polls reuse one CLI call.
      const { containers } = currentSession(req) ? await currentState() : await guestContainersCache.read("containers", currentState);
      const selected = currentSession(req) ? await containerAutostart.selected() : null;
      const visible = selected ? containers.map((item) => ({ ...item, startOnBoot: selected.has(item.name) })) : redactContainers(containers);
      return json(res, 200, { containers: visible, refreshedAt: new Date().toISOString() });
    }
    if (req.method === "GET" && pathname === "/api/services/launchd") {
      const services = currentSession(req) ? await listLaunchdServices({ runProcess }) : await guestLaunchdCache.read("launchd", () => listLaunchdServices({ runProcess }));
      return json(res, 200, { services: currentSession(req) ? services : redactLaunchdServices(services), refreshedAt: new Date().toISOString() });
    }
    if (req.method === "POST" && pathname === "/api/services/launchd") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "LaunchD-Dienste dürfen nur von der lokalen Oberfläche erstellt werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const createdService = await createLaunchdService(await readBody(req), runProcess);
      guestLaunchdCache.invalidate("launchd");
      return json(res, 201, { ok: true, ...createdService });
    }
    const launchdEditMatch = pathname.match(/^\/api\/services\/launchd\/([^/]+)$/);
    if (req.method === "PUT" && launchdEditMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "LaunchD-Dienste dürfen nur von der lokalen Oberfläche bearbeitet werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const services = await listLaunchdServices({ runProcess });
      const service = findLaunchdService(services, decodeURIComponent(launchdEditMatch[1]));
      if (!service) return json(res, 404, { error: "LaunchD-Dienst ist nicht mehr vorhanden. Bitte Liste aktualisieren." });
      const updatedService = await updateLaunchdService(service, await readBody(req), runProcess);
      guestLaunchdCache.invalidate("launchd");
      return json(res, 200, { ok: true, ...updatedService });
    }
    const launchdMatch = pathname.match(/^\/api\/services\/launchd\/([^/]+)\/(start|stop|restart|cleanup)$/);
    if (req.method === "POST" && launchdMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "LaunchD-Dienste dürfen nur von der lokalen Oberfläche verwaltet werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const id = decodeURIComponent(launchdMatch[1]);
      const services = await listLaunchdServices({ runProcess });
      const service = findLaunchdService(services, id);
      if (!service) return json(res, 404, { error: "LaunchD-Dienst ist nicht mehr vorhanden. Bitte Liste aktualisieren." });
      if (launchdMatch[2] === "cleanup") {
        const cleaned = await cleanupLaunchdService(service, runProcess);
        guestLaunchdCache.invalidate("launchd");
        return json(res, 200, { ok: true, ...cleaned });
      }
      const message = await executeLaunchdAction(service, launchdMatch[2], runProcess);
      guestLaunchdCache.invalidate("launchd");
      return json(res, 200, { ok: true, message });
    }
    if (pathname === "/api/administration/settings" && ["GET", "POST"].includes(req.method)) {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      if (req.method === "GET") {
        const currentSettings = await readSettings();
        const budget = resolveMemoryBudget({ memoryBudgetMb: currentSettings.memoryBudgetMb, totalBytes: totalmem() });
        return json(res, 200, { ...currentSettings, totalMemoryBytes: totalmem(), automaticBudgetMb: Math.floor(budget.automaticBudgetBytes / 1024 ** 2), ...(await autostartStatus()) });
      }
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Einstellungen dürfen nur von der lokalen Oberfläche geändert werden." });
      const body = await readBody(req);
      let settings = await readSettings();
      if (body.volumeBasePath !== undefined) settings = await setVolumeBasePath(body.volumeBasePath);
      if (body.backupBasePath !== undefined) settings = await setBackupBasePath(body.backupBasePath);
      if (body.memoryBudgetMb !== undefined) {
        const totalMb = Math.floor(totalmem() / 1024 ** 2);
        const memoryBudgetMb = Number(body.memoryBudgetMb);
        if (!Number.isInteger(memoryBudgetMb) || memoryBudgetMb < 0 || memoryBudgetMb > totalMb) return json(res, 400, { error: `Ungültiges Arbeitsspeicher-Budget. Bitte eine ganze Zahl zwischen 0 und ${totalMb} MB angeben; 0 nutzt automatisch 60 % des Arbeitsspeichers.` });
        settings = { ...settings, memoryBudgetMb };
        await saveSettings(settings);
      }
      let changedListenHost = null;
      if (body.listenHost !== undefined) {
        if (!["127.0.0.1", "0.0.0.0"].includes(body.listenHost)) return json(res, 400, { error: "Ungültige Einstellung für den Netzwerkzugriff." });
        changedListenHost = body.listenHost !== settings.listenHost ? body.listenHost : null;
        settings = { ...settings, listenHost: body.listenHost };
        await saveSettings(settings);
      }
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") return json(res, 400, { error: "Ungültige Autostart-Einstellung." });
        const current = await autostartStatus();
        if (current.enabled !== body.enabled || (body.enabled && !current.configuredForCurrentInstallation)) await setAutostart(body.enabled);
      }
      json(res, 200, { ...settings, ...(await autostartStatus()) });
      if (changedListenHost) scheduleListenHost(changedListenHost);
      return;
    }
    if (req.method === "POST" && pathname === "/api/administration/select-volume-path") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Der Ordnerdialog darf nur von der lokalen Oberfläche geöffnet werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      return json(res, 200, await selectVolumeBasePath(body.language));
    }
    if (req.method === "POST" && pathname === "/api/administration/select-backup-path") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Der Ordnerdialog darf nur von der lokalen Oberfläche geöffnet werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      return json(res, 200, await selectBackupBasePath(body.language));
    }
    if (pathname === "/api/administration/certificate" && ["GET", "POST", "DELETE"].includes(req.method)) {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      if (req.method === "GET") return json(res, 200, { certificate: activeTls.status });
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Einstellungen dürfen nur von der lokalen Oberfläche geändert werden." });
      if (req.method === "DELETE") {
        activeTls = await removeCustomCertificate(appPaths.base);
      } else {
        const body = await readBody(req);
        activeTls = await installCustomCertificate(appPaths.base, body.certificate, body.privateKey);
      }
      server.setSecureContext({ cert: activeTls.cert, key: activeTls.key, minVersion: "TLSv1.2" });
      return json(res, 200, { certificate: activeTls.status });
    }
    if (pathname === "/api/administration/autostart" && ["GET", "POST"].includes(req.method)) {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      if (req.method === "GET") return json(res, 200, await autostartStatus());
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Einstellungen dürfen nur von der lokalen Oberfläche geändert werden." });
      const body = await readBody(req);
      if (typeof body.enabled !== "boolean") return json(res, 400, { error: "Ungültige Autostart-Einstellung." });
      return json(res, 200, await setAutostart(body.enabled));
    }
    if (pathname === "/api/app/update-check" && req.method === "GET") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      if (appUpdateCheck && Date.now() - appUpdateCheck.checkedAt < 10 * 60 * 1000) return json(res, 200, appUpdateCheck);
      try {
        appUpdateCheck = { ...(await fetchLatestAppRelease({ currentVersion: appVersion })), checkedAt: Date.now(), error: null };
      } catch (error) {
        return json(res, 200, { currentVersion: appVersion, available: false, checkedAt: Date.now(), error: String(error?.message || error) });
      }
      return json(res, 200, appUpdateCheck);
    }
    if (pathname === "/api/app/update" && req.method === "POST") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Aktualisierungen sind nur von der lokalen Oberfläche erlaubt." });
      const body = await readBody(req);
      if (body.confirm !== true) return json(res, 400, { error: "Bitte die Aktualisierung ausdrücklich bestätigen." });
      if (isDev) return json(res, 409, { error: "Der Entwicklungs-Server aktualisiert sich nicht selbst." });
      if (managedByApp) return json(res, 409, { error: "Im App-Betrieb aktualisiert die native App den Dienst; bitte die Aktualisierung der App nutzen." });
      if (!existsSync(launchAgentPath)) return json(res, 409, { error: "Das Ein-Klick-Update benötigt den installierten Hintergrunddienst." });
      if (appUpdateRunning) return json(res, 409, { error: "Eine Aktualisierung läuft bereits." });
      const check = await fetchLatestAppRelease({ currentVersion: appVersion });
      if (!check.available) return json(res, 409, { error: "Für diese Version ist keine aktuelle Freigabe gefunden." });
      appUpdateRunning = true;
      try {
        const { support } = serviceRuntimePaths();
        const staged = await stageAppUpdate({ version: check.latest, downloadUrl: check.downloadUrl, checksumUrl: check.checksumUrl, supportDir: support, runProcess });
        const swapScript = buildSwapScript({ pid: String(process.pid), label: serviceLabel, root, stagedBundle: staged.stagedBundle, backupRoot: join(dirname(root), `.apfel-hafen-backup-${appVersion}`), version: check.latest, port, supportDir: support });
        const scriptPath = join(support, "app-update", `swap-${check.latest}.command`);
        await writeFile(scriptPath, swapScript, { mode: 0o700 });
        spawn("/bin/zsh", [scriptPath], { detached: true, stdio: "ignore" }).unref();
        json(res, 202, { started: true, version: check.latest, message: `Apfel-Hafen ${check.latest} wird jetzt installiert; die Oberfläche verbindet sich automatisch neu.` });
        setTimeout(() => process.exit(0), 1500);
      } catch (error) {
        appUpdateRunning = false;
        throw error;
      }
    }
    if (req.method === "GET" && pathname === "/api/images") {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, { images: await imageNames() });
    }
    if (req.method === "GET" && pathname === "/api/images/details") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, { images: parseImages(await runContainer(["image", "list", "--format", "json"])) });
    }
    if (req.method === "GET" && pathname === "/api/operations") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, { operations: operationStore.list() });
    }
    if (req.method === "POST" && pathname === "/api/operations") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Operationen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      let args;
      let input = "";
      let label = "";
      let cleanup = async () => {};
      if (["image.pull", "image.push", "image.delete", "image.inspect"].includes(body.kind)) {
        const action = body.kind.split(".")[1];
        args = imageActionArgs(action, body);
        if (action === "delete" && body.confirmation !== body.reference) throw new Error("Image deletion requires the exact reference as confirmation.");
        label = `${action}: ${body.reference}`;
      } else if (body.kind === "image.tag") {
        args = imageActionArgs("tag", body);
        label = `tag: ${body.source} → ${body.target}`;
      } else if (body.kind === "image.build") {
        args = buildImageArgs(body);
        const contextInfo = await stat(args.at(-1));
        if (!contextInfo.isDirectory()) return json(res, 400, { error: "Build-Kontext muss ein Ordner sein." });
        if (body.dockerfileContent !== undefined) {
          if (typeof body.dockerfileContent !== "string" || !body.dockerfileContent.trim() || Buffer.byteLength(body.dockerfileContent) > 200_000) throw new Error("Invalid Dockerfile content.");
          const buildsPath = join(appPaths.base, "builds");
          await mkdir(buildsPath, { recursive: true, mode: 0o700 });
          const jobPath = await mkdtemp(join(buildsPath, "job-"));
          const file = join(jobPath, "Dockerfile");
          cleanup = () => rm(jobPath, { recursive: true, force: true });
          try { await writeFile(file, body.dockerfileContent, { mode: 0o600 }); } catch (error) { await cleanup(); throw error; }
          args.splice(1, 0, "--file", file);
        }
        label = `build: ${body.tag}`;
      } else if (["registry.login", "registry.logout"].includes(body.kind)) {
        const action = body.kind.split(".")[1];
        const command = registryAction(action, body);
        args = command.args;
        input = command.input;
        body.password = "";
        label = `${action}: ${body.host}`;
      } else {
        return json(res, 400, { error: "Unbekannte Operation." });
      }
      try {
        return json(res, 202, { operation: await operationStore.start(body.kind, label, args, { input, cleanup }) });
      } catch (error) { await cleanup(); throw error; }
    }
    if (req.method === "POST" && pathname === "/api/builder/action") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Builder-Aktionen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      const action = String(body.action || "");
      const args = builderActionArgs(action, body);
      builderMemoryCache = { bytes: 0, at: 0 };
      if (action === "start") await assertMemoryBudgetForStart(Number(body.memoryMb) * 1024 ** 2);
      return json(res, 202, { operation: await operationStore.start(`builder.${action}`, `builder: ${action}`, args) });
    }
    const imageInspectMatch = pathname.match(/^\/api\/images\/inspect$/);
    if (req.method === "POST" && imageInspectMatch) {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      const output = await runContainer(imageActionArgs("inspect", body));
      let inspection = output;
      try { inspection = JSON.parse(output); } catch {}
      return json(res, 200, { inspection });
    }
    if (req.method === "GET" && pathname === "/api/images/search") {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const url = new URL(req.url, `https://${req.headers.host || "127.0.0.1"}`);
      const source = url.searchParams.get("source") || "dockerhub";
      if (!new Set(["dockerhub", "opencode"]).has(source)) return json(res, 400, { error: "Unbekannte Image-Quelle." });
      return json(res, 200, { source, results: source === "opencode" ? await searchOpenCodeImages(url.searchParams.get("q")) : await searchImages(url.searchParams.get("q")) });
    }
    if (req.method === "POST" && pathname === "/api/compose/analyze") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Compose-Dateien dürfen nur von der lokalen Oberfläche analysiert werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      return json(res, 200, { analysis: analyzeCompose(body.compose, { envSource: body.env, profiles: Array.isArray(body.profiles) ? body.profiles : [] }) });
    }
    if (req.method === "POST" && pathname === "/api/compose/plan") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Compose-Pläne dürfen nur von der lokalen Oberfläche erstellt werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      return json(res, 200, { plan: createComposePlan(body.compose, { envSource: body.env, profiles: Array.isArray(body.profiles) ? body.profiles : [], stackName: body.stackName }) });
    }
    if (req.method === "POST" && pathname === "/api/compose/preflight") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Compose-Vorabprüfungen dürfen nur von der lokalen Oberfläche ausgeführt werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      const plan = createComposePlan(body.compose, { envSource: body.env, profiles: Array.isArray(body.profiles) ? body.profiles : [], stackName: body.stackName });
      const { containers } = await currentState();
      return json(res, 200, { plan, preflight: preflightComposePlan(plan, containers) });
    }
    if (req.method === "GET" && pathname === "/api/stacks") {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, { stacks: await listStacks() });
    }
    if (req.method === "POST" && pathname === "/api/stacks") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Stacks dürfen nur von der lokalen Oberfläche installiert werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 201, { ok: true, ...(await installStack(await readBody(req))) });
    }
    const stackActionMatch = pathname.match(/^\/api\/stacks\/([^/]+)\/(start|stop)$/);
    if (req.method === "POST" && stackActionMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Stack-Aktionen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 200, { ok: true, ...(await stackAction(decodeURIComponent(stackActionMatch[1]), stackActionMatch[2])) });
    }
    const stackSafetyMatch = pathname.match(/^\/api\/stacks\/([^/]+)\/(diagnose|backup|backups|restore)$/);
    if (stackSafetyMatch && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "POST" && !requireLocalOrigin(req)) return json(res, 403, { error: "Stack-Sicherungen sind nur von der lokalen Oberfläche erlaubt." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(stackSafetyMatch[1]);
      if (stackSafetyMatch[2] === "diagnose" && req.method === "GET") return json(res, 200, { diagnosis: await diagnoseStack(name) });
      if (stackSafetyMatch[2] === "backup" && req.method === "POST") return json(res, 201, { ok: true, ...(await backupStack(name)) });
      if (stackSafetyMatch[2] === "backups" && req.method === "GET") return json(res, 200, { backups: await listStackBackups(name) });
      if (stackSafetyMatch[2] === "restore" && req.method === "POST") return json(res, 200, { ok: true, ...(await restoreLatestStackBackup(name)) });
      return json(res, 405, { error: "Methode nicht erlaubt." });
    }
    if (req.method === "POST" && pathname === "/api/compose/source") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Compose-Projekte dürfen nur von der lokalen Oberfläche geladen werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const body = await readBody(req);
      return json(res, 200, { source: await openCodeComposeSource(body.url) });
    }
    if (req.method === "POST" && pathname === "/api/containers") {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Container dürfen nur von der lokalen Oberfläche erstellt werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      return json(res, 201, { ok: true, ...(await createContainer(await readBody(req))) });
    }
    const consoleMatch = pathname.match(/^\/api\/containers\/([^/]+)\/console$/);
    if (req.method === "POST" && consoleMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Verwaltungsaktionen sind nur von der lokalen Oberfläche erlaubt." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(consoleMatch[1]);
      const body = await readBody(req);
      if (body.name !== name) return json(res, 400, { error: "Containername stimmt nicht überein." });
      return json(res, 200, { ok: true, ...(await openContainerConsole(name)) });
    }
    const logsMatch = pathname.match(/^\/api\/containers\/([^/]+)\/logs$/);
    if (req.method === "POST" && logsMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Verwaltungsaktionen sind nur von der lokalen Oberfläche erlaubt." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(logsMatch[1]);
      const body = await readBody(req);
      if (body.name !== name) return json(res, 400, { error: "Containername stimmt nicht überein." });
      return json(res, 200, { ok: true, ...(await openContainerLogs(name)) });
    }
    const logStreamMatch = pathname.match(/^\/api\/containers\/([^/]+)\/logs\/stream$/);
    if (req.method === "GET" && logStreamMatch) {
      const url = new URL(req.url, `https://${req.headers.host || "127.0.0.1"}`);
      return streamContainerLogs(req, res, decodeURIComponent(logStreamMatch[1]), { tail: url.searchParams.get("tail"), boot: url.searchParams.get("boot") === "1" });
    }
    const inspectMatch = pathname.match(/^\/api\/containers\/([^/]+)\/inspect$/);
    if (req.method === "GET" && inspectMatch) {
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(inspectMatch[1]);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) throw new Error("Invalid container ID.");
      const output = await runContainer(["inspect", name]);
      let inspection = output;
      try { inspection = JSON.parse(output); } catch {}
      return json(res, 200, { inspection });
    }
    const settingsMatch = pathname.match(/^\/api\/containers\/([^/]+)\/settings$/);
    if (settingsMatch && ["GET", "PUT"].includes(req.method)) {
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(settingsMatch[1]);
      if (req.method === "GET") return json(res, 200, { settings: await containerSettings(name) });
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Container-Einstellungen dürfen nur von der lokalen Oberfläche geändert werden." });
      return json(res, 200, { ok: true, ...(await updateContainerSettings(name, await readBody(req))) });
    }
    const autostartMatch = pathname.match(/^\/api\/containers\/([^/]+)\/autostart$/);
    if (req.method === "PUT" && autostartMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Container-Einstellungen dürfen nur von der lokalen Oberfläche geändert werden." });
      if (!currentSession(req)) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(autostartMatch[1]);
      const { enabled } = await readBody(req);
      if (typeof enabled !== "boolean") return json(res, 400, { error: "Ungültige Autostart-Einstellung." });
      if (!(await currentState()).containers.some((item) => item.name === name)) {
        return json(res, 404, { error: "Container ist nicht mehr vorhanden. Bitte Liste aktualisieren." });
      }
      await containerAutostart.set(name, enabled);
      return json(res, 200, { startOnBoot: enabled });
    }
    const deleteMatch = pathname.match(/^\/api\/containers\/([^/]+)$/);
    if (req.method === "DELETE" && deleteMatch) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Container dürfen nur von der lokalen Oberfläche gelöscht werden." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(deleteMatch[1]);
      return json(res, 200, { ok: true, ...(await deleteContainer(name, await readBody(req))) });
    }
    const match = pathname.match(/^\/api\/containers\/([^/]+)\/(start|stop|restart|update-check|replace)$/);
    if (req.method === "POST" && match) {
      if (!requireLocalOrigin(req)) return json(res, 403, { error: "Verwaltungsaktionen sind nur von der lokalen Oberfläche erlaubt." });
      const session = currentSession(req);
      if (!session) return json(res, 401, { error: "Bitte als macOS-Administrator anmelden." });
      const name = decodeURIComponent(match[1]);
      const action = match[2];
      const body = await readBody(req);
      if (body.name !== name) return json(res, 400, { error: "Containername stimmt nicht überein." });
      if (action === "update-check") return json(res, 200, { ok: true, ...(await checkUpdate(name)) });
      if (action === "replace") return json(res, 200, { ok: true, ...(await replaceContainer(name)) });

      const { containers } = await currentState();
      const selected = containers.find((container) => container.name === name);
      if (!selected) return json(res, 404, { error: "Container ist nicht mehr vorhanden. Bitte Liste aktualisieren." });
      const output = await executeLifecycle(action, selected);
      return json(res, 200, { ok: true, message: output || "Aktion wurde ausgeführt." });
    }
    return json(res, 404, { error: "Nicht gefunden." });
  } catch (error) {
    const serviceHint = /connection|connect|not running|operation not permitted/i.test(error.message)
      ? " Prüfe mit „container system status“, ob der Apple-Containerdienst für diesen Benutzer läuft."
      : "";
    // Raw error text can contain paths or CLI internals — it is for admins only.
    if (!currentSession(req)) {
      console.error(`[api] ${pathname}: ${error.message}`);
      return json(res, 500, { error: "Interner Fehler. Bitte erneut versuchen oder im Protokoll nachsehen." });
    }
    return json(res, 500, { error: `${error.message}${serviceHint}` });
  }
}

async function handleMcp(req, res) {
  if (req.method !== "POST") {
    res.writeHead(405, { "Allow": "POST", "Cache-Control": "no-store" });
    return res.end();
  }
  if (!validMcpToken(mcpToken)) {
    return json(res, 503, { error: "Remote MCP is disabled. Configure APFEL_HAFEN_MCP_TOKEN with a token of at least 32 non-whitespace characters." });
  }
  if (!mcpBearerAuthorized(req.headers.authorization, mcpToken)) {
    return json(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="apfel-hafen-mcp"' });
  }
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
    return json(res, 415, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Content-Type must be application/json." } });
  }

  let payload;
  try {
    payload = await readBody(req);
  } catch {
    return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }

  if (!Array.isArray(payload)) {
    const headerError = validateModernMcpHeaders(req.headers, payload);
    if (headerError) return json(res, 400, { jsonrpc: "2.0", id: payload?.id ?? null, error: { code: -32020, message: "HeaderMismatch", data: headerError } });
  }
  const protocolVersion = String(req.headers["mcp-protocol-version"] || "");
  const reply = await dispatchMcpPayload(payload, invokeMcpTool, { protocolVersion });
  if (!reply) {
    res.writeHead(202, { "Cache-Control": "no-store" });
    return res.end();
  }
  return json(res, 200, reply, { "MCP-Protocol-Version": protocolVersion === currentMcpProtocolVersion ? currentMcpProtocolVersion : "2025-11-25" });
}

function serveStatic(req, res, pathname) {
  const dist = join(root, "dist");
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  let file = normalize(join(dist, relative));
  let stat;
  try { stat = statSync(file); } catch { stat = null; }
  // Only stream regular files inside dist. The prefix check must include the
  // separator — "/dist" alone would also match a sibling directory "/district" —
  // and a directory (e.g. "/assets/") would otherwise raise EISDIR on the stream.
  if ((file !== dist && !file.startsWith(dist + "/")) || !stat?.isFile()) file = join(dist, "index.html");
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
  res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
  const stream = createReadStream(file);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end();
  });
  stream.pipe(res);
}

let activeTls = await loadTlsCertificate(appPaths.base);
const server = createServer(activeTls, async (req, res) => {
  res.czLanguage = requestLanguage(req);
  applySecurityHeaders(res);
  if (activeTls.status.source === "custom") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  const url = new URL(req.url, `https://${req.headers.host || "127.0.0.1"}`);
  if (url.pathname === "/mcp") return handleMcp(req, res);
  if (url.pathname.startsWith("/api/")) return handleApi(req, res, url.pathname);
  if (isDev) return json(res, 404, { error: "Frontend läuft im Entwicklungsmodus auf Port 5173." });
  return serveStatic(req, res, url.pathname);
});

let activeListenHost = localListenHost;
let rebindTimer;

function listen(host) {
  activeListenHost = normalizeListenHost(host);
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error) => rejectListen(error);
    server.once("error", onError);
    server.listen(port, activeListenHost, () => {
      server.off("error", onError);
      console.log(`Apfel-Hafen: https://${activeListenHost}:${port}`);
      resolveListen();
    });
  });
}

function reportListenError(error) {
  if (error?.code === "EADDRINUSE") {
    console.error(`Apfel-Hafen kann nicht starten: Port ${port} auf ${activeListenHost} ist bereits belegt. Prüfe, ob Apfel-Hafen bereits läuft, oder beende den Prozess, der diesen Port verwendet.`);
    return;
  }
  console.error(`Apfel-Hafen kann nicht starten: ${error?.message || error}`);
}

function scheduleListenHost(host) {
  const nextHost = normalizeListenHost(host);
  if (nextHost === activeListenHost) return;
  clearTimeout(rebindTimer);
  rebindTimer = setTimeout(() => {
    server.close(() => listen(nextHost).catch(reportListenError));
    server.closeIdleConnections?.();
  }, 300);
}

try {
  await listen((await readSettings()).listenHost);
  setTimeout(async () => {
    await recoverManagedStacks().catch((error) => console.error(`Apfel-Hafen: Stack-Wiederanlauf: ${error.message}`));
    await recoverContainersAfterComputerRestart().catch((error) => console.error(`Apfel-Hafen: Container-Autostart: ${error.message}`));
  }, 1500);
} catch (error) {
  reportListenError(error);
  releaseInstanceLock();
  process.exitCode = 1;
}

if (!validMcpToken(mcpToken)) console.log(`Apfel-Hafen: Remote MCP is disabled; set APFEL_HAFEN_MCP_TOKEN or create ${mcpTokenPath}.`);
