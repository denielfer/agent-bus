// Preload (node --import) dos testes que rodam o cli.js de verdade: troca o spawn do child_process
// por um que só anota no stderr. Uma regressão que chegue a abrir o navegador vira uma linha
// "[spawn interceptado]" que o teste confere, em vez de uma janela do Explorer em quem roda os testes.
// O PATH vazio não servia: o explorer.exe vai pelo caminho completo.
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

cp.spawn = (cmd, args) => {
  process.stderr.write(`[spawn interceptado] ${JSON.stringify([cmd, ...args])}\n`);
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
};
syncBuiltinESMExports(); // o import dinâmico de node:child_process no browser.js passa a ver o falso
