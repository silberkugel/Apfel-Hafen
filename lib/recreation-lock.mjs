// Ersetzen und Einstellungsänderungen löschen einen Container und erzeugen ihn
// neu. Zwei parallele Läufe für denselben Namen würden sich gegenseitig den
// Container entziehen; deshalb darf pro Container nur einer gleichzeitig laufen.

export const RECREATION_BUSY_MESSAGE = "Für diesen Container läuft bereits eine Änderung. Bitte warten, bis sie abgeschlossen ist.";

export function createRecreationLock() {
  const busy = new Set();
  return {
    isBusy(name) {
      return busy.has(name);
    },
    async run(name, task) {
      if (busy.has(name)) throw new Error(RECREATION_BUSY_MESSAGE);
      busy.add(name);
      try {
        return await task();
      } finally {
        busy.delete(name);
      }
    },
  };
}
