// Mesmo avaliador de expressao do LevOps (software/src/lib/expressao.js),
// para uma acao configurada para o bot ler igual a um botao de tela.
// Fica de fora o formatar e o atende, que dependem de arquivos do LevOps.

const cache = new Map();

const GLOBAIS = new Set([
  'Math', 'Date', 'JSON', 'String', 'Number', 'Boolean', 'Array', 'Object',
  'RegExp', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'console',
  'encodeURIComponent', 'decodeURIComponent', 'Promise', 'Error', 'Map', 'Set',
  'URL', 'Intl',
]);

function escopo(alvo) {
  return new Proxy(alvo, {
    has: (o, k) => (typeof k === 'symbol' ? false : !GLOBAIS.has(k)),
    get: (o, k) => o[k],
  });
}

function escaparQuebrasEmTexto(codigo) {
  let saida = '';
  let aspa = null;
  let escapando = false;

  for (const c of codigo) {
    if (escapando) { saida += c; escapando = false; continue; }
    if (c === '\\') { saida += c; escapando = true; continue; }

    if (aspa) {
      if (c === aspa) { aspa = null; saida += c; continue; }
      if (c === '\n') { saida += '\\n'; continue; }
      if (c === '\r') continue;
      if (c === '\t') { saida += '\\t'; continue; }
      saida += c;
      continue;
    }

    if (c === "'" || c === '"' || c === '`') { aspa = c; saida += c; continue; }
    saida += c;
  }

  return saida;
}

function acessoOpcional(codigo) {
  let saida = '';
  let aspa = null;
  let escapando = false;

  for (let i = 0; i < codigo.length; i++) {
    const c = codigo[i];

    if (escapando) { saida += c; escapando = false; continue; }
    if (c === '\\') { saida += c; escapando = true; continue; }

    if (aspa) {
      if (c === aspa) aspa = null;
      saida += c;
      continue;
    }

    if (c === "'" || c === '"' || c === '`') { aspa = c; saida += c; continue; }

    if (c === '.') {
      const anterior = codigo[i - 1];
      const proximo = codigo[i + 1];

      const numero = /[0-9]/.test(anterior || '') || /[0-9]/.test(proximo || '');
      const seguidos = proximo === '.' || anterior === '.';
      const jaOpcional = anterior === '?';

      if (!numero && !seguidos && !jaOpcional) { saida += '?.'; continue; }
    }

    saida += c;
  }

  return saida;
}

function compilar(codigo, opcional = false) {
  const chave = opcional ? 'opc:' + codigo : codigo;
  if (cache.has(chave)) return cache.get(chave);

  codigo = escaparQuebrasEmTexto(codigo);
  if (opcional) codigo = acessoOpcional(codigo);

  let fn;
  try {
    fn = new Function('__escopo', `with (__escopo) { return (${codigo}) }`);
  } catch (e1) {
    try {
      fn = new Function('__escopo', `with (__escopo) { ${codigo} }`);
    } catch (e2) {
      console.error('[WAt] expressao invalida', codigo, e2.message);
      fn = () => null;
    }
  }

  cache.set(chave, fn);
  return fn;
}

function avaliar(codigo, dados = {}, contexto = {}) {
  if (codigo === undefined || codigo === null || codigo === '') return true;
  if (typeof codigo === 'boolean') return codigo;

  try {
    return compilar(String(codigo), true)(
      escopo({
        current_datetime: new Date().toISOString(),
        ...contexto,
        ...dados,
      })
    );
  } catch (e) {
    console.error('[WAt] erro ao avaliar', codigo, e.message);
    return null;
  }
}

module.exports = { avaliar, compilar, escopo };