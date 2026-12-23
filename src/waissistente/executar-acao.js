const crypto = require('crypto');
const { criaLogger } = require('../utils/logger');
const { avaliar, compilar, escopo } = require('./expressao');

/**
 * Executa a acao cadastrada em funcoes_bot.instrucoes.acao, no mesmo formato
 * de passo do motor de acoes do LevOps (useAcao.js): acao, se, visivel_se,
 * mensagem_confirmacao, mensagem_erro, mensagem_sucesso, acoes_pos_resposta.
 *
 * Roda a parte do motor que nao depende de tela: call_api, chamar_rpc,
 * executar_js (criar e atualizar) e avisar. Passo de tela e recusado.
 *
 * Os argumentos do modelo ocupam o lugar dos dados do registro: o que a
 * pessoa informou fica acessivel pelo nome do parametro nas expressoes.
 */

const SEM_TELA = ['call_api', 'chamar_rpc', 'executar_js', 'gerar_documento', 'avisar'];

// a confirmacao pedida fica guardada aqui ate o sim, presa a pessoa, a funcao
// e aos parametros. Sem ela, o modelo chamaria com confirmado true direto.
// Em outra instancia do Cloud Run a guarda nao existe e a acao pede
// confirmacao de novo, que e a falha segura.
const pendentes = new Map();
const VALIDADE_CONFIRMACAO_MS = 10 * 60 * 1000;

function chaveConfirmacao(telefone, nome, argumentos) {
  const { confirmado: _c, ...resto } = argumentos || {};
  const ordenado = JSON.stringify(Object.keys(resto).sort().map(k => [k, resto[k]]));
  return telefone + '|' + nome + '|' + crypto.createHash('sha1').update(ordenado).digest('hex');
}

function limparVencidas() {
  const agora = Date.now();
  for (const [k, quando] of pendentes) if (agora - quando > VALIDADE_CONFIRMACAO_MS) pendentes.delete(k);
}

async function registrar(supabaseLevops, linha) {
  try {
    const { error } = await supabaseLevops.from('log_consultas_bot').insert(linha);
    if (error) console.error('[WAt] log_consultas_bot falhou:', error.message);
  } catch (e) {
    console.error('[WAt] log_consultas_bot falhou:', e.message);
  }
}

// mesmo resolver do call_api do LevOps: objeto e array percorridos, folha
// avaliada como expressao. Texto fixo vai entre aspas na configuracao.
function resolver(valor, dados, contexto) {
  if (Array.isArray(valor)) return valor.map(v => resolver(v, dados, contexto));
  if (valor && typeof valor === 'object') {
    const saida = {};
    for (const [k, v] of Object.entries(valor)) saida[k] = resolver(v, dados, contexto);
    return saida;
  }
  const r = avaliar(valor, dados, contexto);
  return r === true || r == null ? '' : r;
}

function codigoCaseId(tenant, i) {
  const agora = new Date();
  const p = n => String(n).padStart(2, '0');
  return tenant.toUpperCase() + '-' +
    agora.getFullYear() + p(agora.getMonth() + 1) + p(agora.getDate()) + '-' +
    p(agora.getHours()) + p(agora.getMinutes()) + p(agora.getSeconds()) +
    p(Math.floor(agora.getMilliseconds() / 10)) + '-' +
    String(i + 1).padStart(3, '0') + '-' + Math.random().toString(36).slice(2, 6);
}

async function criarRegistros(lista, eventoPadrao, ctx) {
  const { supabaseLevops, tenantLevops, operador } = ctx;
  const agora = Date.now();

  const linhas = lista.map((item, i) => ({
    case_id: codigoCaseId(tenantLevops, i),
    evento: item.evento || eventoPadrao,
    timestamp: new Date(agora + i).toISOString(),
    operador_id: operador,
    dados: item.dados || {},
    tenant_id: tenantLevops,
  }));

  if (linhas.some(l => !l.evento)) throw new Error('criar sem evento');

  const { data, error } = await supabaseLevops
    .from('events')
    .insert(linhas)
    .select('case_id, evento, dados');

  if (error) throw error;
  return data;
}

