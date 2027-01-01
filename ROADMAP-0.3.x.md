# Roadmap für Apfel-Hafen 0.3.x

Diese Roadmap beschreibt die geplante Reihenfolge der nächsten
Unterversionen. Sie ist eine Arbeitsplanung und keine Zusage bereits fertiger
Funktionen.

## 0.3.3 – Compose-Analyse (veröffentlicht)

- Mehrcontainerprojekte in einem eigenen, nur lesenden Compose-Reiter
  als Datei, lokalen Projektordner oder öffentliches OpenCode-Projekt
  importieren beziehungsweise einfügen und vor der Installation prüfen.
- `.env`-Dateien und Compose-Profile berücksichtigen; vertrauliche Werte im
  gesamten Ergebnis maskieren.
- Dienste, Images, Builds, Ports, Netzwerke, Volumes, Abhängigkeiten,
  Neustartregeln und Healthchecks übersichtlich darstellen.
- Eine Startreihenfolge bestimmen und unbekannte Abhängigkeiten sowie Zyklen
  erkennen.
- Kompatibilitätsprobleme und notwendige Administratorentscheidungen vorab
  erklären, insbesondere privilegierten Betrieb, Host-Namensräume,
  Gerätezugriffe, Sicherheitsrechte, Secrets und Configs.
- Akzeptanzkriterium: Die Analyse darf keine Container erstellen, ändern,
  starten oder löschen.
- Akzeptanzkriterium: Noch nicht ausgewertete Compose-Eigenschaften müssen im
  Bericht erscheinen und dürfen nicht stillschweigend entfallen.
- Akzeptanzkriterium: Nicht ausgewählte Profile bleiben sichtbar, beeinflussen
  die Kompatibilität des aktiven Profils aber nur über echte Abhängigkeiten.

## 0.3.4 – Stack-Laufzeit (veröffentlicht)

- Einen geprüften Compose-Funktionsumfang als gemeinsamen Stack starten und
  stoppen.
- Netzwerke, Volumes, Abhängigkeiten und Healthchecks zuverlässig verwalten.
- Status, Ressourcenverbrauch und Protokolle pro Dienst sowie für den gesamten
  Stack anzeigen.
- Teilfehler und Wiederholungsversuche nachvollziehbar darstellen.

## 0.3.5 – Betriebssicherheit und OpenTalk (veröffentlicht)

- Neustartregeln und Wiederanlauf nach einem Mac-Neustart absichern.
- Sicherung, Aktualisierung und Rollback für Stack-Daten und Konfigurationen
  anbieten.
- Ein geprüftes OpenTalk-Profil beziehungsweise einen Adapter für die
  Besonderheiten des Originalprojekts bereitstellen.
- Diagnose- und Wiederherstellungswege für Administratoren ergänzen.

## 0.3.6 – Speicherorte und Speichertransparenz (veröffentlicht)

- Den globalen Pfad für Apfel-Hafen-Sicherungen unabhängig vom Volume-Pfad
  konfigurieren und damit auch ein dauerhaft verbundenes externes Laufwerk
  verwenden können.
- Vor jeder Sicherung prüfen, ob das ausgewählte Ziel tatsächlich verfügbar
  ist, damit ein fehlendes externes Laufwerk nicht unbemerkt durch einen
  lokalen Ordner ersetzt wird.
- In der Technik-Zentrale den von Apple Container belegten Platz für
  Snapshots sowie Images und Inhalte getrennt anzeigen.
- Die vorhandenen, bestätigungspflichtigen Bereinigungsaktionen für
  gestoppte Container, ungenutzte Images und nicht referenzierte Volumes
  direkt bei diesen Messwerten anbieten.
- Den internen Datenstamm von Apple Container nur anzeigen. Eine Verlagerung
  auf externe Datenträger wird erst angeboten, wenn Apple Container diesen
  Betriebsmodus zuverlässig unterstützt.

## 0.3.7 – Betriebsrobustheit (veröffentlicht)

### Betriebsrobustheit beim Start

Beobachtete Probleme: Doppelte Instanzen bei unterschiedlichen Startwegen
(Start-Command, LaunchAgent, App), ungefangener Node-Absturz bei belegtem
Port (EADDRINUSE), Logs ohne Zeitstempel oder Zusammenhäng, und der
MCP-Token wurde aus dem übersteuerbaren Datenverzeichnis statt aus dem
tatsächlichen Benutzerverzeichnis geladen.

- Einzelne Instanz: Unabhängig vom Startweg (Start-Command, LaunchAgent,
  native App, `service-control.mjs start`) läuft genau ein Serverprozess.
  Der Start prüft Port und Lock; läuft bereits eine Instanz, beendet sich
  der neue Start sauber mit verständlicher Meldung statt einen zweiten
  Prozess zu starten.
