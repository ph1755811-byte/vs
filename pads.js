'use strict';
// Meu VS — "Meus pads": sets de pads gravados (um arquivo por tom).
// Cada tom é guardado como um loop sem emenda de até 1 minuto, em mono (o PA é mono).

const PAD_SECS = 60;   // quanto do arquivo é usado
const PAD_XF = 4;      // emenda do loop (s)

const PadBank = {
  sets: [],
  cache: new Map(), // "set:tom" -> AudioBuffer
  async load() { this.sets = await DB.all('pads'); },
  current() { return this.sets.find((s) => s.id === S.padSet) || null; },
  // tom disponível mais perto (para transpor os que faltam)
  nearest(set, k) {
    for (let d = 0; d <= 6; d++) {
      for (const shift of d ? [d, -d] : [0]) {
        const kk = (((k - shift) % 12) + 12) % 12;
        if (set.keys[kk]) return { kk, shift };
      }
    }
    return null;
  },
  async buffer(set, kk) {
    const ck = set.id + ':' + kk;
    if (this.cache.has(ck)) return this.cache.get(ck);
    const p = await DB.get('pcm', set.keys[kk]);
    if (!p) return null;
    const pcm = new Int16Array(p.data);
    const buf = E.ctx.createBuffer(1, pcm.length, p.sr);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    this.cache.set(ck, buf);
    while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value); // guarda só os últimos
    return buf;
  },
  async makeVoice(k) {
    const set = this.current();
    if (!set) return null;
    const n = this.nearest(set, k);
    if (!n) return null;
    const buf = await this.buffer(set, n.kk);
    if (!buf) return null;
    const c = E.ctx;
    const src = c.createBufferSource();
    src.buffer = buf; src.loop = true;
    src.playbackRate.value = Math.pow(2, n.shift / 12);
    const g = c.createGain(); g.gain.value = 0;
    src.connect(g).connect(Pad.sampleIn);
    src.start(c.currentTime, Math.random() * buf.duration * 0.5); // começa num ponto qualquer: soa mais natural
    return { g, oscs: [src] };
  },
};