// grava por cima so os campos informados, como o atualizarVarios do LevOps
async function atualizarRegistros(lista, eventoPadrao, ctx) {
  const { supabaseLevops, tenantLevops } = ctx;

  for (const item of lista) {
    const evento = item.evento || eventoPadrao;
    if (!item.case_id || !evento) throw new Error('atualizar sem case_id ou evento');

    const { data: atual, error: erroLeitura } = await supabaseLevops
      .from('events')
      .select('event_id, dados')
      .eq('tenant_id', tenantLevops)
      .eq('evento', evento)
      .eq('case_id', item.case_id)
      .maybeSingle();

    if (erroLeitura) throw erroLeitura;
    if (!atual) throw new Error(`registro ${item.case_id} nao encontrado em ${evento}`);

    const { error } = await supabaseLevops
      .from('events')
      .update({ dados: { ...(atual.dados || {}), ...(item.dados || {}) } })
      .eq('event_id', atual.event_id);

    if (error) throw error;
  }
}

async function executarPasso(passo, dados, contexto, ctx) {
  const { logger } = ctx;

  if (!SEM_TELA.includes(passo.acao)) {
    throw Object.assign(new Error(`a acao ${passo.acao} depende de tela e nao roda no bot`), { configuracao: true });
  }

  if (passo.acao === 'avisar') {
    ctx.avisos.push(String(avaliar(passo.mensagem, dados, contexto) ?? passo.mensagem ?? ''));
    return true;
  }

  if (passo.acao === 'call_api') {
    const corpo = typeof passo.corpo === 'string'
      ? (avaliar(passo.corpo, dados, contexto) || {})
      : resolver(passo.corpo || {}, dados, contexto);

    const cabecalhos = {
      'Content-Type': 'application/json',
      ...(passo.headers || {}),
      ...resolver(passo.headers_expr || {}, dados, contexto),
    };

    // no LevOps vai o token de quem clicou; no bot, a chave de servico
    if (passo.autenticado && process.env.LEVOPS_SERVICE_JWT) {
      cabecalhos.Authorization = 'Bearer ' + process.env.LEVOPS_SERVICE_JWT;
    }

    const url = avaliar(passo.url, dados, contexto);
    const metodo = (passo.metodo || (passo.envio === 'query' ? 'GET' : 'POST')).toUpperCase();

    let resp;
    try {
      resp = passo.envio === 'query'
        ? await fetch(url + '?' + new URLSearchParams(corpo), { method: metodo, headers: cabecalhos })
        : await fetch(url, {
            method: metodo,
            headers: cabecalhos,
            ...(['GET', 'HEAD'].includes(metodo) ? {} : { body: JSON.stringify(corpo) }),
          });
    } catch (e) {
      throw Object.assign(new Error(passo.mensagem_erro || 'Falha na chamada: ' + e.message), { doCadastro: !!passo.mensagem_erro });
    }

    const texto = await resp.text();
    let resposta;
    try { resposta = JSON.parse(texto); } catch { resposta = texto; }

    logger.add(`>>> [WAt] call_api ${metodo} ${resp.status}`);

    // como no LevOps, as acoes pos resposta rodam no sucesso e na falha
    if (passo.acoes_pos_resposta) {
      await executarLista(passo.acoes_pos_resposta, dados,
        { ...contexto, resposta, http_ok: resp.ok, http_status: resp.status }, ctx);
    }

    if (!resp.ok) {
      throw Object.assign(new Error(passo.mensagem_erro || 'Falha na chamada: ' + resp.status), { doCadastro: !!passo.mensagem_erro });
    }

    if (passo.mensagem_sucesso) ctx.avisos.push(String(avaliar(passo.mensagem_sucesso, dados, contexto) ?? passo.mensagem_sucesso));
    return true;
  }

  if (passo.acao === 'chamar_rpc') {
    const params = resolver(passo.parametros || {}, dados, contexto);
    const { data: resposta, error } = await ctx.supabaseLevops.rpc(passo.funcao, params);

    if (error) {
      throw Object.assign(new Error(passo.mensagem_erro || 'Falha na chamada: ' + (error.message || '')), { doCadastro: !!passo.mensagem_erro });
    }

    if (passo.acoes_pos_resposta) {
      await executarLista(passo.acoes_pos_resposta, dados, { ...contexto, resposta }, ctx);
    }

    if (passo.mensagem_sucesso) ctx.avisos.push(String(avaliar(passo.mensagem_sucesso, dados, contexto) ?? passo.mensagem_sucesso));
    return true;
  }

  // mesmo corpo do gerar_documento do LevOps (useAcao.js), chamando a mesma
  // funcao do Supabase. Precisa do registro carregado por instrucoes.registro.
  if (passo.acao === 'gerar_documento') {
    const registro = contexto.registro;
    if (!registro?.case_id || !passo.template || !passo.campo_destino) {
      throw Object.assign(new Error('gerar_documento sem registro, template ou campo_destino'), { configuracao: true });
    }

    const corpo = {
      tenant: ctx.tenantLevops,
      template: passo.template,
      variaveis: passo.variaveis ? resolver(passo.variaveis, dados, contexto) : {},
      evento: registro.evento,
      case_id: registro.case_id,
      campo_destino: passo.campo_destino,
      nome_arquivo: passo.nome_arquivo ? resolver(passo.nome_arquivo, dados, contexto) : undefined,
    };

    const opcoes = { body: corpo };
    if (process.env.LEVOPS_SERVICE_JWT) {
      opcoes.headers = { Authorization: 'Bearer ' + process.env.LEVOPS_SERVICE_JWT };
    }

    const { data: resposta, error } = await ctx.supabaseLevops.functions.invoke('gerar_documento', opcoes);

    let detalhe = resposta?.erro || null;
    if (!detalhe && error?.context?.json) {
      try { detalhe = (await error.context.json())?.erro || null; } catch { detalhe = null; }
    }

    if (error || resposta?.erro) {
      throw Object.assign(new Error(passo.mensagem_erro || 'Falha ao gerar documento: ' + (detalhe || error?.message || 'erro desconhecido')), { doCadastro: !!passo.mensagem_erro });
    }

    logger.add(`>>> [WAt] gerar_documento ${passo.template} ok`);

    // a funcao grava o link em campo_destino; ele volta para o modelo
    // mandar a pessoa
    const { data: gravado } = await ctx.supabaseLevops
      .from('events')
      .select('dados')
      .eq('tenant_id', ctx.tenantLevops)
      .eq('evento', registro.evento)
      .eq('case_id', registro.case_id)
      .maybeSingle();
    const url = gravado?.dados?.[passo.campo_destino] || resposta?.url || null;
    if (url) ctx.documento = url;

    if (passo.acoes_pos_resposta) {
      await executarLista(passo.acoes_pos_resposta, dados, Object.assign(contexto, { resposta }), ctx);
    }

    if (passo.mensagem_sucesso) ctx.avisos.push(String(avaliar(passo.mensagem_sucesso, dados, contexto) ?? passo.mensagem_sucesso));
    return true;
  }

  if (passo.acao === 'executar_js') {
    const fn = compilar(`(function(){ ${passo.codigo} })()`);
    const saida = fn(escopo({ current_datetime: new Date().toISOString(), ...contexto, ...dados }));

    if (!saida || typeof saida !== 'object') return true;

    if (saida.deletar?.length) {
      throw Object.assign(new Error('deletar nao roda no bot'), { configuracao: true });
    }

    if (Array.isArray(saida.criar) && saida.criar.length) {
      const criados = await criarRegistros(saida.criar, passo.evento, ctx);
      contexto.criados = criados;
      contexto.criado = criados?.[0] || null;
    }

    if (Array.isArray(saida.atualizar) && saida.atualizar.length) {
      await atualizarRegistros(saida.atualizar, passo.evento, ctx);
    }

    // como no LevOps: o que nao e criar, atualizar, deletar nem sinal grava
    // no registro em que a acao roda
    const { sinal, atualizar: _a, criar: _c, deletar: _d, campos: explicitos, ...resto } = saida;
    const campos = explicitos || (Object.keys(resto).length ? resto : null);
    if (campos && contexto.registro?.case_id) {
      await atualizarRegistros([{ case_id: contexto.registro.case_id, evento: contexto.registro.evento, dados: campos }], passo.evento, ctx);
    }

    if (sinal) Object.assign(contexto, sinal);
    return true;
  }

  return true;
}