- EADDRINUSE: Der Server behandelt einen belegten Port als erwartbaren
  Fehlerfall: klare Meldung (Port, bereits laufende Instanz, Lösungsweg)
  in Log und Standardausgabe, sauberes Beenden ohne ungefangene
  Ausnahme. `service-control.mjs start` ist idempotent und meldet
  „läuft bereits“.
- Log-Format und Rotation: Beide Logs (`service.log` und
  `service-error.log`) bekommen beim Start eine Kopfzeile mit ISO-Zeitstempel,
  PID und eindeutiger Start-ID; jede Logzeile trägt ISO-Zeitstempel und PID.
  Vor dem Start werden vorhandene Logs rotiert (älteste wird verworfen).
- MCP-Token-Pfad: Der Tokenpfad wird aus dem tatsächlichen
  Benutzerverzeichnis des ausführenden Nutzers abgeleitet, nicht aus dem
  übersteuerbaren Datenverzeichnis (`APFEL_HAFEN_DATA_DIR`). Bestehende
  Tokens im Benutzerverzeichnis bleiben gültig.

## 0.3.8 – Speichersicherheit und Ressourcen-Budget (veröffentlicht)

Hintergrund: Auf einem Mac mit 16 GB Arbeitsspeicher haben mehrere aktive
Container zusammen mehr RAM benötigt, als physisch vorhanden ist. Apples
`container`-CLI lehnt solche Anfragen weder pro Container noch in Summe ab;
macOS gleicht den Mehrbedarf über den Swap aus, was die Leistung deutlich
verschlechtert und Container zum Abbruch bringen kann. Apfel-Hafen muss den
Gesamtbedarf deshalb selbst steuern.

- Ein konfigurierbares Gesamtspeicher-Budget für alle laufenden Container
  und die Builder-VM; Standard ist 60 % des installierten Arbeitsspeichers,
  damit macOS und weitere Anwendungen weiterhin ausreichend Platz haben.
- Verbindlicher Vorab-Check vor dem Start einzelner Container und kompletter
  Stacks: Bereits verpfändeter Speicher plus neue Anfrage übersteigt das
  Budget, wird der Start blockiert und Budget, verpfändeter Speicher,
  Anfrage und Differenz werden verständlich erklärt.
- Die Technik-Zentrale zeigt das Budget, den verpfändeten und den tatsächlich
  genutzten Speicher; Container, die dauerhaft mehr als 85 % ihres Limits
  verbrauchen, werden vor dem nächsten OOM-Abbruch gewarnt.
- Kritischer Speicherdruck löst in der Betriebskonsole eine Benachrichtigung
  mit konkreten Handlungsoptionen aus (Top-Verbraucher stoppen, Budget oder
  Limits anpassen).
- Das Verhalten wird in Release-Notes und README (DE/EN) dokumentiert.

Akzeptanzkriterien (alle erfüllt):

- Auf einem 16-GB-Mac lassen sich über Apfel-Hafen weder einzelne Container
  noch Stacks starten, die das Budget überschreiten.
- Jeder blockierte Start zeigt Budget, verpfändeten Speicher, Anfrage und
  Differenz sowie mindestens zwei konkrete Optionen.
- Verhalten innerhalb des Budgets bleibt unverändert; alle bestehenden Tests
  bleiben grün.
- Neue Unit- und Integrationstests für Budget, Vorab-Check und
  Druckbehandlung; keine neuen Endpunkte ohne Authentifizierung.

## 0.3.9 – Sicherheitshärtung (veröffentlicht)

Hintergrund: Ein lokales Sicherheitsaudit der Version 0.3.8 bestätigte die
Grundarchitektur (HTTPS-only ohne Klartext-Endpunkte, CSP ohne XSS-Fläche,
keine Shell-Einschleusung, PAM-Authentifizierung über stdin ohne
Kommandozeilen-Leak, MCP auf sieben schlanke Container-Werkzeuge und ein
≥ 32 Zeichen langes Token begrenzt, TLS-Schlüssel mit 0600). Gefunden
wurden vier mittlere (M1–M4) und mehrere niedrige Fundpunkte ohne
ausnutzbare Hochrisiko-Kette; alle werden in dieser Version behoben.

- M1: Unauthentifizierte Leseabfragen spawnnen unbegrenzt
  `container`-/`launchctl`-Subprozesse. Neu: Rate-Limit von 30 Anfragen pro
  Minute und Adresse auf die vier Gast-Endpunkte mit Antwort 429, kurzer
  gemeinsamer Cache (Container 5 s, LaunchD 15 s) mit In-Flight-Bündelung
  und Invalidierung nach jeder Änderung; Admin-Lesen bleiben ungecacht.
