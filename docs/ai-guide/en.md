# Using RegiBase with AI

Keep your AI's memory and secrets in RegiBase, and every AI on every machine reads and writes the same ones.

## 0. Which AI can use it
- Any AI that can run commands: for example Claude Code, Codex CLI, Gemini CLI, and the agent modes of Cursor or GitHub Copilot.
- An AI that only chats in the browser cannot run commands on your machine, so it cannot use it as is.

## 1. Preparation
1. Create a Nextcloud user just for the AI, for example `ai-memory`.
2. Sign in as that user and set a RegiBase master key.
3. In "New collection", create one collection from each template: "🧠 AI memory" and "🔑 AI secrets".
4. In Personal settings → Security, create an app password. Make one per environment, so you can revoke a single one when an environment is no longer used.

> Do not give the AI the master key of your own user. With it, the AI can read every secret field of that user.

## 2. The tool
Put [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 or later) and its settings file `rb.config.json` ([example](../../tools/ai/rb.config.example.json)) in a folder the AI can use.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<app password>", "masterKey": "<master key>",
  "memory": <number of the AI memory collection>, "secret": <number of the AI secrets collection> }
```

The collection number is in the address when you open the collection in the browser. The settings file contains secrets: keep it where others cannot read it.

| Command | What it does |
|---|---|
| `index` | Read the index (MEMORY) |
| `get <name>` / `put <name>` | Read / write one memory (text from standard input; an existing name is replaced) |
| `list` / `search <word>` | List / search the text |
| `sec-list` / `sec-get <title>` / `sec-put <title>` | List secrets / read one decrypted / write one encrypted |

Where Node is not available, memories can also be read and written through the RegiBase API (HTTPS). Secrets must be encrypted and decrypted on your side, so use the tool for them.

## 3. Instructions for the AI
Paste this into your AI's instruction file: `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI and others), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). The file names differ, the content can be the same, so different AIs follow the same rules.

```
Memory and secrets are kept in RegiBase.
- At the start of work, read the index with `node rb.mjs index`, then read `node rb.mjs get common_rules` and follow it.
- Read the memories that concern the task with `get <name>`.
- When something should be remembered, write it with `put` and add one line to the index MEMORY.
- Handle secret values only with `sec-get` / `sec-put`; in a memory, write only the title of the secret. Never show secret values on screen or in logs.
- Prefer RegiBase over your own built-in memory.
```

## 4. Writing memories
- **One thing per memory.** Use a short name, for example `project_x_release`.
- **The index MEMORY** has one line per memory: "name — what it is". The AI picks what to read from it.
- **Common rules** (`common_rules`) collect what every AI must follow.
- **`put` replaces the whole text.** Always `get` first, add to it, then `put`.
- Write dates as `2026-11-29`, not "yesterday".

## 5. Secrets
- Passwords, keys and tokens go into the "Password / key" field. They are encrypted with the master key before they are saved.
- The "Details" field is for what is not secret, such as what it is for and how to renew it.

## 6. Undoing mistakes
- If an AI wrote something wrong or deleted a memory, open RegiBase in the browser and put the record back to an earlier version.
- When a person corrects or deletes a wrong memory, every AI gets it right from then on.

## 7. Good to know
- If two AIs write the same memory at almost the same time, the later one wins. Shared memories are safer split per machine or per AI.
- Each memory keeps the machine that wrote it and when it was updated, so old ones and those of other AIs are easy to tell apart.
- What an AI reads may be sent to that AI's service. Put in memory only what you are fine with that AI reading.
