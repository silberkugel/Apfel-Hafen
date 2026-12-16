# Apfel-Hafen 0.3.12

Veröffentlicht am 16. Dezember 2026.

## Container-Autostart nach Mac-Neustart

- Die Option „Nach Mac-Neustart starten“ lässt sich beim Anlegen und später
  in den Container-Informationen ändern.
- Apfel-Hafen versucht den automatischen Start einmal pro Mac-Start und
  berücksichtigt das eingestellte RAM-Budget. Nach einem Neustart nur des
  Apfel-Hafen-Dienstes bleiben manuell gestoppte Container gestoppt.
- Bereits laufende Container werden übersprungen. Schlägt ein Start fehl,
  protokolliert Apfel-Hafen den Grund und prüft die übrigen Container weiter.
- Für verwaltete Compose-Stacks gelten weiterhin deren eigene Wiederanlaufregeln.
