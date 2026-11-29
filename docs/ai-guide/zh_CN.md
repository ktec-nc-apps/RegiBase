# 在 AI 中使用 RegiBase

把 AI 的记忆和机密信息放在 RegiBase 中，任何机器上的任何 AI 都能读写同一份数据。

## 0. 哪些 AI 可以使用
- 能执行命令的 AI 都可以，例如 Claude Code、Codex CLI、Gemini CLI，以及 Cursor 或 GitHub Copilot 的代理模式。
- 只在浏览器中对话的 AI 无法在您的机器上执行命令，因此不能直接使用。

## 1. 准备
1. 为 AI 单独创建一个 Nextcloud 用户，例如 `ai-memory`。
2. 用该用户登录，设置 RegiBase 主密钥。
3. 在“新建集合”中，分别用模板“🧠 AI 记忆”和“🔑 AI 机密”各创建一个集合。
4. 在个人设置 → 安全中创建应用密码。每个环境一个，某个环境不再使用时只需撤销那一个。

> 请不要把您自己用户的主密钥交给 AI。否则 AI 能读取该用户的所有机密字段。

## 2. 工具
把 [`rb.mjs`](../../tools/ai/rb.mjs)（Node 18 或更高版本）和设置文件 `rb.config.json`（[示例](../../tools/ai/rb.config.example.json)）放在 AI 可以使用的文件夹中。

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<应用密码>", "masterKey": "<主密钥>",
  "memory": <AI 记忆集合的编号>, "secret": <AI 机密集合的编号> }
```

在浏览器中打开集合时，地址中就有集合的编号。设置文件中含有机密，请放在他人无法读取的地方。

| 命令 | 作用 |
|---|---|
| `index` | 读取索引（MEMORY） |
| `get <名称>` / `put <名称>` | 读取 / 写入一条记忆（正文来自标准输入；同名的会被替换） |
| `list` / `search <词>` | 列出 / 搜索正文 |
| `sec-list` / `sec-get <标题>` / `sec-put <标题>` | 列出机密 / 解密读取 / 加密写入 |

没有 Node 的环境也可以通过 RegiBase 的 API（HTTPS）直接读写记忆。机密需要在本地加密和解密，请使用工具。

## 3. 给 AI 的指示
把下面的内容粘贴到 AI 的指示文件中：`CLAUDE.md`（Claude Code）、`AGENTS.md`（Codex CLI 等）、`GEMINI.md`（Gemini CLI）、`.cursor/rules/*.mdc`（Cursor）、`.github/copilot-instructions.md`（GitHub Copilot）。文件名不同，内容可以相同，这样不同的 AI 也遵循同样的规则。

```
记忆和机密信息保存在 RegiBase 中。
- 开始工作时，用 `node rb.mjs index` 读取索引，再读取 `node rb.mjs get common_rules` 并遵守。
- 与任务有关的记忆用 `get <名称>` 读取。
- 需要记住的事情用 `put` 写入，并在索引 MEMORY 中加一行。
- 机密的值只用 `sec-get` / `sec-put` 处理；记忆正文中只写机密的标题。不要在屏幕或日志中显示机密的值。
- 优先使用 RegiBase，而不是自己内置的记忆功能。
```

## 4. 记忆的写法
- **一条只写一件事。** 名称要简短，例如 `project_x_release`。
- **索引 MEMORY** 每行一条：“名称 — 一句说明”。AI 根据索引选择要读的内容。
- **共同规则**（`common_rules`）汇集所有 AI 都要遵守的事项。
- **`put` 会替换全文。** 务必先 `get` 读取、补充后再 `put`。
- 日期写成 `2026-11-29`，不要写“昨天”。

## 5. 机密信息
- 密码、密钥和令牌放在“密码 / 密钥”字段中，保存前会用主密钥加密。
- “说明”字段只写不机密的内容，例如用途和更新方法。

## 6. 撤销错误
- 如果 AI 写错或删除了记忆，请在浏览器中打开 RegiBase，把该记录恢复到以前的版本。
- 人修改或删除错误的记忆后，所有 AI 从此都会得到正确的信息。

## 7. 注意事项
- 如果两个 AI 几乎同时写同一条记忆，后写的会保留下来。共享的记忆按机器或按 AI 分开会更安全。
- 每条记忆都会保留写入它的机器名和更新时间，很容易分辨旧的记忆和其他 AI 写的记忆。
- AI 读取的内容可能会被发送到该 AI 的服务。请只保存可以让该 AI 读取的内容。