/* ---------- tom pelo nome do arquivo ---------- */
function keyFromFileName(name) {
  const base = name.replace(/\.[^.]+$/, '');
  const toks = base.split(/[\s_\-().,\[\]]+/);
  for (const tok of toks) {
    // "C", "C#", "Db", "F#m", "Bbmaj", "Csharp"... (letra maiúscula, para não confundir com "a", "e" do português)
    const m = tok.match(/^([A-G])(#|♯|b|♭|sharp|flat|s)?(m|min|minor|menor|maj|major|maior|M)?$/);
    if (!m) continue;
    const base12 = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
    const acc = /^(#|♯|sharp|s)$/.test(m[2] || '') ? 1 : /^(b|♭|flat)$/.test(m[2] || '') ? -1 : 0;
    return (base12 + acc + 12) % 12;
  }
  return null;
}

/* ---------- lê só o começo de arquivos grandes ---------- */
// WAV: monta um WAV menor só com os primeiros segundos (evita estourar a memória do iPhone com pads de 1 hora)
async function wavHead(file, secs) {
  const head = new DataView(await file.slice(0, 65536).arrayBuffer());
  const tag = (o) => String.fromCharCode(head.getUint8(o), head.getUint8(o + 1), head.getUint8(o + 2), head.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let o = 12, byteRate = 0, dataStart = -1;
  while (o + 8 <= head.byteLength) {
    const id = tag(o), size = head.getUint32(o + 4, true);
    if (id === 'fmt ') byteRate = head.getUint32(o + 16, true);
    if (id === 'data') { dataStart = o + 8; break; }
    o += 8 + size + (size & 1);
  }
  if (dataStart < 0 || !byteRate) return null;
  const blockAlign = head.getUint16(32, true) || 4;
  let dataBytes = Math.min(file.size - dataStart, Math.ceil(byteRate * secs));
  dataBytes -= dataBytes % blockAlign;
  const out = new Uint8Array(dataStart + dataBytes);
  out.set(new Uint8Array(await file.slice(0, dataStart).arrayBuffer()), 0);
  out.set(new Uint8Array(await file.slice(dataStart, dataStart + dataBytes).arrayBuffer()), dataStart);
  const dv = new DataView(out.buffer);
  dv.setUint32(4, out.length - 8, true);
  dv.setUint32(dataStart - 4, dataBytes, true);
  return out.buffer;
}
async function readPadAudio(file) {
  const need = PAD_SECS + PAD_XF + 1;
  let ab = null;
  if (/\.wav$/i.test(file.name) || file.type === 'audio/wav' || file.type === 'audio/x-wav') ab = await wavHead(file, need);
  if (!ab && /\.mp3$/i.test(file.name) && file.size > 3 * 1048576) ab = await file.slice(0, 3 * 1048576).arrayBuffer(); // ~1 min em 320 kbps
  if (!ab) {
    if (file.size > 120 * 1048576) throw new Error('arquivo grande demais neste formato; use WAV ou MP3');
    ab = await file.arrayBuffer();
  }
  return new Promise((res, rej) => { const p = E.ctx.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
}

/* ---------- loop sem emenda ---------- */
function bakeLoop(audio) {
  const sr = audio.sampleRate, nc = audio.numberOfChannels;
  const L = Math.min(audio.length, Math.round((PAD_SECS + PAD_XF) * sr));
  const mono = new Float32Array(L);
  for (let c = 0; c < nc; c++) { const d = audio.getChannelData(c); for (let i = 0; i < L; i++) mono[i] += d[i] / nc; }
  // pula o silêncio do começo
  let s0 = 0; while (s0 < L && Math.abs(mono[s0]) < 0.003) s0++;
  const src = mono.subarray(Math.min(s0, L - 1));
  const X = Math.min(Math.round(PAD_XF * sr), Math.floor(src.length / 4));
  const N = src.length - X;
  const out = new Int16Array(N);
  let peak = 0;
  for (let i = 0; i < src.length; i++) peak = Math.max(peak, Math.abs(src[i]));
  const norm = peak > 0 ? Math.min(4, 0.7 / peak) : 1; // nivela o volume entre os tons
  for (let k = 0; k < N; k++) {
    let v;
    if (k < N - X) v = src[k + X];
    else { const j = k - (N - X); const w = j / X; v = src[k + X] * Math.sqrt(1 - w) + src[j] * Math.sqrt(w); }
    v *= norm;
    out[k] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
  }
  return { pcm: out, sr };
}

/* ---------- importar um set ---------- */
async function importPadSet(name, files, onStep) {
  await E.init();
  let set = PadBank.sets.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!set) set = { id: uid(), name, keys: {} };
  const report = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (onStep) onStep(`Preparando pad ${i + 1} de ${files.length}:\n${f.name}`);
    try {
      const audio = await readPadAudio(f);
      const { pcm, sr } = bakeLoop(audio);
      let k = keyFromFileName(f.name), how = 'nome';
      if (k === null) {
        const acc = new Float32Array(12);
        addChroma(pcm, sr, acc);
        const kk = keyFromChroma(acc);
        k = kk ? parseKey(kk.name) : null; how = 'som';
      }
      if (k === null) { report.push(`${f.name}: não descobri o tom`); continue; }
      if (set.keys[k]) await DB.del('pcm', set.keys[k]).catch(() => {});
      const id = uid();
      await DB.put('pcm', { id, sr, len: pcm.length, data: pcm.buffer });
      set.keys[k] = id;
      report.push(`${KEYS[k]} ← ${f.name}${how === 'som' ? ' (tom pelo som)' : ''}`);
    } catch (e) {
      console.error(e);
      report.push(`${f.name}: erro (${e.message})`);
    }
  }
  if (Object.keys(set.keys).length) await DB.put('pads', set);
  await PadBank.load();
  PadBank.cache.clear();
  return { set, report };
}

async function deletePadSet(id) {
  const set = PadBank.sets.find((s) => s.id === id);
  if (!set) return;
  for (const pid of Object.values(set.keys)) await DB.del('pcm', pid).catch(() => {});
  await DB.del('pads', id);
  if (S.padSet === id) { S.padSet = 'syn:warm'; saveS(); }
  await PadBank.load();
  PadBank.cache.clear();
}

/* ---------- tela ---------- */
function renderPadSets() {
  const sel = $('#pad-set');
  sel.innerHTML = '<optgroup label="Timbres do app">' +
    Object.entries(PAD_PRESETS).map(([id, p]) => `<option value="syn:${id}">Timbre: ${p.name}</option>`).join('') + '</optgroup>' +
    (PadBank.sets.length ? '<optgroup label="Meus pads">' + PadBank.sets.map((s) => `<option value="${s.id}">Timbre: ${esc(s.name)}</option>`).join('') + '</optgroup>' : '');
  sel.value = PadBank.current() ? S.padSet : 'syn:' + padPresetId();
  $('#padsets-list').innerHTML = PadBank.sets.length
    ? PadBank.sets.map((s) => {
      const keys = KEYS.map((k, i) => `<span class="pk ${s.keys[i] ? 'has' : ''}">${k}</span>`).join('');
      const n = Object.keys(s.keys).length;
      return `<div class="item padset"><div class="t"><b>${esc(s.name)}</b><small>${n} de 12 tons gravados${n < 12 ? ' · os outros são transpostos' : ''}</small><div class="pkeys">${keys}</div></div>
        <button class="danger" data-del-pad="${s.id}">Excluir</button></div>`;
    }).join('')
    : '<p class="hint">Nenhum set ainda.</p>';
}
async function selectPadSet(id) {
  S.padSet = id || 'syn:warm'; saveS();
  renderPadSets();
  Pad.applyPreset();
  if (Pad.on) { const k = Pad.key; Pad.key = null; Pad.play(k, Math.min(2, S.padXfade)).then(renderPad); }
}

$('#pad-set').addEventListener('change', (e) => selectPadSet(e.target.value));
$('#pad-manage').addEventListener('click', () => { renderPadSets(); $('#pad-sheet').classList.remove('hidden'); });
$('#pad-sheet-close').addEventListener('click', () => $('#pad-sheet').classList.add('hidden'));
$('#pad-sheet').addEventListener('click', async (e) => {
  if (e.target.id === 'pad-sheet') { $('#pad-sheet').classList.add('hidden'); return; }
  const b = e.target.closest('[data-del-pad]');
  if (!b) return;
  const set = PadBank.sets.find((s) => s.id === b.dataset.delPad);
  if (!set || !confirm(`Excluir o set de pads "${set.name}" deste aparelho?`)) return;
  await deletePadSet(set.id); renderPadSets(); toast('Set excluído');
});
$('#padset-files').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const name = $('#padset-name').value.trim() || 'Meus pads';
  loading(true, 'Preparando os pads...');
  let r;
  try { r = await importPadSet(name, files, (m) => loading(true, m)); }
  finally { loading(false); }
  $('#padset-report').innerHTML = r.report.map((x) => `<div>${esc(x)}</div>`).join('');
  if (Object.keys(r.set.keys).length) { await selectPadSet(r.set.id); toast(`Set "${r.set.name}" pronto`); }
});

