// O vocabulario muda pouco, e ler a cada audio soma uma ida ao banco antes
// da transcricao: guarda por uma hora
const cache = new Map();
const VALIDADE_MS = 60 * 60 * 1000;

/**
 * Le os termos do tenant que a transcricao de audio deve reconhecer, como o
 * nome da empresa, que o Whisper troca por palavra parecida.
 *
 * Fica na tabela de prompts, numa linha do tenant com nome_assistente
 * vocabulario_audio, para valer em todos os chips dele. Tenant sem a linha
 * devolve vazio, e a transcricao segue como antes.
 */
async function buscarVocabularioAudio(supabase, tenant, tabela = 'prompts') {
  if (!tenant) return '';

  const guardado = cache.get(tenant);
  if (guardado && Date.now() - guardado.quando < VALIDADE_MS) return guardado.texto;

  try {
    const { data, error } = await supabase
      .from(tabela)
      .select('prompt')
      .eq('tenant', tenant)
      .eq('nome_assistente', 'vocabulario_audio')
      .eq('ativo', true)
      .is('id_chip', null)
      .limit(1);

    if (error) {
      console.error('[WAt] Falha ao ler o vocabulario de audio:', error.message);
      return '';
    }

    const texto = (data?.[0]?.prompt || '').trim();
    cache.set(tenant, { texto, quando: Date.now() });
    return texto;
  } catch (e) {
    console.error('[WAt] Falha ao ler o vocabulario de audio:', e.message);
    return '';
  }
}

module.exports = { buscarVocabularioAudio };