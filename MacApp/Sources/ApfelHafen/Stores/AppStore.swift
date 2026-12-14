import AppKit
import Foundation
import Observation

@MainActor
@Observable
final class AppStore {
  private let service = ServiceManager()
  private let fileManager = FileManager.default

  var serviceState: ServiceState = .notInstalled
  var containerCLIAvailable = false
  var containerServiceRunning = false
  var serverReachable = false
  var serviceUpdateRequired = false
  var appVersion = ""
  var appUpdateAvailable = false
  var appUpdateVersion = ""
  var appUpdateUrl = ""
  var volumeBasePath = ""
  var backupBasePath = ""
  var networkAccess = false
  var isWorking = false
  var message = ""
  var errorMessage = ""
  private var appReleaseCheckedAt = Date.distantPast
  private var appReleaseCheckRunning = false

  var dataDirectory: URL {
    fileManager.homeDirectoryForCurrentUser
      .appending(path: "Library/Application Support/Apfel-Hafen", directoryHint: .isDirectory)
  }

  var defaultBackupDirectory: URL {
    dataDirectory.appending(path: "backups", directoryHint: .isDirectory)
  }

  var isConfigured: Bool { serviceState != .notInstalled && !volumeBasePath.isEmpty }

  init() {
    refresh()
  }

  func refresh() {
    serviceState = service.state
    containerCLIAvailable = fileManager.isExecutableFile(atPath: "/usr/local/bin/container")
    containerServiceRunning = (try? ProcessRunner.run("/usr/local/bin/container", ["system", "status"], timeout: 5))?.contains("running") == true
    let statusOutput = try? ProcessRunner.run("/usr/bin/curl", ["--insecure", "--silent", "--fail", "--max-time", "2", "https://127.0.0.1:4173/api/status"], timeout: 4)
    serverReachable = statusOutput != nil
    let serverStatus = statusOutput
      .flatMap { $0.data(using: .utf8) }
      .flatMap { try? JSONDecoder().decode(ServerStatus.self, from: $0) }
    let bundleVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    appVersion = bundleVersion ?? ""
    let bundledBuild = Bundle.main.resourceURL
      .map { $0.appending(path: "Server/BUILD-ID.txt") }
      .flatMap { try? String(contentsOf: $0, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines) }
    serviceUpdateRequired = serverReachable && (serverStatus?.version != bundleVersion || serverStatus?.build != bundledBuild)
    loadSettings()
    checkAppRelease()
  }

  // Best effort: the app cannot update itself (signed apps), so it only checks
  // the published GitHub releases and guides the manual DMG download. The check
  // runs asynchronously so it never blocks the main thread (a synchronous
  // network call here kept the window from appearing at launch). It runs at
  // most once every 10 minutes, also after a failure, and a failed check stays
  // quiet.
  private func checkAppRelease() {
    guard !appVersion.isEmpty, !appReleaseCheckRunning, Date().timeIntervalSince(appReleaseCheckedAt) > 10 * 60 else { return }
    appReleaseCheckRunning = true
    appReleaseCheckedAt = Date()
    let currentVersion = appVersion
    Task { [weak self] in
      let latest = await Self.fetchLatestRelease()
      guard let self else { return }
      self.appReleaseCheckRunning = false
      guard let latest else { return }
      if VersionComparison.isStrictlyNewer(latest.version, than: currentVersion) {
        self.appUpdateAvailable = true
        self.appUpdateVersion = latest.version
        self.appUpdateUrl = latest.url
      } else {
        self.appUpdateAvailable = false
        self.appUpdateVersion = ""
        self.appUpdateUrl = ""
      }
    }
  }

