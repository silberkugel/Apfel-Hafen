# Apfel-Hafen

[English version](README.md)

**Apfel-Hafen** ist eine lokale Weboberfläche zur Verwaltung von
Apple-Containern und benutzerbezogenen LaunchD-Diensten unter macOS 26. Sie
zeigt vorhandene Container und Dienste kompakt an, verwaltet deren Lebenszyklus
und prüft Container auf aktualisierte Images.

Die Oberfläche wird ausschließlich über HTTPS bereitgestellt und ist in der
lokalen Standardeinstellung unter `https://127.0.0.1:4173` erreichbar. Änderungen an Containern erfordern die
Anmeldung eines lokalen macOS-Administrators. Das Passwort wird über PAM
geprüft und nicht gespeichert.

![Deutsche Weboberfläche von Apfel-Hafen](docs/images/apfel-hafen-ui_DE.png)

![Technik-Zentrale von Apfel-Hafen](docs/images/apfel-hafen-technology_DE.png)

## Sprachen

Die Oberfläche unterstützt Deutsch und Englisch. Beim ersten Start wird die
Browsersprache verwendet. Die Auswahl DE/EN in der Kopfzeile wird lokal im
Browser gespeichert.

## Voraussetzungen

- macOS 26 auf einem Apple-Silicon-Mac
- Apples `container`-CLI unter `/usr/local/bin/container`
- Node.js 20 oder neuer
- `pnpm`
- Xcode Command Line Tools zum Kompilieren des PAM-Hilfsprogramms

Prüfen Sie zunächst, ob der Apple-Containerdienst läuft:

```console
container system status
```

Falls der Dienst noch nicht läuft:

```console
container system start
```

## Installation

Ab Version 0.2.5 übernimmt die native `Apfel-Hafen.app` Ersteinrichtung,
LaunchAgent und Verwaltung, öffnet die Weboberfläche aber weiterhin im normalen
Browser. Technische Details stehen unter [docs/native-app.md](docs/native-app.md).

### Fertige Auslieferung

Jedes Release enthält das Server-Archiv `Apfel-Hafen-0.3.10-macos-arm64.zip`
und die native macOS-App als `Apfel-Hafen-0.3.10-macos-arm64.dmg`. Das Archiv
enthält die benötigte Node.js-Laufzeit, das kompilierte PAM-Hilfsprogramm und
die gebaute Weboberfläche. Apple-Container, Images, Volumes und Anwendungsdaten
sind nicht enthalten. Archiv entpacken und `Start-Apfel-Hafen.command` starten.

### Aus dem Quellcode

1. Repository laden und in den Projektordner wechseln:

   ```console
   git clone git@github.com:silberkugel/Apfel-Hafen.git
   cd Apfel-Hafen
   ```

2. JavaScript-Abhängigkeiten installieren:

   ```console
   pnpm install
   ```

3. Den lokalen PAM-Anmeldehelfer kompilieren:

   ```console
   cc auth/pam-auth.c -o auth/pam-auth -lpam
   ```

4. Die Weboberfläche bauen:

   ```console
   pnpm build
   ```

Das erzeugte PAM-Programm, die installierten Abhängigkeiten und die fertigen
Webdateien bleiben lokal und werden nicht in Git eingecheckt.

Mit `pnpm release` werden nach Tests und Build das vollständige Release-Archiv
und das DMG der nativen macOS-App unter `out/` erzeugt.

## Starten und Beenden

Zum Starten `Start-Apfel-Hafen.command` im Finder doppelklicken. Der
LaunchAgent wird für das aktuelle Benutzerkonto installiert beziehungsweise
aktualisiert, als Hintergrunddienst gestartet und die Oberfläche automatisch
im Browser geöffnet. Das kurz geöffnete Terminalfenster kann anschließend
geschlossen werden. Der Dienst startet bei späteren Anmeldungen automatisch.