// mesma regra do executarLista do LevOps: lista sem se nem acoes_pos_clique
// e sequencia; com se, roda o primeiro item que atende
async function executarLista(acao, dados, contexto, ctx) {
  if (!acao) return false;

  const lista = Array.isArray(acao) ? acao : [acao];
  const ehSequencia = lista.length > 1 && lista.every(a => !a.se && !a.acoes_pos_clique);

  let passos;
  if (ehSequencia) {
    passos = lista;
  } else {
    const escolhida = lista.find(a => !a.se || avaliar(a.se, dados, contexto));
    if (!escolhida) return false;
    passos = escolhida.acoes_pos_clique || [escolhida];
  }

  for (const passo of passos) {
    if (passo.visivel_se && !avaliar(passo.visivel_se, dados, contexto)) continue;

    if (passo.assincrono) {
      executarPasso(passo, dados, contexto, ctx).catch(e => console.error('[WAt] assincrono', passo.acao, e.message));
      continue;
    }

    const seguir = await executarPasso(passo, dados, contexto, ctx);
    if (seguir === false) return false;
  }

  return true;
}

// a mensagem de confirmacao do primeiro passo que vai rodar, ja calculada
function mensagemDeConfirmacao(acao, dados, contexto) {
  const lista = Array.isArray(acao) ? acao : [acao];
  const ehSequencia = lista.length > 1 && lista.every(a => !a.se && !a.acoes_pos_clique);

  const escolhida = ehSequencia ? lista[0] : lista.find(a => !a.se || avaliar(a.se, dados, contexto));
  if (!escolhida) return null;

  const primeiro = (escolhida.acoes_pos_clique || [escolhida])
    .find(p => !p.visivel_se || avaliar(p.visivel_se, dados, contexto));

  const alvo = escolhida.mensagem_confirmacao ? escolhida : primeiro;
  if (!alvo?.mensagem_confirmacao) return null;

  return alvo.mensagem_confirmacao_calculada
    ? String(avaliar(alvo.mensagem_confirmacao, dados, contexto) ?? '')
    : alvo.mensagem_confirmacao;
}

