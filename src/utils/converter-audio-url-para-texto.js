const axios = require("axios");
const FormData = require("form-data");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { buscarVocabularioAudio } = require("../supabase/buscar-vocabulario-audio");

// todo cliente roda da raiz do bot-e-clientes, com as credenciais do bot em
// credenciais/supabase.js: lendo dali, o vocabulario vale para qualquer
// cliente sem mudar o codigo dele
let clienteBot;
function conectarBot() {
  if (clienteBot !== undefined) return clienteBot;
  try {
    const { credenciaisSupabase } = require(path.join(process.cwd(), "credenciais", "supabase"));
    const c = credenciaisSupabase.table_data;
    clienteBot = { supabase: createClient(c.url, c.token), tabela: c.table_prompts || "prompts" };
  } catch (e) {
    console.error("[WAt] Vocabulario de audio: credenciais do bot nao encontradas", e.message);
    clienteBot = null;
  }
  return clienteBot;
}

// termos do tenant que o Whisper troca por palavra parecida, como o nome da
// empresa, lidos da linha vocabulario_audio do tenant em prompts
async function vocabularioDoTenant() {
  const bot = conectarBot();
  if (!bot) return "";
  return buscarVocabularioAudio(bot.supabase, process.env.TENANT, bot.tabela);
}

/**
 * Faz o download de um áudio a partir de uma URL e envia para a API Whisper da OpenAI para transcrição.
 *
 * @param {string} urlAudio - URL do áudio a ser transcrito (MP3, WAV, etc.).
 * @returns {Promise<string>} - Texto transcrito do áudio.
 */
async function transcreverAudioPorUrl(urlAudio, apiKey, vocabulario = '') {
  try {
    if (!apiKey) throw new Error('Chave da OpenAI não informada para a transcrição.');
    const respostaAudio = await axios.get(urlAudio, {
      responseType: "arraybuffer",
    });

    const audioBuffer = Buffer.from(respostaAudio.data);

    const form = new FormData();
    form.append("file", audioBuffer, "audio.mp3");
    form.append("model", "whisper-1");
    form.append("response_format", "text");
    form.append("language", "pt");
    // o prompt puxa a escrita para os termos do tenant
    const termos = vocabulario || await vocabularioDoTenant();
    if (termos) form.append("prompt", termos);

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": `multipart/form-data; boundary=${form._boundary}`,
      ...form.getHeaders(),
    };

    const resposta = await axios.post(
      "https://api.openai.com/v1/audio/transcriptions",
      form,
      { headers }
    );

    return resposta.data;
  } catch (error) {
    if (error.response?.data) {
      console.error("[WAt]Erro na API:", error.response.data);
    } else {
      console.error("[WAt]Erro geral:", error.message);
    }
    throw error;
  }
}

module.exports = {
  transcreverAudioPorUrl,
};
