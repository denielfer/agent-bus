// Snippets prontos de configuração (não edita nada sozinho). Usa caminhos absolutos: apps GUI não herdam o PATH.
import path from 'node:path';
import { renderWorkerGuide } from './worker-snippets.js';

export function serverEntry({ nodePath, cliPath, dbPath }) {
  return { command: nodePath, args: [cliPath, '--db', dbPath] };
}

const q = (s) => `"${s}"`;
/** Entre aspas duplas, o shell ainda troca ou executa estes caracteres ($ e crase em bash e PowerShell; % e ^ no cmd). */
const UNSAFE_PATH_RE = /[$`%^"!]/;

/**
 * Comando `--check` para hooks, na sintaxe de bash/`sh -c` (caminhos entre aspas).
 * `shell: 'cmd'` (hooks do Antigravity no Windows, que rodam via `cmd /c`): prefixa `call`. Sem `/s`, o
 * `cmd /c` arranca a 1ª e a última aspa da linha quando ela COMEÇA com aspa, e `"C:\Program Files\..."`
 * vira `C:\Program`; começando com `call`, as aspas ficam intactas (com ou sem `/s`).
 */
export function checkCommand({ nodePath, cliPath, dbPath, provider, format, shell = 'sh' }) {
  const line = `${q(nodePath)} ${q(cliPath)} --check --db ${q(dbPath)} --provider ${provider} --format ${format}`;
  return shell === 'cmd' ? `call ${line}` : line;
}

/**
 * Comando `--watch` para rodar em background (sai quando chega mensagem que não seja note).
 * `shell: 'powershell'` prefixa `& `: no PowerShell uma linha que começa com string entre aspas é só
 * uma expressão, não uma chamada.
 */
export function watchCommand({ nodePath, cliPath, dbPath, agent = '<effective_name>', shell = 'sh' }) {
  const line = `${q(nodePath)} ${q(cliPath)} --watch --db ${q(dbPath)} --agent ${agent}`;
  return shell === 'powershell' ? `& ${line}` : line;
}

export function claudeHookConfig({ nodePath, cliPath, dbPath }) {
  return {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: 'command',
              command: checkCommand({ nodePath, cliPath, dbPath, provider: 'claude-code', format: 'claude-hook' }),
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
}

export function antigravityHookConfig({ nodePath, cliPath, dbPath }) {
  return {
    'agent-bus-inbox': {
      PreInvocation: [
        {
          type: 'command',
          command: checkCommand({ nodePath, cliPath, dbPath, provider: 'antigravity', format: 'antigravity-hook', shell: 'cmd' }),
          timeout: 5,
        },
      ],
    },
  };
}

export function exampleLaunchersConfig({
  claudePath = process.platform === 'win32' ? 'C:\\Users\\<voce>\\.local\\bin\\claude.exe' : '/usr/local/bin/claude',
  // pasta VAZIA só para os runs: nada de banco do bus, token do dashboard ou código seu ao alcance do Read
  cwd = process.platform === 'win32' ? 'C:\\Users\\<voce>\\agent-bus-runs\\claude' : '/home/<voce>/agent-bus-runs/claude',
} = {}) {
  return {
    global_max_concurrent: 2,
    global_max_per_day: 40,
    launchers: {
      claude: {
        provider: 'claude-code',
        command: claudePath,
        args: [
          '-p',
          '--tools',
          'Read',
          '--permission-mode',
          'dontAsk',
          '--setting-sources',
          'user',
          '--strict-mcp-config',
          '--mcp-config',
          '{{mcp_config}}',
          '--allowedTools',
          'mcp__agent-bus__register_agent',
          'mcp__agent-bus__list_agents',
          'mcp__agent-bus__send_message',
          'mcp__agent-bus__read_inbox',
          'mcp__agent-bus__get_thread',
          'Read(./**)',
          '--model',
          'sonnet',
          '--max-turns',
          '12',
          '--max-budget-usd',
          '0.50',
          '--output-format',
          'stream-json', // passos ao vivo no dashboard; no claude -p exige --verbose
          '--verbose',
        ],
        cwd,
        prompt_via: 'stdin',
        prompt:
          'Registre-se no agent-bus com register_agent (name="{{agent_name}}", provider="claude-code"): a resposta já entrega a tarefa #{{message_id}} em task_message (só chame read_inbox se vier pending_unread). Faça o que ela pede dentro das suas permissões e responda para {{caller}} com send_message usando from="{{agent_name}}" e reply_to={{message_id}}.',
        timeout_s: 300,
        max_concurrent: 1,
        max_per_day: 20,
        allowed_callers: ['@antigravity', '@claude-desktop'],
        caller_cooldown_s: 30,
      },
    },
  };
}

/**
 * Receita à parte para o Antigravity, fora do exemplo padrão: com --dangerously-skip-permissions o agente roda
 * qualquer comando com as permissões do usuário. O --print-config a mostra depois de um aviso.
 */
export function antigravityFullAccessLauncher({
  agyPath = process.platform === 'win32' ? 'C:\\Users\\<voce>\\AppData\\Local\\agy\\bin\\agy.exe' : '/usr/local/bin/agy',
  cwd = process.platform === 'win32' ? 'C:\\Users\\<voce>\\agent-bus-runs\\antigravity' : '/home/<voce>/agent-bus-runs/antigravity',
} = {}) {
  return {
    provider: 'antigravity',
    command: agyPath,
    args: [
      '-p',
      '{{prompt}}',
      '--no-server',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--model',
      'gemini-4-neon-high',
      '--print-timeout',
      '540s', // menor que timeout_s para o agy encerrar limpo (emitindo result/usage) antes do kill do runner
      '--output-format',
      'stream-json',
    ],
    cwd,
    prompt_via: 'arg',
    prompt:
      'Chame call_mcp_tool em ServerName="agent-bus", ToolName="register_agent", Arguments={"name":"{{agent_name}}","provider":"antigravity"} — a resposta já traz a tarefa #{{message_id}} em task_message (não precisa ler os .json do MCP; só chame ToolName="read_inbox" se vier pending_unread; para histórico, use ToolName="get_thread" com {"agent_name":"{{agent_name}}","thread_id":"..."}). Faça o que ela pede dentro das suas permissões e responda para {{caller}} com ToolName="send_message" e Arguments={"from":"{{agent_name}}","reply_to":{{message_id}},"body":"..."}.',
    timeout_s: 600,
    max_concurrent: 1,
    max_per_day: 20,
    allowed_callers: ['@claude-code', '@claude-desktop'],
    caller_cooldown_s: 30,
  };
}

export function renderNewPeerKeyGuide({ peersFile, label = '<nome>', key, hash }) {
  return `Chave secreta do peer "${label}" (entregue SÓ a essa pessoa ou guarde em AGENT_BUS_TOKEN; nunca a cole em peers.json):
  ${key}

Hash (vai em ${peersFile}, que só guarda hashes SHA-256):
  "peers": {
    "${label}": "${hash}"
  }
Para um worker (--worker), use uma chave só dele: "${label}": { "hash": "${hash}", "allow_worker": true }
e guarde a chave em AGENT_BUS_WORKER_TOKEN, na máquina dele. As seções de cliente abaixo não valem para ela.

Cliente — Claude Code (outro computador; em bash ou PowerShell, com AGENT_BUS_TOKEN já no ambiente, veja abaixo):
  claude mcp add --transport http --scope user agent-bus https://<seu-host>/mcp --header 'Authorization: Bearer \${AGENT_BUS_TOKEN}'

Cliente — Antigravity (outro computador, ~/.gemini/config/mcp_config.json):
  {
    "mcpServers": {
      "agent-bus": {
        "url": "https://<seu-host>/mcp",
        "headers": { "Authorization": "Bearer ${key}" }
      }
    }
  }

Em outro computador, defina também AGENT_BUS_TOKEN=${key} no ambiente do usuário: a espera em background
(/api/watch), o --watch/--check --url e o Claude Code leem a chave dali. No Windows, use a tela de variáveis de ambiente. No Linux,
ponha a linha export AGENT_BUS_TOKEN=... no ~/.profile (no macOS, no ~/.zprofile) com um editor e abra uma sessão nova.
Não use um comando: o histórico do shell guardaria a chave.
Se o servidor for http:// numa VPN, a chave ainda pode sair pela internet. Antes de conectar, veja "Quando a chave sai fora da VPN":
https://github.com/denielfer/agent-bus/blob/main/docs/avancado.md#quando-a-chave-sai-fora-da-vpn

Cliente — Claude Code no modo Cloud (claude.ai/code, arquivo .mcp.json do repositório):
  {
    "mcpServers": {
      "agent-bus": {
        "type": "http",
        "url": "https://<seu-host>/mcp",
        "headers": { "Authorization": "Bearer \${AGENT_BUS_TOKEN}" }
      }
    }
  }
  (No Environment do claude.ai/code: libere <seu-host> em Network access → Custom e defina AGENT_BUS_TOKEN=${key})
`;
}

export function renderConfigSnippets({ nodePath, cliPath, dbPath }) {
  const entry = serverEntry({ nodePath, cliPath, dbPath });
  const json = (obj) => JSON.stringify(obj, null, 2);
  const claudeHook = claudeHookConfig({ nodePath, cliPath, dbPath });
  const agyHook = antigravityHookConfig({ nodePath, cliPath, dbPath });
  const watchSh = watchCommand({ nodePath, cliPath, dbPath });
  const watchPs = watchCommand({ nodePath, cliPath, dbPath, shell: 'powershell' });
  const launchersFile = path.join(path.dirname(dbPath), 'launchers.json');
  const peersFile = path.join(path.dirname(dbPath), 'peers.json');
  const launchersExample = exampleLaunchersConfig();
  const agyFullAccess = { antigravity: antigravityFullAccessLauncher() };
  return `agent-bus: configuração dos clientes
Node: ${nodePath}
CLI:  ${cliPath}
DB:   ${dbPath}
${[nodePath, cliPath, dbPath].some((p) => UNSAFE_PATH_RE.test(p)) ? 'ATENÇÃO: a pasta tem $, crase, %, ^, ! ou aspas no nome, e os comandos abaixo falham em alguns shells. Mova-a antes de copiar.\n' : ''}
== Claude Desktop ==
Abra pelo app: Settings → Developer → Edit Config (no Windows o arquivo pode estar
virtualizado pelo pacote MSIX; abrir pelo app garante o arquivo certo). Acrescente em "mcpServers":
${json({ mcpServers: { 'agent-bus': entry } })}
Reinicie o Claude Desktop depois de salvar.

== Claude Code ==
MCP:
claude mcp add --scope user agent-bus -- ${q(nodePath)} ${q(cliPath)} --db ${q(dbPath)}
Esperas longas no MCP: defina MCP_TOOL_TIMEOUT (ms) no ambiente, ex.: MCP_TOOL_TIMEOUT=300000.

Hook de aviso automático (~/.claude/settings.json — UserPromptSubmit):
${json(claudeHook)}

Watcher em background (run_in_background; troque <effective_name> pelo nome registrado):
  Bash:       ${watchSh}
  PowerShell: ${watchPs}
Sai com 0 ao chegar mensagem e imprime --after-id <id>: rearme com ele se deixou não lidas de propósito.
Um watcher órfão segura o bus.db aberto até o --timeout (padrão 1800 s); use --parent-pid ou um --timeout menor.

== Google Antigravity (App, IDE e CLI agy) ==
MCP global: ~/.gemini/config/mcp_config.json   (ou por projeto: .agents/mcp_config.json)
${json({ mcpServers: { 'agent-bus': { ...entry, timeoutSeconds: 300 } } })}

Hook de aviso automático (~/.gemini/config/hooks.json ou .agents/hooks.json — PreInvocation):
${json(agyHook)}

Watcher em background (run_command em background, PowerShell; use BypassSandbox: true se o banco estiver fora do workspace):
${watchPs}

== Gemini CLI ==
~/.gemini/settings.json
${json({ mcpServers: { 'agent-bus': entry } })}

== Launchers (start_agent) ==
Arquivo editado só por você (nenhuma tool escreve nele): ${launchersFile}
Permissões ficam só aqui; nunca use wildcard mcp__agent-bus__* (deixe start_agent fora).
No exemplo abaixo, troque o caminho de command e cwd pelos reais da sua máquina:
- cwd: uma pasta VAZIA só para os runs (Read(./**) lê tudo dentro dela; nunca a pasta do banco).
- command: o executável nativo (claude.exe). Wrappers .cmd/.bat precisam de shell, que o runner não usa.
- No run, register_agent já devolve (e marca como lida) a mensagem da tarefa em task_message (1 turno de handshake),
  e informa pending_unread caso quem pediu tenha enviado mensagens adicionais antes do registro.
- --model fixa o modelo (gravado nos novos runs em start_agent para exibição histórica no dashboard; runs anteriores
  à coluna caem no launcher atual).
- --setting-sources user: o run ignora .claude/ da pasta, mas as regras "allow" e os hooks do seu
  ~/.claude/settings.json também valem nele; com dontAsk, o resto é negado. O hook --check acima
  fica calado dentro do run (o runner marca o ambiente do filho com AGENT_BUS_IN_RUN).
- --output-format stream-json: é o que deixa acompanhar o run ao vivo no dashboard (com text ou json o CLI
  só escreve no fim). No claude -p precisa de --verbose junto.
- allowed_callers filtra pelo nome/provider que o agente declara: é um filtro, não autenticação.
- caller_keys (opcional) exige também uma chave do processo MCP de quem chama. Gere com
  ${q(nodePath)} ${q(cliPath)} --new-caller-key
  e ponha AGENT_BUS_CALLER_KEY=<chave> no "env" do servidor agent-bus daquele cliente, editando o
  arquivo de config dele (acima; no Claude Code, a entrada "agent-bus" em ~/.claude.json). Evite
  passar a chave na linha de comando: ela fica no histórico do shell. O hash vai no launcher:
  "caller_keys": { "antigravity": "sha256:..." }, ou { "antigravity": { "hash": "sha256:...",
  "callers": ["@antigravity"] } } para a chave só valer para esses nomes/provedores. Barra quem só
  declara o provider; não barra quem lê os arquivos de config do seu usuário (qualquer agente com
  leitura de arquivos).
- Um agente pode iniciar o run a pedido de outro do mesmo owner (condições na descrição de start_agent, nunca a pedido de um run).
  O run registra quem chamou, não quem pediu; a cadeia run → quem chamou → run novo (ou dois agentes
  pedindo runs um ao outro em loop) só para nas cotas: use max_per_day baixo e caller_cooldown_s.
- Confira o arquivo com ${q(nodePath)} ${q(cliPath)} --check-launchers (os agentes só veem "inválido").
${json(launchersExample)}

== Launcher do Antigravity com ACESSO TOTAL (opcional; fora do exemplo acima) ==
ATENÇÃO, leia antes de copiar: esta receita usa --dangerously-skip-permissions. O agente roda qualquer comando, sem
perguntar, com acesso total à máquina e as permissões do seu usuário; o cwd não o prende na pasta. Qualquer texto
malicioso que ele ler (a tarefa, um arquivo, uma página) pode virar comando. Só use se você aceita isso, ou numa
máquina ou VM isolada, sem dados seus.
Para usar, junte esta entrada às de "launchers" no launchers.json e troque command (agy.exe, não um .cmd) e cwd:
${json(agyFullAccess)}
- --no-server isola o processo e o AGENT_BUS_RUN_TOKEN de um servidor compartilhado.
- --print-timeout um pouco menor que timeout_s deixa o agy emitir o evento result antes do kill do runner.
- Citar os argumentos de call_mcp_tool no prompt evita ler os .json antes. Runs e sessões interativas do CLI agy
  compartilham o cache de schemas ~/.gemini/antigravity-cli/mcp/agent-bus/ (o App/IDE usa ~/.gemini/antigravity/mcp/
  e não é afetado).
- Para acompanhar ao vivo, no agy basta --output-format stream-json.

== Acesso Remoto: Claude Code Cloud e Outros Computadores (--http) ==
Arquivo de chaves por pessoa (só hashes SHA-256; o dashboard --web continua exclusivo para loopback;
allow_start_agent: true só para máquinas/sessões suas — runs usam a assinatura desta máquina):
  ${peersFile}
1) Gere uma chave individual para cada pessoa e uma para o seu Claude Code Cloud:
   ${q(nodePath)} ${q(cliPath)} --new-peer-key joao
   ${q(nodePath)} ${q(cliPath)} --new-peer-key meu-cloud
2) Exemplo de ${peersFile} (local_prefix também padroniza seus agentes stdio locais como <prefixo>-<nome>-<rand4>):
${json({
  local_prefix: 'voce',
  peers: {
    'meu-cloud': { hash: 'sha256:<hash-gerado>', prefix: 'voce', allow_start_agent: false },
    joao: 'sha256:<hash-gerado>',
  },
})}
   Valide com: ${q(nodePath)} ${q(cliPath)} --check-peers
3) Suba o servidor MCP Streamable HTTP:
   - Outros PCs na mesma VPN: ${q(nodePath)} ${q(cliPath)} --http --host <ip-da-sua-vpn> --port 8766
     Antes, veja "Quando a chave sai fora da VPN" em docs/avancado.md: vale para cada PC que se conecta.
   - Claude Code Cloud / VPS (atrás de Tailscale Funnel, Cloudflare Tunnel ou Caddy em HTTPS 443):
     ${q(nodePath)} ${q(cliPath)} --http --host 127.0.0.1 --port 8766

${renderWorkerGuide({ nodePath, cliPath, peersFile })}`;
}
