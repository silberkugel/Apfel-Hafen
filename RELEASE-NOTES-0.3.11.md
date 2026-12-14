# Apfel-Hafen 0.3.11

Veröffentlicht am 14. Dezember 2026.

## Weboberfläche startet wieder

- In der signierten App 0.3.10 fehlten der gebündelten Node.js-Laufzeit
  die JIT-Rechte, die sie unter der Hardened Runtime braucht. Sie brach
  direkt beim Start ab; der Hintergrunddienst lief nicht und die
  Weboberfläche auf Port 4173 war nicht erreichbar.
- Die Node.js-Laufzeit wird jetzt mit diesen Rechten signiert. App,
  Dienst und Anmeldehelfer laufen weiterhin ohne zusätzliche Rechte.
- Der Release-Build startet die signierte Laufzeit zur Probe und bricht
  ab, wenn sie nicht läuft.

Wer 0.3.10 einsetzt, muss das DMG von Hand laden und die App im
Programme-Ordner ersetzen: Die Ein-Klick-Aktualisierung setzt eine
laufende Weboberfläche voraus.

## Native App

- Das Fenster erscheint beim Start sofort. Die Suche nach neuen Versionen
  läuft im Hintergrund und höchstens alle zehn Minuten.
- Nach einem Update prüft die App, ob der Hintergrunddienst wirklich
  antwortet. Hält macOS noch die Signatur der vorigen Version fest, meldet
  sie den Dienst mit einer Pause neu an.

## Signatur und Notarisierung

- Der Build kann App und DMG signieren, von Apple notarisieren lassen und
  das Ticket anheften. `pnpm signing:check` prüft vorab Zertifikat und
  Notar-Profil; die Schritte stehen in `docs/native-app.md`.
