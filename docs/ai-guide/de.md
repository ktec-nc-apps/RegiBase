# RegiBase mit KI nutzen

Legen Sie Gedächtnis und Geheimnisse Ihrer KI in RegiBase ab – dann liest und schreibt jede KI auf jedem Rechner dieselben Daten.

## 0. Welche KI es nutzen kann
- Jede KI, die Befehle ausführen kann, zum Beispiel Claude Code, Codex CLI, Gemini CLI und die Agent-Modi von Cursor oder GitHub Copilot.
- Eine KI, die nur im Browser chattet, kann auf Ihrem Rechner keine Befehle ausführen und es daher so nicht nutzen.

## 1. Vorbereitung
1. Legen Sie einen eigenen Nextcloud-Benutzer für die KI an, zum Beispiel `ai-memory`.
2. Melden Sie sich als dieser Benutzer an und legen Sie einen RegiBase-Hauptschlüssel fest.
3. Erstellen Sie unter „Neue Sammlung“ je eine Sammlung aus den Vorlagen „🧠 KI-Gedächtnis“ und „🔑 KI-Geheimnisse“.
4. Erstellen Sie unter Persönliche Einstellungen → Sicherheit ein App-Passwort. Eines pro Umgebung – so können Sie einzelne widerrufen, wenn eine Umgebung nicht mehr genutzt wird.

> Geben Sie der KI nicht den Hauptschlüssel Ihres eigenen Benutzers. Damit kann sie alle geheimen Felder dieses Benutzers lesen.

## 2. Das Werkzeug
Legen Sie [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 oder neuer) und die Einstellungsdatei `rb.config.json` ([Beispiel](../../tools/ai/rb.config.example.json)) in einen Ordner, den die KI nutzen kann.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<App-Passwort>", "masterKey": "<Hauptschlüssel>",
  "memory": <Nummer der Sammlung KI-Gedächtnis>, "secret": <Nummer der Sammlung KI-Geheimnisse> }
```

Die Nummer der Sammlung steht in der Adresse, wenn Sie die Sammlung im Browser öffnen. Die Einstellungsdatei enthält Geheimnisse: Bewahren Sie sie so auf, dass andere sie nicht lesen können.

| Befehl | Wirkung |
|---|---|
| `index` | Den Index (MEMORY) lesen |
| `get <Name>` / `put <Name>` | Einen Eintrag lesen / schreiben (Text von der Standardeingabe; ein vorhandener Name wird ersetzt) |
| `list` / `search <Wort>` | Auflisten / im Text suchen |
| `sec-list` / `sec-get <Titel>` / `sec-put <Titel>` | Geheimnisse auflisten / entschlüsselt lesen / verschlüsselt schreiben |

Ohne Node lassen sich Einträge auch über die RegiBase-API (HTTPS) lesen und schreiben. Geheimnisse werden bei Ihnen ver- und entschlüsselt – verwenden Sie dafür das Werkzeug.

## 3. Anweisungen für die KI
Fügen Sie dies in die Anweisungsdatei Ihrer KI ein: `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI u. a.), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). Die Dateinamen unterscheiden sich, der Inhalt kann gleich sein – so folgen verschiedene KIs denselben Regeln.

```
Gedächtnis und Geheimnisse liegen in RegiBase.
- Zu Beginn der Arbeit den Index mit `node rb.mjs index` lesen, dann `node rb.mjs get common_rules` lesen und befolgen.
- Einträge, die die Aufgabe betreffen, mit `get <Name>` lesen.
- Was man sich merken sollte, mit `put` schreiben und eine Zeile im Index MEMORY ergänzen.
- Geheime Werte nur mit `sec-get` / `sec-put` behandeln; in einen Eintrag nur den Titel des Geheimnisses schreiben. Geheime Werte nie am Bildschirm oder in Protokollen zeigen.
- RegiBase dem eigenen eingebauten Gedächtnis vorziehen.
```

## 4. Einträge schreiben
- **Eine Sache pro Eintrag.** Kurzer Name, zum Beispiel `project_x_release`.
- **Der Index MEMORY** hat eine Zeile pro Eintrag: „Name – worum es geht“. Die KI wählt daraus, was sie liest.
- **Gemeinsame Regeln** (`common_rules`) sammeln, was jede KI befolgen muss.
- **`put` ersetzt den ganzen Text.** Immer erst `get`, ergänzen, dann `put`.
- Datum als `2026-11-29` schreiben, nicht „gestern“.

## 5. Geheimnisse
- Passwörter, Schlüssel und Token gehören in das Feld „Passwort / Schlüssel“. Sie werden vor dem Speichern mit dem Hauptschlüssel verschlüsselt.
- Das Feld „Details“ ist für Nicht-Geheimes, etwa wofür es ist und wie man es erneuert.

## 6. Fehler rückgängig machen
- Hat eine KI etwas Falsches geschrieben oder einen Eintrag gelöscht, öffnen Sie RegiBase im Browser und setzen Sie den Datensatz auf eine frühere Version zurück.
- Korrigiert oder löscht ein Mensch einen falschen Eintrag, machen es ab dann alle KIs richtig.

## 7. Gut zu wissen
- Schreiben zwei KIs fast gleichzeitig denselben Eintrag, gewinnt der spätere. Gemeinsame Einträge sind sicherer, wenn sie pro Rechner oder pro KI getrennt sind.
- Jeder Eintrag behält den Rechner, der ihn geschrieben hat, und den Zeitpunkt der Änderung – alte Einträge und die anderer KIs sind leicht zu erkennen.
- Was eine KI liest, kann an den Dienst dieser KI gesendet werden. Speichern Sie nur, was diese KI lesen darf.