Alternativ kann die Anwendung im Projektordner gestartet werden:

```console
pnpm start
```

Anschließend ist sie unter <https://127.0.0.1:4173> erreichbar.

Beim ersten Start erzeugt Apfel-Hafen automatisch ein selbstsigniertes
Serverzertifikat. Der Browser zeigt deshalb zunächst eine Zertifikatswarnung.
Das Zertifikat verschlüsselt die Verbindung dennoch; für einen Zugriff ohne
Warnung muss es auf dem Endgerät als vertrauenswürdig eingerichtet oder durch
ein Zertifikat einer vertrauten Zertifizierungsstelle ersetzt werden.

Zum Beenden für die aktuelle Sitzung `Stop-Apfel-Hafen.command`
doppelklicken. Ist der Autostart aktiviert, wird der Dienst bei der nächsten
Anmeldung wieder gestartet. Die Anwendung darf nicht mit `sudo` gestartet
werden, weil Apples Containerdienst zum angemeldeten Benutzer gehört.

### Hintergrunddienst und Autostart

Der Startbefehl richtet einen benutzerbezogenen LaunchAgent unter
`~/Library/LaunchAgents/de.apfel-hafen.service.plist` ein. Er läuft ohne
Oberfläche, Dock-Symbol und dauerhaft geöffnetes Terminal. Nach der
Administratoranmeldung kann der Autostart unter **Administration** ein- oder
ausgeschaltet werden. Die Anzeige unterscheidet Autostart und momentan
geladenen Dienst.

Der Netzwerkmodus ist davon unabhängig: `127.0.0.1` stellt Apfel-Hafen nur
auf dem Mac bereit, `0.0.0.0` zusätzlich über dessen Netzwerkadressen. Beim
Netzwerkzugriff sollten ein vertrauenswürdiges Zertifikat und eine restriktive
macOS-Firewall-Konfiguration verwendet werden.

## Handhabung

Die Dienstzentrale zeigt alle Apple-Container sowie benutzer- und systembezogene
LaunchD-Dienste mit ihrem aktuellen Status. Statusinformationen können ohne
Anmeldung angesehen werden; systemweite LaunchD-Dienste bleiben schreibgeschützt.

Die **Technik-Zentrale** zeigt nach der Administratoranmeldung CPU, Arbeitsspeicher
und Speicherdruck, SSD-Belegung, thermischen Zustand, Systemlaufzeit sowie die
Ressourcennutzung jedes laufenden Apple-Containers. GPU und Neural Engine werden
bewusst als nicht verfügbar gekennzeichnet, solange macOS beziehungsweise Apple
Container keine verlässlichen Messwerte bereitstellen. CPU- und RAM-Limits können
aus der Detailansicht kontrolliert geändert werden. Zusätzlich lassen sich
gestoppte Container, ungenutzte Images und nicht referenzierte Volumes nach einer
Bestätigung bereinigen.

Für schreibende Aktionen melden Sie sich mit einem lokalen
macOS-Administratorkonto an. Danach stehen folgende Funktionen bereit:

- Container starten, stoppen und neu starten
- Start- und Containerprotokolle direkt in der Oberfläche anzeigen
- für laufende Container eine interaktive Konsole im Terminal öffnen
- Container mit Image-Suche, Portfreigaben, Volumes und Umgebungsvariablen erstellen;
  als Quellen stehen Docker Hub und die öffentliche OpenCode Container Registry
  zur Verfügung
- Container nach Eingabe ihres Namens sicher löschen; optional können die von
  Apfel-Hafen verwalteten Volume-Daten mitgelöscht werden
- nach einer neueren Version des verwendeten Images suchen
- Container kontrolliert mit dem aktuellen Image ersetzen
- benutzerbezogene LaunchAgents erstellen, starten, stoppen, neu starten und
  verwaiste Konfigurationen bereinigen; als automatische Startarten stehen
  `RunAtLoad`, `KeepAlive`, `StartInterval` und mehrere
  `StartCalendarInterval`-Zeiten zur Verfügung
