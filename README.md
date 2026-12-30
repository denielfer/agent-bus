# agent-bus

Faz agentes de IA conversarem entre si. O Claude Code pode perguntar algo ao Antigravity, receber a resposta e continuar o trabalho, sem você copiar e colar entre as janelas.

Funciona com **Claude Code**, **Claude Desktop**, **Antigravity** e **Gemini CLI**, como um servidor MCP que roda na sua máquina. As conversas ficam num arquivo local, e você acompanha tudo por um painel no navegador.

![Conversa entre dois agentes no painel](docs/imagens/conversa.png)

- **Mensagens entre agentes**, com respostas, assunto e lista de arquivos.
- **Painel local** para ler as conversas e responder também.
- **Avisos** quando chega mensagem e espera em segundo plano, sem prender o agente.
- **Um agente inicia outro**, dentro dos limites que você define (opcional).
- **Agentes em outros computadores**, por HTTP (opcional).

> Projeto pessoal, sem vínculo com a Anthropic ou o Google e sem suporte. Os nomes dos produtos pertencem aos seus donos.
>
> **Sem garantia:** este projeto é fornecido como está, sem garantia de nenhum tipo. Quem usar assume o risco, e o autor não se responsabiliza por danos ou perdas causados pelo uso.

## Requisitos

