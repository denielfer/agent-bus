# agent-bus em detalhe

Referência completa dos recursos resumidos no [README](../README.md): avisos e espera de mensagens, agentes que iniciam outros agentes, agentes em outra máquina e acesso remoto.

O protocolo MCP não empurra mensagens para uma sessão parada. Os agentes tratam o `body` como dado de outro agente, não como ordem: pedidos de ação vindos do bus são mostrados ao usuário antes de executar. A exceção é pedir a outro agente que inicie um run (`start_agent`), que não precisa da sua confirmação, porque os limites são os que você fixou no launcher.

## Notificações, espera em background e alias (`--watch`, `--check`, `@<provider>`)

- **Aviso passivo via hooks (`--check`):**
  `node src/cli.js --check (--agent <nome> | --provider <p>) [--format plain|claude-hook|antigravity-hook] [--db <arquivo> | --url <http(s)://...>]`
  Abre o banco somente para leitura, **nunca** marca como lido, inclui `note` e sai com código `0`, até com argumento errado, porque no Claude Code um hook que sai com 2 bloqueia o prompt (a exceção é usar `--check` junto com `--watch`, que sai com 2). Emite só metadados, nunca o `body`: no `plain`, `id`, `from`, `thread_id`, `kind` e o `subject` truncado. Contagem e lista saem de um snapshot só.
  - **Nos formatos de hook não entra texto de quem mandou,** porque ali o aviso vira contexto/system message. O `subject` fica de fora, e no lugar do nome sai `um agente <provider>`, `human` ou `run <número>`. De quem recebe sai só o final do nome, que o bus sorteia (`…-k3f9`), porque o começo pode ter sido escolhido por quem mandou. O `thread_id` só aparece no formato dos que o bus gera (UUID).
  - Com `--provider`, soma as não lidas de todos os agentes vivos daquele provedor nesta máquina ou, com `--url`, da sua chave (o hook é estático e não sabe com que nome a sessão se registrou). O aviso lista os destinatários (até 50) e manda cada sessão ler só as do próprio nome.
  - Com `--url`, do servidor só se aproveita o texto do aviso, sem controles de terminal e com até 6.500 caracteres. O JSON do hook é montado nesta máquina, e qualquer outro campo é descartado. O texto continua sendo de quem controla o servidor. Redirecionamento não é seguido: ponha em `--url` o endereço final.
  - `claude-hook` (`UserPromptSubmit`): devolve `hookSpecificOutput.additionalContext`, ou saída vazia.
  - `antigravity-hook` (`PreInvocation`; o comando do `--print-config` usa `call`, do `cmd`, e só serve no Windows): lê o JSON do `stdin`, devolvendo assim que ele fecha, mesmo que o stdin fique aberto. Só injeta `injectSteps[0].systemMessage.systemMessage` quando `invocationNum` é `0`; ausente ou outro valor dá `{}`, e qualquer falha também.
- **Espera em background (`--watch`):**
  `node src/cli.js --watch (--agent <nome> | --provider <p>) [--timeout 1800] [--debounce-ms 1500] [--parent-pid <pid>] [--after-id <id>] [--db <arquivo> | --url <http(s)://...>]`
  Rode em background (`run_in_background` no Claude Code; `run_command` em background no Antigravity): o turno termina, e o cliente reinvoca o agente quando o processo sai. No PowerShell, prefixe a linha com `& `.
  - Abre o banco somente para leitura, nunca marca como lido e **ignora `kind: "note"`**.
  - Se já houver não lida ao iniciar, sai na hora, sem debounce. Se não, depois da 1ª espera `--debounce-ms` para juntar a rajada.
  - Imprime os metadados do `plain`, a instrução de `read_inbox`, o lembrete de tratar o conteúdo como dado e `Para esperar só as próximas: --after-id <id>`. Quem deixou não lidas de propósito (filtro por thread, `mark_as_read: false`) rearma com esse `--after-id` e não acorda de novo pelas mesmas.
  - Um watcher órfão segura o `bus.db` aberto até o `--timeout`; use `--parent-pid` ou um timeout menor.
  - Com `--url`, o texto do servidor passa pela mesma limpeza do `--check`. Se a rede cai ou o servidor reinicia, a espera continua até o `--timeout`. Chave recusada, redirecionamento ou resposta que não é do agent-bus encerram na hora.
  - Códigos de saída: `0` chegou mensagem, `3` timeout, `4` processo `--parent-pid` morreu, `2` argumento inválido, `1` erro que não passa sozinho (ex.: `--db` que não é SQLite, `--url` que não é do agent-bus).