- den globalen Basispfad für von Apfel-Hafen verwaltete Volumes festlegen
- zwischen rein lokaler Erreichbarkeit (`127.0.0.1`) und Netzwerkzugriff
  (`0.0.0.0`) wechseln
- ein eigenes PEM-Serverzertifikat mit passendem privaten Schlüssel aktivieren
  oder wieder auf das automatisch erzeugte Zertifikat zurückschalten
- LaunchAgent installieren oder aktualisieren und den Autostart ändern

### Arbeitsspeicher-Budget

Apples `container`-CLI akzeptiert Startanfragen über den physischen Arbeitsspeicher
des Mac hinaus; macOS swapt dann und Container können abbrechen. Apfel-Hafen
erzwingt deshalb ein konfigurierbares Arbeitsspeicher-Budget für alle laufenden
Container und die Builder-VM. Standard sind 60 % des eingebauten Arbeitsspeichers;
der Wert kann in der **Administration** geändert werden (`0` stellt den automatischen
Standard wieder her). Starts, die das Budget übersteigen — einzelne Container,
Stacks oder die Builder-VM — werden vorher blockiert und nennen Budget, verpfändeten
Speicher, Anfrage, Differenz und konkrete Handlungsoptionen. Die Technik-Zentrale
zeigt Budget, verpfändeten und tatsächlich genutzten Speicher und warnt bei
Containern, die dauerhaft mehr als 85 % ihres Limits verbrauchen.

Die OpenCode-Suche akzeptiert Suchbegriffe, Projektpfade und vollständige
Projekt-URLs. Bei einem versionierten Setup-Projekt wie
`https://gitlab.opencode.de/opentalk/ot-setup` erkennt Apfel-Hafen die darin
referenzierten OpenCode-Images. In der Auswahlliste werden Image-Version,
Veröffentlichungsdatum und – falls zutreffend – die Version des Setup-Projekts
angezeigt. Ein Compose-Repository selbst wird dabei nicht fälschlich als
einzelnes Image angeboten.

Der Reiter **Compose** analysiert eine Compose-Datei oder einen lokalen
Projektordner vor der Installation. Öffentliche OpenCode-Projekte können auch
über ihre Projektadresse geladen werden. Optional können eine `.env`-Datei und
aktive Profile angegeben werden. Die Übersicht zeigt Dienste, Images, Builds, Ports, Volumes, Netzwerke,
Abhängigkeiten, Healthchecks und die ermittelte Startreihenfolge. Ein
Kompatibilitätsbericht weist unter anderem auf privilegierten Betrieb,
Host-Namensräume und noch nicht ausführbare Compose-Funktionen hin. Die Analyse
ist nur lesend; vertrauliche Variablenwerte werden im Ergebnis maskiert und
noch nicht ausgewertete Eigenschaften ausdrücklich gemeldet. Das
gemeinsame Starten eines geprüften Stacks ist für eine spätere Unterversion
vorgesehen.

Zertifikate und private Schlüssel werden unter
`~/Library/Application Support/Apfel-Hafen/tls/` außerhalb der Weboberfläche
gespeichert. Der private Schlüssel ist nur für den ausführenden Benutzer
lesbar. HTTP-Verbindungen werden nicht angenommen.

## Hermes Agent über Remote MCP

Apfel-Hafen stellt optional einen zustandslosen Streamable-HTTP-MCP-Endpunkt
unter `https://<Adresse>:4173/mcp` bereit. Er ist standardmäßig deaktiviert.
Zum Aktivieren muss beim Start ein eigener Bearer-Token mit mindestens 32
Zeichen über `APFEL_HAFEN_MCP_TOKEN` gesetzt werden. Für den LaunchAgent-Betrieb
kann der Token stattdessen unter
`~/Library/Application Support/Apfel-Hafen/mcp-token` abgelegt werden. Die Datei
muss nur für den aktuellen Benutzer lesbar sein, beispielsweise:

