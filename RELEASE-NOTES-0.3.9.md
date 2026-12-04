# Apfel-Hafen 0.3.9

Veröffentlicht am 25. November 2026.

## Sicherheitshärtung (Audit November 2026)

Ein lokales Sicherheitsaudit bestätigte die Grundarchitektur (HTTPS-only,
CSP ohne XSS-Fläche, keine Shell-Einschleusung, PAM über stdin, MCP auf
sieben Werkzeuge begrenzt) und ergab vier mittlere sowie mehrere niedrige
Fundpunkte, die in dieser Version gehärtet werden:

- Gast-Lesezugriffe (ohne Anmeldung) sind pro Adresse auf 30 Anfragen pro
  Minute begrenzt; darüber antwortet der Server mit 429. Wiederholte
  Abfragen der Container- und LaunchD-Listen bedient ein kurzer Cache
  (5 bzw. 15 Sekunden), der nach jeder Änderung entwertet wird.
  Angemeldete Administration bleibt ungecacht und immer frisch.
- Secret-artige Umgebungsvariablen (NAME mit PASSWORD, TOKEN, API_KEY …)
  werden im Bearbeiten-Dialog maschiert; ein leer gelassenes Feld bewahrt
  den gespeicherten Wert, statt ihn zu löschen.
- Die Startkette nutzt ausschließlich die gebündelte Node-Laufzeit
  (`runtime/node`); ein Node aus dem PATH wird nicht mehr akzeptiert.
  Ad-hoc-Signierung weist sichtbar eine Warnung aus, Releases mit
  Developer-ID signieren auch `pam-auth`.
- Die Node.js-Prüfsummenliste wird bei jedem Release-Build frisch geladen;
  die LaunchAgent-Installation verweigert gruppen- oder welt-schreibbare
  Installationsordner.
- Niedrige Fundpunkte: byteweise Body-Grenze mit sicherer UTF-8-Dekodierung,
  exakte Pfadgrenze für statische Dateien, keine internen Fehlerdetails für
  unauthentifizierte Anfragen, vollständiges Einlesen der stdin in
  `pam-auth` (keine 1024-Byte-Grenze), Registry-Weiterblätterung fest auf
  den erwarteten Host gebunden.

## Verhalten und Betrieb

- Für angemeldete Administratoren ändert sich im Alltag nichts: alle Lese-
  und Schreibzugriffe bleiben ungecacht und vollständig.
- Gäste sehen weiterhin nur die redigierte Übersicht – jetzt zusätzlich
  begrenzt und aus einem kurzen Cache, damit wiederholtes Pollen keine
  Prozesslawine mehr auslöst.
- Bestehende Konfiguration, Backups und Bereinigungsabläufe bleiben
  unverändert. Alle bestehenden Tests bleiben grün.