- M2: Der Bearbeiten-Dialog übergibt Umgebungsvariablen im Klartext ans
  Browser-DOM. Secret-artige Namen werden serverseitig maskiert
  (`secret`/`hasValue`) und im Dialog als Passwortfeld dargestellt; ein leer
  gelassenes Feld rekonstruiert den gespeicherten Wert aus der Sicherung.
- M3: Ad-hoc-Signierung war stiller Standard. Build-Skripte weisen sie
  jetzt sichtbar als Warnung aus; `APFEL_HAFEN_SIGNING_IDENTITY` signiert
  Releases inklusive `pam-auth` mit Developer-ID und Hardened-Runtime.
- M4: `Start-Apfel-Hafen.command` fiel auf `command -v node` zurück
  (PATH-Hijack auf den Admin-Server). Nur die gebündelte Laufzeit bzw. ein
  explizit gesetztes `APFEL_HAFEN_NODE` wird akzeptiert; die
  Node.js-SHASUMS256-Liste wird pro Build frisch geladen; die
  LaunchAgent-Installation verweigert gruppen- oder welt-schreibbare
  Installationsordner.
- Niedrige Fundpunkte (L-Serie): Body-Limit zählt Bytes und dekodiert UTF-8
  erst nach dem Aneinanderfügen; statische Auslieferung nur exakt
  innerhalb `dist/`; unauthentifizierte 500-Antworten nennen keine internen
  Details mehr (Login-Rückmeldung bleibt erhalten); `pam-auth` liest die
  stdin vollständig (`getdelim`, keine 1024-Byte-Abschneidegrenze);
  Registry-`next`-Links werden auf den erwarteten Host fixiert.

Akzeptanzkriterien (alle erfüllt):

- Jeder Gast-Lesepfad antwortet nach 30 Anfragen innerhalb einer Minute mit
  429 und erholt sich nach dem Fenster automatisch.
- Secret-Werte erscheinen nirgends mehr im Dialog-Payload; Speichern ohne
  Eingabe verändert kein bestehendes Secret.
- Kein Start- oder Buildpfad nutzt Programme über den PATH, wenn ein
  gebündeltes Artefakt vorgesehen ist.
- Alle bestehenden Tests bleiben grün; neue Unit- und Meta-Tests decken
  Rate-Limit, Cache, Maskierung, Merge, Build- und Startkette ab.

Die Entwicklungszweige werden nacheinander vom jeweils abgeschlossenen Stand
erstellt. Dadurch basiert jede Unterversion auf allen Korrekturen ihrer
Vorgängerversionen.

## 0.3.10 – Update-Erlebnis (veröffentlicht)

Hintergrund: Container-Aktualisierungen sind ausgereift (Prüfung,
Ersetzen, automatische Wiederherstellung), und die native App
erkennt einen veralteten gebündelten Hintergrunddienst
(`serviceUpdateRequired`). Der Aktualisierungsweg von Apfel-Hafen selbst
ist aber noch Handarbeit: Neue Versionen müssen manuell heruntergeladen,
geprüft und installiert werden.

- Der Server prüft über die GitHub-Releases von Apfel-Hafen die aktuell
  freigegebene Version (nur für angemeldete Administratoren, adress-
  begrenzt wie die Gast-Endpunkte, Host auf `api.github.com` festgelegt).
- Header und Technik-Zentrale zeigen eine ruhende, deutliche Meldung,
  wenn eine neue Version freigegeben ist, mit Versionsstand und
  Hinweis auf die Release-Notes.
- Ein-Klick-Aktualisierung des gebündelten Hintergrunddienstes nach
  ausdrücklicher Bestätigung: das Release-Zip und die SHA256-Beigabe
  werden über HTTPS geladen, die Prüfsumme wird vor der Verwendung
  verifiziert, die aktuelle Installation gesichert, der LaunchAgent
  sauber gestoppt, das Bündel ausgetauscht und neu gestartet.
- Schlägt der Neustart fehl, wird automatisch die gesicherte Fassung
  zurückgesetzt; jeder Schritt erscheint mit ISO-Zeitstempel, PID und
  Start-ID im Dienstprotokoll.
- Die native App übernimmt Prüfung und Anzeige; die DMG-Aktualisierung
  der App bleibt ein geführter Einzelschritt mit Download-Link, weil
  macOS die Selbstaktualisierung signierter Apps nicht zulässt.
- Alle Meldungen deutsch zuerst; englische Texte parallel in
  `src/i18n.js` und `lib/server-i18n.mjs`.

### Container-Updates