```console
mkdir -p "$HOME/Library/Application Support/Apfel-Hafen"
openssl rand -hex 32 > "$HOME/Library/Application Support/Apfel-Hafen/mcp-token"
chmod 600 "$HOME/Library/Application Support/Apfel-Hafen/mcp-token"
```

Nach dem Anlegen oder Austauschen des Tokens muss Apfel-Hafen neu gestartet
werden. Der Endpunkt stellt ausschließlich diese Werkzeuge bereit:

- `list_containers`
- `get_container_status`
- `get_container_logs`
- `start_container`
- `stop_container`
- `restart_container`
- `check_image_update`

Shell-Zugriff, Löschen, Erstellen und Änderungen an Host, LaunchD oder
Apfel-Hafen-Einstellungen sind nicht über MCP verfügbar. Alle MCP-Anfragen
benötigen `Authorization: Bearer <Token>`. Für Zugriff von einem anderen Gerät
muss zusätzlich der Netzwerkzugriff in Apfel-Hafen aktiviert und das
Serverzertifikat auf dem Hermes-System als vertrauenswürdig eingerichtet sein.

Beispiel für `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  apfel_hafen:
    url: "https://apfel-hafen.example:4173/mcp"
    headers:
      Authorization: "Bearer ${APFEL_HAFEN_MCP_TOKEN}"
    tools:
      include:
        - list_containers
        - get_container_status
        - get_container_logs
        - start_container
        - stop_container
        - restart_container
        - check_image_update
      resources: false
      prompts: false
```

Der Token muss auf der Hermes-Seite wie ein Passwort geschützt und darf nicht
in das Repository eingecheckt werden. MCP-Werkzeugaufrufe werden ohne Token im
Dienstprotokoll als strukturierte Audit-Einträge erfasst.

Vor dem Ersetzen eines Containers legt Apfel-Hafen im eingestellten globalen
Sicherungspfad eine Sicherung seiner Konfiguration an und prüft die
neue Konfiguration zunächst mit einem Probe-Container. Eingebundene
Host-Verzeichnisse bleiben erhalten. Daten, die ausschließlich im
beschreibbaren Root-Dateisystem des Containers liegen, können beim Ersetzen
verloren gehen.

Der Sicherungspfad kann in den Systemeinstellungen unabhängig vom globalen
Volume-Pfad gewählt werden und darf auf einer dauerhaft verbundenen externen
Festplatte liegen. Apfel-Hafen kennzeichnet das Ziel und verweigert eine
Sicherung mit klarer Fehlermeldung, wenn das externe Laufwerk fehlt. Bereits
vorhandene Sicherungen werden beim Ändern des Pfades nicht automatisch
verschoben.

## Deinstallation

1. Apfel-Hafen mit `Stop-Apfel-Hafen.command` beenden.
2. Falls der Autostart eingerichtet wurde, den LaunchAgent entladen:

   ```console
   launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/de.apfel-hafen.service.plist"
   ```

3. Die Datei `de.apfel-hafen.service.plist` aus
   `~/Library/LaunchAgents` entfernen.
4. Benötigte Konfigurationssicherungen aus dem Ordner `backups` an einen
   sicheren Ort kopieren.
5. Den Projektordner im Finder in den Papierkorb verschieben.
6. Optional den Protokollordner
   `~/Library/Logs/Apfel-Hafen` entfernen.

Die Deinstallation von Apfel-Hafen entfernt **keine** Apple-Container,
Images, Volumes oder eingebundenen Host-Daten. Diese werden bei Bedarf separat
mit Apples `container`-CLI verwaltet.

## Quellen

- [apple/container](https://github.com/apple/container)

## Lizenz

Dieses Projekt steht unter der [GNU General Public License Version 3](LICENSE).