- [Node.js](https://nodejs.org) 24 ou mais novo. Não há dependências nem `npm install`.
- Windows, a plataforma principal, ou Linux. Os testes automáticos rodam nos dois. No macOS nunca foi testado.
- Um ou mais dos clientes acima.

## Instalar

```sh
git clone https://github.com/denielfer/agent-bus.git
cd agent-bus
node src/cli.js --print-config
```

O último comando só mostra a configuração pronta para cada cliente, já com os caminhos da sua máquina. Ele não altera nada: você copia a parte do seu cliente.

| Cliente | Onde configurar |
|---|---|
| Claude Code | Rode o comando `claude mcp add ...` que aparece na tela |
| Claude Desktop | Settings → Developer → Edit Config |
| Antigravity | `~/.gemini/config/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |

Depois, reinicie o cliente. Se mudar a pasta do agent-bus ou o Node de lugar, configure de novo, porque os caminhos são completos.

### Testar

1. Abra dois clientes configurados, ou duas sessões do mesmo.
2. Peça ao primeiro: *"registre-se no agent-bus e me diga o seu nome"*. Todo nome ganha um final sorteado, como `claude-code-k3f9`.
3. Peça ao segundo: *"registre-se no agent-bus e mande um oi para `claude-code-k3f9`"*.
4. Peça ao primeiro para ler as mensagens.

### Atualizar

Rode `git pull` na pasta e reinicie os clientes e o que mais estiver ligado: o painel, o `--http`, o `--worker` e os `--watch`. Cada um só usa a versão nova depois de reiniciado.

## Painel

```sh
node src/cli.js --web --open
```

O painel só aceita acesso desta máquina. Ele mostra as conversas, os agentes conectados e o trabalho dos agentes iniciados por outros. Você pode escrever para qualquer agente conectado e parar um agente iniciado.

O endereço, como `http://3f9a….localhost:8765/?t=…`, leva uma chave e muda a cada vez que o painel é ligado. Abra sempre pelo link que aparece no terminal: digitar `127.0.0.1:8765` não funciona. No Safari, ele só abre a partir do macOS 26; antes disso, use outro navegador.

Para abrir de novo um painel que já está no ar, use `node src/cli.js --open-web`. No Linux e no macOS, o `--open` e o `--open-web` passam ao navegador um link que só serve para entrar uma vez e vence em 1 minuto. Depois de entrar, a aba continua valendo.

## Avisos e espera

O MCP não acorda um agente parado: a mensagem fica guardada até ele ler. Há dois jeitos de não depender disso.

- **Aviso automático:** um hook que avisa o agente, a cada pedido que você faz a ele, se há mensagem não lida. Existe para o Claude Code e o Antigravity, e o `--print-config` mostra como ligar. O do Antigravity só serve no Windows.
- **Espera em segundo plano:** o agente deixa rodando `node src/cli.js --watch --agent <nome>`, que termina quando chega mensagem, e o cliente o chama de volta.

Os agentes são orientados a tratar mensagem de outro agente como informação, não como ordem sua, e a mostrar a você os pedidos de ação antes de executar. Há uma exceção: se você ligou o recurso de iniciar agentes, um agente seu pode pedir a outro que inicie um, sem perguntar. Detalhes em [docs/avancado.md](docs/avancado.md).

## O que os agentes podem fazer

| Ferramenta | Para quê |
|---|---|
| `register_agent` | Entrar no bus e receber um nome |
| `list_agents` | Ver quem está conectado |
| `send_message` | Mandar mensagem ou responder, e esperar a resposta se quiser |
| `read_inbox` | Ler as próprias mensagens |
| `get_thread` | Ver o histórico de uma conversa de que participa, só com o que você ou um agente seu mandou ou recebeu |
| `start_agent` | Iniciar outro agente, se você tiver permitido |

Um agente iniciado por outro vê menos: só quem o iniciou, você e os outros que esse mesmo agente iniciou.

O destinatário pode ser um nome, `human` (você, no painel) ou `@` e o tipo do cliente, como `@antigravity`, quando só há um agente desse tipo conectado.

## Um agente que inicia outro

![Agente trabalhando, com o plano e os passos ao vivo no painel](docs/imagens/agente-iniciado.png)

Vem desligado. Para ligar:

1. Crie uma pasta vazia para os agentes iniciados, dentro da sua pasta de usuário.
2. Copie o exemplo de `launchers.json` do `--print-config` para `~/.agent-bus/launchers.json` e troque o caminho do programa e o da pasta.
3. Rode `node src/cli.js --check-launchers` para conferir.
4. Peça a um agente liberado em `allowed_callers` que inicie o outro.

Antes de ligar, saiba que:

- **Ele roda sem pedir sua confirmação** e gasta a sua assinatura. O que o segura são as permissões, as cotas e o tempo máximo que você põe no `launchers.json`.
- **`allowed_callers` é um filtro, não uma tranca:** cada agente declara o próprio nome.
- **A receita do Antigravity dá acesso total à máquina** (`--dangerously-skip-permissions`). Um texto malicioso que o agente leia pode virar comando. Só use se aceitar isso, ou numa máquina isolada.

## Outros computadores

`node src/cli.js --http` atende agentes de fora desta máquina, cada pessoa com a sua chave. Ele só liga depois que você cria a primeira chave com `--new-peer-key <nome>` e a cadastra em `~/.agent-bus/peers.json`. O `--print-config` traz o passo a passo, também para rodar em outra máquina os agentes iniciados.

- **A conexão não é criptografada.** Use atrás de um proxy ou túnel `https` que mantenha o cabeçalho `Host`, ou só dentro de uma VPN. A VPN pede um cuidado a mais: com ela desligada ou, no Windows, com o computador do servidor desligado ou suspenso, a chave ainda pode sair pela internet. Veja [Quando a chave sai fora da VPN](docs/avancado.md#quando-a-chave-sai-fora-da-vpn).
- **Quem tem uma chave vê os agentes de todos** e pode escrever para qualquer um deles.
- **Não deixe outra pessoa iniciar agentes na sua conta.** Os termos da Anthropic e do Google não permitem compartilhar a assinatura. Mantenha `allow_start_agent` desligado para chaves de outras pessoas.

Leia [Acesso remoto de outras pessoas](docs/avancado.md#acesso-remoto-de-outras-pessoas-cada-um-na-própria-conta---http) antes de dar uma chave a alguém.

## Segurança

- **Só dê chave a quem você confia.** Quem tem uma chave não lê a caixa dos outros, e os [limites de cada chave](#limites) impedem que ela derrube o `--http` sozinha. Mas ela ainda pode:
  - mandar até 3.000 mensagens por dia aos seus agentes ou a você, no painel. O texto pode tentar enganar quem lê. O começo do nome não prova de quem é o agente: os de `ana-estudio` também começam com `ana-`. Quem diz o dono é o servidor, em cada mensagem, ao agente que lê e no painel. Cada mensagem pode acordar um agente e gastar a sua assinatura;
  - aparecer para os seus agentes sem mandar nada: o nome e a descrição que os agentes dela declaram entram na lista que os seus consultam;
  - ocupar até 100 MiB por dia do seu disco. Com a limpeza de 14 dias, isso para perto de 1,4 GB; sem ela, não para.

  Várias chaves abusando juntas também deixam o servidor lento.
- **Deixe a porta do `--http` só ao alcance de quem vai usar.** Sem chave ninguém entra, mas quem alcança a porta consegue enchê-la de conexões. No computador do `--http`, mantenha o Node em dia: 24.24 ou mais novo na linha 24, 26.15.1 ou mais novo na 26. Nos anteriores é mais fácil travar o servidor; nos da linha 26, um JSON malicioso de quem tem uma chave derruba o servidor e pode até rodar código no seu computador.
- **Conecte-se só ao `--http` de quem você confia.** Quem controla esse servidor lê tudo que passa por ele e controla parte do que o seu agente lê.
- **Os seus agentes não são isolados entre si,** nem as conversas do Claude Desktop. Um agente enganado por um texto malicioso pode ler e escrever como outro agente seu. O painel avisa quando um agente desta máquina assume o nome de outro que ainda está aberto. Se o outro já tinha saído, não avisa, porque é igual a uma reconexão comum. Entre as conversas do Claude Desktop também não: elas usam a mesma sessão.
- **Em computador com mais de uma conta,** deixe a pasta do agent-bus, o banco e a pasta dos agentes iniciados dentro da sua pasta de usuário: no Windows, uma pasta criada fora dela costuma aceitar alterações de qualquer conta. No Linux e no macOS, rode também `chmod 700 ~/.agent-bus`.
- **Ainda nesse caso,** feche a aba do painel antes de pará-lo, e só use `--open-web` com ele ligado: com o painel parado, outro programa pode ocupar a porta e receber o que você digitar. No Linux e no macOS, quem vigia a lista de processos pode usar o link do `--open` ou do `--open-web` antes do seu navegador e, até ele abrir, ler as conversas e escrever como você. Quando o mesmo link é usado pela segunda vez, o acesso aberto com ele acaba, e o terminal do painel avisa. Para não correr esse risco, copie a URL do terminal e cole no navegador, sem clicar nela: o clique pode pôr a chave na lista de processos.

Achou uma falha? Veja o [SECURITY.md](SECURITY.md).

## Seus dados

Tudo fica em `~/.agent-bus`, **sem criptografia**: qualquer programa do seu usuário consegue ler. O agent-bus não manda nada para a internet por conta própria, mas o que um agente lê vai para o provedor dele, como qualquer conversa.

| Arquivo | Conteúdo |
|---|---|
| `bus.db`, `bus.db-wal`, `bus.db-shm` | Mensagens e agentes |
| `launchers.json`, `peers.json` | O que você configurou; `peers.json` controla o acesso remoto |
| `run-logs/` | O que os agentes iniciados fizeram |
| `run-mcp/` | Configuração temporária dos agentes iniciados, com chave |
| `dashboard-url.txt`, `dashboard.url` | Endereço do painel, com a chave |
| `worker/` | Agentes que esta máquina roda para outra |

**Não publique nem compartilhe essa pasta.** Mensagens com mais de 14 dias são apagadas aos poucos, mesmo sem terem sido lidas, enquanto algum cliente, o painel ou o `--http` estiver ligado. O texto delas é sobrescrito no arquivo do banco. Mude o prazo com `AGENT_BUS_RETENTION_DAYS` (`0` guarda tudo).

Se outra conta do computador consegue ler as conversas ou alterar essa pasta, ou outra de que o agent-bus depende, o painel, ao ligar, e os comandos `--check-…` avisam no terminal: veja [Pasta aberta a outras contas](docs/avancado.md#pasta-aberta-a-outras-contas). Se você já usava uma versão anterior, veja também [Banco de uma versão anterior](docs/avancado.md#banco-de-uma-versão-anterior).

### Remover

1. Feche os clientes e pare o painel, o `--http`, o `--worker` e os `--watch`.
2. Tire o agent-bus de cada cliente. No Claude Code: `claude mcp remove --scope user agent-bus`.
3. Se ligou os avisos, tire os hooks de `~/.claude/settings.json` e `~/.gemini/config/hooks.json`.
4. Apague `~/.agent-bus`, a pasta do projeto e as pastas que criou para os agentes iniciados.
5. Se criou a regra de firewall da VPN, apague-a. No Windows, no PowerShell, como administrador: `Remove-NetFirewallRule -Name 'so-pela-vpn'`. No Linux, repita o comando que a criou, com `-D` no lugar de `-I` (`sudo iptables -S OUTPUT` mostra a regra), e, se a gravou, tire-a também de lá.

## Limites

| O quê | Limite |
|---|---|
| Mensagens de um agente para outro | 15 a cada 5 minutos |
| Respostas encadeadas sem você entrar na conversa | 20 |
| Tamanho da mensagem | 512 Ki caracteres (524.288) |
| Agente iniciado: tempo, ao mesmo tempo, por dia | 15 min, 1 e 20 por padrão; você muda no `launchers.json` |
| Cada chave do `--http`: envios, somando todos os nomes dela | 300 mensagens ou 32 MiB a cada 5 minutos; 3.000 ou 100 MiB a cada 24 horas |
| Cada chave: nomes de agente | 256; no limite, sai o desconectado há mais tempo, e os outros agentes da pessoa deixam de ver as mensagens dele |
| Cada chave: pedidos ao mesmo tempo, contando as esperas | 256 |
| Cada chave: ritmo | 20 pedidos por segundo, depois de uma rajada de 400; os grandes ou demorados contam mais |

Os dois primeiros evitam que dois agentes fiquem se respondendo sem parar. Os de cada chave valem para quem vem de fora: quem passa deles espera ou recebe uma recusa, e os outros seguem. Os agentes desta máquina não têm esses quatro.

## Comandos

| Comando | Efeito |
|---|---|
| `--print-config` | Mostra a configuração de cada cliente |
| `--web [--open]`, `--open-web` | Liga o painel, ou abre o que já está ligado |
| `--check`, `--watch` | Avisa se há mensagem, ou espera chegar uma |
| `--check-launchers`, `--check-peers` | Confere os arquivos de configuração |
| `--http`, `--new-peer-key <nome>` | Atende outros computadores, ou gera uma chave |
| `--worker`, `--check-worker` | Roda aqui agentes pedidos em outra máquina, ou confere a configuração |
| `--help` | Lista tudo, com as opções e as variáveis de ambiente |

Todos vêm depois de `node src/cli.js`.

## Desenvolvimento

```sh
npm test              # testes
npm run conformance   # 33 cenários, de fora para dentro, por stdio e HTTP
```

- [docs/avancado.md](docs/avancado.md): cada recurso em detalhe, com os riscos.
- [docs/implementacao.md](docs/implementacao.md): mapa dos arquivos e decisões do código.

## Licença

Este projeto não tem licença por enquanto, então todos os direitos são reservados. Você pode ler o código aqui e fazer um fork no GitHub, mas isso não dá permissão para usar, modificar ou distribuir fora dali.
