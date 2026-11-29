# Usare RegiBase con l’IA

Tenete la memoria e i segreti della vostra IA in RegiBase: ogni IA, su ogni computer, legge e scrive gli stessi dati.

## 0. Quali IA possono usarlo
- Qualsiasi IA in grado di eseguire comandi, per esempio Claude Code, Codex CLI, Gemini CLI e le modalità agente di Cursor o GitHub Copilot.
- Un’IA che chatta solo nel browser non può eseguire comandi sul vostro computer, quindi così com’è non può usarlo.

## 1. Preparazione
1. Create un utente Nextcloud solo per l’IA, per esempio `ai-memory`.
2. Accedete con quell’utente e impostate una chiave principale di RegiBase.
3. In «Nuova raccolta», create una raccolta da ciascuno dei modelli «🧠 Memoria IA» e «🔑 Segreti IA».
4. In Impostazioni personali → Sicurezza, create una password per le applicazioni. Una per ambiente, così potete revocarne una sola quando un ambiente non si usa più.

> Non date all’IA la chiave principale del vostro utente. Con essa l’IA può leggere tutti i campi segreti di quell’utente.

## 2. Lo strumento
Mettete [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 o successivo) e il suo file di impostazioni `rb.config.json` ([esempio](../../tools/ai/rb.config.example.json)) in una cartella che l’IA può usare.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<password per le applicazioni>", "masterKey": "<chiave principale>",
  "memory": <numero della raccolta Memoria IA>, "secret": <numero della raccolta Segreti IA> }
```

Il numero della raccolta è nell’indirizzo quando la aprite nel browser. Il file di impostazioni contiene segreti: tenetelo dove altri non possono leggerlo.

| Comando | Cosa fa |
|---|---|
| `index` | Leggere l’indice (MEMORY) |
| `get <nome>` / `put <nome>` | Leggere / scrivere una voce (testo dall’input standard; un nome esistente viene sostituito) |
| `list` / `search <parola>` | Elencare / cercare nel testo |
| `sec-list` / `sec-get <titolo>` / `sec-put <titolo>` | Elencare i segreti / leggerne uno decifrato / scriverne uno cifrato |

Senza Node, le voci si possono leggere e scrivere anche tramite l’API di RegiBase (HTTPS). I segreti vengono cifrati e decifrati dalla vostra parte: per loro usate lo strumento.

## 3. Istruzioni per l’IA
Incollate questo nel file di istruzioni della vostra IA: `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI e altri), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). I nomi dei file cambiano, il contenuto può essere lo stesso: così IA diverse seguono le stesse regole.

```
Memoria e segreti sono in RegiBase.
- All’inizio del lavoro, leggere l’indice con `node rb.mjs index`, poi leggere `node rb.mjs get common_rules` e seguirlo.
- Leggere le voci che riguardano il compito con `get <nome>`.
- Quando c’è qualcosa da ricordare, scriverlo con `put` e aggiungere una riga all’indice MEMORY.
- Trattare i valori segreti solo con `sec-get` / `sec-put`; in una voce, scrivere solo il titolo del segreto. Non mostrare mai valori segreti a schermo o nei log.
- Preferire RegiBase alla propria memoria integrata.
```

## 4. Scrivere le voci
- **Una cosa per voce.** Nome breve, per esempio `project_x_release`.
- **L’indice MEMORY** ha una riga per voce: «nome — di cosa si tratta». L’IA sceglie da lì cosa leggere.
- **Le regole comuni** (`common_rules`) raccolgono ciò che ogni IA deve seguire.
- **`put` sostituisce tutto il testo.** Sempre prima `get`, aggiungere, poi `put`.
- Scrivere le date come `2026-11-29`, non «ieri».

## 5. Segreti
- Password, chiavi e token vanno nel campo «Password / chiave». Vengono cifrati con la chiave principale prima del salvataggio.
- Il campo «Dettagli» è per ciò che non è segreto, come a cosa serve e come rinnovarlo.

## 6. Annullare gli errori
- Se un’IA ha scritto qualcosa di sbagliato o cancellato una voce, aprite RegiBase nel browser e riportate il record a una versione precedente.
- Quando una persona corregge o cancella una voce sbagliata, da lì in poi tutte le IA la conoscono giusta.

## 7. Buono a sapersi
- Se due IA scrivono la stessa voce quasi nello stesso momento, vince l’ultima. Le voci condivise sono più sicure se separate per computer o per IA.
- Ogni voce conserva il computer che l’ha scritta e quando è stata aggiornata: le vecchie e quelle di altre IA si riconoscono facilmente.
- Ciò che un’IA legge può essere inviato al servizio di quell’IA. Salvate solo ciò che quell’IA può leggere.
