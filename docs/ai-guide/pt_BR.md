# Usar o RegiBase com IA

Guarde a memória e os segredos da sua IA no RegiBase: todas as IAs, em todas as máquinas, leem e escrevem os mesmos dados.

## 0. Quais IAs podem usar
- Qualquer IA que consiga executar comandos, por exemplo Claude Code, Codex CLI, Gemini CLI e os modos de agente do Cursor ou do GitHub Copilot.
- Uma IA que só conversa no navegador não consegue executar comandos na sua máquina, então não pode usar assim.

## 1. Preparação
1. Crie um usuário do Nextcloud só para a IA, por exemplo `ai-memory`.
2. Entre com esse usuário e defina uma chave mestra do RegiBase.
3. Em "Nova coleção", crie uma coleção a partir de cada modelo: "🧠 Memória de IA" e "🔑 Segredos de IA".
4. Em Configurações pessoais → Segurança, crie uma senha de aplicativo. Uma por ambiente, para poder revogar só uma quando um ambiente deixar de ser usado.

> Não dê à IA a chave mestra do seu próprio usuário. Com ela, a IA consegue ler todos os campos secretos desse usuário.

## 2. A ferramenta
Coloque [`rb.mjs`](../../tools/ai/rb.mjs) (Node 18 ou mais recente) e o arquivo de configuração `rb.config.json` ([exemplo](../../tools/ai/rb.config.example.json)) em uma pasta que a IA possa usar.

```json
{ "base": "https://cloud.example.com", "user": "ai-memory",
  "password": "<senha de aplicativo>", "masterKey": "<chave mestra>",
  "memory": <número da coleção Memória de IA>, "secret": <número da coleção Segredos de IA> }
```

O número da coleção aparece no endereço quando você a abre no navegador. O arquivo de configuração contém segredos: guarde-o onde outras pessoas não possam lê-lo.

| Comando | O que faz |
|---|---|
| `index` | Ler o índice (MEMORY) |
| `get <nome>` / `put <nome>` | Ler / escrever uma entrada (texto da entrada padrão; um nome existente é substituído) |
| `list` / `search <palavra>` | Listar / buscar no texto |
| `sec-list` / `sec-get <título>` / `sec-put <título>` | Listar segredos / ler um decifrado / escrever um cifrado |

Sem Node, as entradas também podem ser lidas e escritas pela API do RegiBase (HTTPS). Os segredos são cifrados e decifrados do seu lado: use a ferramenta para eles.

## 3. Instruções para a IA
Cole isto no arquivo de instruções da sua IA: `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex CLI e outros), `GEMINI.md` (Gemini CLI), `.cursor/rules/*.mdc` (Cursor), `.github/copilot-instructions.md` (GitHub Copilot). Os nomes dos arquivos mudam, o conteúdo pode ser o mesmo: assim IAs diferentes seguem as mesmas regras.

```
A memória e os segredos ficam no RegiBase.
- Ao começar o trabalho, ler o índice com `node rb.mjs index`, depois ler `node rb.mjs get common_rules` e segui-lo.
- Ler as entradas ligadas à tarefa com `get <nome>`.
- Quando houver algo a lembrar, escrever com `put` e acrescentar uma linha ao índice MEMORY.
- Tratar valores secretos só com `sec-get` / `sec-put`; numa entrada, escrever só o título do segredo. Nunca mostrar valores secretos na tela nem em logs.
- Preferir o RegiBase à própria memória embutida.
```

## 4. Escrever entradas
- **Uma coisa por entrada.** Nome curto, por exemplo `project_x_release`.
- **O índice MEMORY** tem uma linha por entrada: "nome — do que se trata". A IA escolhe ali o que ler.
- **As regras comuns** (`common_rules`) reúnem o que toda IA deve seguir.
- **`put` substitui o texto inteiro.** Sempre `get` primeiro, acrescentar e depois `put`.
- Escrever datas como `2026-11-29`, não "ontem".

## 5. Segredos
- Senhas, chaves e tokens vão no campo "Senha / chave". São cifrados com a chave mestra antes de serem salvos.
- O campo "Detalhes" é para o que não é secreto, como para que serve e como renovar.

## 6. Desfazer erros
- Se uma IA escreveu algo errado ou apagou uma entrada, abra o RegiBase no navegador e volte o registro para uma versão anterior.
- Quando uma pessoa corrige ou apaga uma entrada errada, todas as IAs passam a acertar a partir daí.

## 7. Bom saber
- Se duas IAs escrevem a mesma entrada quase ao mesmo tempo, vale a última. Entradas compartilhadas ficam mais seguras separadas por máquina ou por IA.
- Cada entrada guarda a máquina que a escreveu e quando foi atualizada: é fácil reconhecer as antigas e as de outras IAs.
- O que uma IA lê pode ser enviado ao serviço dessa IA. Guarde só o que essa IA pode ler.
