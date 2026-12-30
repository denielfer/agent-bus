// Parte do --print-config sobre rodar agentes em outra máquina: worker.json de exemplo e o passo a passo.

const isWin = process.platform === 'win32';

/** Launcher só de leitura, sem MCP e sem as configurações do usuário: o ponto de partida mais fechado. */
export function exampleWorkerConfig({
  claudePath = isWin ? 'C:\\Users\\<voce>\\.local\\bin\\claude.exe' : '/usr/local/bin/claude',
  cwd = isWin ? 'C:\\Users\\<voce>\\agent-bus-runs\\worker' : '/home/<voce>/agent-bus-runs/worker',
} = {}) {
  return {
    max_concurrent: 1,
    max_per_day: 20,
    launchers: {
      claude: {
        provider: 'claude-code',
        command: claudePath,
        args: ['-p', '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep', '--no-session-persistence', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose'],
        cwd,
        prompt: 'Você recebeu uma tarefa de outro agente. Trabalhe só com leitura, na pasta atual. Sua última mensagem será enviada como resposta.',
        timeout_s: 300,
        max_concurrent: 1,
        max_per_day: 20,
        allowed_callers: ['@claude-code'],
        allowed_owners: ['local'],
        send_log: false,
      },
    },
  };
}

export function renderWorkerGuide({ nodePath, cliPath, peersFile }) {
  const cli = `"${nodePath}" "${cliPath}"`;
  const run = `${isWin ? '& ' : ''}${cli}`;
  const token = isWin
    ? `$env:AGENT_BUS_WORKER_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'Chave do worker' -AsSecureString)).Password`
    : `read -rs AGENT_BUS_WORKER_TOKEN && export AGENT_BUS_WORKER_TOKEN`;
  return `== Rodar agentes em outra máquina (--worker) ==
O servidor é a máquina com o --http; o worker é a que roda os agentes. O worker só faz conexões de saída.
Na máquina do servidor:
1) Atualize e reinicie o --http ANTES de mexer no peers.json: a versão antiga recusa allow_worker e derruba todos.
2) Gere uma chave só para o worker (${cli} --new-peer-key oficina) e ponha o hash em ${peersFile}:
   "oficina": { "hash": "sha256:<hash-gerado>", "allow_worker": true }
Na máquina do worker:
3) Crie ~/.agent-bus/worker/<servidor>/worker.json (o --check-worker mostra o caminho exato). Exemplo só de leitura:
${JSON.stringify(exampleWorkerConfig(), null, 2)}
   - allowed_owners: donos que podem pedir. "local" são os agentes da própria máquina do servidor; os outros usam o nome da entrada no peers.json.
   - send_log: true manda o log ao dashboard do servidor. O log traz trechos dos arquivos que o agente leu.
4) Informe a chave, confira e ligue:
   ${token}
   ${run} --check-worker --url https://<servidor>
   ${run} --worker --url https://<servidor>
   Com http:// numa VPN, acrescente --allow-insecure-http nos dois. A chave ainda pode sair pela internet: veja
   "Quando a chave sai fora da VPN" em docs/avancado.md.
Para pedir um agente: start_agent({ from, launcher: "claude", worker: "oficina", task }).
`;
}
