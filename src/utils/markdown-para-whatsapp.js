/**
 * Adapta o markdown da resposta ao que o WhatsApp mostra.
 *
 * O chat web desenha tabela, titulo e negrito com dois asteriscos; o
 * WhatsApp nao, e mostraria os sinais crus. Aqui a tabela vira lista, uma
 * linha por registro com a primeira coluna em negrito, o titulo vira linha
 * em negrito e o negrito duplo vira o simples do WhatsApp.
 */
function markdownParaWhatsApp(texto) {
  if (typeof texto !== 'string' || !texto) return texto;

  const linhas = texto.split('\n');
  const saida = [];
  const ehLinhaTabela = l => /^\s*\|.*\|\s*$/.test(l);
  const ehSeparador = l => /^\s*\|[\s:|-]+\|\s*$/.test(l);
  const celulas = l => l.trim().replace(/^\||\|$/g, '').split('|').map(x => x.trim());

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i];

    if (ehLinhaTabela(l) && ehSeparador(linhas[i + 1] || '')) {
      const cab = celulas(l);
      i += 2;
      while (i < linhas.length && ehLinhaTabela(linhas[i])) {
        const c = celulas(linhas[i]);
        const resto = c.slice(1)
          .map((v, j) => (cab[j + 1] ? cab[j + 1] + ': ' : '') + v)
          .filter(x => x.trim())
          .join(' | ');
        saida.push('- *' + (c[0] || '') + '*' + (resto ? ': ' + resto : ''));
        i++;
      }
      i--;
      continue;
    }

    const titulo = l.match(/^\s*#{1,6}\s+(.*)$/);
    if (titulo) {
      saida.push('*' + titulo[1].replace(/\*\*/g, '').trim() + '*');
      continue;
    }

    saida.push(l);
  }

  return saida.join('\n').replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
}

module.exports = { markdownParaWhatsApp };