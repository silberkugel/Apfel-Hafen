import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Finder commands control the LaunchAgent instead of a foreground server", async () => {
  const start = await readFile(new URL("../Start-Apfel-Hafen.command", import.meta.url), "utf8");
  const stop = await readFile(new URL("../Stop-Apfel-Hafen.command", import.meta.url), "utf8");

  assert.match(start, /service-control\.mjs" start/);
  assert.doesNotMatch(start, /server\.mjs" &/);
  assert.match(stop, /service-control\.mjs" stop/);
  assert.doesNotMatch(stop, /lsof .*4173/);
});

test("service startup is single-instance, rotates logs and reports occupied ports", async () => {
  const [controller, server, nativeService] = await Promise.all([
    readFile(new URL("../service-control.mjs", import.meta.url), "utf8"),
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../MacApp/Sources/ApfelHafenService/main.swift", import.meta.url), "utf8"),
  ]);
  assert.match(controller, /läuft bereits als Hintergrunddienst/);
  assert.match(controller, /rotateServiceLogs/);
  assert.match(server, /acquireServiceLock/);
  assert.match(server, /EADDRINUSE/);
  assert.match(server, /Port \$\{port\}.*bereits belegt/);
  assert.match(nativeService, /rotateLog\(logDirectory\.appending/);
});

test("release archive contains the service controller", async () => {
  const release = await readFile(new URL("../scripts/build-release.sh", import.meta.url), "utf8");
  assert.match(release, /ditto service-control\.mjs/);
  assert.match(release, /ditto package\.json/);
  assert.match(release, /server-dist\/compose-analysis\.mjs/);
});

test("administration save shows temporary button and toast feedback", async () => {
  const source = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");
  assert.match(source, /setTimeout\(\(\) => \{[\s\S]*?\}, 3000\)/);
  assert.match(source, /className="settings-toast"/);
  assert.match(source, /administrationSaved \? `✓ \$\{t\("savedShort"\)\}`/);
});

test("tools navigation is presented as the workshop", async () => {
  const source = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");
  assert.match(source, /tools: "Werkstatt"/);
  assert.match(source, /tools: "Workshop"/);
  assert.doesNotMatch(source, /tools: "Werkzeuge"|tools: "Tools"/);
});

test("global help opens the harbor master getting-started guide", async () => {
  const source = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");
  assert.match(source, /className="help-button"/);
  assert.match(source, /function GettingStarted/);
  assert.match(source, /Logbuch des Hafenmeisters/);
  assert.match(source, /globalen Volume-Pfad/);
  assert.match(source, /Container erstellen/);
});

test("administrator can open a container console and inspect startup logs", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const client = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");

  assert.match(server, /consoleMatch = pathname\.match/);
  assert.match(server, /consoleCommands = \["sh", "bash", "ash", "python3", "python"\]/);
  assert.match(server, /exec --interactive --tty/);
  assert.match(server, /tell application "Terminal" to do script/);
  assert.match(client, /openContainerConsole/);
  assert.match(client, /t\("console"\)/);
  assert.match(server, /logsMatch = pathname\.match/);
  assert.match(server, /\["logs", "--boot", name\]/);
  assert.match(server, /\["logs", "-n", "200", name\]/);
  assert.match(client, /openContainerLogs/);
  assert.match(client, /t\("containerLogsLabel"\)/);
  assert.match(client, /className="log-sections"/);
  assert.match(client, /containerLogs\.bootLog/);
  assert.match(client, /containerLogs\.outputLog/);
});

test("failed first starts remain inspectable and MQTT gets useful defaults", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const client = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");

  assert.match(server, /Er bleibt für die Fehlersuche erhalten/);
  assert.doesNotMatch(server, /catch \(error\) \{\s*await runContainer\(\["delete", "--force", draft\.name\]/);
  assert.match(client, /mosquitto\|mqtt/);
  assert.match(client, /containerPort = 1883/);
  assert.match(client, /destination = "\/mosquitto\/data"/);
});

test("successful container replacement clears the checked update state", async () => {
  const client = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");

  assert.match(client, /if \(action === "replace"\) \{\s*setUpdates/);
  assert.match(client, /delete next\[container\.name\]/);
});

test("Hermes images receive safe gateway defaults", async () => {
  const source = await readFile(new URL("../src/main.jsx", import.meta.url), "utf8");
  assert.match(source, /nousresearch\\\/hermes-agent/);
  assert.match(source, /containerPort = 8642/);
  assert.match(source, /destination = "\/opt\/data"/);
  assert.match(source, /\["gateway", "run"\]/);
});

test("native app bundle uses SMAppService without an embedded browser", async () => {
  const service = await readFile(new URL("../MacApp/Sources/ApfelHafen/Services/ServiceManager.swift", import.meta.url), "utf8");
  const app = await readFile(new URL("../MacApp/Sources/ApfelHafen/App/ApfelHafenApp.swift", import.meta.url), "utf8");
  const plist = await readFile(new URL("../MacApp/Resources/de.apfel-hafen.service.plist", import.meta.url), "utf8");
  assert.match(service, /SMAppService\.agent/);
  assert.match(plist, /<key>BundleProgram<\/key>/);
  assert.doesNotMatch(app, /WKWebView|WebKit/);
});

test("native app refreshes an outdated bundled background service", async () => {
  const [store, server, runScript] = await Promise.all([
    readFile(new URL("../MacApp/Sources/ApfelHafen/Stores/AppStore.swift", import.meta.url), "utf8"),
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../script/build_and_run.sh", import.meta.url), "utf8"),
  ]);
  assert.match(server, /version: appVersion, build: appBuild/);
  assert.match(store, /serverStatus\?\.version != bundleVersion \|\| serverStatus\?\.build != bundledBuild/);
  assert.match(store, /activateBundledServiceIfNeeded/);
  assert.match(store, /serviceUpdateRequired \|\| !serverReachable/);
  assert.match(store, /try service\.register\(\)/);
  assert.match(store, /try service\.unregister\(\)\s+try await Task\.sleep\(for: \.seconds\(6\)\)\s+try service\.register\(\)/, "Neuanmeldung mit Pause, falls macOS die alte Signaturbindung behält");
  assert.match(store, /if await waitForBundledService\(\) \{ return reportServiceActivated\(\) \}/, "Erfolg erst melden, wenn der Dienst antwortet");
  assert.match(runScript, /--unregister-service/);
  assert.match(runScript, /--register-service/);
  assert.match(runScript, /api\/status/);
  assert.match(runScript, /EXPECTED_VERSION/);
  assert.match(runScript, /EXPECTED_BUILD/);
  assert.match(runScript, /BUILD-ID\.txt/);
});

test("native app checks for a new release and guides the manual DMG download", async () => {
  const [store, view] = await Promise.all([
    readFile(new URL("../MacApp/Sources/ApfelHafen/Stores/AppStore.swift", import.meta.url), "utf8"),
    readFile(new URL("../MacApp/Sources/ApfelHafen/Views/ContentView.swift", import.meta.url), "utf8"),
  ]);
  assert.match(store, /api\.github\.com\/repos\/silberkugel\/Apfel-Hafen\/releases\/latest/);
  assert.match(store, /appReleaseCheckedAt/);
  assert.match(store, /openAppDownload/);
  assert.match(view, /store\.appUpdateAvailable/);
  assert.match(view, /Download öffnen/);
});

test("LaunchAgent creation exposes all four launchd start options", async () => {
  const client = await readFile(new URL("../src/LaunchdScheduleOptions.jsx", import.meta.url), "utf8");

  assert.match(client, /runAtLoad/);
  assert.match(client, /keepAlive/);
  assert.match(client, /startInterval/);
  assert.match(client, /calendarIntervals/);
  assert.match(client, /function LaunchdScheduleOptions/);
});

test("existing user LaunchAgents can be edited through the protected API", async () => {
  const [server, client] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
  ]);
  assert.match(server, /req\.method === "PUT" && launchdEditMatch/);
  assert.match(server, /updateLaunchdService/);
  assert.match(client, /method: serviceEditing \? "PUT" : "POST"/);
  assert.match(client, /launchdDraftFromService/);
});

test("0.3.12 release metadata aligns the download names", async () => {
  const [packageSource, readmeDe, readmeEn, publishedNotes, releaseNotes] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../README-DE.md", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
    readFile(new URL("../RELEASE-NOTES-0.3.10.md", import.meta.url), "utf8"),
    readFile(new URL("../RELEASE-NOTES-0.3.11.md", import.meta.url), "utf8"),
  ]);

  assert.equal(JSON.parse(packageSource).version, "0.3.12");
  assert.match(readmeDe, /Apfel-Hafen-0\.3\.12-macos-arm64\.zip/);
  assert.match(readmeEn, /Apfel-Hafen-0\.3\.12-macos-arm64\.dmg/);
  const nextNotes = await readFile(new URL("../RELEASE-NOTES-0.3.12.md", import.meta.url), "utf8");
  assert.match(nextNotes, /^# Apfel-Hafen 0\.3\.12$/m);
  assert.match(publishedNotes, /^# Apfel-Hafen 0\.3\.10$/m);
  assert.match(publishedNotes, /Veröffentlicht am 4\. Dezember 2026\./);
  assert.match(releaseNotes, /^# Apfel-Hafen 0\.3\.11$/m);
  assert.match(releaseNotes, /Veröffentlicht am 14\. Dezember 2026\./);
  assert.doesNotMatch(releaseNotes, /\(in Entwicklung\)/);
});

test("container autostart requires a local admin and uses the existing budget-checked lifecycle", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /req\.method === "PUT" && autostartMatch[\s\S]*?requireLocalOrigin\(req\)[\s\S]*?currentSession\(req\)[\s\S]*?await containerAutostart\.set\(name, enabled\)/);
  assert.match(server, /async function recoverContainersAfterComputerRestart\(\)[\s\S]*?await executeLifecycle\("start", current\)/);
  assert.match(server, /async function executeLifecycle\(action, selected\)[\s\S]*?assertMemoryBudgetForStart\(containerMemoryBytes\(selected\), \[selected\.name\]\)/);
});

