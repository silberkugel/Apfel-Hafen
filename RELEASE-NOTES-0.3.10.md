# Apfel-Hafen 0.3.10 (in Entwicklung)

## Update-Erlebnis

- Apfel-Hafen prüft als angemeldeter Administrator die freigegebenen
  GitHub-Releases und meldet eine neue Version ruhig und deutlich im
  Header und in der Technik-Zentrale.
- Ein-Klick-Aktualisierung des gebündelten Hintergrunddienstes:
  Release-Zip und SHA256-Beigabe werden über HTTPS geladen, die
  Prüfsumme vor Verwendung verifiziert, die aktuelle Installation
  gesichert und nach bestätigtem Stopp ausgetauscht.
- Fehlgeschlagene Austauschversuche setzen automatisch die vorige
  Fassung zurück; alle Schritte stehen mit Zeitstempel, PID und
  Start-ID im Dienstprotokoll.
- Die native App zeigt den Versionsstand und führt die manuelle
  DMG-Aktualisierung per Download-Link (macOS erlaubt keine
  Selbstaktualisierung signierter Apps).

## Container-Updates

- Der Update-Check springt nicht mehr über Hauptversionen hinweg:
  `postgres:16` bleibt bei 16, `node:20` bei 20 und `nginx:1.27` wird
  höchstens zu 1.28 angeboten, aber nie zu einem feineren Stand wie
  1.29.1. Gleitende Tags behalten ihre Genauigkeit; ein Sprung über
  eine Hauptversion bleibt eine bewusste, manuelle Entscheidung.
- Digest-gepinnte Images (`image@sha256:…`) erhalten keinen
  Versionsvorschlag mehr, weil die laufende Version nicht bekannt ist.
  Damit wird ein Punkt der Release-Notes 0.3.8 zurückgenommen; steht
  zusätzlich ein Tag neben dem Digest, bleibt die Prüfung über das Tag
  erhalten.
- Das Arbeitsspeicher-Budget wird jetzt auch vor dem Start nach einem
  Ersetzen, nach einer Einstellungsänderung und bei „Erstellen und
  starten“ abgeglichen; mit der Prüfung sind alle Startpfade abgedeckt.
- Ersetzen und Einstellungsänderung laufen für denselben Container nur
  einmal gleichzeitig; ein Löschvorgang wird während eines solchen Laufs
  mit einer klaren Meldung abgelehnt.

(Dieser Entwurf wird mit dem Release finalisiert.)