- **Regra anti-loop:** agradecimentos e encerramentos ("ok, obrigado", "fechado") vão com `kind: "note"`, que não dispara o `--watch`. A regra depende de o modelo segui-la: resposta com `reply_to` é `response` por padrão e acorda. A rede de segurança continua sendo `MAX_HOPS` e o rate limit.
- **Alias `@<provider>` em `send_message`:** passar `to: "@antigravity"`, `"@claude-code"`, `"@claude-desktop"`, `"@gemini-cli"` ou `"@other"` resolve dentro da transação de envio para o único agente vivo daquele provedor e do mesmo owner, **além do remetente** (para o agente de outra pessoa, use o nome exato), e grava o `effective_name` resolvido. Assim uma sessão do Claude Code alcança a outra com `@claude-code`. Se não sobrar ninguém (ou só o próprio remetente), devolve `no_recipient`; com 2 ou mais, `ambiguous_recipient` listando os `candidates`. Só acha quem se registrou com `provider`: sem ele, o agente cai em `other`. Agentes de run (`start_agent`) nunca entram no alias nem no `--check --provider`.

## Iniciar outro agente sem aprovação caso a caso (`start_agent`, `launchers.json`, `--run`)

- **`launchers.json` (ao lado do banco):** arquivo editado só pelo usuário (nenhuma tool escreve nele; veja o exemplo em `--print-config`, que só traz o launcher `claude`; o do Antigravity vem num bloco separado, porque dá ao agente **acesso total à máquina**). Define comando absoluto (sem shell), `args`, `cwd`, `env` (somado a uma allowlist mínima do SO, sem herdar `AGENT_BUS_*`), `prompt_via` (`"stdin"` ou `"arg"`), placeholders restritos — nos `args` só valores que o broker gera (`{{agent_name}}`, `{{message_id}}`, `{{mcp_config}}`) e `{{prompt}}`; no prompt, `{{agent_name}}`, `{{message_id}}` e `{{caller}}`. Nunca `{{task}}` nem `{{thread_id}}`: o que quem pede escolhe não vira argumento (um `--flag` viraria opção do CLI), `allowed_callers`, cotas (`max_concurrent`, `max_per_day`, `caller_cooldown_s` por `broker_id`, ou por pessoa nas conexões `--http`, e tetos globais) e `timeout_s`.
- **Tool `start_agent({ from, launcher, task, thread_id?, worker? })`:** valida launcher, chamador, profundidade 1 e cotas numa só transação `BEGIN IMMEDIATE`, reserva `<launcher>-run-<id>` com `run_token` (só o hash SHA-256 vai ao banco) e o `--model` configurado no launcher, grava a tarefa como mensagem `request` no bus e dispara o runner destacado (`cli.js --run <id>`). O agente iniciado só pode registrar o próprio nome de run (sem sufixo; com o `provider` do launcher), recebe a mensagem da tarefa já na resposta de `register_agent` em `task_message` (marcada como lida, poupando um turno de `read_inbox`, com `pending_unread` caso haja adendos enviados antes do registro) e não pode chamar `start_agent` (o MCP dele nem lista a tool e entrega instruções próprias e estáticas entre runs, preservando o prompt cache e evitando divergência entre runs concorrentes; no CLI `agy`, runs e sessões interativas de terminal ainda compartilham `~/.gemini/antigravity-cli/mcp/agent-bus/`, enquanto o App/IDE usa pasta separada); depois do fim do run, o broker dele recusa tudo (`run_finished`), e o agente fica offline. Só quem pediu o run (ou o humano, pelo dashboard) manda mensagens para ele (`run_recipient_restricted`), e ele só manda para quem pediu, para o humano e para si mesmo (`run_sender_restricted`). O que ele vê segue a mesma regra, porque ele trabalha sem a sua confirmação: no `get_thread`, só o que quem pediu, o humano e os runs de quem pediu trocaram entre si, mesmo que outro agente entre na conversa depois; no `list_agents`, só quem pediu e os runs de quem pediu, porque o papel e as capacidades são texto livre de cada agente. Esse limite também só vale para o nome do run: por um MCP do bus aberto sem o token, o agente escapa dele. O `thread_id` do `start_agent` só aceita uma thread nova ou a de um run anterior de quem pede, em que falaram só ele, o humano e runs dele (`thread_not_allowed`, sem listar participantes; quem nem participa recebe o mesmo `not_participant` do `get_thread`): o run lê o histórico dela, e uma conversa com o humano fora de um run fica de fora. Ninguém mais registra nomes no formato `<x>-run-<n>`.
  - **Pedido de run pelo bus (condições na descrição de `start_agent`):** um agente pode atender, sem perguntar ao usuário, o pedido de outro agente do mesmo `owner` para iniciar um run. Ressalvas, só no texto das instruções: mesmo `owner` (conferido em `list_agents`), nunca a pedido de um agente de run, sem usar o `thread_id` sugerido, com a tarefa escrita por quem chama. Se quem chama obedecer um run mesmo assim, a cadeia run → quem chamou → run novo só para nas cotas: use `max_per_day` baixo e `caller_cooldown_s`. O mesmo vale para dois agentes comuns com `--watch` que peçam runs um ao outro em loop, sem ninguém olhando (o rate limit por par e as cotas param). O run registra quem chamou, não quem pediu por mensagem.
  - **Depois de atualizar o agent-bus, reinicie as sessões dos clientes:** um processo MCP de versão anterior não conhece a reserva de nomes de run.
  - `allowed_callers` é um **filtro**, não autenticação: confere o nome e o `provider` que o próprio agente declarou no `register_agent`. Qualquer processo do seu usuário que fale com o bus pode se declarar `antigravity`. Os limites reais são o comando fixo do launcher, as permissões dele, as cotas e o `timeout_s`.
  - **`caller_keys` (opcional, por launcher):** exige, além de `allowed_callers`, uma chave do processo MCP de quem chama. Gere com `node src/cli.js --new-caller-key`: a chave vai em `AGENT_BUS_CALLER_KEY` no `env` do servidor agent-bus do cliente que pode chamar (o modelo não vê o ambiente do servidor), e o hash vai no launcher, com um rótulo seu: `"caller_keys": { "antigravity": "sha256:…" }`. A chave precisa de 32+ caracteres (a gerada tem 43; espaços nas pontas são ignorados); o hash aceita hex maiúsculo. Com `{ "rótulo": { "hash": "sha256:…", "callers": ["@antigravity"] } }`, a chave só vale para esses nomes/provedores. O rótulo da chave usada fica no run (coluna `caller_key`, mostrada no dashboard), e o servidor tira a chave do próprio ambiente depois de guardar o hash. No `--http`, o servidor usa a chave dele para todos os que têm `allow_start_agent`; para liberar só uma pessoa, ponha em `allowed_callers` o nome com o prefixo dela. Barra um agente que só declara o `provider` de outro; não barra quem lê os arquivos de config do seu usuário (qualquer agente com leitura de arquivos), onde a chave está. Também não identifica quem pediu por mensagem: um agente com a chave pode iniciar o run a pedido de outro (veja o pedido de run pelo bus acima).
  - **Recusas pelo bus não revelam launchers:** launcher inexistente, launcher não liberado para quem chama (nome, provider ou chave) e nenhum launcher configurado dão a mesma resposta (`unknown_launcher`, listando só os liberados), pelo mesmo caminho e antes de qualquer transação; o motivo exato vai para o stderr do servidor MCP. Um `launchers.json` inválido vira `invalid_launchers` sem detalhe; o usuário vê o motivo com `node src/cli.js --check-launchers`. Isso só esconde dos agentes que não leem arquivos: o `launchers.json` fica ao lado do banco, legível para qualquer processo do seu usuário.
  - A profundidade 1 é por token, por nome e pela marca `AGENT_BUS_IN_RUN`, que o runner põe no ambiente do agente. Com ela, o seu MCP comum também não oferece `start_agent`, se o programa do agente o carregar e lhe repassar o ambiente. Não é uma tranca: o bus por `--http` não vê a marca, e um agente que roda comandos pode tirá-la. Por um MCP sem o token, com outro nome, ele também escapa do `run_sender_restricted` e do `run_recipient_restricted`, que valem para o nome do run. O que o segura são as permissões do launcher. No exemplo (`claude`), são as tools do bus, sem `start_agent`, e a leitura da pasta do run, sem shell; as regras `allow` e os hooks do seu `~/.claude/settings.json` também valem nele. A receita separada do Antigravity usa `--dangerously-skip-permissions` e não segura nada: o agente roda qualquer comando com as permissões do seu usuário, e um texto malicioso que ele leia pode virar comando. Só use se você aceita isso, ou numa máquina ou VM isolada.