/**
 * Confere quem pode executar a acao, pelo cadastro em instrucoes.permitir:
 * { view, params, se, mensagem }. Roda a view com os parametros resolvidos
 * e avalia se com a resposta. Devolve a mensagem quando nega, ou null.
 *
 * Falha ao ler a view nega, porque liberar sem conferir e o erro pior.
 */
async function conferirPermissao(permitir, dados, contexto, supabaseLevops) {
  if (!permitir?.view) return null;

  const mensagem = permitir.mensagem || 'Voce nao tem permissao para esta acao.';

  try {
    const { data, error } = await supabaseLevops.rpc('executar_view', {
      p_id: permitir.view,
      p_params: resolver(permitir.params || {}, dados, contexto),
    });

    if (error) {
      console.error('[WAt] permissao: falha na view', permitir.view, error.message);
      return 'Nao consegui conferir a permissao agora. Tente de novo em instantes.';
    }

    const resposta = (data || []).map(l => l.dados || l);
    return avaliar(permitir.se, dados, { ...contexto, resposta }) ? null : mensagem;
  } catch (e) {
    console.error('[WAt] permissao:', e.message);
    return 'Nao consegui conferir a permissao agora. Tente de novo em instantes.';
  }
}

/**
 * Carrega o registro em que a acao roda, por instrucoes.registro:
 * { evento, campo, valor, rotulo }. valor e expressao sobre os parametros.
 * Com o parametro registro_case_id, carrega direto por ele.
 *
 * Os dados do registro entram por baixo dos parametros, para as expressoes
 * copiadas do botao da tela funcionarem iguais. Mais de um registro com o
 * mesmo valor volta a lista para a pessoa escolher.
 */
