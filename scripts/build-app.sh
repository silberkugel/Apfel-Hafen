#!/bin/zsh

set -euo pipefail

PROJECT_DIR="${0:A:h:h}"
cd "$PROJECT_DIR"

VERSION="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
BUILD_NUMBER="$(git rev-list --count HEAD 2>/dev/null || print 1)"
RELEASE_STAGE="$PROJECT_DIR/out/Apfel-Hafen-$VERSION-macos-arm64"
APP_OUT="$PROJECT_DIR/app-out"
APP="$APP_OUT/Apfel-Hafen.app"
CONTENTS="$APP/Contents"
MACOS="$CONTENTS/MacOS"
RESOURCES="$CONTENTS/Resources"
SERVER="$RESOURCES/Server"
AGENTS="$CONTENTS/Library/LaunchAgents"
MODULE_CACHE="$PROJECT_DIR/.build/ModuleCache"
SIGNING_IDENTITY="${APFEL_HAFEN_SIGNING_IDENTITY:--}"
NODE_ENTITLEMENTS="$PROJECT_DIR/MacApp/Resources/node.entitlements"
if [[ "$SIGNING_IDENTITY" == "-" ]]; then
  print -u2 -- "Warnung: Ad-hoc-Signierung — Artefakt ist nicht für Verteilung über Gatekeeper qualifiziert."
  print -u2 -- "Für verteilbare Releases APFEL_HAFEN_SIGNING_IDENTITY auf eine Developer-ID setzen und notarisieren."
else
  # Früh abbrechen, statt nach dem ganzen Build an codesign zu scheitern.
  zsh scripts/check-signing.sh --identity-only
fi

print -- "Baue Webserver und selbständige Laufzeit …"
zsh scripts/build-release.sh

print -- "Baue native SwiftUI-App …"
env SWIFTPM_MODULECACHE_OVERRIDE="$MODULE_CACHE" CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" swift build
BIN_DIR="$(env SWIFTPM_MODULECACHE_OVERRIDE="$MODULE_CACHE" CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" swift build --show-bin-path)"

rm -rf "$APP"
mkdir -p "$MACOS" "$RESOURCES" "$AGENTS"
ditto "$RELEASE_STAGE" "$SERVER"
ditto "$BIN_DIR/ApfelHafen" "$MACOS/ApfelHafen"
ditto "$BIN_DIR/ApfelHafenService" "$MACOS/ApfelHafenService"
ditto MacApp/Resources/Info.plist "$CONTENTS/Info.plist"
ditto MacApp/Resources/ApfelHafen.icns "$RESOURCES/ApfelHafen.icns"
ditto MacApp/Resources/de.apfel-hafen.service.plist "$AGENTS/de.apfel-hafen.service.plist"
/usr/bin/sed -i '' -e "s/__VERSION__/$VERSION/g" -e "s/__BUILD__/$BUILD_NUMBER/g" "$CONTENTS/Info.plist"

chmod 755 "$MACOS/ApfelHafen" "$MACOS/ApfelHafenService" "$SERVER/runtime/node" "$SERVER/auth/pam-auth"
/usr/bin/plutil -lint "$CONTENTS/Info.plist" "$AGENTS/de.apfel-hafen.service.plist"

if [[ "$SIGNING_IDENTITY" == "-" ]]; then
  print -- "Signiere lokalen Entwicklungs-Build (ad-hoc) …"
  SIGN_ARGS=(--force --sign -)
  NODE_SIGN_ARGS=("${SIGN_ARGS[@]}")
else
  print -- "Signiere mit Developer-ID und Hardened Runtime: $SIGNING_IDENTITY"
  SIGN_ARGS=(--force --timestamp --options runtime --sign "$SIGNING_IDENTITY")
  # Die Node-Laufzeit braucht unter der Hardened Runtime JIT-Rechte (V8).
  NODE_SIGN_ARGS=("${SIGN_ARGS[@]}" --entitlements "$NODE_ENTITLEMENTS")
fi
# Von innen nach außen signieren: erst eingebettete Programme, zuletzt das Bundle.
/usr/bin/codesign "${NODE_SIGN_ARGS[@]}" "$SERVER/runtime/node"
/usr/bin/codesign "${SIGN_ARGS[@]}" "$SERVER/auth/pam-auth"
/usr/bin/codesign "${SIGN_ARGS[@]}" "$MACOS/ApfelHafenService"
/usr/bin/codesign "${SIGN_ARGS[@]}" "$MACOS/ApfelHafen"
/usr/bin/codesign "${SIGN_ARGS[@]}" "$APP"
/usr/bin/codesign --verify --deep --strict --verbose=2 "$APP"

if [[ "$SIGNING_IDENTITY" != "-" ]]; then
  for binary in "$SERVER/runtime/node" "$SERVER/auth/pam-auth" "$MACOS/ApfelHafenService" "$MACOS/ApfelHafen"; do
    # Ausgabe erst einsammeln: Mit pipefail scheitert eine Pipe in grep -q durch
    # SIGPIPE scheitern, sobald grep früh beendet.
    signature_info="$(/usr/bin/codesign --display --verbose=2 "$binary" 2>&1)"
    if [[ "$signature_info" != *flags=*runtime* ]]; then
      print -u2 -- "Hardened Runtime fehlt bei: $binary"
      exit 1
    fi
  done
  # Rauchtest: Ohne JIT-Entitlement bricht V8 unter der Hardened Runtime sofort ab.
  if ! "$SERVER/runtime/node" -e 'new Function("return 1")()' >/dev/null; then
    print -u2 -- "Die signierte Node-Laufzeit startet nicht. Entitlements prüfen: $NODE_ENTITLEMENTS"
    exit 1
  fi
fi

print -- "$APP"
