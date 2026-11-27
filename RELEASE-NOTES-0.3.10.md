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

(Dieser Entwurf wird mit dem Release finalisiert.)