- Der Update-Check schlägt nur noch Versionen derselben Hauptversion und
  derselben Genauigkeit vor: `postgres:16` bleibt bei 16, `node:20` bei 20,
  `nginx:1.27` wird höchstens zu 1.28, aber nie zu 1.29.1. Sprünge über
  eine Hauptversion sind eine bewusste manuelle Aktion des Benutzers.
- Digest-gepinnte Images (`image@sha256:…`) erhalten keinen
  Versionsvorschlag mehr, weil die laufende Version unbekannt ist; steht
  zusätzlich ein Tag dabei, zählt dieses. Dies nimmt einen Punkt aus den
  Release-Notes 0.3.8 zurück.
- Das RAM-Budget wird auch auf den bislang ungeprüften Startpfaden
  abgeglichen: Start nach dem Ersetzen, Start nach einer
  Einstellungsänderung und „Erstellen und starten“.
- Ersetzen und Einstellungsänderung laufen pro Container nur einmal
  gleichzeitig; ein Löschvorgang wird während eines solchen Laufs
  abgelehnt.

Akzeptanzkriterien (alle erfüllt):

- Der Update-Pfad lädt ausschließlich von `github.com` /
  `objects.githubusercontent.com` über HTTPS und verwirft jede Datei,
  deren SHA256 nicht zur Release-Beigabe passt.
- Kein neuer Endpunkt ohne Authentifizierung; der Prüf-Endpunkt erbt
  das Adress-Rate-Limit der gehärteten Lesezugriffe (0.3.9).
- Ein fehlgeschlagener Austausch stellt die vorherige Version
  automatisch wieder her und meldet die Sicherung mit Pfad.
- Innerhalb von 4173/4174 gilt unverändert: Einzel-Instanz und
  RAM-Budget bleiben bestehen; kein Pfad über `PATH` (M4).
- Alle bestehenden Tests bleiben grün; neue Unit- und Meta-Tests
  decken Versionsprüfung, Host-Fixierung, Prüfsummen-Verifikation,
  Austausch und Rollback ab.
- Der Update-Check schlägt keine Hauptversionssprünge vor und behält
  die Genauigkeit gleitender Tags bei; Digest-Referenzen ohne Tag
  erhalten keinen Vorschlag.
- Alle Startpfade — Einzelcontainer, Neustart, Stacks, Compose,
  Erstellen mit Start, Ersetzen, Einstellungsänderung und Builder —
  laufen durch das RAM-Budget; der Meta-Test deckt die neuen Stellen ab.
- Ersetzen und Einstellungsänderung sind pro Container gesperrt; ein
  Löschvorgang während eines solchen Laufs wird abgelehnt.

## 0.3.11 – Startfehler der signierten App (veröffentlicht)

- Die gebündelte Node.js-Laufzeit erhält unter der Hardened Runtime die
  nötigen JIT-Rechte; ohne sie startete der Hintergrunddienst in 0.3.10
  nicht.
- Die native App prüft neue Versionen asynchron, damit das Fenster beim
  Start sofort erscheint.
- Der Release-Build unterstützt Developer-ID-Signatur und Notarisierung
  von App und DMG.

Akzeptanzkriterien:

- Der Release-Build bricht ab, wenn die signierte Node.js-Laufzeit nicht
  startet.
- Nur `runtime/node` erhält zusätzliche Entitlements.
- Alle bestehenden Tests bleiben grün.

## 0.3.12 – Container-Autostart (veröffentlicht)

- Administratoren können Autostart beim Anlegen und in den
  Container-Informationen einzeln aktivieren.
- Der Dienst versucht den Start ausgewählter Container einmal pro Mac-Start.
  Bereits laufende Container werden übersprungen.
- Der Containerstart verwendet die vorhandene RAM-Budgetprüfung. Fehler
  erscheinen im Dienstprotokoll und verhindern weitere Startversuche nicht.

Akzeptanzkriterium: Nach einem Mac-Neustart startet ein ausgewählter
Testcontainer. Nach manuellem Stopp und einem Neustart nur des
Apfel-Hafen-Dienstes bleibt er gestoppt.

## Nächste Version (in Entwicklung)

- Der Update-Check ermittelt bei reinen Digest-Referenzen
  (`image@sha256:…`) das Versions-Tag, das in der Registry auf genau
  diesen Digest zeigt, und schlägt davon ausgehend neuere Versionen
  derselben Hauptversion vor. Bei ghcr.io werden dafür höchstens die 40
  neuesten Versions-Tags abgefragt.
- Lässt sich die Version nicht ermitteln, sagt die Meldung das, statt
  „Kein Image-Update verfügbar“ anzuzeigen.

Akzeptanzkriterium: Für `evcc/evcc` mit dem Digest von 0.321.1 wird
0.322.0 angeboten; für einen unbekannten Digest wird nichts geraten.