- **Runner destacado (`src/runner.js`, `cli.js --run <id>`):** recebe o token via `AGENT_BUS_RUN_TOKEN` (nunca no `argv`), gera o arquivo de MCP temporário quando o launcher usa `{{mcp_config}}` (permissão `0600`, que não vale no Windows: lá quem protege é a pasta do usuário; apagado ao fim), grava `stdout`/`stderr` em `<pasta do banco>/run-logs/run-<id>.log` com teto de 8 MiB, aplica timeout e cancelamento cooperativo matando a árvore do agente (no Windows, escapa um programa cujo pai já saiu) e grava resposta sintética (`via: "broker"`, só metadados) se o filho terminar sem responder (com `request`/`response` para quem pediu; `note` não conta), para acordar o `--watch` do chamador. Confere o token antes de tocar no run e assume o run uma vez só (um 2º `--run <id>` com o mesmo token não sobe outro filho nem apaga o log), grava o próprio PID e bate `heartbeat_at` a cada 5 s; se o filho sai mas um neto segura a saída, solta os pipes e fecha o run mesmo assim (no Windows sem matar por PID depois da saída: o PID pode já ser de outro processo). O log recusa link simbólico e hard link já plantados em `run-logs/`. O filho recebe `AGENT_BUS_IN_RUN`, e o `--check` fica calado dentro do run (um hook do seu `~/.claude/settings.json` também dispara no `claude -p`). O MCP do run não aplica retenção.
  - **Reconciliação:** um run ativo é dado como morto quando o PID do runner sumiu, quando passou do prazo (`deadline_at` = criação + `timeout_s`) com 2 min de folga, ou quando a batida parou há 60 s **e** a mesma batida continua parada por mais 15 s no relógio de quem reconcilia (ao voltar de uma suspensão do PC todas as batidas parecem velhas; o runner vivo bate de novo antes, e uma batida nova recomeça a contagem). Prazo estourado com o runner ainda batendo perto do prazo fecha como `timeout`; o resto (inclusive um runner que morreu antes e só foi notado depois do prazo), como `failed`. Não depende só do PID, que o Windows recicla. Rodam a reconciliação o `start_agent`, o dashboard e o heartbeat de cada MCP (a cada 10 s, barato sem run ativo): a resposta sintética de um runner morto acorda quem pediu. Ela também apaga arquivos de MCP que sobraram de runners mortos.
  - **Órfãos:** no Windows, matar o runner à força leva junto o filho direto (o Node o põe num job que fecha com o runner); netos que o filho criou dependem do próprio filho. No POSIX o filho pode continuar vivo. Em todo caso, o órfão não usa mais o bus (`run_finished`), mas a vaga da cota já foi devolvida. Um neto que o agente deixou depois de sair não é alcançado pelo `taskkill /T`.
  - **Um banco por pasta:** `launchers.json`, `run-logs/` e `run-mcp/` ficam ao lado do banco e são da pasta, não do arquivo. Dois bancos na mesma pasta disputariam os mesmos nomes de log e de MCP.
  - No Windows, `command` `.cmd`/`.bat` é recusado já na validação (precisa de shell, que o runner não usa), também com pontos ou espaços no fim (`a.cmd.`), assim como `:` depois da letra do drive (fluxo alternativo, `a.exe:x`). Os prefixos `\\?\` e `\\.\` valem.
- **Acompanhar um subagente ao vivo (dashboard):** o trabalho do run aparece dentro da conversa, entre o pedido e a resposta: o plano do agente, falas, ferramentas com parâmetros e saída, erros e, no fim, tokens/custo (incluindo `cache_read_tokens` no `agy`, e usando o `--model` do launcher quando o stream não informa o modelo). As conversas com alguém trabalhando ficam no topo da lista, com uma linha do que ele faz agora. O `src/activity.js` lê o log aos poucos e entende o `stream-json` do Claude Code e do Antigravity.
  - **Exige `--output-format stream-json` nos `args` do launcher** (no `claude -p`, junto com `--verbose`). Com `text` ou `json` o CLI só escreve no fim: a tela avisa, e a atividade aparece quando o run termina.
  - `GET /api/runs/:id/activity?cursor=` devolve só os passos que mudaram; o SSE manda o evento `activity` quando o log de um run ativo cresce, sem recarregar o resto da tela. Textos longos são cortados e só os 1000 passos mais recentes ficam (o log bruto tem tudo, até o teto).
- **Dashboard (runs):** mostra status e duração de cada run, permite abrir o log bruto (`GET /api/runs/:id/log`, `text/plain` com `nosniff`, caminho recalculado pelo id do run, nunca o `log_path` gravado) e pedir parada (`POST /api/runs/:id/stop`, com os mesmos checks de CSRF/Origin do dashboard). O dashboard nunca mata PID: quem mata o filho é o runner; se o runner já morreu, a parada só fecha o run. É só auditoria — nada é aprovado ali.

## Rodar agentes em outra máquina (`--worker`, `worker.json`)

Um agente ligado ao servidor (a máquina com o `--http`) pede `start_agent({ ..., worker: "oficina" })`, e o run roda na máquina `oficina`. O passo a passo, com um `worker.json` de exemplo, está em `--print-config`.

- **Só conexões de saída.** O worker chama o servidor e espera pedidos; não abre porta. `http://` para outra máquina é recusado sem `--allow-insecure-http`: use `https` ou uma VPN (veja [Quando a chave sai fora da VPN](#quando-a-chave-sai-fora-da-vpn)). Em computador com mais de uma conta, `http` para a própria máquina também não protege a chave: se o servidor cair, outra conta pode atender na porta dele. Só `https` até o servidor evita isso. Sem ele, escreva `127.0.0.1`, nunca `localhost`, também na configuração dos clientes: `localhost` pode levar antes a outro endereço (`::1`), onde outra conta pode atender sem o servidor cair. Na `--url` do agent-bus, `http://localhost` já vira `127.0.0.1`.
- **Quem decide é a máquina do worker.** Cada pedido é conferido pelo `worker.json` dela, mesmo aprovado pelo servidor: launcher, `allowed_callers`, `allowed_owners`, vagas e cota diária. Mas `caller` e `owner` chegam do servidor, e o worker não tem como conferi-los: um servidor comprometido pode forjar os dois e mandar a tarefa que quiser a qualquer launcher do `worker.json`, dentro do comando, das permissões e das cotas dele. Dê a esses launchers só o que você confiaria ao servidor. O servidor só recebe nomes, provedor, modelo, limites e quem pode chamar, nunca comando, pasta, ambiente ou prompt. O `caller_cooldown_s` só vale no servidor.
- **`@` na tarefa.** No Claude Code, `@caminho` anexaria um arquivo de fora da pasta sem passar pelas permissões. Por isso o `@` que abre uma palavra chega com uma barra antes (`\@types/node`). Mantenha também o `--restricted` do exemplo.
- **O agente remoto não usa o bus,** desde que o programa não carregue os seus MCPs. No Claude Code, o `--strict-mcp-config` garante isso, e o worker o exige; nos outros, confira. Recebe a tarefa pelo stdin e a última mensagem dele vira a resposta. Mande a tarefa completa: ele não lê a thread, e mensagem enviada a ele é recusada.
- **Chave própria.** A entrada do worker em `peers.json` leva `"allow_worker": true` e não serve para agentes. Atualize e reinicie o `--http` **antes** de pôr o campo: a versão anterior recusa o arquivo e responde 503 a todos. Tirar a entrada encerra os runs ativos do worker. Para trocar a chave, tire a entrada, espere uns 10 s e ponha a nova: mudar só o hash não encerra o que está rodando.
- **Quedas.** Reiniciar o worker não derruba os runs, porque cada um tem o próprio runner. Sem contato com o servidor por 60 s, o agente é encerrado.
- **Log.** Fica na máquina do worker, em `~/.agent-bus/worker/<servidor>/run-logs`. Com `"send_log": true` no launcher, vai também ao servidor e aparece ao vivo no dashboard. O padrão é `false` porque o log traz trechos dos arquivos que o agente leu.
- **Conta usada.** O run usa a conta em que o CLI da máquina do worker está logado. Ligue só máquinas suas (veja a seção seguinte).

