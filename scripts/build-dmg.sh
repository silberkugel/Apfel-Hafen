#!/bin/zsh

set -euo pipefail

PROJECT_DIR="${0:A:h:h}"
cd "$PROJECT_DIR"

VERSION="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
DMG="$PROJECT_DIR/out/Apfel-Hafen-$VERSION-macos-arm64.dmg"
CHECKSUM="$DMG.sha256"
APP="$PROJECT_DIR/app-out/Apfel-Hafen.app"
SIGNING_IDENTITY="${APFEL_HAFEN_SIGNING_IDENTITY:--}"
NOTARY_PROFILE="${APFEL_HAFEN_NOTARY_PROFILE:-}"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/apfel-hafen-dmg.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT INT TERM

if [[ -n "$NOTARY_PROFILE" ]]; then
  if [[ "$SIGNING_IDENTITY" == "-" ]]; then
    print -u2 -- "Notarisierung braucht eine Developer-ID-Signatur: APFEL_HAFEN_SIGNING_IDENTITY setzen."
    exit 1
  fi
  # Vor dem langen Build prüfen, ob Zertifikat und Notar-Profil bereitstehen.
  zsh scripts/check-signing.sh
fi

# Reicht eine Datei bei Apples Notardienst ein, wartet auf das Ergebnis und
# zeigt bei Ablehnung das Protokoll mit den beanstandeten Dateien.
notarize() {
  local file="$1"
  local result submission_id notary_status
  print -- "Notarisiere $(basename "$file") … (dauert meist wenige Minuten)"
  result="$(/usr/bin/xcrun notarytool submit "$file" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)" || true
  submission_id="$(print -r -- "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).id||"")}catch{console.log("")}})')"
  notary_status="$(print -r -- "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).status||"")}catch{console.log("")}})')"
  if [[ "$notary_status" != "Accepted" ]]; then
    print -u2 -- "Notarisierung abgelehnt ($notary_status). Protokoll von Apple:"
    [[ -n "$submission_id" ]] && /usr/bin/xcrun notarytool log "$submission_id" --keychain-profile "$NOTARY_PROFILE" >&2 || true
    exit 1
  fi
  print -- "✓ Notarisiert: $(basename "$file") ($submission_id)"
}

zsh scripts/build-app.sh

if [[ -n "$NOTARY_PROFILE" ]]; then
  # Erst die App selbst notarisieren und das Ticket anheften, damit sie auch
  # nach dem Kopieren nach /Programme ohne Netzabfrage durch Gatekeeper kommt.
  APP_ZIP="$STAGE/Apfel-Hafen-notarize.zip"
  /usr/bin/ditto -c -k --keepParent "$APP" "$APP_ZIP"
  notarize "$APP_ZIP"
  rm -f "$APP_ZIP"
  /usr/bin/xcrun stapler staple "$APP"
  /usr/bin/xcrun stapler validate "$APP"
  /usr/sbin/spctl --assess --type execute --verbose=2 "$APP"
fi

ditto "$APP" "$STAGE/Apfel-Hafen.app"
ln -s /Applications "$STAGE/Programme"
STAGE_KB="$(du -sk "$STAGE" | awk '{ print $1 }')"
IMAGE_MB=$(( (STAGE_KB * 3 / 2 + 1023) / 1024 + 32 ))

rm -f "$DMG" "$CHECKSUM"
/usr/bin/hdiutil create -quiet -size "${IMAGE_MB}m" -volname "Apfel-Hafen" -srcfolder "$STAGE" -format UDZO "$DMG"

if [[ "$SIGNING_IDENTITY" != "-" ]]; then
  /usr/bin/codesign --force --timestamp --sign "$SIGNING_IDENTITY" "$DMG"
  /usr/bin/codesign --verify --verbose=2 "$DMG"
fi

if [[ -n "$NOTARY_PROFILE" ]]; then
  notarize "$DMG"
  /usr/bin/xcrun stapler staple "$DMG"
  /usr/bin/xcrun stapler validate "$DMG"
  /usr/sbin/spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
elif [[ "$SIGNING_IDENTITY" != "-" ]]; then
  print -u2 -- "Warnung: signiert, aber nicht notarisiert. Für Gatekeeper APFEL_HAFEN_NOTARY_PROFILE setzen."
fi

shasum -a 256 "$DMG" > "$CHECKSUM"
print -- "$DMG"
print -- "$CHECKSUM"
