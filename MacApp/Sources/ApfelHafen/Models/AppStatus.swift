import Foundation

enum ServiceState: Equatable {
  case notInstalled
  case running
  case approvalRequired
  case unavailable

  var title: String {
    switch self {
    case .notInstalled: "Nicht eingerichtet"
    case .running: "Hintergrunddienst aktiviert"
    case .approvalRequired: "Freigabe erforderlich"
    case .unavailable: "Dienst nicht verfügbar"
    }
  }
}

struct RuntimeSettings: Codable {
  var volumeBasePath: String
  var backupBasePath: String?
  var listenHost: String
}

struct ServerStatus: Decodable {
  var version: String?
  var build: String?
}

struct LatestRelease: Decodable {
  var tagName: String?
  var htmlUrl: String?
}

enum VersionComparison {
  static func components(_ raw: String) -> [Int] {
    raw.split(separator: ".").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
  }

  static func isStrictlyNewer(_ candidate: String, than current: String) -> Bool {
    let left = components(candidate)
    let right = components(current)
    guard !left.isEmpty, !right.isEmpty else { return false }
    for index in 0..<max(left.count, right.count) {
      let a = index < left.count ? left[index] : 0
      let b = index < right.count ? right[index] : 0
      if a != b { return a > b }
    }
    return false
  }
}