test("0.3.6 supports protected external backup destinations", async () => {
  const [server, client, store, settingsModel] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
    readFile(new URL("../MacApp/Sources/ApfelHafen/Stores/AppStore.swift", import.meta.url), "utf8"),
    readFile(new URL("../MacApp/Sources/ApfelHafen/Models/AppStatus.swift", import.meta.url), "utf8"),
  ]);
  assert.match(server, /backupBasePath: appPaths\.backups/);
  assert.match(server, /\.apfel-hafen-backup-location/);
  assert.match(server, /requireBackupBasePath/);
  assert.match(server, /select-backup-path/);
  assert.match(client, /backupBasePath/);
  assert.match(client, /selectBackupPath/);
  assert.match(store, /chooseBackupPath/);
  assert.match(store, /Das Sicherungsziel ist nicht verfügbar/);
  assert.match(settingsModel, /var backupBasePath: String\?/);
});

test("container creation offers OpenCode images with version and release date", async () => {
  const [server, client] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
  ]);
  assert.match(server, /source === "opencode" \? await searchOpenCodeImages/);
  assert.match(server, /registry\/repositories/);
  assert.match(client, /imageSource === "opencode"/);
  assert.match(client, /formatReleaseDate\(result\.releasedAt, language\)/);
  assert.match(client, /t\("version"\)/);
  assert.match(client, /t\("released"\)/);
});

