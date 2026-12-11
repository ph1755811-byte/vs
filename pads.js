'use strict';
// Meu VS — "Meus pads": sets de pads gravados (um arquivo por tom).
// Cada tom é guardado como um loop sem emenda de até 1 minuto, em mono (o PA é mono).

const PAD_SECS = 60;   // quanto do arquivo é usado
const PAD_XF = 4;      // emenda do loop (s)

const PadBank = {
  sets: [],
  cache: new Map(), // "set:tom" -> AudioBuffer
  async load() { this.sets = await DB.all('pads'); },
  get(id) { return this.sets.find((s) => s.id === id) || null; },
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
  async makeVoice(k, setId, dest) {
    const set = this.get(setId);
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
    src.connect(g).connect(dest);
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
  S.padLayers.forEach((l) => { if (l.src === id) l.src = 'syn:warm'; }); saveS();
  await PadBank.load();
  PadBank.cache.clear();
}

/* ---------- tela: Pad Mix ---------- */
function padSourceOptions(sel) {
  const syn = Object.entries(PAD_PRESETS).map(([id, p]) => `<option value="syn:${id}" ${sel === 'syn:' + id ? 'selected' : ''}>${p.name}</option>`).join('');
  const mine = PadBank.sets.map((s) => `<option value="${s.id}" ${sel === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
  return `<optgroup label="Timbres do app">${syn}</optgroup>` + (mine ? `<optgroup label="Meus pads">${mine}</optgroup>` : '');
}
const VOL_ICON = '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4zM16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
// ícones dos controles de cada canal
const PI = {
  cut: '<svg viewBox="0 0 24 24"><path d="M2 8h9c3 0 4 1 5.5 4S19 20 22 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  hp: '<svg viewBox="0 0 24 24"><path d="M2 20c3 0 4-8 5.5-11S10 6 13 6h9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  rev: '<svg viewBox="0 0 24 24"><path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 11v2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  pulse: '<svg viewBox="0 0 24 24"><path d="M2 12h3l2-6 3 12 3-12 3 12 2-6h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  auto: '<svg viewBox="0 0 24 24"><path d="M5 19 10 5h4l5 14M7.5 13h9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const PARAM = {
  cut: { label: 'Filtro', def: 50, txt: (v) => (v < 50 ? 'Fechado' : v > 50 ? 'Aberto' : 'Normal') },
  hp: { label: 'Graves', def: 0, txt: (v) => (v === 0 ? 'Sem corte' : 'Corta ' + Math.round(layerHp(v)) + ' Hz') },
  rev: { label: 'Reverb', def: 50, txt: (v) => (v === 50 ? 'Normal' : v < 50 ? 'Mais seco' : 'Mais longe') },
};
const PULSE_TXT = ['Pulsar', '♩ Pulsar', '♫ Pulsar'];
const padOpen = {}; // qual controle está aberto em cada canal
function pchIcons(i) {
  const cfg = S.padLayers[i], o = padOpen[i];
  const on = { cut: cfg.cut !== 50, hp: cfg.hp > 0, rev: cfg.rev !== 50 };
  return ['cut', 'hp', 'rev'].map((k) => `<button class="pi ${on[k] ? 'on' : ''} ${o === k ? 'open' : ''}" data-p="${k}">${PI[k]}<small>${PARAM[k].label}</small></button>`).join('') +
    `<button class="pi ${cfg.pulse ? 'on' : ''}" data-t="pulse">${PI.pulse}<small>${PULSE_TXT[cfg.pulse]}</small></button>` +
    `<button class="pi ${cfg.auto ? 'on' : ''}" data-t="auto">${PI.auto}<small>Auto</small></button>`;
}
function pchParam(i) {
  const k = padOpen[i]; if (!k) return '';
  const v = S.padLayers[i][k];
  return `<div class="pch-param"><span class="pp-label">${PARAM[k].label}</span><input type="range" class="pch-pv" min="0" max="100" value="${v}"><span class="pp-val">${PARAM[k].txt(v)}</span></div>`;
}
function renderPadMix() {
  const box = $('#padmix'); if (!box) return;
  box.innerHTML = PAD_CHANNELS.map((name, i) => {
    const cfg = S.padLayers[i];
    // se um set de "Meus pads" foi apagado, volta para um timbre do app
    if (!String(cfg.src).startsWith('syn:') && !PadBank.get(cfg.src)) cfg.src = 'syn:warm';
    return `<div class="pch ${cfg.vol > 0 ? '' : 'off'}" data-i="${i}">
      <div class="pch-top"><span class="pch-name">${name}</span><select class="pch-src">${padSourceOptions(cfg.src)}</select><span class="pch-pct">${cfg.vol}%</span></div>
      <div class="pch-row"><span class="pch-ico">${VOL_ICON}</span><input type="range" class="pch-vol" min="0" max="100" value="${cfg.vol}"><div class="pch-meter">${'<i></i>'.repeat(6)}</div></div>
      <div class="pch-icons">${pchIcons(i)}</div>
      <div class="pch-pbox">${pchParam(i)}</div>
    </div>`;
  }).join('');
}
function refreshPch(i) {
  const ch = document.querySelector(`#padmix .pch[data-i="${i}"]`); if (!ch) return;
  ch.querySelector('.pch-icons').innerHTML = pchIcons(i);
  ch.querySelector('.pch-pbox').innerHTML = pchParam(i);
}
function renderPadSets() {
  $('#padsets-list').innerHTML = PadBank.sets.length
    ? PadBank.sets.map((s) => {
      const keys = KEYS.map((k, i) => `<span class="pk ${s.keys[i] ? 'has' : ''}">${k}</span>`).join('');
      const n = Object.keys(s.keys).length;
      return `<div class="item padset"><div class="t"><b>${esc(s.name)}</b><small>${n} de 12 tons gravados${n < 12 ? ' · os outros são transpostos' : ''}</small><div class="pkeys">${keys}</div></div>
        <button class="danger" data-del-pad="${s.id}">Excluir</button></div>`;
    }).join('')
    : '<p class="hint">Nenhum set ainda.</p>';
  renderPadMix();
}
// medidores dos canais (chamado pela tela, ~30x por segundo)
function padMeters() {
  if (!Pad.layers.length) return;
  document.querySelectorAll('#padmix .pch').forEach((el) => {
    const L = Pad.layers[+el.dataset.i]; if (!L) return;
    let lit = 0;
    if (L.voice) {
      L.an.getFloatTimeDomainData(L.buf);
      let pk = 0; for (let j = 0; j < L.buf.length; j += 2) { const v = Math.abs(L.buf[j]); if (v > pk) pk = v; }
      lit = Math.max(0, Math.min(6, Math.round((20 * Math.log10(pk + 1e-6) + 48) / 7)));
    }
    if (el._lit !== lit) { el._lit = lit; el.querySelectorAll('.pch-meter i').forEach((m, j) => m.classList.toggle('on', j < lit)); }
  });
}
let padSaveTimer;
const savePadSoon = () => { clearTimeout(padSaveTimer); padSaveTimer = setTimeout(saveS, 400); };

$('#padmix').addEventListener('input', (e) => {
  const ch = e.target.closest('.pch'); if (!ch) return;
  const i = +ch.dataset.i, cfg = S.padLayers[i];
  if (e.target.classList.contains('pch-vol')) {
    const was = cfg.vol;
    cfg.vol = +e.target.value;
    ch.querySelector('.pch-pct').textContent = cfg.vol + '%';
    ch.classList.toggle('off', cfg.vol === 0);
    if (Pad.layers.length) {
      Pad.applyLayer(i);
      if (Pad.on && was === 0 && cfg.vol > 0) Pad.startLayer(i, 1.5);   // canal ligado com o pad tocando
      if (Pad.on && cfg.vol === 0) Pad.stopLayer(i, 0.3);
    }
  }
  if (e.target.classList.contains('pch-pv')) { // filtro, graves ou reverb (o que estiver aberto)
    const k = padOpen[i]; if (!k) return;
    cfg[k] = +e.target.value;
    ch.querySelector('.pp-val').textContent = PARAM[k].txt(cfg[k]);
    if (Pad.layers.length) Pad.applyLayer(i);
    const icon = ch.querySelector(`.pi[data-p="${k}"]`);
    if (icon) icon.classList.toggle('on', cfg[k] !== PARAM[k].def);
  }
  savePadSoon();
});
// segurar um ícone (meio segundo) desliga aquele efeito; tocar continua abrindo o controle
let piHold = null, piHeld = false;
function piOff(b) {
  const i = +b.closest('.pch').dataset.i, cfg = S.padLayers[i];
  if (b.dataset.p) {
    const k = b.dataset.p; cfg[k] = PARAM[k].def;
    if (padOpen[i] === k) padOpen[i] = null;
    if (Pad.layers.length) Pad.applyLayer(i);
    toast(`${PAD_CHANNELS[i]}: ${PARAM[k].label} desligado`);
  } else if (b.dataset.t === 'pulse') {
    cfg.pulse = 0; if (Pad.layers.length) Pad.syncPulse(i);
    toast(`${PAD_CHANNELS[i]}: sem pulsar`);
  } else if (b.dataset.t === 'auto') {
    cfg.auto = false; if (Pad.layers.length) Pad.applyLayer(i);
    toast(`${PAD_CHANNELS[i]}: filtro manual`);
  }
  if (navigator.vibrate) navigator.vibrate(20);
  refreshPch(i); saveS();
}
$('#padmix').addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.pi'); if (!b) return;
  piHeld = false; clearTimeout(piHold);
  piHold = setTimeout(() => { piHeld = true; piOff(b); }, 550);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => $('#padmix').addEventListener(ev, () => clearTimeout(piHold)));
$('#padmix').addEventListener('contextmenu', (e) => { if (e.target.closest('.pi')) e.preventDefault(); });
$('#padmix').addEventListener('click', (e) => {
  const b = e.target.closest('.pi'); if (!b) return;
  if (piHeld) { piHeld = false; return; } // foi um "segurar": já desligou
  const i = +b.closest('.pch').dataset.i, cfg = S.padLayers[i];
  if (b.dataset.p) { padOpen[i] = padOpen[i] === b.dataset.p ? null : b.dataset.p; refreshPch(i); return; }
  if (b.dataset.t === 'pulse') {
    cfg.pulse = (cfg.pulse + 1) % 3;
    if (Pad.layers.length) Pad.syncPulse(i);
    toast(cfg.pulse ? `${PAD_CHANNELS[i]}: pulsando em ${cfg.pulse === 1 ? 'semínimas' : 'colcheias'} no BPM da música` : `${PAD_CHANNELS[i]}: sem pulsar`);
  }
  if (b.dataset.t === 'auto') {
    cfg.auto = !cfg.auto;
    if (!cfg.auto && Pad.layers.length) Pad.applyLayer(i); // volta ao filtro manual
    toast(cfg.auto ? `${PAD_CHANNELS[i]}: filtro automático (fecha no verso, abre no refrão)` : `${PAD_CHANNELS[i]}: filtro manual`);
  }
  refreshPch(i); saveS();
});
$('#padmix').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('pch-src')) return;
  const i = +e.target.closest('.pch').dataset.i;
  S.padLayers[i].src = e.target.value; saveS();
  if (!Pad.layers.length) return;
  Pad.applyLayer(i);
  if (Pad.on && S.padLayers[i].vol > 0) Pad.startLayer(i, 1.5); // troca o timbre na hora, com transição
});
// toque duplo no controle volta ao normal
$('#padmix').addEventListener('dblclick', (e) => {
  if (!e.target.classList.contains('pch-pv')) return;
  const i = +e.target.closest('.pch').dataset.i, k = padOpen[i];
  e.target.value = PARAM[k].def; e.target.dispatchEvent(new Event('input', { bubbles: true }));
});
$('#pad-manage').addEventListener('click', () => { renderPadSets(); $('#pad-sheet').classList.remove('hidden'); });
$('#pad-sheet-close').addEventListener('click', () => $('#pad-sheet').classList.add('hidden'));
$('#pad-sheet').addEventListener('click', async (e) => {
  if (e.target.id === 'pad-sheet') { $('#pad-sheet').classList.add('hidden'); return; }
  const b = e.target.closest('[data-del-pad]');
  if (!b) return;
  const set = PadBank.get(b.dataset.delPad);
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
  if (Object.keys(r.set.keys).length) {
    // coloca o set novo no canal BASE
    S.padLayers[0].src = r.set.id; saveS();
    renderPadSets();
    if (Pad.layers.length) { Pad.applyLayer(0); if (Pad.on) Pad.startLayer(0, 1.5); }
    toast(`Set "${r.set.name}" pronto e colocado no canal BASE`);
  }
});

// ícone ao lado de "Seguir tom da música": abre e fecha o Pad Mix
function showPadMix(open) {
  S.padMixOpen = open; saveS();
  $('#padmix-wrap').classList.toggle('hidden', !open);
  $('#pad-mix-btn').classList.toggle('active', open);
  $('#pad-mix-btn').setAttribute('aria-label', open ? 'Fechar o Pad Mix' : 'Abrir o Pad Mix');
}
$('#pad-mix-btn').addEventListener('click', () => {
  showPadMix(!S.padMixOpen);
  if (S.padMixOpen) $('#padmix-wrap').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});
showPadMix(!!S.padMixOpen);
