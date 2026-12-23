const axios = require("axios");
const { buscarNoSupabase } = require("../supabase/buscar-no-supabase");
const { atualizarNoSupabase } = require("../supabase/atualizar-no-supabase");
const { criaLogger } = require("../utils/logger");
const { executarFuncao } = require("./executar-funcao");

/**
 * Envia a mensagem do contato para a Responses API e devolve o JSON do bot.
 *
 * Substitui criar-thread-e-enviar-mensagem, enviar-mensagem-de-thread-existente
 * e buscar-ultima-mensagem-da-thread. Nao existe mais thread, run nem polling:
 * a chamada e sincrona e a memoria vem de previous_response_id.
 *
 * A coluna indicada por nomeThread passa a guardar o id da ultima response
 * (resp_...) em vez do id da thread.
 *
 * @param {Object} data
 * @param {string} data.mensagem - Mensagem (ou buffer de mensagens) do contato.
 * @param {string} data.nome - Nome do contato.
 * @param {string} data.dadosFornecidos - Dados injetados no turno pelo cliente.
 * @param {string} data.telefoneContato - Identificador do contato.
 * @param {string} data.instrucoes - Prompt do agente (substitui o assistantId).
 * @param {string|null} data.responseIdAnterior - Valor atual da coluna nomeThread.
 * @param {string} data.nomeThread - Coluna onde gravar o id da response.
 * @param {Object} [data.filtrosAdicionais] - Ex: { id_chip: 3 }.
 * @param {string} data.apiKey - Chave da OpenAI.
 * @param {Object} data.supabase - Cliente Supabase.
 * @param {string} data.tabela - Tabela de contatos.
 *
 * @returns {Promise<Object>} O conteudo JSON parseado da resposta do bot.
 */
const LIMITE_RETORNO_FUNCAO = 20000;

/**
 * Cabe o retorno da funcao no limite enviado ao modelo.
 *
 * Cortar o JSON no meio entrega ao modelo um resultado incompleto sem aviso,
 * e ele analisa como se fosse tudo. Aqui as linhas sao reduzidas ate caber,
 * e o retorno diz quantas existiam e quantas foram, para ele avisar a pessoa
 * ou agrupar no SQL.
 */
function caberNoLimite(resultado, limite = LIMITE_RETORNO_FUNCAO) {
  const inteiro = JSON.stringify(resultado);
  if (inteiro.length <= limite) return inteiro;

  if (Array.isArray(resultado?.linhas) && resultado.linhas.length) {
    const total = resultado.linhas.length;
    const montar = n => JSON.stringify({
      ...resultado,
      linhas: resultado.linhas.slice(0, n),
      cortado: true,
      total_de_linhas: total,
      linhas_enviadas: n,
      aviso_do_corte: `A consulta trouxe ${total} linhas e so ${n} couberam aqui. ` +
        'Para analise ou total, agrupe e calcule no SQL e consulte de novo. ' +
        'Se for apresentar a lista, diga que ela esta incompleta.',
    });

    let baixo = 0;
    let alto = total;
    while (baixo < alto) {
      const meio = Math.ceil((baixo + alto) / 2);
      if (montar(meio).length <= limite) baixo = meio;
      else alto = meio - 1;
    }

    const texto = montar(baixo);
    if (texto.length <= limite) return texto;
  }

  return JSON.stringify({
    tipo_do_erro: 'RETORNO_GRANDE_DEMAIS',
    o_que_aconteceu: `O retorno tem ${inteiro.length} caracteres e o limite e ${limite}.`,
    proxima_acao: 'Consulte de novo trazendo menos colunas, agrupando no SQL ou com um recorte menor.',
    nao_pergunte: true,
  });
}

// o modelo as vezes devolve dois objetos JSON seguidos, e o JSON.parse do
// texto inteiro falha em todas as tentativas. Separa os objetos de primeiro
// nivel e fica com o ultimo que traz respostaBot preenchido.
function separarObjetos(texto) {
  const objetos = [];
  let nivel = 0, inicio = -1, emTexto = false, escape = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (emTexto) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') emTexto = false;
      continue;
    }
    if (c === '"') emTexto = true;
    else if (c === "{") { if (nivel === 0) inicio = i; nivel++; }
    else if (c === "}" && nivel > 0) {
      nivel--;
      if (nivel === 0 && inicio >= 0) { objetos.push(texto.slice(inicio, i + 1)); inicio = -1; }
    }
  }
  return objetos;
}