async function carregarRegistro(cfg, dados, contexto, supabaseLevops, tenantLevops) {
  let q = supabaseLevops
    .from('events')
    .select('case_id, dados')
    .eq('tenant_id', tenantLevops)
    .eq('evento', cfg.evento);

  if (dados.registro_case_id) {
    q = q.eq('case_id', dados.registro_case_id);
  } else {
    const valor = avaliar(cfg.valor, dados, contexto);
    if (valor == null || valor === '' || valor === true) return { erro: 'SEM_CHAVE' };
    q = q.eq('dados->>' + cfg.campo, String(valor));
  }

  const { data, error } = await q.order('timestamp', { ascending: false }).limit(20);
  if (error) throw error;

  if (!data?.length) return { erro: 'NAO_ENCONTRADO' };

  if (data.length > 1) {
    return {
      erro: 'VARIOS',
      opcoes: data.map(r => ({
        registro_case_id: r.case_id,
        rotulo: cfg.rotulo ? String(avaliar(cfg.rotulo, r.dados || {}, contexto) ?? '') : r.case_id,
      })),
    };
  }

  return { registro: { case_id: data[0].case_id, evento: cfg.evento }, dados: { ...(data[0].dados || {}), case_id: data[0].case_id } };
}

async function executarAcao({ def, argumentos, supabaseLevops, tenantLevops, contextoUsuario, telefoneContato }) {
  const logger = criaLogger(telefoneContato);
  const nome = def.nome;
  const acao = def.instrucoes.acao;

  const operador = contextoUsuario?.email;

  // o registro sai com o e-mail de quem pediu: sem e-mail nao ha autor
  if (!operador) {
    return {
      tipo_do_erro: 'SEM_IDENTIFICACAO',
      o_que_aconteceu: 'Nao identifiquei o e-mail de quem pediu, e a acao precisa de um autor.',
      proxima_acao: 'Diga a pessoa que nao consegue executar a acao sem identificar quem pede. Nao tente de novo.',
      nao_pergunte: true,
    };
  }

  const { confirmado, ...argumentosSemConfirmacao } = argumentos || {};
  let dados = argumentosSemConfirmacao;

  const contexto = {
    usuario: {
      email: operador,
      nome: contextoUsuario?.nome || null,
      papeis: contextoUsuario?.papeis || [],
      case_id: contextoUsuario?.caseId || null,
    },
    operador,
    tenant: tenantLevops,
  };

  // o cadastro de quem pediu, no evento de usuarios do tenant, entra em
  // usuario: as expressoes copiadas do botao leem os campos dele
  const cfgUsuario = def.instrucoes.usuario;
  if (cfgUsuario?.evento) {
    const { data: linhasUsuario, error: erroUsuario } = await supabaseLevops
      .from('events')
      .select('case_id, dados')
      .eq('tenant_id', tenantLevops)
      .eq('evento', cfgUsuario.evento)
      .ilike('dados->>' + (cfgUsuario.campo || 'email'), operador)
      .limit(1);

    if (erroUsuario) console.error('[WAt] usuario da acao:', erroUsuario.message);
    const linha = linhasUsuario?.[0];
    if (linha) contexto.usuario = { ...contexto.usuario, ...(linha.dados || {}), case_id: linha.case_id, email: operador };
  }

  if (def.instrucoes.registro) {
    const achado = await carregarRegistro(def.instrucoes.registro, dados, contexto, supabaseLevops, tenantLevops);

    if (achado.erro === 'VARIOS') {
      return {
        tipo_do_erro: 'VARIOS_REGISTROS',
        o_que_aconteceu: 'Ha mais de um registro com esse valor.',
        opcoes: achado.opcoes,
        proxima_acao: 'Mostre os rotulos das opcoes a pessoa e pergunte qual. Com a escolha, chame esta funcao de novo com os mesmos parametros e o registro_case_id escolhido.',
      };
    }

    if (achado.erro) {
      return {
        tipo_do_erro: 'REGISTRO_NAO_ENCONTRADO',
        o_que_aconteceu: 'Nao encontrei o registro com o valor informado.',
        proxima_acao: 'Diga que nao encontrou com esse valor e peca para a pessoa conferir. Nao conclua que o registro nao existe.',
      };
    }

    contexto.registro = achado.registro;
    dados = { ...achado.dados, ...dados };
  }

  // quem pode executar e conferido no banco antes da confirmacao, para a
  // pessoa sem permissao nao chegar a confirmar uma acao que vai ser negada
  const negada = await conferirPermissao(def.instrucoes.permitir, dados, contexto, supabaseLevops);
  if (negada) {
    logger.add(`>>> [WAt] Acao ${nome} negada pela permissao`);
    return {
      tipo_do_erro: 'SEM_PERMISSAO',
      o_que_aconteceu: negada,
      proxima_acao: 'Diga a pessoa o_que_aconteceu com essas palavras. Nao execute a acao e nao tente de novo.',
      nao_pergunte: true,
    };
  }

  limparVencidas();
  const chave = chaveConfirmacao(telefoneContato, nome, argumentosSemConfirmacao);
  const mensagem = mensagemDeConfirmacao(acao, dados, contexto);

  if (mensagem && !(confirmado === true && pendentes.has(chave))) {
    pendentes.set(chave, Date.now());
    logger.add(`>>> [WAt] Acao ${nome} aguarda confirmacao`);
    return {
      precisa_confirmar: true,
      mensagem_de_confirmacao: mensagem,
      proxima_acao: 'Mostre a mensagem_de_confirmacao a pessoa e espere a resposta. Com o sim, chame esta funcao de novo com os mesmos parametros e confirmado true. Sem o sim, nao execute.',
    };
  }

  pendentes.delete(chave);

  const ctx = { supabaseLevops, tenantLevops, operador, logger, avisos: [] };
  const comecou = Date.now();
  const chamadaId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    const concluiu = await executarLista(acao, dados, contexto, ctx);

    await registrar(supabaseLevops, {
      tenant: tenantLevops,
      sessao: telefoneContato || null,
      chamada_id: chamadaId,
      funcao: nome,
      parametros: { ...argumentosSemConfirmacao, operador },
      sucesso: concluiu,
      erro: concluiu ? null : 'nenhum passo atendeu a condicao',
      ms: Date.now() - comecou,
    });

    logger.add(`>>> [WAt] Acao ${nome} ${concluiu ? 'executada' : 'sem passo que atendesse'}`);

    if (!concluiu) {
      return {
        tipo_do_erro: 'ACAO_NAO_EXECUTADA',
        o_que_aconteceu: ctx.avisos.join('\n') || 'A acao nao rodou porque nenhuma condicao foi atendida.',
        proxima_acao: 'Diga a pessoa o_que_aconteceu. Nao diga que a acao foi feita.',
        nao_pergunte: true,
      };
    }

    return {
      feito: true,
      mensagens: ctx.avisos,
      ...(ctx.documento ? { documento: ctx.documento } : {}),
      proxima_acao: ctx.documento
        ? 'Diga a pessoa que o documento foi gerado e mande o link de documento.'
        : 'Diga a pessoa que a acao foi feita, usando as mensagens quando houver.',
    };
  } catch (e) {
    logger.add(`>>> [WAt] Acao ${nome} falhou: ${e.message}`);

    await registrar(supabaseLevops, {
      tenant: tenantLevops,
      sessao: telefoneContato || null,
      chamada_id: chamadaId,
      funcao: nome,
      parametros: { ...argumentosSemConfirmacao, operador },
      sucesso: false,
      erro: e.message,
      ms: Date.now() - comecou,
    });

    return {
      tipo_do_erro: e.configuracao ? 'ACAO_MAL_CONFIGURADA' : 'ACAO_FALHOU',
      o_que_aconteceu: e.doCadastro ? e.message : 'A acao falhou: ' + e.message,
      passos_que_ja_rodaram: ctx.avisos,
      proxima_acao: 'Diga a pessoa o_que_aconteceu com essas palavras. Nao diga que a acao foi feita e nao tente de novo por conta propria.',
      nao_pergunte: true,
    };
  }
}

module.exports = { executarAcao };