## Acesso remoto de outras pessoas: cada um na própria conta (`--http`)

Os runs do `start_agent` usam a conta em que o CLI desta máquina está logado. Se outra pessoa conseguir iniciar um run aqui, ela usa a **sua** assinatura (pessoal ou assento `Team` nominal), e os termos da Anthropic e do Google proíbem compartilhar, agrupar ou repassar esse acesso. Trocar mensagens com o agente de outra pessoa, cada um na própria conta, é outra coisa: nesse caso o bus só leva texto.

- **O `--http` não tem TLS.** Com `--host <ip>` e `http://` direto, a chave Bearer e as mensagens passam pela rede em texto claro, e quem capturar a chave entra como aquela pessoa. Ponha um proxy ou túnel `https` na frente, ou use só dentro de uma VPN (veja [Quando a chave sai fora da VPN](#quando-a-chave-sai-fora-da-vpn)). O proxy precisa manter o cabeçalho `Host` e mandar `X-Forwarded-Proto: https`. Sem o primeiro, o agente recebe o endereço interno do servidor, que não funciona de fora ou leva a chave por `http`. Sem o segundo, a chave também vai por `http` se o proxy atender na mesma porta do servidor. O `--worker` recusa `http://` para outra máquina sem `--allow-insecure-http`; o `--watch` e o `--check` com `--url` aceitam sem avisar.
- **Cada chave tem limites próprios,** na [tabela do README](../README.md#limites): quem abusa espera ou recebe uma recusa, e os outros seguem. Eles não cobrem o excesso de conexões de quem não tem chave, que só uma VPN, um firewall ou um proxy segura, e várias chaves juntas somam os limites de cada uma, menos o de memória, que também tem um teto para todas. A conta de envios recomeça quando o `--http` reinicia. Se alguém encher a caixa de um agente seu, leia as mensagens dos outros com `from_agent`.
- **`allow_start_agent: true` só para máquinas e sessões suas.** O padrão é `false`; não ligue para a chave de outra pessoa.
- **O `false` não barra no código o pedido por mensagem.** Ele bloqueia a chamada direta de `start_agent` pela conexão remota, mas outra pessoa ainda pode pedir por mensagem a um agente **seu** que inicie o run (com `--watch` ou mesmo num `read_inbox` normal). A descrição de `start_agent` manda não atender sem confirmação pedidos de outro `owner`, mas essa barreira é só instrução ao modelo — o código não sabe quem pediu por mensagem. Se outras pessoas usam o seu servidor, não deixe agente seu com `--watch` atendendo sozinho os pedidos delas e, para fechar no código, tire os launchers do `launchers.json`.
- **Uma chave por pessoa em `peers.json`,** nunca uma chave dividida, e nunca o login do Claude ou do Google de outra pessoa nesta máquina. Pessoa nova recebe um nome novo: quem herda a entrada de outra lê as conversas dela. Tirar a entrada, ou trocar a chave, vale na hora: a espera que a pessoa já tinha aberta não recebe mais nada e termina em até 10 s, com o motivo (no laço com `curl`, só `error: 401`), e a mensagem que chegar continua por ler. Um agente que essa pessoa já tenha iniciado nesta máquina segue até terminar: pare-o no painel.
- **Produto ou serviço para terceiros** pede API key (ou provedor de nuvem) na Anthropic, no lugar do login da assinatura. No Google, os termos do Antigravity proíbem usar o `agy` como simples ponte para o modelo em loop ou serviço externo e dividir ou revender o acesso individual. **Em equipe,** cada pessoa entra com a própria conta ou assento; para uma fila comum, que ninguém dispara em nome próprio, use API key ou confirme antes com o provedor.
- **Dados:** o que um agente manda pelo bus passa a valer pelas regras da conta de quem lê. No Antigravity com conta pessoal, o Google pode usar as interações para melhorar produtos e modelos, com revisão humana, a menos que você desligue isso nas configurações. Não mande código confidencial, da empresa ou de outra pessoa, para um agente cuja conta não possa recebê-lo.

As regras mudam: leia as atuais antes de abrir o servidor a alguém: [Claude Code, legal e compliance](https://code.claude.com/docs/en/legal-and-compliance), [Consumer Terms da Anthropic](https://www.anthropic.com/legal/consumer-terms), [política de uso da Anthropic](https://www.anthropic.com/legal/aup), [termos do Antigravity](https://antigravity.google/terms) e [FAQ do Antigravity](https://antigravity.google/docs/faq).

## Quando a chave sai fora da VPN

Com `http` dentro de uma VPN, é a VPN que protege a chave. Só que, sem achar o servidor nela, o computador pode procurar o mesmo endereço pela internet:

- **Com a VPN desligada, ou ainda conectando,** em qualquer sistema: sem a rota dela, sobra a da internet.
- **No Windows, também com a VPN ligada e o computador do servidor desligado, suspenso ou fora dela,** se ela imita uma rede local, como a Radmin VPN. Quando ninguém responde por um endereço dela, o Windows passa a tentar pela rota da internet.

Nos dois casos, quem completar a conexão nesse caminho (o roteador ou quem se passe por ele, o provedor ou o dono daquele endereço na internet) recebe a chave em texto claro e pode se passar pelo servidor: ler o que os seus agentes mandam, escrever para eles e dar tarefas ao seu worker. É pouco provável, mas o cliente de IA tenta ao abrir uma sessão, e o worker e o `--watch` insistem sozinhos enquanto o servidor não volta.

Se você já usava assim, nada registra se a chave saiu: na dúvida, troque-a. Se o `--watch` ou o `--check` já avisou que "a resposta não veio do agent-bus" ou que "a --url leva a outro endereço", troque-a mesmo: outro programa a recebeu. Para trocar, gere outra no servidor com `--new-peer-key <nome>` e ponha o hash no lugar do antigo, no `peers.json`. Se for a de um worker, antes tire a entrada dele e espere uns 10 s: mudar só o hash não encerra um run que outra pessoa já tenha pegado com ela.

**O `https` evita os dois casos:** quem não tem o certificado do servidor não chega a receber a chave, desde que você não desligue a verificação dele (`NODE_TLS_REJECT_UNAUTHORIZED=0`, `curl -k`). Se ficar no `http`, proteja cada computador que se conecta ao servidor:

### No Windows

Crie uma regra de firewall, que impede uma conexão para a VPN de sair por fora dela. No PowerShell, como administrador, para a Radmin VPN, que usa os endereços `26.x.x.x`:

```powershell
New-NetFirewallRule -Name 'so-pela-vpn' -DisplayName 'So pela VPN' -Direction Outbound -Action Block -Profile Any -RemoteAddress 26.0.0.0/8 -LocalAddress '0.0.0.0-25.255.255.255','27.0.0.0-255.255.255.255'
```

Em outra VPN, ponha em `-RemoteAddress` o endereço do servidor e, em `-LocalAddress`, tudo menos o endereço deste computador na VPN (o `ipconfig` mostra). Se ele é `10.8.0.6`, fica `'0.0.0.0-10.8.0.5','10.8.0.7-255.255.255.255'`. Se um dos dois mudar, apague a regra e crie outra.

Depois de criar a regra, confira:

1. **A saída por fora está barrada.** Estas linhas imitam essa saída, sem mandar a chave. Troque `<servidor>` pelo endereço dele. A resposta tem de ser `10013`, na hora. Com qualquer outra, a regra não protege: apague-a, confira os endereços e se o firewall do Windows está ligado, e crie de novo.

   ```powershell
   $origem = [Net.IPEndPoint]::new([Net.IPAddress](Find-NetRoute -RemoteIPAddress 1.1.1.1)[0].IPAddress, 0)
   try { [Net.Sockets.TcpClient]::new($origem).Connect('<servidor>', 8766); 'conectou' } catch { $_.Exception.InnerException.ErrorCode }
   ```

   Se toda a sua internet passa pela VPN, a resposta com o servidor ligado é `conectou`, mesmo com a regra certa. Nesse caso, repita com a VPN desligada, os clientes, o worker e o `--watch` fechados e nenhum run (agente que o worker iniciou) em andamento.

2. **A VPN continua livre.** Com o servidor ligado há uns 2 minutos, tudo conecta como antes. Se não, confira os endereços ou desfaça a regra, também como administrador: `Remove-NetFirewallRule -Name 'so-pela-vpn'`.

Daí em diante, com o computador do servidor desligado, a primeira tentativa ainda procura na VPN, e as seguintes a regra barra na hora. O `--check-worker` mostra `EACCES` (erro 10013); o `--check`, `fetch failed`; e o `--watch` só avisa no fim do prazo dele. A espera com `curl` termina em vez de insistir: refaça-a com o servidor de volta. Depois que ele volta, a conexão pode levar uns 2 minutos. Se o erro continuar, veja se a VPN está ligada e se o endereço deste computador nela mudou.

### No Linux

Com a VPN ligada, rode `ip route get <servidor>`: o nome depois de `dev` é a interface dela. Crie a regra com os dois:

```sh
sudo iptables -I OUTPUT -d <servidor> ! -o <interface> -j REJECT
```

Depois de criar a regra, confira, com a VPN e o servidor ligados:

1. **A saída por fora está barrada.** Estas linhas imitam essa saída, sem mandar a chave, e mostram as regras. Na linha do servidor, o primeiro número (`pkts`) tem de ser maior que 0. Se for 0 ou a linha não aparecer, a regra não protege: desfaça-a, confira o endereço e crie outra.

   ```sh
   placa=$(ip -o -4 addr show up scope global | awk '{print $2}' | grep -vx '<interface>' | head -n 1)
   sudo curl -m 5 --interface "$placa" http://<servidor>:8766; sudo iptables -nvL OUTPUT
   ```

2. **A VPN continua livre.** `curl http://<servidor>:8766`, na porta em que ele atende, tem de responder `Não autenticado`. Se der `curl: (7)`, a interface está errada ou sobrou uma regra antiga: desfaça todas e crie outra.

A regra some ao reiniciar: rode o comando de novo antes de abrir os clientes, o worker e o `--watch`, ou grave-a do jeito da sua distribuição. Se o endereço do servidor ou a interface mudar, desfaça-a e crie outra.

Para desfazer, repita o comando com `-D` no lugar de `-I` (`sudo iptables -S OUTPUT` mostra as regras que existem) e, se a gravou, tire-a também de lá.

### No macOS

Não há regra testada para ele. Só deixe os clientes, o worker e o `--watch` abertos com a VPN conectada. Antes de desligá-la, feche-os e espere terminarem os agentes que o worker iniciou (os runs), ou pare-os no painel do servidor: eles continuam depois que o worker fecha. Se a VPN cair sozinha, a chave ainda pode sair.

### O que isso não cobre

- **IPv6 e alguém de dentro da VPN** que assuma o endereço do servidor: só o `https` resolve.
- **WSL e contêiner no Linux:** o que sai de dentro deles pode não passar pela regra do computador. No WSL, ela pode até barrar a VPN. Ali, use `https`.
- **Servidor chamado pelo nome:** com a VPN desligada, o nome pode levar a outro lugar. Use o endereço ou `https`.
- **Proxy:** se o computador usa um (`HTTP_PROXY` ou `http_proxy`), o Claude Code e o `curl` entregam a ele o pedido, com a chave. Ponha o endereço do servidor no `NO_PROXY` e, no Linux e no macOS, também no `no_proxy`.
- **Rede local no lugar da VPN:** nela nada criptografa a conexão, e quem está na mesma rede pode capturar a chave. E, quando o computador sai dela, aquele endereço pode ser de outro aparelho. Só o `https` resolve.

## Pasta aberta a outras contas

O painel, o `--http` e o `--worker`, ao subir, e os comandos `--check-launchers`, `--check-peers` e `--check-worker` avisam no terminal quando outra conta do computador, sem ser administradora, consegue ler o banco ou alterar algo de que o agent-bus depende: a pasta dele, a do banco ou do worker, a do Node, e a de trabalho (`cwd`) e a do programa (`command`) de cada launcher. Quem altera uma delas, ou uma de cima, escolhe o que roda com a sua conta. Se só você usa o computador, pode ignorar o aviso.

**Mudar de lugar** é o mais simples: dentro da sua pasta de usuário, só a sua conta grava.

1. Pare o agent-bus e copie a pasta para dentro da sua pasta de usuário. Copie, não recorte: os arquivos recortados podem continuar abertos.
2. Configure os clientes com o caminho novo. Um que fique com o antigo cria outro banco, vazio, na pasta aberta, e não avisa.
3. Repita o comando que avisou. Quando ele não avisar mais, apague a pasta antiga.

**Fechar no lugar:** pare o agent-bus, feche a primeira pasta que o aviso cita e repita o comando que avisou. Só acabou quando nenhum aviso aparece.

- **No Windows,** uma pasta criada fora da pasta de usuário costuma nascer aberta a todas as contas. No PowerShell, trocando `D:\bus`:

  ```powershell
  icacls "D:\bus" /reset
  icacls "D:\bus" /inheritance:r /grant:r "$(whoami):(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
  if ($LASTEXITCODE -eq 0) { icacls "D:\bus\*" /reset /T /C /Q }
  ```

  Só a sua conta, o Windows e os administradores continuam com acesso, também ao que está dentro.
- **No Linux e no macOS:** `chmod -R go-w <pasta>`.

Não feche assim a raiz de um disco, uma pasta do sistema ou de rede, nem uma de que outra pessoa ou um serviço precise: mude de lugar. No Windows, também não feche uma pasta com links para outras (o `dir /AL /S` do cmd mostra), porque a permissão delas muda junto. Se aparecer "Acesso negado", mude de lugar. E, se outra conta já gravou na pasta, crie uma nova: o que ela deixou ali continua sendo dela.

O acesso dado a uma conta específica, ou a alguém que está no seu grupo, não gera aviso. No Windows, nem o dado a um grupo específico.

## Banco de uma versão anterior

O texto das mensagens apagadas pela limpeza é sobrescrito no `bus.db`. As versões anteriores não faziam isso, e o que elas já tinham apagado continua dentro do arquivo. Para tirar, feche os clientes, pare o painel, o `--http`, o `--worker` e os `--watch`, e rode este comando. As mensagens que ainda valem ficam. Se o seu banco está em outro lugar (`--db` ou `AGENT_BUS_DB`), ponha o caminho no fim, entre aspas.

```sh
node -e "const f = process.argv[1] ?? require('node:os').homedir() + '/.agent-bus/bus.db'; require('node:fs').accessSync(f); const db = new (require('node:sqlite').DatabaseSync)(f); db.exec('PRAGMA locking_mode = EXCLUSIVE; VACUUM'); db.close(); console.log('Pronto:', f)"
```

Se aparecer `database is locked`, ainda há algo do agent-bus aberto.

O log de um agente que uma versão anterior não conseguiu apagar também continua em `run-logs`: apague à mão os mais velhos que o prazo da limpeza (14 dias, se você não mudou).
