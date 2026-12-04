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
  // the published GitHub releases and guides the manual DMG download. A failed
  // check stays quiet and is retried on the next refresh.
  private func checkAppRelease() {
    appUpdateAvailable = false
    appUpdateVersion = ""
    appUpdateUrl = ""
    guard !appVersion.isEmpty, Date().timeIntervalSince(appReleaseCheckedAt) > 10 * 60 else { return }
    let output = try? ProcessRunner.run(
      "/usr/bin/curl",
      ["--silent", "--fail", "--max-time", "5", "https://api.github.com/repos/silberkugel/Apfel-Hafen/releases/latest"],
      timeout: 8
    )
    guard let output, let data = output.data(using: .utf8) else { return }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    guard let release = try? decoder.decode(LatestRelease.self, from: data), let tagName = release.tagName else { return }
    appReleaseCheckedAt = Date()
    var latest = tagName.trimmingCharacters(in: .whitespacesAndNewlines)
    if latest.hasPrefix("v") { latest.removeFirst() }
    guard VersionComparison.isStrictlyNewer(latest, than: appVersion) else { return }
    appUpdateAvailable = true
    appUpdateVersion = latest
    appUpdateUrl = release.htmlUrl ?? "https://github.com/silberkugel/Apfel-Hafen/releases"
  }

  func openAppDownload() {
    guard let url = URL(string: appUpdateUrl) else { return }
    NSWorkspace.shared.open(url)
  }

  func activateBundledServiceIfNeeded() {
    refresh()
    guard serviceState == .running, serviceUpdateRequired || !serverReachable else { return }
    isWorking = true
    defer { isWorking = false; refresh() }
    do {
      try service.register()
      message = "Der aktuelle Hintergrunddienst wurde aktiviert."
      errorMessage = ""
    } catch {
      errorMessage = "Der Hintergrunddienst konnte nicht aktualisiert werden: \(error.localizedDescription)"
    }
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
