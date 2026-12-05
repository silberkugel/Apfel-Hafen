#!/bin/zsh
# Prüft, ob dieser Mac verteilbare (Developer-ID-signierte und notarisierte)
# Releases bauen kann. Es werden keine Geheimnisse gelesen oder ausgegeben:
# Zertifikat und Notarisierungs-Zugang bleiben im Schlüsselbund.
#
#   zsh scripts/check-signing.sh                  # Identität + Notar-Profil
#   zsh scripts/check-signing.sh --identity-only  # nur Identität (für build-app.sh)

set -euo pipefail

IDENTITY="${APFEL_HAFEN_SIGNING_IDENTITY:-}"
PROFILE="${APFEL_HAFEN_NOTARY_PROFILE:-}"
IDENTITY_ONLY=0
[[ "${1:-}" == "--identity-only" ]] && IDENTITY_ONLY=1

IDENTITIES="$(/usr/bin/security find-identity -v -p codesigning 2>/dev/null || true)"

if [[ -z "$IDENTITY" || "$IDENTITY" == "-" ]]; then
  print -u2 -- "APFEL_HAFEN_SIGNING_IDENTITY ist nicht gesetzt."
  print -u2 -- "Gefundene Signatur-Identitäten in diesem Schlüsselbund:"
  print -u2 -- "$IDENTITIES"
  print -u2 -- 'Beispiel: export APFEL_HAFEN_SIGNING_IDENTITY="Developer ID Application: Vorname Nachname (TEAMID1234)"'
  exit 1
fi

if [[ "$IDENTITY" != Developer\ ID\ Application:* ]]; then
  print -u2 -- "Warnung: \"$IDENTITY\" ist keine \"Developer ID Application\"-Identität."
  print -u2 -- "Für die Verteilung außerhalb des App Store akzeptiert die Notarisierung nur Developer ID."
fi

if ! print -r -- "$IDENTITIES" | grep -qF -- "$IDENTITY"; then
  print -u2 -- "Signatur-Identität nicht im Schlüsselbund gefunden (oder ungültig): $IDENTITY"
  print -u2 -- "Vorhandene gültige Identitäten:"
  print -u2 -- "$IDENTITIES"
  print -u2 -- "Fehlt der private Schlüssel oder das Zwischenzertifikat \"Developer ID - G2\", erscheint das Zertifikat hier nicht."
  exit 1
fi
print -- "✓ Signatur-Identität gefunden: $IDENTITY"

(( IDENTITY_ONLY )) && exit 0

if [[ -z "$PROFILE" ]]; then
  print -u2 -- "APFEL_HAFEN_NOTARY_PROFILE ist nicht gesetzt."
  print -u2 -- "Einmalig einrichten: xcrun notarytool store-credentials apfel-hafen-notary --apple-id <Apple-ID> --team-id <TEAMID>"
  exit 1
fi
if ! /usr/bin/xcrun notarytool history --keychain-profile "$PROFILE" >/dev/null 2>&1; then
  print -u2 -- "Notar-Profil \"$PROFILE\" fehlt im Schlüsselbund oder die Anmeldung bei Apple schlägt fehl."
  print -u2 -- "Neu anlegen: xcrun notarytool store-credentials $PROFILE --apple-id <Apple-ID> --team-id <TEAMID>"
  exit 1
fi
print -- "✓ Notar-Profil funktioniert: $PROFILE"
