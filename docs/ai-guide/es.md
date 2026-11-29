# Usar RegiBase con IA

Guarde la memoria y los secretos de su IA en RegiBase: todas las IA, en todas las máquinas, leen y escriben los mismos datos.

## 0. Qué IA pueden usarlo
- Cualquier IA que pueda ejecutar comandos, por ejemplo Claude Code, Codex CLI, Gemini CLI y los modos de agente de Cursor o GitHub Copilot.
- Una IA que solo conversa en el navegador no puede ejecutar comandos en su máquina, así que no puede usarlo tal cual.

## 1. Preparación
1. Cree un usuario de Nextcloud solo para la IA, por ejemplo `ai-memory`.
2. Inicie sesión con ese usuario y defina una clave maestra de RegiBase.
3. En «Nueva colección», cree una colección con cada plantilla: «🧠 Memoria de IA» y «🔑 Secretos de IA».
4. En Ajustes personales → Seguridad, cree una contraseña de aplicación. Una por entorno, para poder revocar solo una cuando un entorno deje de usarse.

> No dé a la IA la clave maestra de su propio usuario. Con ella, la IA puede leer todos los campos secretos de ese usuario.

## 2. La herramienta
Coloque [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 o posterior) y su archivo de ajustes `rb.config.json` ([ejemplo](../../tools/ai/rb.config.example.json)) en una carpeta que la IA pueda usar.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<contraseña de aplicación>", "masterKey": "<clave maestra>",
  "memory": <número de la colección Memoria de IA>, "secret": <número de la colección Secretos de IA> }
```

El número de la colección aparece en la dirección al abrirla en el navegador. El archivo de ajustes contiene secretos: guárdelo donde otros no puedan leerlo.

| Comando | Qué hace |
|---|---|
| `index` | Leer el índice (MEMORY) |
| `get <nombre>` / `put <nombre>` | Leer / escribir una entrada (texto desde la entrada estándar; un nombre existente se reemplaza) |
| `list` / `search <palabra>` | Listar / buscar en el texto |
| `sec-list` / `sec-get <título>` / `sec-put <título>` | Listar secretos / leer uno descifrado / escribir uno cifrado |

Sin Node, las entradas también se pueden leer y escribir con la API de RegiBase (HTTPS). Los secretos se cifran y descifran en su lado: use la herramienta para ellos.

## 3. Instrucciones para la IA
Pegue esto en el archivo de instrucciones de su IA: `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI y otros), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). Los nombres de archivo cambian, el contenido puede ser el mismo: así distintas IA siguen las mismas reglas.

```
La memoria y los secretos están en RegiBase.
- Al empezar a trabajar, leer el índice con `node rb.mjs index`, luego leer `node rb.mjs get common_rules` y seguirlo.
- Leer las entradas relacionadas con la tarea con `get <nombre>`.
- Cuando haya algo que recordar, escribirlo con `put` y añadir una línea al índice MEMORY.
- Tratar los valores secretos solo con `sec-get` / `sec-put`; en una entrada, escribir solo el título del secreto. Nunca mostrar valores secretos en pantalla ni en registros.
- Preferir RegiBase a la memoria integrada propia.
```

## 4. Escribir entradas
- **Una cosa por entrada.** Nombre corto, por ejemplo `project_x_release`.
- **El índice MEMORY** tiene una línea por entrada: «nombre — de qué trata». La IA elige ahí qué leer.
- **Las reglas comunes** (`common_rules`) reúnen lo que toda IA debe seguir.
- **`put` reemplaza todo el texto.** Siempre `get` primero, añadir y luego `put`.
- Escribir las fechas como `2026-11-29`, no «ayer».

## 5. Secretos
- Contraseñas, claves y tokens van en el campo «Contraseña / clave». Se cifran con la clave maestra antes de guardarse.
- El campo «Detalles» es para lo que no es secreto, como para qué sirve y cómo renovarlo.

## 6. Deshacer errores
- Si una IA escribió algo mal o borró una entrada, abra RegiBase en el navegador y devuelva el registro a una versión anterior.
- Cuando una persona corrige o borra una entrada errónea, todas las IA lo hacen bien desde entonces.

## 7. Conviene saber
- Si dos IA escriben la misma entrada casi a la vez, gana la última. Las entradas compartidas son más seguras separadas por máquina o por IA.
- Cada entrada guarda la máquina que la escribió y cuándo se actualizó: es fácil distinguir las antiguas y las de otras IA.
- Lo que una IA lee puede enviarse al servicio de esa IA. Guarde solo lo que esa IA pueda leer.