function lerJsonDaResposta(texto, logger) {
  try {
    return JSON.parse(texto);
  } catch (erro) {
    const lidos = separarObjetos(texto)
      .map(o => { try { return JSON.parse(o); } catch { return null; } })
      .filter(Boolean);
    if (lidos.length < 2) throw erro;
    const comResposta = lidos.filter(o => typeof o.respostaBot === "string" && o.respostaBot.trim());
    logger.add(`>>> [WAt] Resposta com ${lidos.length} objetos JSON; usando o ultimo com respostaBot`);
    return { ...lidos[0], ...(comResposta[comResposta.length - 1] || lidos[lidos.length - 1]) };
  }
}

async function enviaMensagemResponses({ data }) {
  const {
    mensagem,
    nome,
    dadosFornecidos,
    telefoneContato,
    instrucoes,
    modelo,
    responseIdAnterior,
    nomeThread,
    filtrosAdicionais,
    apiKey,
    supabase,
    tabela,
    tools,
    definicoes,
    supabaseLevops,
    tenantLevops,
    contextoUsuario,
  } = data;

  const logger = criaLogger(telefoneContato);

  const MODEL = modelo || "gpt-4.1-mini";
  const RESPONSES_URL = "https://api.openai.com/v1/responses";
  const REQUEST_TIMEOUT_MS = 120000;
  const MAX_ATTEMPTS = 5;
  const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000];
  const TEMPERATURE = 0.6;
  const TOP_P = 1;

  const colunaResponseId = nomeThread || "openai_thread_id";

  const filtrosComTelefone = {
    ...filtrosAdicionais,
    identificador: telefoneContato,
  };

  const filtrosFormatados = Object.entries(filtrosComTelefone).reduce(
    (acc, [chave, valor]) => {
      acc[chave] = ["=", valor];
      return acc;
    },
    {}
  );

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ------------------------------------------------------------------
  // Classificacao de erros
  // ------------------------------------------------------------------

  // Bug intermitente de scopes da OpenAI (401 missing_scope)
  const isTransientScopeError = (error) => {
    const status = error.response?.status;
    const msg = error.response?.data?.error?.message || "";
    return status === 401 && /missing scope|insufficient permissions/i.test(msg);
  };

  // Rate limit, indisponibilidade e timeout de rede
  const isRetryableError = (error) => {
    if (isTransientScopeError(error)) return true;
    const status = error.response?.status;
    if (status === 429) return true;
    if (status >= 500 && status <= 599) return true;
    return ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(
      error.code
    );
  };

  // Response anterior expirada, apagada ou de outra conta.
  const isMissingPreviousResponse = (error) => {
    const status = error.response?.status;
    const msg = error.response?.data?.error?.message || "";
    const param = error.response?.data?.error?.param || "";
    if (status !== 404 && status !== 400) return false;
    return (
      param === "previous_response_id" ||
      /previous_response_id|not found/i.test(msg)
    );
  };

  // ------------------------------------------------------------------
  // Resolucao do id anterior
  // Ids antigos de thread (thread_...) sao ignorados: comecam cadeia nova.
  // ------------------------------------------------------------------

  const normalizaResponseId = (valor) => {
    const id = (valor || "").toString().trim();
    return id.startsWith("resp_") ? id : null;
  };

  const resolvePreviousResponseId = async () => {
    const doParametro = normalizaResponseId(responseIdAnterior);
    if (doParametro) return doParametro;

    // Reconfere no banco, como o fluxo antigo fazia antes de criar thread.
    try {
      const registros = await buscarNoSupabase(
        supabase,
        tabela,
        filtrosFormatados,
        [colunaResponseId],
        true
      );
      const doBanco = normalizaResponseId(registros?.[0]?.[colunaResponseId]);
      if (doBanco) {
        logger.add(">>> [WAt] response_id recuperado do banco na reconferencia");
      }
      return doBanco;
    } catch (erro) {
      logger.add(`>>> [WAt] Falha ao reconferir response_id: ${erro.message}`);
      return null;
    }
  };

  // ------------------------------------------------------------------
  // Chamada a Responses API
  // ------------------------------------------------------------------

  const MAX_VOLTAS_FUNCAO = 10;

  // semTools na ultima volta: sem elas o modelo nao consegue pedir funcao de
  // novo e escreve a resposta, em vez de a pessoa ficar sem nada
  const createResponse = async (chainId, entrada, semTools) => {
    const body = {
      model: MODEL,
      instructions: instrucoes,
      input: entrada || [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `mensagem: ${mensagem} nomePessoa: ${nome} dadosFornecidos: ${dadosFornecidos}\n\nResponda em JSON.`,
            },
          ],
        },
      ],
      store: true,
      text: {
        format: { type: "json_object" },
      },
    };

    if (!semTools && Array.isArray(tools) && tools.length) {
      body.tools = tools;
    }

    // a serie 5.6 recusa temperature e top_p
    if (!/^gpt-5\.6/.test(MODEL)) {
      body.temperature = TEMPERATURE;
      body.top_p = TOP_P;
    }

    if (chainId) {
      body.previous_response_id = chainId;
    }

    const response = await axios.post(RESPONSES_URL, body, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: REQUEST_TIMEOUT_MS,
    });

    return response.data;
  };

  // ------------------------------------------------------------------
  // Extracao do texto do array output
  // ------------------------------------------------------------------

  // Executa o que o modelo pediu e devolve o resultado encadeado, ate o
  // modelo parar de pedir ou o teto de voltas ser atingido.
  const resolveFuncoes = async (responseData) => {
    let atual = responseData;

    for (let volta = 0; volta < MAX_VOLTAS_FUNCAO; volta++) {
      const saida = Array.isArray(atual.output) ? atual.output : [];
      const chamadas = saida.filter(o => o.type === 'function_call');
      if (!chamadas.length) return atual;

      const resultados = [];

      for (const chamada of chamadas) {
        logger.add(`>>> [WAt] Funcao pedida: ${chamada.name} com ${chamada.arguments}`);

        let resultado;
        try {
          const argumentos = JSON.parse(chamada.arguments || '{}');
          resultado = await executarFuncao({
            nome: chamada.name,
            argumentos,
            definicoes,
            supabaseLevops,
            tenantLevops,
            contextoUsuario,
            telefoneContato,
          });
        } catch (e) {
          resultado = { erro: e.message };
        }

        resultados.push({
          type: 'function_call_output',
          call_id: chamada.call_id,
          output: caberNoLimite(resultado),
        });
      }

      const ultima = volta === MAX_VOLTAS_FUNCAO - 1;
      atual = await createResponse(atual.id, resultados, ultima);
    }

    return atual;
  };

  const extractOutputText = (responseData) => {
    if (
      typeof responseData.output_text === "string" &&
      responseData.output_text.trim()
    ) {
      return responseData.output_text.trim();
    }

    const output = Array.isArray(responseData.output) ? responseData.output : [];
    const chunks = [];

    for (const item of output) {
      if (item.type !== "message") continue; // ignora reasoning e outros Items
      for (const part of item.content || []) {
        if (part.type === "output_text" && typeof part.text === "string") {
          chunks.push(part.text);
        }
        if (part.type === "refusal") {
          logger.add(`>>> [WAt] Recusa do modelo: ${part.refusal}`);
        }
      }
    }

    return chunks.join("\n").trim();
  };

  // Detecta o texto que voltou com acento quebrado e tenta reconverter.
  // Nao havendo sinal de quebra, devolve o texto como veio.
  const consertarTexto = (texto) => {
    const t = String(texto || "");

    // sinal de UTF-8 lido como Latin-1: C3/C2 seguidos de outro byte alto
    const quebrado = /[\u00c2-\u00c3][\u0080-\u00bf]/.test(t);

    let saida = t;

    if (quebrado) {
      try {
        const recuperado = Buffer.from(t, "latin1").toString("utf8");
        // so aceita quando some o padrao e nao aparece caractere de erro
        if (!/[\u00c2-\u00c3][\u0080-\u00bf]/.test(recuperado) && !recuperado.includes("\ufffd")) {
          saida = recuperado;
          logger.add(">>> [WAt] Texto da resposta reconvertido de latin1 para utf8");
        }
      } catch (e) {
        logger.add(">>> [WAt] Falha ao reconverter o texto: " + e.message);
      }
    }

    // o Postgres recusa nulo e substituto solto dentro de json
    return saida
      .replace(/\u0000/g, "")
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
      .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "$1");
  };

  const parseResponse = (responseData) => {
    if (responseData.status === "incomplete") {
      logger.add(
        `>>> [WAt] Response incompleta: ${JSON.stringify(
          responseData.incomplete_details || null
        )}`
      );
    }

    const rawText = extractOutputText(responseData);
    if (!rawText) {
      logger.add(">>> [WAt] Nenhum texto retornado no output da response.");
      return null;
    }

    // Bug conhecido da OpenAI: o acento volta como \u0000e7 em vez de \u00e7.
    // Corrigido aqui, enquanto ainda e escape, e so quando vem seguido dos
    // dois digitos do caractere: \u0000 sozinho e nulo de verdade e fica.
    const semNulo = rawText.replace(/\\u0000([0-9a-fA-F]{2})/g, "\\u00$1");

    if (semNulo !== rawText) {
      logger.add(">>> [WAt] Escape quebrado da OpenAI corrigido antes do parse");
    }

    const cleaned = semNulo.replace(/```json/gi, "").replace(/```/g, "").trim();
    const parsedContent = lerJsonDaResposta(cleaned, logger);

    // o modelo as vezes devolve o JSON inteiro dentro do proprio campo de
    // texto. O parse de fora aceita, e a pessoa leria o codigo na tela.
    let aninhados = 0;
    while (
      typeof parsedContent?.respostaBot === "string" &&
      parsedContent.respostaBot.trim().startsWith("{") &&
      aninhados < 3
    ) {
      const bruto = parsedContent.respostaBot.trim();
      let dentro = null;

      try {
        dentro = JSON.parse(bruto);
      } catch {
        // sobra de aspa ou chave no fim: corta ate o ultimo fecha-chaves
        const fim = bruto.lastIndexOf("}");
        if (fim === -1) break;
        try {
          dentro = JSON.parse(bruto.slice(0, fim + 1));
        } catch {
          break;
        }
      }

      if (typeof dentro?.respostaBot !== "string") break;

      Object.assign(parsedContent, dentro);
      aninhados++;
      logger.add(">>> [WAt] JSON aninhado no texto da resposta, desfeito");
    }

    if (parsedContent && typeof parsedContent.respostaBot === "string") {
      const antes = parsedContent.respostaBot;
      parsedContent.respostaBot = consertarTexto(antes);

      if (parsedContent.respostaBot !== antes) {
        logger.add(">>> [WAt] Acentos escapados recuperados no texto da resposta");
      }
    }

    return { parsedContent, responseId: responseData.id };
  };

  // ------------------------------------------------------------------
  // Orquestracao com retry
  // ------------------------------------------------------------------

  const processa = async () => {
    let chainId = await resolvePreviousResponseId();

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        logger.add(
          `>>> [WAt] Tentativa ${attempt + 1} na Responses API${
            chainId ? " (encadeada)" : " (cadeia nova)"
          }`
        );

        const bruta = await createResponse(chainId);
        const responseData = await resolveFuncoes(bruta);
        const resultado = parseResponse(responseData);
        if (resultado) return resultado;

        if (attempt < MAX_ATTEMPTS - 1) {
          await delay(RETRY_DELAYS_MS[attempt] || 20000);
          continue;
        }
        return null;
      } catch (error) {
        // Historico perdido: refaz sem encadeamento, perdendo o contexto
        // anterior mas respondendo o contato.
        if (chainId && isMissingPreviousResponse(error)) {
          logger.add(">>> [WAt] previous_response_id invalido. Cadeia nova.");
          chainId = null;
          continue;
        }

        const isParseError = error instanceof SyntaxError;

        if (
          (isParseError || isRetryableError(error)) &&
          attempt < MAX_ATTEMPTS - 1
        ) {
          logger.add(
            `>>> [WAt] Erro na tentativa ${attempt + 1}: ${
              isParseError ? "JSON invalido" : error.message
            }`
          );
          await delay(RETRY_DELAYS_MS[attempt] || 20000);
          continue;
        }

        console.log('[WAt] erro OpenAI:', JSON.stringify(error.response?.data, null, 2));
        throw error;
      }
    }
    return null;
  };

  // ------------------------------------------------------------------
  // Execucao
  // ------------------------------------------------------------------

  try {
    logger.add(">>> [WAt] [ETAPA 1: ENVIANDO MENSAGEM VIA RESPONSES API]");

    const resultado = await processa();

    if (!resultado) {
      throw new Error("Falha ao obter resposta do modelo apos as tentativas.");
    }

    const { parsedContent, responseId } = resultado;

    logger.add(`>>> [WAt] Response recebida: ${responseId}`);
    logger.add(`>>> [WAt] Gravando em ${colunaResponseId}`);

    await atualizarNoSupabase(
      supabase,
      tabela,
      filtrosComTelefone,
      {
        [colunaResponseId]: responseId,
        openai_id_ultima_mensagem: responseId,
      },
      false
    );

    return parsedContent;
  } catch (erro) {
    logger.error(">>> [WAt] Erro em enviaMensagemResponses:", erro.message);
    console.error("[WAt] Erro em enviaMensagemResponses:", erro.message);
    throw erro;
  }
}

module.exports = { enviaMensagemResponses };