  private nonisolated static func fetchLatestRelease() async -> (version: String, url: String)? {
    guard let url = URL(string: "https://api.github.com/repos/silberkugel/Apfel-Hafen/releases/latest") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 5)
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    guard
      let (data, response) = try? await URLSession.shared.data(for: request),
      (response as? HTTPURLResponse)?.statusCode == 200
    else { return nil }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    guard let release = try? decoder.decode(LatestRelease.self, from: data), let tagName = release.tagName else { return nil }
    var latest = tagName.trimmingCharacters(in: .whitespacesAndNewlines)
    if latest.hasPrefix("v") { latest.removeFirst() }
    return (latest, release.htmlUrl ?? "https://github.com/silberkugel/Apfel-Hafen/releases")
  }

  func openAppDownload() {
    guard let url = URL(string: appUpdateUrl) else { return }
    NSWorkspace.shared.open(url)
  }

  // After an update macOS can keep the launch constraint of the previous
  // binary, above all when the signature changed (ad-hoc to Developer ID).
  // launchd then refuses to start the service (EX_CONFIG) although
  // SMAppService reports it as enabled. Registering again right away keeps the
  // stale constraint, so the result is verified and the service is registered
  // anew after a pause.
  func activateBundledServiceIfNeeded() async {
    guard !isWorking else { return }
    refresh()
    guard serviceState == .running, serviceUpdateRequired || !serverReachable else { return }
    isWorking = true
    defer { isWorking = false }
    message = "Der Hintergrunddienst wird auf die aktuelle App-Version gebracht …"
    errorMessage = ""
    do {
      try service.register()
      if await waitForBundledService() { return reportServiceActivated() }
      for _ in 0..<2 {
        try service.unregister()
        try await Task.sleep(for: .seconds(6))
        try service.register()
        if await waitForBundledService() { return reportServiceActivated() }
        // Waiting for the user's approval is not a failed start.
        if serviceState == .approvalRequired { break }
      }
      message = ""
      errorMessage = serviceState == .approvalRequired
        ? "Bitte den Hintergrunddienst in den Systemeinstellungen unter Anmeldeobjekte freigeben."
        : "Der Hintergrunddienst startet nicht. Bitte „Dienst deaktivieren“ wählen, die App beenden, neu öffnen und den Dienst wieder einrichten. Einzelheiten stehen in den Protokollen."
    } catch {
      // Never leave the service unregistered because an attempt was interrupted.
      if service.state == .notInstalled { try? service.register() }
      refresh()
      message = ""
      errorMessage = "Der Hintergrunddienst konnte nicht aktualisiert werden: \(error.localizedDescription)"
    }
  }

  private func reportServiceActivated() {
    message = "Der aktuelle Hintergrunddienst wurde aktiviert."
    errorMessage = ""
  }

  // True once the server answers with exactly the bundled version and build.
  private func waitForBundledService(seconds: Int = 12) async -> Bool {
    for _ in 0..<seconds {
      try? await Task.sleep(for: .seconds(1))
      refresh()
      if serverReachable && !serviceUpdateRequired { return true }
      if serviceState == .approvalRequired { return false }
    }
    return false
  }

  func chooseVolumePath() {
    let panel = NSOpenPanel()
    panel.title = "Globalen Ordner für Container-Volumes auswählen"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = false
    if panel.runModal() == .OK, let url = panel.url {
      volumeBasePath = url.path
    }
  }

  func chooseBackupPath() {
    let panel = NSOpenPanel()
    panel.title = "Globalen Ordner für Apfel-Hafen-Sicherungen auswählen"
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = false
    if panel.runModal() == .OK, let url = panel.url {
      backupBasePath = url.path
    }
  }

  func configure() {
    isWorking = true
    errorMessage = ""
    message = ""
    defer { isWorking = false; refresh() }
    do {
      guard containerCLIAvailable else { throw NSError(domain: "ApfelHafen", code: 1, userInfo: [NSLocalizedDescriptionKey: "Apples container-CLI wurde nicht gefunden."]) }
      guard !volumeBasePath.isEmpty else { throw NSError(domain: "ApfelHafen", code: 2, userInfo: [NSLocalizedDescriptionKey: "Bitte zuerst einen globalen Volume-Pfad auswählen."]) }
      guard !backupBasePath.isEmpty else { throw NSError(domain: "ApfelHafen", code: 3, userInfo: [NSLocalizedDescriptionKey: "Bitte zuerst einen globalen Sicherungspfad auswählen."]) }
      try fileManager.createDirectory(atPath: volumeBasePath, withIntermediateDirectories: true)
      if backupBasePath == defaultBackupDirectory.path {
        try fileManager.createDirectory(atPath: backupBasePath, withIntermediateDirectories: true)
      } else if !fileManager.fileExists(atPath: backupBasePath) {
        throw NSError(domain: "ApfelHafen", code: 4, userInfo: [NSLocalizedDescriptionKey: "Das Sicherungsziel ist nicht verfügbar. Bitte das externe Laufwerk verbinden oder einen anderen Sicherungspfad wählen."])
      }
      let marker = URL(filePath: backupBasePath, directoryHint: .isDirectory).appending(path: ".apfel-hafen-backup-location")
      try Data("Apfel-Hafen backup destination\n".utf8).write(to: marker, options: .atomic)
      try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: marker.path)
      try saveSettings()
      if !containerServiceRunning {
        _ = try ProcessRunner.run("/usr/local/bin/container", ["system", "start"], timeout: 30)
      }
      try service.register()
      message = "Apfel-Hafen wurde eingerichtet. Der Hintergrunddienst startet automatisch."
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func stopService() {
    do {
      try service.unregister()
      message = "Der Hintergrunddienst wurde deaktiviert."
      errorMessage = ""
    } catch { errorMessage = error.localizedDescription }
    refresh()
  }

  func openApprovalSettings() { service.openApprovalSettings() }

  func openWebInterface() {
    NSWorkspace.shared.open(URL(string: "https://127.0.0.1:4173")!)
  }

  func openLogs() {
    let logs = fileManager.homeDirectoryForCurrentUser.appending(path: "Library/Logs/Apfel-Hafen", directoryHint: .isDirectory)
    try? fileManager.createDirectory(at: logs, withIntermediateDirectories: true)
    NSWorkspace.shared.open(logs)
  }

  private func loadSettings() {
    let settingsURL = dataDirectory.appending(path: "settings.json")
    guard let data = try? Data(contentsOf: settingsURL), let settings = try? JSONDecoder().decode(RuntimeSettings.self, from: data) else {
      if volumeBasePath.isEmpty {
        volumeBasePath = fileManager.homeDirectoryForCurrentUser.appending(path: "ContainerVolumes", directoryHint: .isDirectory).path
      }
      if backupBasePath.isEmpty { backupBasePath = defaultBackupDirectory.path }
      return
    }
    volumeBasePath = settings.volumeBasePath
    backupBasePath = settings.backupBasePath ?? defaultBackupDirectory.path
    networkAccess = settings.listenHost == "0.0.0.0"
  }

  private func saveSettings() throws {
    try fileManager.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
    let settingsURL = dataDirectory.appending(path: "settings.json")
    let settings = RuntimeSettings(volumeBasePath: volumeBasePath, backupBasePath: backupBasePath, listenHost: networkAccess ? "0.0.0.0" : "127.0.0.1")
    let data = try JSONEncoder().encode(settings)
    try data.write(to: settingsURL, options: .atomic)
    try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: settingsURL.path)
  }
}
