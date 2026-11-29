# Utiliser RegiBase avec une IA

Placez la mémoire et les secrets de votre IA dans RegiBase : chaque IA, sur chaque machine, lit et écrit les mêmes données.

## 0. Quelles IA peuvent l’utiliser
- Toute IA capable d’exécuter des commandes, par exemple Claude Code, Codex CLI, Gemini CLI et les modes agent de Cursor ou GitHub Copilot.
- Une IA qui discute seulement dans le navigateur ne peut pas exécuter de commandes sur votre machine ; elle ne peut donc pas l’utiliser telle quelle.

## 1. Préparation
1. Créez un utilisateur Nextcloud réservé à l’IA, par exemple `ai-memory`.
2. Connectez-vous avec cet utilisateur et définissez une clé maîtresse RegiBase.
3. Dans « Nouvelle collection », créez une collection à partir de chacun des modèles « 🧠 Mémoire IA » et « 🔑 Secrets IA ».
4. Dans Paramètres personnels → Sécurité, créez un mot de passe d’application. Un par environnement : vous pourrez en révoquer un seul quand un environnement n’est plus utilisé.

> Ne donnez pas à l’IA la clé maîtresse de votre propre utilisateur. Avec elle, l’IA peut lire tous les champs secrets de cet utilisateur.

## 2. L’outil
Placez [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 ou plus récent) et son fichier de réglages `rb.config.json` ([exemple](../../tools/ai/rb.config.example.json)) dans un dossier que l’IA peut utiliser.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<mot de passe d’application>", "masterKey": "<clé maîtresse>",
  "memory": <numéro de la collection Mémoire IA>, "secret": <numéro de la collection Secrets IA> }
```

Le numéro de la collection figure dans l’adresse quand vous l’ouvrez dans le navigateur. Le fichier de réglages contient des secrets : gardez-le là où personne d’autre ne peut le lire.

| Commande | Effet |
|---|---|
| `index` | Lire l’index (MEMORY) |
| `get <nom>` / `put <nom>` | Lire / écrire une entrée (texte depuis l’entrée standard ; un nom existant est remplacé) |
| `list` / `search <mot>` | Lister / chercher dans le texte |
| `sec-list` / `sec-get <titre>` / `sec-put <titre>` | Lister les secrets / en lire un déchiffré / en écrire un chiffré |

Sans Node, les entrées peuvent aussi être lues et écrites via l’API RegiBase (HTTPS). Les secrets sont chiffrés et déchiffrés de votre côté : utilisez l’outil pour eux.

## 3. Instructions pour l’IA
Collez ceci dans le fichier d’instructions de votre IA : `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI et autres), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). Les noms de fichiers diffèrent, le contenu peut être le même : des IA différentes suivent ainsi les mêmes règles.

```
La mémoire et les secrets sont dans RegiBase.
- Au début du travail, lire l’index avec `node rb.mjs index`, puis lire `node rb.mjs get common_rules` et le suivre.
- Lire les entrées utiles à la tâche avec `get <nom>`.
- Quand il faut retenir quelque chose, l’écrire avec `put` et ajouter une ligne à l’index MEMORY.
- Ne traiter les valeurs secrètes qu’avec `sec-get` / `sec-put` ; dans une entrée, n’écrire que le titre du secret. Ne jamais afficher de valeur secrète à l’écran ni dans les journaux.
- Préférer RegiBase à sa propre mémoire intégrée.
```

## 4. Écrire les entrées
- **Une chose par entrée.** Nom court, par exemple `project_x_release`.
- **L’index MEMORY** a une ligne par entrée : « nom — de quoi il s’agit ». L’IA y choisit ce qu’elle lit.
- **Les règles communes** (`common_rules`) réunissent ce que toute IA doit suivre.
- **`put` remplace tout le texte.** Toujours `get` d’abord, compléter, puis `put`.
- Écrire les dates sous la forme `2026-11-29`, pas « hier ».

## 5. Secrets
- Mots de passe, clés et jetons vont dans le champ « Mot de passe / clé ». Ils sont chiffrés avec la clé maîtresse avant d’être enregistrés.
- Le champ « Détails » sert à ce qui n’est pas secret, comme l’usage et la façon de renouveler.

## 6. Annuler une erreur
- Si une IA a écrit quelque chose de faux ou supprimé une entrée, ouvrez RegiBase dans le navigateur et remettez l’enregistrement à une version antérieure.
- Quand une personne corrige ou supprime une entrée fausse, toutes les IA ont la bonne information dès lors.

## 7. Bon à savoir
- Si deux IA écrivent la même entrée presque en même temps, la dernière l’emporte. Les entrées partagées sont plus sûres séparées par machine ou par IA.
- Chaque entrée garde la machine qui l’a écrite et la date de mise à jour : les anciennes et celles des autres IA se repèrent facilement.
- Ce qu’une IA lit peut être envoyé au service de cette IA. N’y mettez que ce que cette IA peut lire.
