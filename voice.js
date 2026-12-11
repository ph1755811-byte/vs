'use strict';
// Meu VS — entende o que a guia fala ("Verse", "Chorus", "Refrão", "Ponte"...) com o Whisper,
// rodando no próprio aparelho. A biblioteca vem junto com o app (pasta vendor);
// o modelo (~39 MB) é baixado da Hugging Face na primeira vez e fica guardado no aparelho.

const VoiceAI = {
  asr: null,
  failed: false,
  // libera a memória do reconhecedor depois de usar (o iPhone fecha a página se faltar memória)
  async unload() {
    const a = this.asr; this.asr = null;
    try { if (a && a.dispose) await a.dispose(); } catch (e) { /* ok */ }
  },
  async load(onStep) {
    if (this.asr) return this.asr;
    const T = await import('./vendor/transformers.min.js');
    // carregador pequeno vem junto com o app; o motor (21,6 MB) vem da CDN oficial do pacote na 1ª vez
    // e o próprio app guarda no aparelho (sw.js), para funcionar sem internet depois
    T.env.backends.onnx.wasm.wasmPaths = {
      mjs: new URL('./vendor/ort-wasm-simd-threaded.jsep.mjs', location.href).href,
      wasm: (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
        ? new URL('./vendor/ort-wasm-simd-threaded.jsep.wasm', location.href).href
        : 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.wasm',
    };
    T.env.backends.onnx.wasm.numThreads = 1;
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (local) { // testes no computador: modelo em pasta local
      T.env.allowLocalModels = true; T.env.allowRemoteModels = false;
      T.env.localModelPath = new URL('./_m/', location.href).href;
    } else {
      T.env.allowLocalModels = false; T.env.allowRemoteModels = true;
    }
    this.asr = await T.pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
      device: 'wasm',
      dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
      progress_callback: (p) => {
        if (p.status === 'progress' && onStep && p.total > 2e6) onStep(`Baixando o reconhecedor de voz (só na 1ª vez):\n${Math.round(p.progress)}%`);
      },
    });
    return this.asr;
  },
};

// leva a pista para 16 kHz (o que o Whisper usa)
async function to16k(pcm, sr, start, end) {
  const a = Math.max(0, Math.floor(start * sr)), b = Math.min(pcm.length, Math.ceil(end * sr));
  const n = Math.max(1, b - a);
  const ctx = new OfflineAudioContext(1, Math.ceil(n * 16000 / sr), 16000);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = pcm[a + i] / 32768;
  const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination); src.start();
  const out = await ctx.startRendering();
  return out.getChannelData(0);
}

// palavra falada → nome da parte (inglês e português, com os erros mais comuns de escuta)
function cueToPart(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').trim();
  if (!t) return null;
  if (/\bpre\b|pre ?chorus|pre ?refr|prechorus|pre ?corus/.test(t)) return 'PRÉ-REFRÃO';
  if (/chorus|corus|korus|course|horus|horses|refr|refrao|\bcoro\b|cora[cs]/.test(t)) return 'REFRÃO';
  if (/bridge|brigde|bridg|\bridge\b|\bfrench\b|ponte|\bpont\b|\bponch|\bbonch|\bbonte/.test(t)) return 'PONTE';
  if (/intro|introdu|entro\b/.test(t)) return 'INTRO';
  if (/outro|outra|ending|\bend\b|final|\bfim\b|\btag\b|out ?row/.test(t)) return 'FINAL';
  if (/(verse|verso|vers|estrofe|worse|birds?)\b.*\bb\b|\bverso b\b|\bverse b\b/.test(t)) return 'VERSO B';
  if (/verse|verso|\bvers\b|estrofe|worse|\bbers\b|\bbirds?\b|\bfirst\b|\bverses\b|\bversus\b|\bverson?\b/.test(t)) return 'VERSO A';
  if (/instrumental|interlud|turn ?around|\bturn\b|\bsolo\b/.test(t)) return 'INTRO';
  return null;
}

// ouve cada aviso da guia e devolve { compasso: nome }
async function readGuideCues(pcm, sr, groups, onStep) {
  const asr = await VoiceAI.load(onStep);
  const names = {};
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (onStep) onStep(`Ouvindo a guia: aviso ${i + 1} de ${groups.length}`);
    // o aviso inteiro (palavra + contagem): pedaços muito curtos confundem o reconhecedor
    const full = await to16k(pcm, sr, g.start - 0.15, Math.min(g.end + 0.2, g.start + 2.2));
    let text = '', part = null, word = null;
    // tenta em inglês (a maioria das guias), depois em português, depois só a palavra do aviso
    const tries = [[full, 'english'], [full, 'portuguese'], ['word', 'english']];
    for (const [src, language] of tries) {
      let audio = src;
      if (src === 'word') {
        if (g.firstEnd - g.start < 0.15) break;
        audio = word || (word = await to16k(pcm, sr, g.start - 0.3, g.firstEnd + 0.4));
      }
      try {
        const r = await asr(audio, { task: 'transcribe', language });
        text = r && r.text ? r.text : '';
      } catch (e) { console.warn('voz', e); text = ''; }
      part = cueToPart(text);
      if (part) break;
    }
    g.text = text.trim();
    if (part) names[g.bar] = part;
  }
  return names;
}