test("0.3.3 adds a read-only Compose analysis to the application", async () => {
  const [server, client, composeCenter] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
    readFile(new URL("../src/ComposeCenter.jsx", import.meta.url), "utf8"),
  ]);
  assert.match(server, /pathname === "\/api\/compose\/analyze"/);
  assert.match(server, /pathname === "\/api\/compose\/plan"/);
  assert.match(server, /pathname === "\/api\/compose\/preflight"/);
  assert.match(server, /pathname === "\/api\/compose\/source"/);
  assert.match(server, /openCodeComposeSource/);
  assert.match(server, /"env\.sample"/);
  assert.match(server, /analyzeCompose/);
  assert.match(server, /createComposePlan/);
  assert.match(server, /preflightComposePlan/);
  assert.match(client, /setSection\("compose"\)/);
  assert.match(client, /<ComposeCenter/);
  assert.match(composeCenter, /READ ONLY/);
  assert.match(composeCenter, /\/api\/compose\/plan/);
  assert.doesNotMatch(composeCenter, /\/api\/containers/);
});

test("container settings mask secrets and keep untouched secret values", async () => {
  const [server, client] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
  ]);
  assert.match(server, /mergeSecretVariables\(settings\.variables, record\.configuration\?\.initProcess\?\.environment\)/, "leere Secret-Felder werden aus der Sicherung rekonstruiert");
  assert.match(server, /buildCreateArgs\(record, image, null, \{ \.\.\.settings, variables: mergedVariables \}\)/, "Ersetzen nutzt die zusammengeführten Variablen");
  assert.match(client, /type=\{v\.secret \? "password" : "text"\}[\s\S]*secretKept/, "Secret-Werte im Bearbeiten-Dialog sind maskiert");
});

test("login keeps two throttle gates and guest reads keep rate limit plus cache invalidation", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");

  // Per-user failure bucket AND a coarse per-address attempt gate, so varying
  // usernames cannot spawn pam-auth subprocesses without bound.
  assert.match(server, /if \(!loginAttemptAllowed\(rateKey\) \|\| !loginAddressAllowed\(address\)\)/);
  assert.match(server, /recordLoginAttempt\(address\);/);
  assert.match(server, /url === "\/api\/auth\/login"\s*\?\s*16_384/);
  // Guest reads: 429 with Retry-After, and mutations invalidate the guest cache.
  assert.match(server, /429, \{ error: "Zu viele Anfragen\. Bitte kurz warten\." \}, \{ "Retry-After": "60" \}/);
  assert.match(server, /function invalidateTechnologySnapshot\(\)[\s\S]*?guestContainersCache\.invalidate\("containers"\);/);
  assert.match(server, /guestLaunchdCache\.invalidate\("launchd"\);/);
});
