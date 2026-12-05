# Native Apfel-Hafen-App

Die native macOS-App ist die Installations- und Verwaltungsoberfläche für den
Hintergrunddienst. Die eigentliche Benutzeroberfläche bleibt im normalen
Standardbrowser; die App enthält keine `WKWebView`.

## Aufbau

- `Apfel-Hafen.app/Contents/MacOS/ApfelHafen`: SwiftUI-Verwaltungs-App
- `Apfel-Hafen.app/Contents/MacOS/ApfelHafenService`: eingebetteter Helper
- `Contents/Library/LaunchAgents/de.apfel-hafen.service.plist`: Registrierung
  über `SMAppService`
- `Contents/Resources/Server`: Node.js-Laufzeit, Server, Weboberfläche und
  PAM-Helfer

Der Helper ersetzt sich beim Start durch die eingebettete Node.js-Laufzeit. Der
Agent läuft unabhängig vom App-Fenster weiter und wird von macOS in
**Systemeinstellungen > Allgemein > Anmeldeobjekte & Erweiterungen** angezeigt.

## Laufzeitdaten

Veränderliche Daten liegen nicht im signierten App-Bundle:

```text
~/Library/Application Support/Apfel-Hafen/
├── mcp-token
├── settings.json
├── tls/
└── backups/
```

Protokolle liegen unter `~/Library/Logs/Apfel-Hafen/`. Beim Wechsel von einer
älteren ZIP-Installation übernimmt die App vorhandene Einstellungen,
Zertifikate und Backups, bevor sie den alten LaunchAgent entfernt.

In der App lassen sich der globale Volume-Pfad und der Pfad für neue
Apfel-Hafen-Sicherungen getrennt festlegen. Der Sicherungspfad darf auf einem
dauerhaft verbundenen externen Laufwerk liegen. Fehlt dieses Laufwerk, wird
die Sicherung sicher abgebrochen; vorhandene Sicherungen werden bei einem
Pfadwechsel nicht automatisch verschoben.

## Lokaler Build

```console
pnpm app
```

Das erzeugt `app-out/Apfel-Hafen.app` mit einer lokalen Ad-hoc-Signatur. Der
Codex-Run-Einstieg ist `script/build_and_run.sh`.

## DMG

```console
pnpm dmg
```

Das DMG enthält die App und eine Verknüpfung zum Programme-Ordner. Ohne
weitere Angaben ist es nur ad-hoc signiert und eignet sich nur für den
eigenen Mac.

## Signieren und notarisieren (verteilbares Release)

Damit Gatekeeper die App auf anderen Macs ohne Warnung öffnet, braucht es drei
Dinge: ein Developer-ID-Zertifikat, eine Signatur mit Hardened Runtime und die
Notarisierung durch Apple. Zertifikat und Zugangsdaten liegen **nur im
Schlüsselbund** des Build-Macs, nie im Repository.

### 1. Zertifikat „Developer ID Application“ (einmalig)

Am einfachsten über Xcode: **Xcode > Einstellungen > Accounts**, Apple-ID
auswählen, **Manage Certificates…**, unten links **+** und
**Developer ID Application** wählen. Xcode erzeugt den privaten Schlüssel und
legt beides im Anmelde-Schlüsselbund ab.

Prüfen:

```console
security find-identity -v -p codesigning
```

Erwartet wird eine Zeile wie

```text
1) 3F2A… "Developer ID Application: Vorname Nachname (ABCDE12345)"
```

Fehlt sie, fehlt meist der private Schlüssel (Zertifikat auf einem anderen Mac
erzeugt: dort als `.p12` exportieren und hier importieren) oder das
Zwischenzertifikat „Developer ID - G2“ von
<https://www.apple.com/certificateauthority/>.

### 2. Notarisierungs-Zugang (einmalig)

Auf <https://account.apple.com> unter **Anmeldung und Sicherheit >
App-spezifische Passwörter** ein Passwort erzeugen und es dann im
Schlüsselbund ablegen:

```console
xcrun notarytool store-credentials apfel-hafen-notary \
  --apple-id <Apple-ID> --team-id ABCDE12345
```

Das Passwort wird interaktiv abgefragt und nur im Schlüsselbund gespeichert.

### 3. Release bauen

```console
export APFEL_HAFEN_SIGNING_IDENTITY="Developer ID Application: Vorname Nachname (ABCDE12345)"
export APFEL_HAFEN_NOTARY_PROFILE="apfel-hafen-notary"
pnpm signing:check   # prüft Zertifikat und Notar-Profil
pnpm dmg
```

Der Lauf

- signiert `runtime/node`, `pam-auth`, `ApfelHafenService`, `ApfelHafen` und
  das Bundle mit Developer-ID, Zeitstempel und Hardened Runtime;
- gibt nur der Node-Laufzeit die JIT-Rechte aus
  `MacApp/Resources/node.entitlements`, die V8 unter der Hardened Runtime
  braucht, und prüft danach, dass die signierte Laufzeit startet;
- notarisiert erst die App und heftet das Ticket an (`stapler`), damit sie
  auch nach dem Kopieren nach `/Programme` offline geprüft werden kann;
- signiert, notarisiert und stapelt anschließend das DMG;
- zeigt bei einer Ablehnung Apples Protokoll mit den beanstandeten Dateien.

Kontrolle von Hand:

```console
spctl --assess --type execute --verbose=2 app-out/Apfel-Hafen.app
xcrun stapler validate out/Apfel-Hafen-*-macos-arm64.dmg
```
