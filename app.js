'use strict';
const APP_VERSION = '2.14.1';

/* ====================== utilidades ====================== */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clone = (o) => JSON.parse(JSON.stringify(o));
function fmt(t) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0; t = Math.abs(t);
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return (neg ? '-' : '') + m + ':' + String(s).padStart(2, '0');
}
function parseTime(str) {
  str = String(str || '').trim().replace(',', '.');
  if (!str) return NaN;
  if (str.includes(':')) { const [m, s] = str.split(':'); return (+m) * 60 + (+s); }
  return +str;
}
let toastTimer;
function toast(msg, ms = 2400) {
  const el = $('#toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}
function loading(on, text) {
  $('#loading').classList.toggle('hidden', !on);
  if (text) $('#loading-text').textContent = text;
}
const faderGain = (x) => (x <= 0 ? 0 : Math.pow(10, (x * 0.66 - 60) / 20)); // 0..100 → -60..+6 dB (91 ≈ 0 dB)
const faderDb = (x) => (x <= 0 ? '-∞' : (x * 0.66 - 60 >= 0 ? '+' : '') + (x * 0.66 - 60).toFixed(1));

const KEYS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
function parseKey(k) {
  const m = String(k || '').trim().match(/^([A-Ga-g])\s*([#b♯♭]?)/);
  if (!m) return null;
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()];
  const acc = m[2] === '#' || m[2] === '♯' ? 1 : m[2] === 'b' || m[2] === '♭' ? -1 : 0;
  return (base + acc + 12) % 12;
}

/* ====================== banco de dados local ====================== */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('meu-vs', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const n of ['songs', 'setlists', 'pcm', 'pads']) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, { keyPath: 'id' });
      };
      r.onsuccess = () => { DB.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  // o iPhone às vezes derruba o banco (app muito tempo em segundo plano): reabre e tenta mais uma vez
  req(store, mode, fn) {
    return DB.once(store, mode, fn).catch(async (e) => {
      if (!e || !(e.name === 'InvalidStateError' || /connection|closing|closed/i.test(e.message || ''))) throw e;
      await DB.open(); return DB.once(store, mode, fn);
    });
  },
  once(store, mode, fn) {
    return new Promise((res, rej) => {
      const tx = DB.db.transaction(store, mode);
      const r = fn(tx.objectStore(store));
      tx.oncomplete = () => res(r ? r.result : undefined);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('abort'));
    });
  },
  all: (s) => DB.req(s, 'readonly', (o) => o.getAll()),
  get: (s, k) => DB.req(s, 'readonly', (o) => o.get(k)),
  put: (s, v) => DB.req(s, 'readwrite', (o) => o.put(v)),
  del: (s, k) => DB.req(s, 'readwrite', (o) => o.delete(k)),
};

/* ====================== configurações ====================== */
const S = Object.assign({
  activeSetlist: '', endMode: 'stop',
  vsVol: 91, foneVol: 91, vsFoneVol: 91, clickVol: 75,
  vsOut: '1', foneOut: '2', rehearsal: false,
  vsToFone: false, foneToPa: false, clickOut: '', // links manuais (vazio = padrão)
  padVol: 60, padBright: 45, padFollow: true, padSet: 'syn:warm',
  clickSound: 'seco', cueVol: 80, cueOn: true, jumpMode: 'section', fadeSecs: 4, padXfade: 3, countMode: '0', confirmSwitch: true, keepAwake: true, sinkId: '',
}, JSON.parse(localStorage.getItem('meu-vs.settings') || '{}'));
if (!S.jumpFix2) { S.jumpMode = 'section'; S.jumpFix2 = true; } // padrão: troca quando a parte atual terminar
if (!S.countFix1) { S.countMode = '0'; S.countFix1 = true; } // antes vinha "automática" e tocava um compasso de click antes
const saveS = () => localStorage.setItem('meu-vs.settings', JSON.stringify(S));

const State = { songs: [], setlists: [], cur: null, curIndex: -1 };
const songById = (id) => State.songs.find((s) => s.id === id);

/* ====================== roteamento ====================== */
function outCode(kind) {
  if (S.rehearsal) return '12';
  return kind === 'vs' ? S.vsOut : S.foneOut;
}
// para onde vai cada fonte: 'pa', 'fone' ou 'ambos'
const OUT_CYCLE = ['pa', 'fone', 'ambos'];
const OUT_LABEL = { pa: 'PA', fone: 'FONE', ambos: 'PA+F' };
function defaultDest(role) { // role: 'vs' (instrumentos) ou 'fone' (click, guia)
  if (role === 'vs') return S.vsToFone ? 'ambos' : 'pa';
  return S.foneToPa ? 'ambos' : 'fone';
}
const trackDest = (t) => t.out || defaultDest(t.role);
// ajustes dos canais principais feitos com uma música aberta ficam guardados nela; sem ajuste próprio, vale o geral (S)
const MST = { vsVol: 'mVsVol', vsFoneVol: 'mVsFoneVol', foneVol: 'mFoneVol', clickVol: 'mClickVol', cueVol: 'mCueVol', clickOut: 'mClickOut' };
const mst = (k) => { const v = E.song ? E.song[MST[k]] : undefined; return v !== undefined ? v : k === 'vsFoneVol' && S[k] === undefined ? 91 : S[k]; };
function setMst(k, v) { if (E.song) { E.song[MST[k]] = v; saveSongSoon(E.song); } else { S[k] = v; saveS(); } }
const clickDest = () => mst('clickOut') || defaultDest('fone');
// lista de [canal, ganho do master] para um destino
// knob de cada faixa = volume dela no fone (só quando ela vai para PA e fone). 50 = igual ao PA
const knobMul = (k) => { k = k === undefined ? 50 : +k; return k <= 50 ? (k / 50) ** 2 : 1 + (k - 50) / 50; };
function destRoute(dest, paG = 1, foneG = 1, pan = 50) {
  const m = new Map();
  const add = (kind, g) => { for (const c of chans(outCode(kind))) m.set(c, Math.max(m.get(c) || 0, g)); };
  if (dest !== 'fone') add('vs', faderGain(mst('vsVol')) * paG);
  if (dest !== 'pa') add('fone', faderGain(mst('foneVol')) * foneG);
  // fone comum (tudo nos dois lados): o knob vira pan esquerda/direita
  if (S.rehearsal && pan !== 50 && m.has(0) && m.has(1)) {
    const p = (pan - 50) / 50; // -1 esquerda · +1 direita
    m.set(0, m.get(0) * Math.min(1, 1 - p));
    m.set(1, m.get(1) * Math.min(1, 1 + p));
  }
  return [...m];
}
function chans(code) {
  const n = E.nOut || 2;
  const list = code.split('').map((d) => +d - 1).filter((c) => c >= 0 && c < n);
  return list.length ? list : [0];
}

/* ====================== motor de áudio ====================== */
const E = {
  ctx: null, node: null, merger: null, nOut: 2, maxCh: 0, ready: false, initing: null,
  song: null, pos: 0, playing: false, duration: 0, rate: 1, loop: null,
  peaks: {}, clickPeak: 0, outPeaks: [],

  init() {
    if (this.ready) return Promise.resolve();
    if (this.initing) return this.initing;
    this.initing = (async () => {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC || !window.AudioWorkletNode) throw new Error('Este navegador não tem o recurso de áudio necessário (AudioWorklet).');
      // 'playback' toca mesmo com o iPhone no silencioso; 'auto' deixa o som aparecer na gravação de tela
      try { if (navigator.audioSession) navigator.audioSession.type = S.recCompat ? 'auto' : 'playback'; } catch (e) { /* opcional */ }
      this.ctx = new AC({ latencyHint: 'interactive' });
      const d = this.ctx.destination;
      this.maxCh = d.maxChannelCount || 2;
      this.nOut = this.maxCh >= 4 ? 4 : 2;
      try {
        d.channelCount = this.nOut;
        d.channelCountMode = 'explicit';
        d.channelInterpretation = 'discrete';
      } catch (e) { this.nOut = 2; }
      await this.ctx.audioWorklet.addModule('worklet.js?v=' + APP_VERSION); // mesma versão do app
      this.node = new AudioWorkletNode(this.ctx, 'vs-processor', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [this.nOut],
      });
      this.node.channelInterpretation = 'discrete';
      this.node.connect(d);
      this.merger = this.ctx.createChannelMerger(this.nOut);
      this.merger.channelInterpretation = 'discrete';
      this.merger.connect(d);
      this.node.port.onmessage = (e) => this.onMsg(e.data);
      Pad.init();
      if (S.sinkId && typeof this.ctx.setSinkId === 'function') this.ctx.setSinkId(S.sinkId).catch(() => {});
      this.ready = true;
      setTimeout(() => this.checkRate(true), 1500);
      Guide.load();
      fixOutSettings();
      applyRouting();
      renderAjustes();
    })();
    this.initing.catch((e) => { this.initing = null; toast(e.message, 5000); });
    return this.initing;
  },

  send(m, transfer) { if (this.node) this.node.port.postMessage(m, transfer || []); },

  // iPhone: ao conectar/desconectar a interface (ex.: Scarlett em 44.1 kHz), o Safari pode continuar na taxa antiga
  // e a música sai acelerada ou lenta. Aqui o app confere a taxa do aparelho e, se mudou, recria o áudio.
  rateCheckAt: 0, hwRate: 0,
  lastRebuildAt: 0,
  async checkRate(force) {
    if (!this.ready || this.rebuilding) return false;
    if (this.playing || (typeof Metro !== 'undefined' && Metro.on)) return false; // nunca mexe no áudio tocando
    const now = Date.now();
    if (!force && now - this.rateCheckAt < 4000) return false;
    if (now - this.lastRebuildAt < 15000) return false; // no máximo uma recriação a cada 15 s
    this.rateCheckAt = now;
    let hw = 0;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const t = new AC(); hw = t.sampleRate; await t.close();
    } catch (e) { return false; }
    this.hwRate = hw;
    if (hw && Math.abs(hw - this.ctx.sampleRate) > 1) {
      if (this.playing || (typeof Metro !== 'undefined' && Metro.on)) return false; // nunca mexe tocando; ajusta quando parar
      this.lastRebuildAt = now;
      await this.rebuild();
      toast(`A saída de áudio mudou (${hw} Hz). Áudio reajustado.`, 4000);
      return true;
    }
    return false;
  },
  async rebuild() {
    this.rebuilding = true;
    const song = this.song, pos = Math.max(0, this.pos), padKey = Pad.on ? Pad.key : null;
    try { await this.ctx.close(); } catch (e) { /* já fechado */ }
    this.ctx = null; this.node = null; this.merger = null; this.ready = false; this.initing = null; this.playing = false;
    Pad.layers = []; Pad.on = false; Pad.key = null;
    if (typeof PadBank !== 'undefined') PadBank.cache.clear();
    try {
      await this.init();
      if (song) { await this.load(song); if (pos) this.seek(pos); }
      if (padKey !== null) await Pad.play(padKey, 1);
    } catch (e) {
      console.error(e); toast('Não consegui reajustar o áudio. Toque na música de novo para recarregar.', 5000);
    } finally { this.rebuilding = false; }
    renderPalco();
  },

  onMsg(m) {
    if (m.type === 'pos') {
      this.pos = m.pos; this.playing = m.playing;
      this.peaks = m.peaks; this.clickPeak = m.click; this.cuePeak = m.cue; this.outPeaks = m.out;
      if (this.playing) { Arr.tick(); Halt.tick(); Guide.tick(); if (typeof Ensaio !== 'undefined') Ensaio.tick(); }
    } else if (m.type === 'jumped') {
      this.pos = m.to; Jump.done();
    } else if (m.type === 'stopped') {
      this.playing = false; this.pos = m.pos; Jump.clear(true); Halt.off(); Guide.reset();
      if (m.reason === 'section') { Arr.idx = m.idx || 0; Halt.resume = Arr.idx > 0; this.setLoop(null); renderArrCur(); }
      else if (m.reason !== 'pause') Arr.idx = 0;
      if (m.reason === 'stop' || m.reason === 'ended' || m.reason === 'fade') { this.setLoop(null); }
      if (m.reason === 'ended' || m.reason === 'fade') onSongEnded();
    }
  },

  async load(song) {
    await this.init();
    // solta o áudio da música anterior ANTES de ler a nova (senão a memória dobra e o iPhone pode fechar o app)
    this.send({ type: 'load', tracks: [], duration: 0 });
    Jump.clear(true); Halt.off(); Halt.resume = false; Guide.reset(); Arr.idx = 0; Arr.fading = false; Arr.preview = false;
    const tracks = [], transfer = [];
    let dur = 0;
    for (const t of song.tracks) {
      const p = await DB.get('pcm', t.id);
      if (!p) continue;
      tracks.push({ id: t.id, buf: p.data, sr: p.sr });
      transfer.push(p.data);
      dur = Math.max(dur, p.len / p.sr);
    }
    if (!dur && song.clickGen && song.bpm) dur = 15 * 60; // só click: 15 min
    this.duration = dur; this.song = song; this.pos = 0; this.playing = false;
    this.send({ type: 'load', tracks, duration: dur }, transfer);
    this.setLoop(null);
    this.setRate(song.rate || 1);
    applyRouting(); applyGains(); applyClick();
  },

  async play() {
    await this.init();
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (!this.song) { toast('Escolha uma música primeiro'); return; }
    const s = this.song;
    const its = Arr.items();
    if (its && this.loop) { /* ensaio/repetir: toca o trecho como está */ }
    else if (its && this.pos <= 0.05 && !Halt.resume) { Arr.idx = 0; Arr.fading = false; this.pos = its[0].a; if (its[0].a > 0.05) this.send({ type: 'seek', pos: this.pos }); }
    else if (its) Arr.resync(its, this.pos);
    let from = this.pos, countEnd = -1e9;
    const bars = S.countMode === 'auto' ? (+s.countIn || 0) : +S.countMode;
    if (from <= 0.05 && bars > 0 && s.bpm > 0 && !Halt.resume) {
      const off = s.clickOffset || 0;
      countEnd = off;
      from = off - bars * (s.beats || 4) * 60 / s.bpm;
    }
    this.countEnd = countEnd; Halt.resume = false;
    Guide.reset();
    this.send({ type: 'play', pos: from, countEnd });
    this.pos = from;
    setTimeout(() => Pad.syncAllPulses(), 80);
    this.playing = true;
    Wake.on();
  },
  pause() { this.send({ type: 'pause' }); },
  stop() { this.send({ type: 'stop' }); this.setLoop(null); this.pos = 0; this.playing = false; Arr.idx = 0; Arr.fading = false; Jump.clear(true); Halt.off(); Halt.resume = false; Guide.reset(); renderJumpQueue(); },
  seek(t) { this.pos = Math.max(0, Math.min(t, this.duration)); Jump.clear(true); Halt.sent = ''; Halt.resume = false; Guide.reset(); this.send({ type: 'seek', pos: this.pos }); if (this.playing) setTimeout(() => Pad.syncAllPulses(), 80); },
  fade(secs) { this.send({ type: 'fade', secs }); },
  panic() { this.send({ type: 'panic' }); Pad.stop(0.15); renderPad(); },
  setRate(r) { this.rate = r; this.send({ type: 'rate', r }); if (typeof Pad !== 'undefined' && Pad.layers.length) Pad.syncAllPulses(); },
  setLoop(l) {
    if (l && Jump.q && Jump.q.auto) Jump.clear(); // repetir manda: tira o pulo automático do arranjo
    this.loop = l; this.send({ type: 'loop', loop: l }); updateLoopBtn();
  },
};

// volume da faixa no fone: fader próprio (t.vf); músicas antigas seguem o PA (com o antigo knob)
const foneLevel = (t) => (t.vf !== undefined ? faderGain(t.vf) : faderGain(t.vol) * knobMul(t.fone));
const foneFaderVal = (t) => (t.vf !== undefined ? t.vf : t.vol);
function applyRouting(onlyEngine) {
  if (!E.ready) return;
  const r = {};
  if (E.song) {
    const vsF = faderGain(mst('vsFoneVol'));
    for (const t of E.song.tracks) {
      const pa = faderGain(t.vol);
      // instrumentos: fader do PA e fader do FONE separados (no Fone comum vale só o do PA)
      const fo = t.role === 'vs' && !S.rehearsal ? foneLevel(t) * vsF : pa;
      r[t.id] = destRoute(trackDest(t), pa, fo, t.pan === undefined ? 50 : +t.pan);
    }
  }
  E.send({ type: 'route', r, click: destRoute(clickDest()) });
  if (onlyEngine) return;
  Pad.route();
  if (typeof Metro !== 'undefined') Metro.route();
}
function applyGains() {
  if (!E.ready) return;
  const g = {};
  const song = E.song;
  if (song) {
    const anySolo = song.tracks.some((t) => t.solo && t.role === 'vs');
    for (const t of song.tracks) {
      let v = t.mute ? 0 : 1;
      if (t.role === 'vs' && anySolo && !t.solo) v = 0;
      g[t.id] = v; // os faders (PA e fone de cada faixa) e os masters entram no roteamento
    }
  }
  E.send({ type: 'gains', g, click: faderGain(mst('clickVol')) * 0.8 });
  E.send({ type: 'cueGain', g: faderGain(mst('cueVol')) * 0.9 });
  applyRouting(true);
  if (typeof Metro !== 'undefined') Metro.setVol();
}
function applyClick() {
  const s = E.song;
  if (!s) return;
  E.send({ type: 'click', ck: { on: !!s.clickGen, bpm: +s.bpm || 0, beats: +s.beats || 4, offset: +s.clickOffset || 0, sound: S.clickSound } });
}

/* ====================== pad sintetizado (5 timbres) ====================== */
function makeImpulse(ctx, secs) {
  const len = Math.floor(ctx.sampleRate * secs);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
  }
  return buf;
}
// notas: [semitons acima da tônica, volume, forma de onda, desafinação em cents, brilho que "respira"]
const PAD_PRESETS = {
  warm: {
    name: 'Warm', cut: 950, lfo: 160, lfoRate: 0.05, dry: 0.6, wet: 0.65, mod: 'breath',
    notes: [[-12, 0.55, 'sine', 0], [0, 1, 'sawtooth', 12], [7, 0.75, 'sawtooth', 10], [12, 0.6, 'sawtooth', 8], [19, 0.16, 'triangle', 0]],
  },
  soft: {
    name: 'Soft', gain: 0.9, cut: 2300, lfo: 120, lfoRate: 0.04, dry: 0.5, wet: 0.9, mod: 'breath',
    notes: [[-12, 0.4, 'sine', 0], [0, 1, 'triangle', 6], [7, 0.75, 'sine', 4], [12, 0.6, 'triangle', 5], [19, 0.25, 'sine', 0], [24, 0.12, 'sine', 0]],
  },
  pulse: {
    name: 'Pulse', gain: 1.4, cut: 1500, lfo: 90, lfoRate: 0.07, dry: 0.75, wet: 0.45, mod: 'pulse',
    notes: [[-12, 0.5, 'sine', 0], [0, 1, 'sawtooth', 10], [7, 0.8, 'sawtooth', 8], [12, 0.55, 'square', 6]],
  },
  ambience: {
    name: 'Ambience', cut: 1100, lfo: 320, lfoRate: 0.03, dry: 0.3, wet: 1.35, mod: 'shimmer',
    notes: [[-12, 0.35, 'sine', 0], [0, 0.8, 'sawtooth', 14], [7, 0.6, 'sawtooth', 12], [12, 0.5, 'triangle', 0], [24, 0.22, 'sine', 0, 1], [31, 0.15, 'sine', 0, 1], [36, 0.1, 'sine', 0, 1]],
  },
  shimmer: {
    name: 'Shimmer', gain: 1.1, cut: 2600, lfo: 500, lfoRate: 0.04, dry: 0.35, wet: 1.4, mod: 'shimmer',
    notes: [[0, 0.5, 'triangle', 6], [7, 0.4, 'sine', 0], [12, 0.7, 'sawtooth', 10, 1], [19, 0.45, 'sine', 0, 1], [24, 0.5, 'sine', 0, 1], [28, 0.25, 'sine', 0, 1], [31, 0.3, 'sine', 0, 1], [36, 0.2, 'sine', 0, 1]],
  },
  skybright: {
    name: 'Sky Bright', gain: 1, cut: 4200, lfo: 700, lfoRate: 0.06, dry: 0.55, wet: 1.0, mod: 'breath',
    notes: [[0, 0.6, 'sawtooth', 16], [7, 0.55, 'sawtooth', 14], [12, 0.6, 'sawtooth', 12], [19, 0.35, 'triangle', 0], [24, 0.3, 'sine', 0, 1], [31, 0.15, 'sine', 0, 1]],
  },
  reverse: {
    name: 'Reverse', gain: 1.6, cut: 1300, lfo: 100, lfoRate: 0.05, dry: 0.45, wet: 1.0, mod: 'swell',
    notes: [[-12, 0.45, 'sine', 0], [0, 1, 'sawtooth', 12], [7, 0.75, 'sawtooth', 10], [12, 0.6, 'triangle', 0], [19, 0.2, 'sine', 0]],
  },
};
// Pad Mix: 4 canais (BASE, CH2, CH3, CH4), cada um com timbre, volume e filtro próprios.
const PAD_CHANNELS = ['BASE', 'CH2', 'CH3', 'CH4'];
if (!Array.isArray(S.padLayers) || S.padLayers.length !== 4) {
  const base = String(S.padSet || '').startsWith('syn:') || S.padSet ? (S.padSet || 'syn:warm') : 'syn:warm';
  S.padLayers = [
    { src: base, vol: 80, cut: 50 },
    { src: 'syn:skybright', vol: 0, cut: 50 },
    { src: 'syn:shimmer', vol: 0, cut: 50 },
    { src: 'syn:reverse', vol: 0, cut: 50 },
  ];
}
// novos controles de cada canal (graves, reverb, pulsar, automação)
S.padLayers.forEach((l) => { if (l.hp === undefined) l.hp = 0; if (l.rev === undefined) l.rev = 50; if (l.pulse === undefined) l.pulse = 0; if (l.auto === undefined) l.auto = false; });
const layerHp = (hp) => 20 * Math.pow(2, (hp / 100) * 5.3); // 0 = sem corte (20 Hz) · 100 = corta até ~800 Hz
// automação: quanto o filtro abre em cada parte (0 = fechado, 100 = aberto)
const AUTO_CUT = { 'INTRO': 30, 'VERSO A': 38, 'VERSO B': 46, 'PONTE': 45, 'REFRÃO': 92, 'FINAL': 30 };
const SAMPLE_TONE = { cut: 9000, lfo: 0, lfoRate: 0.05, dry: 1, wet: 0.25 }; // pads gravados: já vêm com ambiência
function layerTone(src) {
  if (String(src).startsWith('syn:')) return PAD_PRESETS[src.slice(4)] || PAD_PRESETS.warm;
  return SAMPLE_TONE;
}
const layerGain = (vol) => Math.pow(vol / 100, 2);
// filtro do canal: 50 = timbre normal; para a direita abre (mais brilho), para a esquerda fecha
const layerCut = (tone, cut) => Math.max(80, Math.min(20000, tone.cut * Math.pow(2, (cut - 50) / 18)));

const Pad = {
  on: false, key: null, layers: [],
  init() {
    const c = E.ctx;
    this.out = c.createGain();
    this.out.channelCount = 1; this.out.channelCountMode = 'explicit'; this.out.channelInterpretation = 'speakers';
    // limitador: o pad nunca distorce, mesmo com tudo no máximo
    this.lim = c.createDynamicsCompressor();
    this.lim.threshold.value = -6; this.lim.knee.value = 3; this.lim.ratio.value = 20; this.lim.attack.value = 0.003; this.lim.release.value = 0.25;
    this.lim.channelCount = 1; this.lim.channelCountMode = 'explicit';
    this.post = c.createGain(); this.post.gain.value = 0.5;
    this.post.channelCount = 1; this.post.channelCountMode = 'explicit';
    this.out.connect(this.lim).connect(this.post);
    this.verb = c.createConvolver(); this.verb.buffer = makeImpulse(c, 6);
    this.verb.connect(this.out);
    this.layers = PAD_CHANNELS.map(() => {
      const L = {};
      L.filter = c.createBiquadFilter(); L.filter.type = 'lowpass'; L.filter.Q.value = 0.5;
      L.lfo = c.createOscillator(); L.lfo.frequency.value = 0.05;
      L.lfoG = c.createGain(); L.lfoG.gain.value = 0;
      L.lfo.connect(L.lfoG).connect(L.filter.frequency); L.lfo.start();
      L.fader = c.createGain(); L.fader.gain.value = 0;
      L.dry = c.createGain(); L.wet = c.createGain();
      L.an = c.createAnalyser(); L.an.fftSize = 512; L.buf = new Float32Array(512);
      L.hp = c.createBiquadFilter(); L.hp.type = 'highpass'; L.hp.Q.value = 0.5; L.hp.frequency.value = 20;
      L.trem = c.createGain(); L.trem.gain.value = 1; L.tremLfo = null;
      L.filter.connect(L.hp).connect(L.trem).connect(L.fader);
      L.fader.connect(L.dry).connect(this.out);
      L.fader.connect(L.wet).connect(this.verb);
      L.fader.connect(L.an);
      L.voice = null;
      return L;
    });
    this.setVol();
    this.layers.forEach((_, i) => this.applyLayer(i));
  },
  route() {
    if (!this.post) return;
    this.post.disconnect();
    for (const ch of chans(outCode('vs'))) this.post.connect(E.merger, 0, ch);
  },
  setVol() { if (this.out) this.out.gain.setTargetAtTime(faderGain(S.padVol) * 8, E.ctx.currentTime, 0.05); },
  // aplica timbre, volume e filtro do canal i
  applyLayer(i) {
    const L = this.layers[i]; if (!L) return;
    const cfg = S.padLayers[i], tone = layerTone(cfg.src), t = E.ctx.currentTime;
    L.lfoG.gain.setTargetAtTime(tone.lfo, t, 0.2);
    L.lfo.frequency.setTargetAtTime(tone.lfoRate, t, 0.2);
    L.dry.gain.setTargetAtTime(tone.dry, t, 0.2);
    L.wet.gain.setTargetAtTime(tone.wet * (cfg.rev / 50), t, 0.2);
    if (!(cfg.auto && E.playing)) L.filter.frequency.setTargetAtTime(layerCut(tone, cfg.cut), t, 0.06);
    L.hp.frequency.setTargetAtTime(layerHp(cfg.hp), t, 0.06);
    L.fader.gain.setTargetAtTime(layerGain(cfg.vol), t, 0.05);
    this.syncPulse(i);
  },
  // pulsar no BPM: o volume do canal pulsa em semínimas (1) ou colcheias (2), alinhado com o tempo da música
  syncPulse(i) {
    const L = this.layers[i]; if (!L) return;
    const cfg = S.padLayers[i], c = E.ctx, now = c.currentTime;
    if (L.tremLfo) { try { L.tremLfo.stop(); } catch (e) { /* já parado */ } L.tremLfo.disconnect(); L.tremLfo = null; }
    if (!cfg.pulse) { L.trem.gain.cancelScheduledValues(now); L.trem.gain.setTargetAtTime(1, now, 0.05); return; }
    const bpm = (E.song && +E.song.bpm) || 120, rate = E.rate || 1;
    const per = 60 / bpm / cfg.pulse; // duração de cada pulso (segundos da música)
    let t0 = now + 0.02;
    if (E.playing && E.song) { // começa exatamente no próximo tempo
      const off = +E.song.clickOffset || 0, p = E.pos;
      const k = Math.ceil((p - off) / per + 1e-6);
      t0 = now + Math.max(0.01, (off + k * per - p) / rate);
    }
    const wave = c.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0])); // cosseno: começa no pico
    const o = c.createOscillator(); o.setPeriodicWave(wave); o.frequency.value = rate / per;
    const depth = c.createGain(); depth.gain.value = 0.45;
    L.trem.gain.cancelScheduledValues(now); L.trem.gain.setValueAtTime(0.55, now);
    o.connect(depth).connect(L.trem.gain); o.start(t0);
    L.tremLfo = o;
  },
  syncAllPulses() { this.layers.forEach((L, i) => { if (S.padLayers[i].pulse) this.syncPulse(i); }); },
  // automação: o filtro acompanha a parte da música (fecha no verso, abre no pré-refrão, aberto no refrão)
  autoTick() {
    if (!this.layers.length || !E.playing || !E.song) return;
    const sec = currentSection();
    if (!sec) return;
    const now = E.ctx.currentTime;
    this.layers.forEach((L, i) => {
      const cfg = S.padLayers[i];
      if (!cfg.auto) return;
      const name = String(sec.name || '').toUpperCase();
      let val = AUTO_CUT[name];
      if (name.startsWith('PRÉ') || name.startsWith('PRE')) { // vai abrindo ao longo do pré-refrão
        const prog = sec.b > sec.a ? Math.max(0, Math.min(1, (E.pos - sec.a) / (sec.b - sec.a))) : 0;
        val = 50 + prog * 38;
      }
      if (val === undefined) val = cfg.cut;
      const tone = layerTone(cfg.src);
      L.filter.frequency.setTargetAtTime(layerCut(tone, val), now, name.startsWith('PR') ? 0.25 : 0.7);
      L.autoVal = val;
    });
  },
  setBright() { this.layers.forEach((_, i) => this.applyLayer(i)); },
  songBpm() { return (E.song && +E.song.bpm ? +E.song.bpm * (E.rate || 1) : 0); },
  synthVoice(presetId, k, dest) {
    const c = E.ctx, P = PAD_PRESETS[presetId] || PAD_PRESETS.warm;
    const g = c.createGain(); g.gain.value = 0; g.connect(dest);
    const mod = c.createGain(); mod.gain.value = 1; mod.connect(g);
    const oscs = [];
    const root = 48 + k - (k >= 7 ? 12 : 0);
    for (const [semi, amp, type, det, shimmer] of P.notes) {
      const f = 440 * Math.pow(2, (root + semi - 69) / 12);
      const dets = det ? [-det, 0, det] : [0];
      for (const d of dets) {
        const o = c.createOscillator();
        o.type = type; o.frequency.value = f; o.detune.value = d;
        const og = c.createGain(); og.gain.value = (amp * 0.25 * (P.gain || 1)) / dets.length;
        o.connect(og).connect(mod); o.start(); oscs.push(o);
        if (shimmer) { // brilho alto que aparece e some devagar
          const l = c.createOscillator(); l.frequency.value = 0.04 + Math.random() * 0.1;
          const lg = c.createGain(); lg.gain.value = og.gain.value * 0.9;
          l.connect(lg).connect(og.gain); l.start(); oscs.push(l);
        }
      }
    }
    const lfoTo = (type, rate, depth, smooth) => {
      const l = c.createOscillator(); l.type = type; l.frequency.value = rate;
      const lg = c.createGain(); lg.gain.value = depth;
      if (smooth) { const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = smooth; l.connect(lp).connect(lg); }
      else l.connect(lg);
      lg.connect(mod.gain); mod.gain.value = 1 - depth; l.start(); oscs.push(l);
    };
    const bpm = this.songBpm();
    if (P.mod === 'breath') lfoTo('sine', 0.11, 0.12);
    if (P.mod === 'pulse') lfoTo('sine', (bpm || 110) / 60 * 2, 0.42);          // pulsa em colcheias, no BPM da música
    if (P.mod === 'swell') lfoTo('sawtooth', (bpm || 80) / 60 / 4, 0.42, 14);    // cresce durante o compasso e cai: som "invertido"
    return { g, oscs };
  },
  async voiceFor(i, k) {
    const src = String(S.padLayers[i].src), dest = this.layers[i].filter;
    if (src.startsWith('syn:')) return this.synthVoice(src.slice(4), k, dest);
    if (typeof PadBank !== 'undefined') {
      try { const v = await PadBank.makeVoice(k, src, dest); if (v) return v; } catch (e) { console.warn('pad', e); }
    }
    return this.synthVoice('warm', k, dest);
  },
  release(v, xf) {
    const now = E.ctx.currentTime;
    v.g.gain.cancelScheduledValues(now);
    v.g.gain.setValueAtTime(v.g.gain.value, now);
    v.g.gain.linearRampToValueAtTime(0, now + xf);
    v.oscs.forEach((o) => o.stop(now + xf + 0.1));
    setTimeout(() => v.g.disconnect(), (xf + 0.5) * 1000);
  },
  // (re)inicia o canal i no tom atual
  async startLayer(i, xf) {
    const L = this.layers[i], k = this.key;
    if (!this.on || k === null || S.padLayers[i].vol <= 0) return;
    const token = (L.token = (L.token || 0) + 1);
    const v = await this.voiceFor(i, k);
    if (token !== L.token || !this.on || this.key !== k) { this.release(v, 0.05); return; }
    const now = E.ctx.currentTime;
    v.g.gain.setValueAtTime(0, now);
    v.g.gain.linearRampToValueAtTime(1, now + xf);
    if (L.voice) this.release(L.voice, xf);
    L.voice = v;
  },
  stopLayer(i, xf) {
    const L = this.layers[i];
    L.token = (L.token || 0) + 1;
    if (L.voice) { this.release(L.voice, xf); L.voice = null; }
  },
  async play(k, xf = 3) {
    await E.init();
    if (E.ctx.state !== 'running') await E.ctx.resume();
    if (this.on && this.key === k) return;
    this.key = k; this.on = true;
    await Promise.all(this.layers.map((_, i) => (S.padLayers[i].vol > 0 ? this.startLayer(i, xf) : null)));
    Wake.on();
  },
  stop(xf = 3) {
    this.layers.forEach((_, i) => this.stopLayer(i, xf));
    this.on = false;
  },
  usesBpm() { return S.padLayers.some((l) => l.vol > 0 && (l.src === 'syn:pulse' || l.src === 'syn:reverse')); },
};

/* ====================== tela ligada ====================== */
const Wake = {
  lock: null,
  async on() {
    try {
      if (S.keepAwake && 'wakeLock' in navigator && !this.lock && document.visibilityState === 'visible') {
        this.lock = await navigator.wakeLock.request('screen');
        this.lock.addEventListener('release', () => { this.lock = null; });
      }
    } catch (e) { /* sem suporte */ }
  },
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') Wake.on(); });

/* ====================== importação de pistas ====================== */
const FONE_RE = /click|clique|metr[oô]|guia|guide|cue|count|contagem/i;

async function importFile(file) {
  await E.init();
  const ab = await file.arrayBuffer();
  const audio = await new Promise((res, rej) => {
    const p = E.ctx.decodeAudioData(ab, res, rej);
    if (p && p.then) p.then(res, rej);
  });
  const len = audio.length, nc = audio.numberOfChannels;
  const pcm = new Int16Array(len);
  const chs = [];
  for (let c = 0; c < nc; c++) chs.push(audio.getChannelData(c));
  const k = 1 / nc;
  for (let i = 0; i < len; i++) {
    let s = 0;
    for (let c = 0; c < nc; c++) s += chs[c][i];
    s *= k;
    pcm[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : Math.round(s * 32767);
  }
  const id = uid();
  const name = file.name.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]+/, '');
  const role = FONE_RE.test(name) ? 'fone' : 'vs';
  await DB.put('pcm', { id, sr: audio.sampleRate, len, data: pcm.buffer });
  return { id, name, role, vol: 91, mute: false, solo: false, dur: len / audio.sampleRate };
}

/* ====================== análise da música (BPM, click, partes) ====================== */
const yieldUI = () => new Promise((r) => setTimeout(r, 0));
function niceBpm(b) {
  const r = Math.round(b);
  return Math.abs(b - r) < 0.05 ? r : Math.round(b * 100) / 100;
}
// lê as pistas do aparelho, uma de cada vez, e analisa
async function analyzeSong(tracks, songName, onStep, userBpm, userBeats) {
  let nameBpm = userBpm || bpmFromName(songName); // BPM digitado por você manda em tudo
  let clickRes = null, dur = 0, guidePcm = null;
  const envs = [];
  const chordT = []; // acordes no tempo, somando as pistas (para achar o tom)
  const hasClickTrack = tracks.some((t) => CLICK_RE.test(t.name));
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (onStep) onStep(`Analisando ${i + 1} de ${tracks.length}:\n${t.name}`);
    await yieldUI();
    if (!nameBpm) nameBpm = bpmFromName(t.name);
    const p = await DB.get('pcm', t.id);
    if (!p) continue;
    const pcm = new Int16Array(p.data);
    dur = Math.max(dur, p.len / p.sr);
    if (/guia|guide|cue/i.test(t.name) && !CLICK_RE.test(t.name)) guidePcm = { pcm, sr: p.sr };
    if (CLICK_RE.test(t.name)) {
      const c = clickTempo(pcm, p.sr, { bpm: userBpm, beats: userBeats });
      if (c) clickRes = c;
      continue;
    }
    envs.push({ name: t.name, role: t.role, e: envelope(pcm, p.sr, AN_HOP) });
    if (t.role === 'vs' && !NO_KEY_RE.test(t.name)) { await yieldUI(); addChordFrames(pcm, p.sr, chordT); }
  }
  if (onStep) onStep('Encontrando andamento, tom e partes...');
  await yieldUI();
  const n = envs.reduce((m, x) => Math.max(m, x.e.length), 0);
  const f = new Float32Array(n);
  let firstMusic = null; // quando a música começa a soar (s)
  for (const x of envs) {
    if (x.role !== 'vs') continue;
    const e = x.e;
    for (let i = 1; i < e.length; i++) { const d = e[i] - e[i - 1]; if (d > 0) f[i] += d; }
    const i0 = e.findIndex((v) => v > 0.03);
    if (i0 >= 0 && (firstMusic === null || i0 * AN_HOP < firstMusic)) firstMusic = i0 * AN_HOP;
  }
  let bpm = null, offset = 0, beats = 4, src = null;
  if (clickRes) {
    bpm = clickRes.bpm; offset = clickRes.offset; beats = clickRes.beats; src = 'click';
    if (nameBpm && Math.abs(nameBpm - bpm) > 1) { bpm = nameBpm; src = 'nome'; }
  } else if (n) {
    const est = nameBpm || tempoFromOnset(f);
    if (est) {
      const g = fitGrid(f, est, !!nameBpm, userBeats);
      bpm = g.bpm; offset = g.offset; beats = g.beats; src = nameBpm ? 'nome' : 'musica';
    }
  }
  if (bpm) bpm = niceBpm(bpm);
  const key = keyFromFrames(chordT);
  // contagem: só se a música começa logo de cara e a pista de click não conta antes
  let countIn = 0;
  if (bpm && firstMusic !== null) {
    const barLen = (60 / bpm) * beats;
    const clickLead = clickRes ? firstMusic - clickRes.first : 0;
    countIn = firstMusic < barLen * 0.9 && clickLead < barLen * 0.9 ? 1 : 0;
  }
  // se tiver pista de guia, as partes começam exatamente onde a guia avisa
  let guideRes = null, voiceNote = '';
  const guide = envs.find((x) => /guia|guide|cue/i.test(x.name));
  if (bpm && guide) guideRes = guideCueBars(guide.e, bpm, offset, beats, dur);
  const guideCuts = guideRes ? guideRes.bars : null;
  const sections = bpm ? detectSections(envs.filter((x) => x.role === 'vs'), bpm, offset, beats, dur, guideCuts) : [];
  // nomes exatamente como a guia fala (reconhecedor de voz no aparelho)
  let named = 0;
  if (guideRes && guidePcm && sections.length && typeof readGuideCues === 'function') {
    try {
      let names;
      try { names = await readGuideCues(guidePcm.pcm, guidePcm.sr, guideRes.groups, onStep); }
      finally { if (typeof VoiceAI !== 'undefined') VoiceAI.unload(); }
      const barLen = (60 / bpm) * beats;
      for (const sc of sections) {
        const bar = sc.t === 0 ? 0 : Math.round((sc.t - offset) / barLen);
        if (names[bar]) { sc.name = names[bar]; sc.fromVoice = true; named++; }
      }
      // aviso da introdução falado antes da música também vale para o começo
      if (names[0] && sections[0] && sections[0].t === 0) sections[0].name = names[0];
    } catch (e) {
      console.warn('guia', e);
      voiceNote = 'não consegui ouvir os nomes na guia (precisa de internet na 1ª vez)';
    }
  }
  return { bpm, offset, beats, key: key && key.name, countIn, src, sections, hasClickTrack, fromGuide: !!(guideCuts && guideCuts.length), named, voiceNote };
}

const SRC_LABEL = { voce: 'que você digitou', nome: 'pelo nome do arquivo', click: 'pela pista de click', musica: 'pela música' };
// aplica o resultado no editor
async function runAnalysis(manual, extra) {
  if (!draft || !draft.tracks.length) { if (manual) toast('Adicione as pistas primeiro'); return; }
  loading(true, 'Analisando a música...');
  let r;
  try {
    const mine = draft.bpmUser ? +$('#ed-bpm').value || 0 : 0;
    r = await analyzeSong(draft.tracks, $('#ed-name').value, (msg) => loading(true, msg), mine, draft.beatsUser ? +$('#ed-beats').value || 0 : 0);
    if (mine) { r.bpm = mine; r.src = 'voce'; }
  } catch (e) {
    console.error(e); loading(false); toast('Não consegui analisar: ' + e.message, 5000); return;
  }
  loading(false);
  const msgs = [];
  if (r.bpm) {
    const cur = +$('#ed-bpm').value;
    if (cur && !manual && Math.abs(cur - r.bpm) > 0.5) {
      msgs.push(`BPM detectado ${r.bpm}, mantive o seu (${cur})`);
    } else {
      $('#ed-bpm').value = r.bpm;
      $('#ed-offset').value = r.offset.toFixed(3);
      $('#ed-beats').value = r.beats;
      $('#ed-count').value = String(r.countIn);
      msgs.push(`${r.bpm} BPM em ${meterTxt(r.beats)} ${SRC_LABEL[r.src]}`);
    }
    $('#ed-click').checked = !r.hasClickTrack;
    if (!r.hasClickTrack) msgs.push('click criado');
  } else {
    msgs.push('Não achei o BPM. Digite manualmente');
  }
  if (r.key && !draft.keyUser && (manual || !$('#ed-key').value.trim())) {
    $('#ed-key').value = r.key;
    msgs.push('tom ' + r.key);
  }
  if (r.sections.length) {
    const manualMk = (draft.markers || []).filter((m) => !m.auto);
    if (!manualMk.length || manual) {
      draft.markers = [...manualMk, ...r.sections];
      renderDraftMarkers();
      msgs.push(`${r.sections.length} partes${r.fromGuide ? ' (pela guia' + (r.named ? `, ${r.named} nomes ouvidos` : '') + ')' : ''}`);
      if (r.voiceNote) msgs.push(r.voiceNote);
    }
  }
  if (extra) msgs.push(extra);
  toast(msgs.join(' · ') + (r.bpm ? '. Confira!' : ''), 7000);
}

// metade / dobro do BPM (quando o click tem colcheias ou a música foi lida no dobro)
$('#ed-bpm-half').addEventListener('click', () => { const v = +$('#ed-bpm').value; if (v) $('#ed-bpm').value = niceBpm(v / 2); });
$('#ed-bpm-double').addEventListener('click', () => { const v = +$('#ed-bpm').value; if (v) $('#ed-bpm').value = niceBpm(v * 2); });

/* ====================== navegação ====================== */
function showView(v) {
  // saiu do editor pelas abas com o rascunho tocando: solta o rascunho e volta a versão salva
  if (v !== 'musicas' && typeof draft !== 'undefined' && draft && E.song === draft) {
    const saved = songById(draft.id);
    releaseDraftPlayback(true);
    if (saved) loadSong(saved, activeList().findIndex((x) => x.id === saved.id));
  }
  document.querySelectorAll('.tab, #btn-settings').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  document.querySelectorAll('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
  if (v === 'palco') { renderPalco(); TV.dirty = true; }
  if (v === 'musicas') renderSongList();
  if (v === 'setlists') renderSetlists();
  if (v === 'ajustes') renderAjustes();
  if (v === 'click' && typeof renderMetro === 'function') renderMetro();
  if (v === 'ensaio' && typeof renderEnsaio === 'function') renderEnsaio();
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tab, #btn-settings').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

/* ====================== PALCO ====================== */
function activeList() {
  const sl = State.setlists.find((s) => s.id === S.activeSetlist);
  if (sl) return sl.songIds.map(songById).filter(Boolean);
  return [...State.songs].sort((a, b) => a.name.localeCompare(b.name));
}

// próxima música: a escolhida na mão (se houver) ou a seguinte da setlist
let nextOverride = null;
function nextSong() {
  const list = activeList();
  if (nextOverride && E.song && nextOverride === E.song.id) nextOverride = null; // a escolhida já está tocando
  if (nextOverride) { const o = list.find((x) => x.id === nextOverride); if (o) return o; nextOverride = null; }
  const i = E.song ? list.findIndex((x) => x.id === E.song.id) : -1;
  return list[i + 1] || null;
}
function renderPalco() {
  const list = activeList();
  const sl = State.setlists.find((x) => x.id === S.activeSetlist);
  $('#set-name').textContent = sl ? sl.name : 'Todas as músicas';
  const i = E.song ? list.findIndex((x) => x.id === E.song.id) : -1;
  $('#set-pos').textContent = list.length ? `${i >= 0 ? i + 1 : '–'} / ${list.length}` : '';
  $('#end-mode').value = S.endMode;

  const s = E.song;
  $('#now-title').textContent = s ? s.name : (list.length ? 'Escolha uma música' : 'Nenhuma música');
  const box = (k, v, cls = '') => `<div class="${cls}"><small>${k}</small>${esc(v)}</div>`;
  $('#now-meta').innerHTML = s
    ? [s.bpm ? box('BPM', s.bpm) : '', s.key ? box('TOM', s.key) : '', s.beats ? box('COMP', meterTxt(+s.beats)) : '',
      E.rate !== 1 ? box('VEL', Math.round(E.rate * 100) + '%', 'warnbox') : ''].join('')
    : '';
  $('#now-notes').textContent = s && s.notes ? s.notes : '';
  const vs = s && (s.arrs || []).length ? [{ id: '', name: 'Original' }, ...s.arrs] : [];
  $('#arr-pills').innerHTML = vs.map((v) => `<button class="vpill ${(s.arrSel || '') === v.id ? 'on' : ''}" data-v="${v.id}">${esc(v.name)}</button>`).join('');
  const nx = s ? nextSong() : (list[0] || null);
  $('#next-card').querySelector('.nx-l').textContent = s ? (nextOverride ? 'Próxima (escolhida)' : 'Próxima') : 'Primeira';
  $('#next-name').textContent = nx ? nx.name : (list.length ? 'Fim da setlist' : 'Cadastre na aba Músicas');
  $('#next-meta').textContent = nx ? [nx.key, nx.bpm].filter(Boolean).join(' · ') : '';
  $('#t-dur').textContent = fmt(E.duration);
  $('#speed').value = Math.round(E.rate * 100);
  $('#speed-val').textContent = Math.round(E.rate * 100) + '%';
  renderMarkers();
  renderPad();
  renderMixer();
}

function renderMarkers() {
  const s = E.song;
  const its = Arr.items();
  if (its) {
    $('#marker-list').innerHTML = its.map((it, i) => `<button class="mk" data-t="${it.a}" data-i="${i}" style="--c:${secColor(it.name)}"><b>${esc(it.name)}</b><small>${fmt(it.a)}</small></button>`).join('');
    uiLoop.lastSec = null; TV.dirty = true; renderJumpQueue(); renderArrCur();
    return;
  }
  const mk = s ? [...(s.markers || [])].sort((a, b) => a.t - b.t) : [];
  $('#marker-list').innerHTML = mk.length
    ? mk.map((m) => `<button class="mk" data-t="${m.t}" style="--c:${secColor(m.name)}"><b>${esc(m.name)}</b><small>${fmt(m.t)}</small></button>`).join('')
    : '<p class="hint">Sem partes marcadas. Elas aparecem sozinhas ao importar, ou use "Marcar parte".</p>';
  uiLoop.lastSec = null;
  TV.dirty = true;
  renderJumpQueue();
}

/* ====================== tela de faixas (ondas + partes) ====================== */
function secColor(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('refr')) return '#e0b44c';
  if (n.startsWith('pré') || n.startsWith('pre')) return '#d97b3f';
  if (n.startsWith('intro')) return '#7d7868';
  if (n.startsWith('final') || n.startsWith('fim')) return '#7d7868';
  if (n.startsWith('ponte')) return '#b46fa0';
  if (n.startsWith('verso b') || n.startsWith('parte b')) return '#4fa3b8';
  if (n.startsWith('verso') || n.startsWith('parte')) return '#8fa040';
  let h = 0; for (const c of n) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h},35%,50%)`;
}
const TV = {
  cv: null, st: null, dirty: true, rowH: 30, bandH: 24, rows: [],
  init() {
    this.cv = $('#tracks-canvas');
    if (!this.cv) return;
    this.cv.addEventListener('pointerdown', (e) => this.tap(e));
    window.addEventListener('resize', () => { this.dirty = true; });
  },
  sections() {
    const s = E.song;
    const mk = s ? [...(s.markers || [])].sort((a, b) => a.t - b.t) : [];
    return mk.map((m, i) => ({ name: m.name, a: m.t, b: i + 1 < mk.length ? mk[i + 1].t : E.duration }));
  },
  drawStatic() {
    const s = E.song;
    const w = this.cv.clientWidth;
    if (!w) return false;
    this.rows = s ? s.tracks.map((t) => ({ t })) : [];
    if (s && s.clickGen && s.bpm) this.rows.push({ gen: true });
    const h = this.bandH + Math.max(1, this.rows.length) * this.rowH + 2;
    const dpr = window.devicePixelRatio || 1;
    this.cv.style.height = h + 'px';
    this.cv.width = Math.round(w * dpr); this.cv.height = Math.round(h * dpr);
    this.w = w; this.h = h; this.dpr = dpr;
    const st = this.st || (this.st = document.createElement('canvas'));
    st.width = this.cv.width; st.height = this.cv.height;
    const c = st.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#0d0c09'; c.fillRect(0, 0, w, h);
    c.font = '12px -apple-system, Segoe UI, Roboto, sans-serif'; c.textBaseline = 'middle';
    const D = E.duration || 1;
    if (!s) {
      c.fillStyle = '#a8a28c'; c.fillText('Carregue uma música para ver as faixas', 10, h / 2);
      return true;
    }
    // partes
    const secs = this.sections();
    if (!secs.length) { c.fillStyle = '#26241c'; c.fillRect(0, 0, w, this.bandH - 2); c.fillStyle = '#a8a28c'; c.fillText('Sem partes marcadas', 8, this.bandH / 2); }
    for (const sc of secs) {
      const x0 = sc.a / D * w, x1 = sc.b / D * w;
      c.fillStyle = secColor(sc.name); c.globalAlpha = 0.85;
      c.fillRect(x0, 0, Math.max(1, x1 - x0 - 1), this.bandH - 2);
      c.globalAlpha = 1; c.fillStyle = '#15170a';
      c.save(); c.beginPath(); c.rect(x0, 0, x1 - x0 - 2, this.bandH); c.clip();
      c.fillText(sc.name, x0 + 4, this.bandH / 2 - 1); c.restore();
      c.fillStyle = 'rgba(243,238,226,0.08)'; c.fillRect(x0, this.bandH, 1, h);
    }
    // faixas
    const anySolo = s.tracks.some((t) => t.solo && t.role === 'vs');
    this.rows.forEach((r, i) => {
      const y = this.bandH + i * this.rowH, mid = y + this.rowH / 2;
      c.fillStyle = i % 2 ? '#14130f' : '#1a1914'; c.fillRect(0, y, w, this.rowH);
      let color, label, off = false;
      if (r.gen) {
        color = '#f08a24'; label = 'Click (gerado)';
        const beatLen = 60 / s.bpm, off0 = +s.clickOffset || 0;
        c.fillStyle = color;
        for (let t = off0, k = 0; t < D; t += beatLen, k++) {
          const x = t / D * w, acc = k % (s.beats || 4) === 0;
          c.globalAlpha = acc ? 0.9 : 0.35;
          c.fillRect(x, mid - (acc ? 9 : 5), 1, acc ? 18 : 10);
        }
        c.globalAlpha = 1;
      } else {
        const t = r.t;
        off = t.mute || (anySolo && t.role === 'vs' && !t.solo);
        color = off ? '#4a473c' : trackColor(t, i);
        label = t.name;
        const pk = E.wave && E.wave[t.id];
        if (pk) {
          c.fillStyle = color;
          const amp = this.rowH / 2 - 3;
          for (let x = 0; x < w; x++) {
            const a = Math.floor(x / w * pk.length), b = Math.max(a + 1, Math.floor((x + 1) / w * pk.length));
            let m = 0; for (let j = a; j < b; j++) if (pk[j] > m) m = pk[j];
            const hh = Math.max(0.5, Math.sqrt(m) * amp);
            c.fillRect(x, mid - hh, 1, hh * 2);
          }
        }
      }
      const tw = c.measureText(label).width + 12;
      r.labelW = Math.max(tw, 44);
      c.fillStyle = 'rgba(13,12,9,0.78)'; c.fillRect(0, y + 4, r.labelW, this.rowH - 8);
      c.fillStyle = off ? '#7a7566' : '#f3eee2';
      c.fillText((r.t && r.t.mute ? '🔇 ' : '') + label, 6, mid);
    });
    return true;
  },
  frame() {
    if (!this.cv || !$('#view-palco').classList.contains('active')) return;
    if (this.dirty) { if (!this.drawStatic()) return; this.dirty = false; }
    if (this.cv.clientWidth !== this.w) { this.dirty = true; return; }
    const c = this.cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.st, 0, 0);
    if (!E.song || !E.duration) return;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const D = E.duration;
    if (E.loop) {
      c.fillStyle = 'rgba(217,181,108,0.15)';
      c.fillRect(E.loop.a / D * this.w, 0, (E.loop.b - E.loop.a) / D * this.w, this.h);
    }
    const x = Math.max(0, E.pos) / D * this.w;
    c.fillStyle = '#f3eee2'; c.fillRect(x - 1, 0, 2, this.h);
  },
  tap(e) {
    if (!E.song || !E.duration) return;
    const r = this.cv.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const t = Math.max(0, Math.min(E.duration, x / this.w * E.duration));
    if (y < this.bandH) {
      const sc = this.sections().find((q) => t >= q.a && t < q.b);
      if (sc) { E.seek(sc.a); if (E.loop) E.setLoop({ a: sc.a, b: sc.b }); }
      return;
    }
    const row = this.rows[Math.floor((y - this.bandH) / this.rowH)];
    if (row && row.t && x < row.labelW) {
      row.t.mute = !row.t.mute;
      applyGains(); saveSongSoon(E.song); renderMixer(); this.dirty = true;
      return;
    }
    E.seek(t);
  },
};
/* ====================== guia falada ====================== */
// avisa no fone o nome da próxima parte, 1 compasso antes (voz gravada em cues/*.wav)
const CUE_IDS = ['intro', 'verso', 'versob', 'pre', 'refrao', 'ponte', 'final', '1', '2', '3', '4'];
function cueIdFor(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('intro')) return 'intro';
  if (n.startsWith('pré') || n.startsWith('pre')) return 'pre';
  if (n.startsWith('refr')) return 'refrao';
  if (n.startsWith('ponte')) return 'ponte';
  if (n.startsWith('final') || n.startsWith('fim')) return 'final';
  if (n.startsWith('verso b')) return 'versob';
  if (n.startsWith('verso')) return 'verso';
  return null;
}
// a música já tem faixa de guia? então a guia falada fica desligada (a não ser que você ligue)
const hasGuideTrack = (s) => (s.tracks || []).some((t) => /guia|guide|cue/i.test(t.name));
const cueActive = (s) => !!s && S.cueOn && (s.cueOn !== undefined ? s.cueOn : !hasGuideTrack(s));
const Guide = {
  loaded: false, sent: new Set(),
  async load() {
    try {
      const bufs = {};
      for (const id of CUE_IDS) {
        const r = await fetch(`cues/${id}.wav`);
        const ab = await E.ctx.decodeAudioData(await r.arrayBuffer());
        bufs[id] = ab.getChannelData(0).slice();
      }
      E.send({ type: 'cueBufs', bufs });
      this.loaded = true;
    } catch (e) { console.warn('guia falada', e); }
  },
  reset() { this.sent.clear(); if (E.ready) E.send({ type: 'cueClear' }); },
  push(at, id) {
    const key = at.toFixed(3) + id;
    if (this.sent.has(key)) return;
    this.sent.add(key);
    E.send({ type: 'cue', at, id });
  },
  // chamado ~a cada 20 ms enquanto toca: agenda os avisos que estão chegando
  lastPos: 0,
  tick() {
    const s = E.song;
    if (E.pos < this.lastPos - 0.5) this.sent.clear(); // voltou (loop): avisa de novo
    this.lastPos = E.pos;
    if (!this.loaded || !cueActive(s) || !(s.bpm > 0)) return;
    const beat = 60 / s.bpm, beats = +s.beats || 4, bar = beat * beats;
    const pos = E.pos, ahead = 1.5;
    // contagem falada no último compasso da contagem
    if (E.countEnd > -1e8 && pos < E.countEnd && beats <= 4) {
      for (let k = 0; k < beats; k++) {
        const at = E.countEnd - bar + k * beat;
        if (at > pos - 0.05 && at - pos < ahead) this.push(at, String(k + 1));
      }
    }
    const mk = [...(s.markers || [])].sort((a, b) => a.t - b.t);
    const j = Jump.q;
    for (const m of mk) {
      if (m.t < bar * 0.9) continue; // a primeira parte, no começo, não precisa de aviso
      if (Halt.q && m.t > Halt.q.at - 0.05) break; // vai parar antes: não anuncia a próxima
      if (j && m.t > j.at - 0.05) break; // depois do pulo agendado, quem avisa é o pulo
      const id = cueIdFor(m.name); if (!id) continue;
      const at = m.t - bar;
      if (at > pos - 0.05 && at - pos < ahead) this.push(at, id);
    }
    if (j && j.cueAt !== undefined && !(Halt.q && j.at > Halt.q.at - 0.05)) {
      const id = cueIdFor(j.name);
      if (id && j.cueAt > pos - 0.05 && j.cueAt - pos < ahead) this.push(j.cueAt, id);
    }
  },
};

/* ====================== pular para outra parte no tempo certo ====================== */
const JUMP_LABEL = { section: 'no fim da parte', bar: 'no fim do compasso', now: 'agora' };
/* ====================== arranjo (versões da música) ======================
   song.arrs = [{id, name, items:[markerId...]}] · song.arrSel = id da versão escolhida ('' = original) */
function ensureMarkerIds(s) {
  let changed = false;
  for (const m of s.markers || []) if (!m.id) { m.id = 'm' + Math.random().toString(36).slice(2, 9); changed = true; }
  return changed;
}
// marca (ou remarca) uma parte mantendo a identidade dela; se dividir uma parte, as versões ganham a nova junto
function placeMarker(song, name, t, tol, extra = {}) {
  song.markers = song.markers || [];
  ensureMarkerIds(song);
  const near = song.markers.filter((m) => Math.abs(m.t - t) <= tol);
  if (near.length) {
    const keep = near[0];
    song.markers = song.markers.filter((m) => m === keep || !near.includes(m));
    Object.assign(keep, { name, t, auto: false }, extra);
    return keep;
  }
  const prev = [...song.markers].sort((a, b) => a.t - b.t).filter((m) => m.t < t).pop();
  const m = { id: 'm' + Math.random().toString(36).slice(2, 9), name, t, auto: false, ...extra };
  song.markers.push(m);
  if (prev) for (const a of song.arrs || []) a.items = a.items.flatMap((x) => (x === prev.id ? [x, m.id] : [x]));
  return m;
}
function sectionList(s, dur) {
  ensureMarkerIds(s);
  const mk = [...(s.markers || [])].sort((a, b) => a.t - b.t);
  return mk.map((m, i) => ({ id: m.id, name: m.name, a: m.t, b: i + 1 < mk.length ? mk[i + 1].t : dur }));
}
const Arr = {
  idx: 0,
  // partes da versão escolhida, na ordem (null = original)
  preview: false, // tocando o arranjo pelo editor
  items(s = E.song, dur = E.duration) {
    if (!s || !s.arrSel) return null;
    if (typeof draft !== 'undefined' && s === draft && !this.preview) return null; // no editor, segue a versão só ao ouvir o arranjo
    const a = (s.arrs || []).find((x) => x.id === s.arrSel); if (!a) return null;
    const secs = sectionList(s, dur);
    const out = a.items.map((id) => secs.find((q) => q.id === id)).filter(Boolean);
    return out.length ? out : null;
  },
  // em qual item estamos (há partes repetidas: prefere a partir do atual)
  resync(items, pos) {
    const inIt = (it) => pos >= it.a - 0.05 && pos < it.b - 0.01;
    if (items[this.idx] && inIt(items[this.idx])) return;
    for (let k = this.idx; k < items.length; k++) if (inIt(items[k])) { this.idx = k; return; }
    for (let k = 0; k < items.length; k++) if (inIt(items[k])) { this.idx = k; return; }
  },
  // chamado ~a cada 20 ms tocando: agenda o próximo pulo do arranjo
  tick() {
    const items = this.items(); if (!items || E.loop) return;
    const pos = E.pos;
    if (Jump.q && !Jump.q.auto) return; // pulo escolhido na mão tem prioridade
    let cur = items[this.idx];
    if (!cur || pos < cur.a - 0.05 || pos > cur.b + 0.05) { if (!Jump.q) this.resync(items, pos); cur = items[this.idx]; if (!cur) return; }
    const next = items[this.idx + 1];
    const contiguous = next && Math.abs(next.a - cur.b) < 0.02;
    if (contiguous && pos >= cur.b) { this.idx++; renderArrCur(); return; } // seguiu sozinho para a próxima
    if (Jump.q) return;
    if (pos < cur.a - 0.05 || pos >= cur.b - 0.02) return; // fora de um item da versão: não agenda nada no passado
    if (next && !contiguous) Jump.setAuto(cur.b, next.a, next.name, this.idx + 1);
    else if (!next && cur.b < E.duration - 0.1 && !this.fading && pos >= cur.b - 0.6) { this.fading = true; E.fade(0.6); } // acabou a versão: fade curto
  },
};
const Jump = {
  q: null, // {at, to, name, idx?, auto?}
  // calcula quando pular a partir de agora
  when(mode) {
    const s = E.song, pos = E.pos;
    if (mode === 'now') return pos + 0.03;
    if (mode === 'section') {
      // no fim da parte que está tocando (= início da próxima marcação, ou do item do arranjo)
      const its = Arr.items();
      if (its && its[Arr.idx] && its[Arr.idx].b > pos + 0.02) return Math.min(its[Arr.idx].b, E.duration - 0.02);
      const sec = currentSection();
      if (sec && sec.b > pos + 0.02) return Math.min(sec.b, E.duration - 0.02);
    }
    if (!(s && s.bpm > 0)) return pos + 0.03;
    const bar = 60 / s.bpm * (+s.beats || 4), off = +s.clickOffset || 0;
    return off + Math.ceil((pos - off + 0.02) / bar) * bar;
  },
  setAuto(at, to, name, idx) {
    const s = E.song, bar = s && s.bpm > 0 ? 60 / s.bpm * (+s.beats || 4) : 0;
    this.q = { at, to, name, idx, auto: true, cueAt: Math.max(at - bar, E.pos + 0.08) };
    E.send({ type: 'jump', jump: { at, to } });
    Guide.reset(); renderJumpQueue();
  },
  async set(to, name, idx) {
    if (this.q && !this.q.auto && Math.abs(this.q.to - to) < 0.01 && (idx === undefined || this.q.idx === idx)) { this.clear(); toast('Pulo cancelado'); return; }
    let at = this.when(S.jumpMode);
    // no fim do compasso: acerta a virada pelo áudio (o BPM pode não ser exato)
    if (S.jumpMode === 'bar' && E.song && E.song.bpm > 0) {
      let h = await nextBarHead(E.song, E.pos);
      if (h !== null && h <= E.pos + 0.05) h = await nextBarHead(E.song, E.pos); // a análise demorou: pega a próxima
      if (h !== null) at = h;
      if (!E.playing) return;
    }
    const s = E.song, bar = s && s.bpm > 0 ? 60 / s.bpm * (+s.beats || 4) : 0;
    this.q = { at, to, name, idx, cueAt: Math.max(at - bar, E.pos + 0.08) }; // aviso falado 1 compasso antes (ou já)
    E.send({ type: 'jump', jump: { at, to } });
    Guide.reset(); // refaz os avisos levando o pulo em conta
    renderJumpQueue();
    const cur = currentSection();
    toast(S.jumpMode === 'section' && cur && cur.name !== 'Início'
      ? `Vai para ${name} quando terminar ${cur.name}`
      : `Vai para ${name} ${JUMP_LABEL[S.jumpMode] || ''}`, 3500);
  },
  clear(silent) {
    if (!this.q) return;
    this.q = null;
    if (!silent && E.ready) { E.send({ type: 'jump', jump: null }); Guide.reset(); }
    renderJumpQueue();
  },
  done() {
    const idx = this.q ? this.q.idx : undefined;
    this.q = null; Guide.reset(); renderJumpQueue();
    if (idx !== undefined) { Arr.idx = idx; renderArrCur(); }
    if (E.loop) { const sec = currentSection(); if (sec) E.setLoop({ a: sec.a, b: sec.b }); }
    if (typeof Pad !== 'undefined') setTimeout(() => Pad.syncAllPulses(), 30);
  },
};
// parar sozinho quando a parte que está tocando terminar (o próximo play segue da parte seguinte)
const Halt = {
  on: false, q: null, sent: '',
  resume: false, // parou no meio de uma versão: o play segue dali, mesmo que a parte comece em 0:00
  target() {
    const its = Arr.items(), j = Jump.q, p = Math.max(0, E.pos);
    if (j && j.at < p) return this.q; // pulo acontecendo agora
    let sec, to, idx;
    if (its && its[Arr.idx]) {
      sec = its[Arr.idx];
      const n = its[Arr.idx + 1]; to = n ? n.a : 0; idx = n ? Arr.idx + 1 : 0;
    } else {
      sec = sectionList(E.song, E.duration).filter((x) => x.b - x.a > 0.3 && x.a <= p + 0.01).pop();
      if (!sec) { const f = sectionList(E.song, E.duration).find((x) => x.a > p + 0.3); if (!f) return null; sec = { name: 'Início', a: 0, b: f.a }; }
      to = sec.b >= E.duration - 0.05 ? 0 : sec.b;
    }
    let at = Math.min(sec.b, E.duration - 0.01);
    if (E.loop) { at = E.loop.b; if (!its) to = at >= E.duration - 0.05 ? 0 : at; }
    if (j && !j.auto) { // pulo escolhido na mão: antes do fim, pula e para no fim da outra; no fim, para já apontando para ela
      if (j.at < at - 0.05) return null;
      to = j.to; if (its) idx = j.idx;
    }
    return { at, to, idx, name: sec.name };
  },
  toggle() {
    if (this.on) { this.off(); toast('Vai seguir tocando'); return; }
    if (!E.playing) return toast('Dê o play primeiro');
    if (!(E.song.markers || []).length) return toast('Marque as partes da música primeiro');
    this.on = true; Guide.reset(); this.tick();
    if (this.q) toast(`Vai parar quando terminar ${this.q.name}`, 3000);
  },
  off() {
    if (!this.on && !this.sent) return;
    this.on = false; this.q = null; this.sent = '';
    if (E.ready) { E.send({ type: 'halt', halt: null }); Guide.reset(); }
    this.render();
  },
  tick() {
    if (!this.on) return;
    this.q = this.target();
    const k = this.q ? [this.q.at, this.q.to, this.q.idx].join() : '-';
    if (k !== this.sent) { this.sent = k; E.send({ type: 'halt', halt: this.q }); }
    this.render();
  },
  render() {
    const b = $('#btn-halt'); if (!b) return;
    const left = this.q ? Math.max(0, Math.ceil((this.q.at - E.pos) / (E.rate || 1))) : 0;
    const txt = !this.on ? 'Parar no fim' : this.q ? `Para em ${fmt(left)}` : 'Vai parar';
    if (b.lastElementChild.textContent !== txt) b.lastElementChild.textContent = txt;
    b.classList.toggle('on', this.on); b.setAttribute('aria-pressed', this.on);
  },
};
function renderJumpQueue() {
  const q = Jump.q && !Jump.q.auto ? Jump.q : null; // o pulo automático do arranjo não pisca
  document.querySelectorAll('#marker-list .mk').forEach((b) => b.classList.toggle('queued', !!q &&
    (q.idx !== undefined && b.dataset.i !== undefined ? +b.dataset.i === q.idx : Math.abs(+b.dataset.t - q.to) < 0.01)));
}
// arranjo: destaca a parte atual e a próxima
function renderArrCur() {
  if (!Arr.items()) return;
  document.querySelectorAll('#marker-list .mk').forEach((b) => {
    b.classList.toggle('cur', +b.dataset.i === Arr.idx);
    b.classList.toggle('nxt', E.playing && +b.dataset.i === Arr.idx + 1);
  });
  const it = Arr.items()[Arr.idx];
  if (it) $('#sec-now').textContent = `${it.name} · ${Arr.idx + 1} de ${Arr.items().length}`;
}

function currentSection() {
  const s = E.song;
  if (!s) return null;
  const mk = [...(s.markers || [])].sort((a, b) => a.t - b.t);
  let a = 0, b = E.duration, name = 'Início';
  for (let i = 0; i < mk.length; i++) {
    if (mk[i].t <= E.pos + 0.01) { a = mk[i].t; name = mk[i].name; b = i + 1 < mk.length ? mk[i + 1].t : E.duration; }
  }
  if (mk.length && E.pos < mk[0].t) b = mk[0].t;
  return { a, b, name };
}
function updateLoopBtn() {
  const btn = $('#btn-loop');
  btn.classList.toggle('on', !!E.loop);
  const sec = E.loop && currentSection();
  $('#loop-label').textContent = E.loop ? `Repetindo${sec ? ' ' + sec.name : ''}` : 'Repetir';
}

function renderPad() {
  $('#pad-toggle').classList.toggle('on', Pad.on);
  $('#pad-toggle').textContent = Pad.on ? `Pad: ${KEYS[Pad.key]} (toque p/ desligar)` : 'Pad: desligado';
  $('#pad-follow').checked = S.padFollow;
  $('#pad-vol').value = S.padVol;
  $('#pad-keys').innerHTML = KEYS.map((k, i) => `<button data-k="${i}" class="${Pad.on && Pad.key === i ? 'cur' : ''}">${k}</button>`).join('');
}

// cor de cada faixa (a mesma no mixer e na tela de faixas)
// cor por família de instrumento (a ordem importa: a primeira que bater vale)
const TRACK_FAMILIES = [
  { name: 'Click', color: '#f08a24', re: /click|clique|metr[oô]/i },
  { name: 'Guia', color: '#e8b04a', re: /guia|guide|cue|count|contagem/i },
  { name: 'Bateria e percussão', color: '#e05d5d', re: /drum|bateria|batera|kick|bumbo|snare|caixa|hi.?hat|\bhat|perc|cymbal|prato|shaker|tamb|conga|cajon|\btoms?\b|\bloop/i },
  { name: 'Baixo', color: '#5c8df0', re: /bass|baixo|\bsub\b|contrabaixo/i },
  { name: 'Pads e ambiência', color: '#d16fa0', re: /pad|ambi|atmos|\bfx|efeito|swell|riser|texture|textura|drone/i },
  { name: 'Teclas', color: '#8e7cf0', re: /key|tecla|teclado|piano|rhodes|organ|[oó]rg[aã]o|synth|sint|wurli|clav/i },
  { name: 'Guitarras e violões', color: '#4fbf8a', re: /guit|gtr|\b[ea]g\s*\d*\b|viol[aã]o|acoustic|electric|ukulele|banjo|mandolin|cavaco/i },
  { name: 'Cordas', color: '#3fb6c9', re: /string|cordas?\b|violin|violino|viola\b|cello|orq|orch/i },
  { name: 'Vozes', color: '#c9c24a', re: /vox|voz|vocal|choir|coral|coro|\bbv|back|harmon/i },
  { name: 'Metais e sopros', color: '#e8a33a', re: /brass|horn|metal|sax|trump|trompete|trombone|flute|flauta|sopro|wind/i },
];
function trackFamily(t) {
  return TRACK_FAMILIES.find((f) => f.re.test(t.name)) || { name: 'Outros', color: '#8fa040' };
}
function trackColor(t) {
  return trackFamily(t).color;
}
// canal em pé, no estilo das mesas de DAW: valor em cima, escala em dB, fader, medidor, M/S e nome colorido embaixo
const DB_MARKS = [6, 0, -6, -12, -24, -40];
const dbToPos = (db) => ((db + 60) / 0.66); // 0..100 no fader
// canal no estilo Ableton: nome colorido em cima, knob (volume no fone), dB, medidor + fader de bolinha, M/S e saída
const lane = (f, v, off) => `<div class="flane ${off ? 'off' : ''}" data-f="${f}"><div class="ftrack"><i class="fk" style="bottom:${v}%"></i></div><input type="range" class="fader vfader" data-f="${f}" min="0" max="100" value="${v}"></div>`;
function stripHtml(id, name, color, vol, buttons = '', cls = '', o = {}) {
  const knob = o.knob === null ? '<div class="knob none"></div>'
    : `<div class="knob pan ${S.rehearsal ? '' : 'idle'}" data-k="${o.knob}" style="--a:${(o.knob - 50) * 2.7}deg" title="Toque para ajustar o pan"></div>`;
  const meters = o.stereo ? '<div class="vu vvu"><i></i></div><div class="vu vvu vvu2"><i></i></div>' : '<div class="vu vvu"><i></i></div>';
  return `<div class="strip vstrip ${cls} ${o.fone === undefined ? '' : 'two'}" data-id="${id}" style="--c:${color}">
    <div class="vname" title="${esc(name)}">${esc(name)}</div>
    ${knob}
    ${o.fone === undefined ? `<div class="db mono" data-f="pa">${faderDb(vol)}</div>`
    : `<div class="dbs"><span class="db mono" data-f="pa">${faderDb(vol)}</span><span class="db mono db-f" data-f="fone">${faderDb(o.fone)}</span></div>`}
    <div class="vbody">${meters}${lane('pa', vol)}${o.fone === undefined ? '' : lane('fone', o.fone, o.foneOff)}</div>
    ${o.fone === undefined ? '' : '<div class="flab"><span>PA</span><span>FONE</span></div>'}
    <div class="vbtns">${buttons}</div>
    ${o.tag || ''}</div>`;
}
// ordem fixa das faixas: voz guia, click, bateria, baixo, strings, guitarra/violão, teclados, sopro (e o resto)
const MIX_ORDER = ['Guia', 'Click', 'Bateria e percussão', 'Baixo', 'Cordas', 'Guitarras e violões', 'Teclas', 'Pads e ambiência', 'Metais e sopros', 'Vozes', 'Outros'];
function mixSorted(tracks) {
  return tracks.map((t, i) => ({ t, i, r: MIX_ORDER.indexOf(trackFamily(t).name) }))
    .sort((a, b) => (a.r < 0 ? 99 : a.r) - (b.r < 0 ? 99 : b.r) || a.i - b.i).map((x) => x.t);
}
function outBtn(dest, manual) {
  return `<button class="ob tag ob-${dest} ${manual ? 'man' : ''}" title="Saída: toque para trocar (PA, Fone, os dois)">${OUT_LABEL[dest]}</button>`;
}
// troca a saída: PA → FONE → PA+F. Voltar ao padrão apaga o ajuste manual
function nextDest(cur, role) {
  const n = OUT_CYCLE[(OUT_CYCLE.indexOf(cur) + 1) % 3];
  return n === defaultDest(role) ? '' : n;
}
function renderMixer() {
  const tag = (t) => `<div class="tag">${t}</div>`;
  $('#masters').innerHTML =
    stripHtml('_vs', 'VS · PA', '#d8d1bd', mst('vsVol'), `<button class="lk ${S.vsToFone ? 'on' : ''}" data-link="vsToFone" title="Mandar os instrumentos também para o fone">+F</button>`, 'master', { knob: null, stereo: true, tag: tag('MASTER') }) +
    stripHtml('_vsf', 'VS · FONE', '#9fb7c9', mst('vsFoneVol'), '', 'master', { knob: null, stereo: true, tag: tag('SÓ FONE') }) +
    stripHtml('_fone', 'FONE', '#d8d1bd', mst('foneVol'), `<button class="lk ${S.foneToPa ? 'on' : ''}" data-link="foneToPa" title="Mandar click e guia também para o PA">+PA</button>`, 'master', { knob: null, stereo: true, tag: tag('MASTER') }) +
    stripHtml('_click', 'Click gerado', '#f08a24', mst('clickVol'), '', 'master', { knob: null, tag: outBtn(clickDest(), !!mst('clickOut')) }) +
    stripHtml('_cue', 'Guia voz', '#e8b04a', mst('cueVol'), `<button class="lk cue ${cueActive(E.song) ? 'on' : ''}" title="Liga/desliga a guia falada nesta música">${cueActive(E.song) ? 'ON' : 'OFF'}</button>`, 'master', { knob: null, tag: tag('FONE') });
  const s = E.song;
  $('#mixer').innerHTML = s && s.tracks.length
    ? mixSorted(s.tracks).map((t) => stripHtml(t.id, t.name, trackColor(t), t.vol,
      `<button class="m ${t.mute ? 'on' : ''}">M</button><button class="s ${t.solo ? 'on' : ''}" ${t.role === 'vs' ? '' : 'disabled'}>S</button>`,
      t.mute ? 'muted' : '', { knob: t.pan === undefined ? 50 : +t.pan, tag: outBtn(trackDest(t), !!t.out),
        fone: t.role === 'vs' ? foneFaderVal(t) : undefined, foneOff: S.rehearsal || trackDest(t) === 'pa' })).join('')
    : '<p class="hint vempty">Carregue uma música para ver as faixas.</p>';
}

const saveTimers = new Map(); // um temporizador por música (trocar de música não cancela o salvamento da outra)
function saveSongSoon(song) {
  if (!song) return;
  clearTimeout(saveTimers.get(song.id));
  saveTimers.set(song.id, setTimeout(() => {
    saveTimers.delete(song.id);
    DB.put('songs', song).catch(() => toast('Erro ao salvar mixagem'));
  }, 600));
}
// saindo do app (trocar de app, bloquear a tela, fechar): grava na hora o que ainda estava esperando
// o banco pode não terminar a tempo se o app fechar: uma cópia vai para o localStorage (instantâneo) e é aproveitada na abertura
const PEND = 'meu-vs.pendente';
function flushSongSaves() {
  const list = [];
  for (const [id, t] of [...saveTimers]) {
    clearTimeout(t); saveTimers.delete(id);
    const s = E.song && E.song.id === id ? E.song : songById(id);
    if (s) list.push(s);
  }
  if (!list.length) return;
  try { localStorage.setItem(PEND, JSON.stringify(list)); } catch (e) { /* sem espaço: fica só a gravação normal */ }
  Promise.all(list.map((s) => DB.put('songs', s))).then(() => localStorage.removeItem(PEND)).catch(() => {});
}
async function restorePending() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(PEND) || '[]'); } catch (e) { /* cópia estragada: ignora */ }
  for (const p of list) {
    const i = State.songs.findIndex((s) => s.id === p.id);
    if (i < 0) continue; // a música foi excluída
    State.songs[i] = p; await DB.put('songs', p);
  }
  localStorage.removeItem(PEND);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSongSaves(); });
window.addEventListener('pagehide', flushSongSaves);
function cancelSongSave(id) { clearTimeout(saveTimers.get(id)); saveTimers.delete(id); }

function onFader(id, val, f) {
  if (id === '_vs') setMst('vsVol', val);
  else if (id === '_fone') setMst('foneVol', val);
  else if (id === '_vsf') { setMst('vsFoneVol', val); applyRouting(true); }
  else if (id === '_click') setMst('clickVol', val);
  else if (id === '_cue') setMst('cueVol', val);
  else if (E.song) {
    const t = E.song.tracks.find((x) => x.id === id);
    if (t) { if (f === 'fone') t.vf = val; else t.vol = val; saveSongSoon(E.song); }
  }
  applyGains();
}

let loadChain = Promise.resolve(), loadTarget = null;
function loadSong(song, index) {
  if (!song) return Promise.resolve(null);
  loadTarget = song; // o próximo "próxima/anterior" conta a partir desta
  const p = loadChain.then(() => loadSongNow(song, index));
  loadChain = p.catch(() => null);
  return p;
}
async function loadSongNow(song, index) {
  if (loadTarget && loadTarget !== song) return null; // já pediram outra música: pula esta
  loading(true, 'Carregando ' + song.name + '...');
  try {
    await E.load(song);
    State.cur = song.id; State.curIndex = index;
    rememberPlace();
    if (Pad.on && S.padFollow) {
      const k = parseKey(song.key);
      if (k !== null) {
        if (k === Pad.key && Pad.usesBpm()) Pad.key = null; // refaz no BPM novo
        Pad.play(k, S.padXfade + 1);
      }
    }
  } catch (e) {
    console.error(e); toast('Erro ao carregar: ' + e.message, 5000);
  } finally { loading(false); }
  if (loadTarget === song) loadTarget = null;
  // prepara a análise dos compassos com a música parada (para o "Marcar parte" e o pulo no compasso)
  setTimeout(() => { if (E.song === song && !E.playing) barHeads(song).catch(() => {}); }, 2500);
  renderPalco();
  return song;
}

let confirmSwitchUntil = 0, confirmDelta = 0;
function armButton(btn) {
  btn.classList.add('armed');
  setTimeout(() => btn.classList.remove('armed'), 2000);
}
function gotoSong(delta, force) {
  const list = activeList();
  if (!list.length) { toast('Nenhuma música no setlist'); return null; }
  const base = loadTarget || E.song;
  const cur = base ? list.findIndex((s) => s.id === base.id) : -1;
  const target = cur < 0 ? 0 : cur + delta;
  if (!(delta > 0 && nextOverride) && (target < 0 || target >= list.length)) { toast(delta > 0 ? 'Fim do setlist' : 'Início do setlist'); return null; }
  if (E.playing && !force) {
    if (S.confirmSwitch && (Date.now() > confirmSwitchUntil || confirmDelta !== delta)) {
      confirmSwitchUntil = Date.now() + 2000;
      confirmDelta = delta;
      armButton($(delta > 0 ? '#btn-next' : '#btn-prev'));
      toast(delta > 0 ? 'Tocando. Aperte de novo para ir à próxima' : 'Tocando. Aperte de novo para voltar');
      return null;
    }
    E.stop();
  }
  confirmSwitchUntil = 0;
  if (delta > 0 && nextOverride) {
    const o = nextSong(); nextOverride = null;
    if (o) return loadSong(o, list.indexOf(o));
  }
  let i = base ? list.findIndex((s) => s.id === base.id) : -1;
  i = i < 0 ? 0 : i + delta;
  if (i < 0 || i >= list.length) { toast(delta > 0 ? 'Fim do setlist' : 'Início do setlist'); return null; }
  return loadSong(list[i], i);
}

function onSongEnded() {
  if (S.endMode === 'stop') return;
  const p = gotoSong(+1, true);
  if (p && S.endMode === 'play') p.then((s) => { if (s) E.play(); });
}

// eventos do palco
$('#end-mode').addEventListener('change', (e) => { S.endMode = e.target.value; saveS(); });
// escolher setlist / escolher a próxima música (janela com lista)
let pickMode = null, pickFn = null;
// lista genérica para escolher um item (usada pelo arranjo)
function openPickList(title, rows, fn) {
  pickMode = 'fn'; pickFn = fn;
  $('#pick-title').innerHTML = `<b>${esc(title)}</b>`;
  $('#pick-list').innerHTML = rows.map((r) => `<button class="pick" data-id="${esc(r.id)}"><span>${esc(r.label)}</span><small class="mono">${esc(r.meta || '')}</small></button>`).join('');
  $('#pick-sheet').classList.remove('hidden');
}
function openPick(mode) {
  pickMode = mode;
  if (mode === 'set') {
    $('#pick-title').innerHTML = '<b>Setlist</b>';
    const opts = [{ id: '', name: 'Todas as músicas', n: State.songs.length }, ...State.setlists.map((x) => ({ id: x.id, name: x.name, n: x.songIds.length }))];
    $('#pick-list').innerHTML = opts.map((o) => `<button class="pick ${o.id === (S.activeSetlist || '') ? 'cur' : ''}" data-id="${o.id}"><span>${esc(o.name)}</span><small class="mono">${o.n}</small></button>`).join('');
  } else {
    const list = activeList();
    if (!list.length) return toast('Nenhuma música na setlist');
    const nx = nextSong();
    $('#pick-title').innerHTML = '<b>Escolher a próxima</b>';
    $('#pick-list').innerHTML = list.map((x, i) => {
      const playing = E.song && E.song.id === x.id;
      return `<button class="pick ${nx && nx.id === x.id ? 'cur' : ''} ${playing ? 'playing' : ''}" data-id="${x.id}" ${playing ? 'disabled' : ''}><span><small class="mono n">${i + 1}</small>${esc(x.name)}</span><small class="mono">${esc([x.key, x.bpm].filter(Boolean).join(' · '))}</small></button>`;
    }).join('');
  }
  $('#pick-sheet').classList.remove('hidden');
}
$('#set-pick').addEventListener('click', () => openPick('set'));
// versão do arranjo no Palco
$('#arr-pills').addEventListener('click', (e) => {
  const b = e.target.closest('.vpill'); if (!b || !E.song) return;
  if ((E.song.arrSel || '') === b.dataset.v) return;
  E.song.arrSel = b.dataset.v; saveSongSoon(E.song);
  Jump.clear(); Arr.idx = 0; Halt.resume = false;
  if (E.playing) { const its = Arr.items(); if (its) Arr.resync(its, E.pos); }
  renderPalco();
});
$('#next-card').addEventListener('click', () => {
  if (!E.song) { const l = activeList(); if (l[0]) loadSong(l[0], 0); return; }
  openPick('next');
});
$('#pick-cancel').addEventListener('click', () => $('#pick-sheet').classList.add('hidden'));
$('#pick-sheet').addEventListener('click', (e) => {
  if (e.target.id === 'pick-sheet') { $('#pick-sheet').classList.add('hidden'); return; }
  const b = e.target.closest('.pick'); if (!b || b.disabled) return;
  if (pickMode === 'fn') { const f = pickFn; pickFn = null; $('#pick-sheet').classList.add('hidden'); if (f) f(b.dataset.id); return; }
  if (pickMode === 'set') { S.activeSetlist = b.dataset.id; saveS(); nextOverride = null; }
  else {
    const list = activeList(), i = E.song ? list.findIndex((x) => x.id === E.song.id) : -1;
    nextOverride = list[i + 1] && list[i + 1].id === b.dataset.id ? null : b.dataset.id;
    toast('Próxima: ' + (songById(b.dataset.id) || {}).name);
  }
  $('#pick-sheet').classList.add('hidden');
  renderPalco();
});
$('#btn-play').addEventListener('click', () => (E.playing ? E.pause() : E.play()));
$('#btn-stop').addEventListener('click', () => E.stop());
$('#btn-prev').addEventListener('click', () => {
  // no meio da música, "Anterior" volta para o começo dela
  if (E.song && E.pos > 3 && !E.playing) { E.seek(0); return; }
  gotoSong(-1);
});
$('#btn-next').addEventListener('click', () => gotoSong(+1));
$('#btn-fade').addEventListener('click', () => { if (E.playing) { E.fade(S.fadeSecs); toast(`Fade out de ${S.fadeSecs} segundos`); } else toast('Nada tocando'); });

let seeking = false;
const seekEl = $('#seek');
seekEl.addEventListener('input', () => { seeking = true; $('#t-pos').textContent = fmt(seekEl.value / 1000 * E.duration); });
seekEl.addEventListener('change', () => { E.seek(seekEl.value / 1000 * E.duration); seeking = false; });

// tocar no cartão: vai para a parte · segurar o cartão: renomear ou excluir
let mkHold = null, mkHeld = false;
$('#marker-list').addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.mk'); if (!b) return;
  mkHeld = false;
  clearTimeout(mkHold);
  mkHold = setTimeout(() => { mkHeld = true; openPartSheet('rename', +b.dataset.t); if (navigator.vibrate) navigator.vibrate(15); }, 550);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => $('#marker-list').addEventListener(ev, () => clearTimeout(mkHold)));
$('#marker-list').addEventListener('contextmenu', (e) => e.preventDefault());
$('#marker-list').addEventListener('click', (e) => {
  const b = e.target.closest('.mk'); if (!b) return;
  if (mkHeld) { mkHeld = false; return; } // foi um "segurar", não um toque
  const idx = b.dataset.i !== undefined ? +b.dataset.i : undefined;
  if (E.playing && S.jumpMode !== 'now') { Jump.set(+b.dataset.t, b.querySelector('b').textContent, idx); return; }
  E.seek(+b.dataset.t);
  if (idx !== undefined) { Arr.idx = idx; renderArrCur(); }
  if (E.loop) { const sec = currentSection(); if (sec) E.setLoop({ a: sec.a, b: sec.b }); }
});
const PART_NAMES = ['INTRO', 'VERSO A', 'VERSO B', 'PRÉ-REFRÃO', 'REFRÃO', 'PONTE', 'FINAL'];
// coloca o tempo no início do compasso mais próximo. lag = atraso de quem aperta depois da virada
/* encaixe "ouvindo": acha a cabeça do compasso pelos ataques reais do áudio,
   em vez de confiar só na conta do BPM (que escorrega se o BPM não for exato) */
// guarda só a "curva de ataques" de cada pista (200 pontos por segundo), nunca o áudio inteiro:
// assim o iPhone não fica sem memória
const onsetCache = new Map();
async function trackOnsets(id) {
  if (onsetCache.has(id)) return onsetCache.get(id);
  let res = null;
  const p = await DB.get('pcm', id).catch(() => null);
  if (p) {
    const d = new Int16Array(p.data), sr = p.sr, hs = Math.max(1, Math.round(sr * 0.005));
    const n = Math.floor(d.length / hs), on = new Float32Array(n), low = new Float32Array(n);
    const lp = 1 - Math.exp(-2 * Math.PI * 120 / sr); // graves (bumbo e baixo), até ~120 Hz
    let prev = 0, prevL = 0, mx = 0, mxL = 0, y = 0;
    for (let k = 0; k < n; k++) {
      let e = 0, el = 0; const i0 = k * hs;
      for (let i = i0; i < i0 + hs; i++) { const v = d[i]; e += v * v; y += lp * (v - y); el += y * y; }
      const env = Math.sqrt(e / hs) / 32768, envL = Math.sqrt(el / hs) / 32768;
      const o = env > prev ? env - prev : 0; prev = env;
      const ol = envL > prevL ? envL - prevL : 0; prevL = envL;
      on[k] = o; low[k] = ol; if (o > mx) mx = o; if (ol > mxL) mxL = ol;
    }
    res = { on, low, mx, mxL, hop: hs / sr }; // passo real (ex.: 110 amostras a 22050 Hz = 4,99 ms)
  }
  onsetCache.set(id, res);
  if (onsetCache.size > 40) onsetCache.delete(onsetCache.keys().next().value);
  return res;
}
// força de ataque (5 ms por ponto) somando as pistas; click pesa mais, bateria pesa 2, voz/guia ficam de fora
async function onsetCurve(song, a, b) {
  const hop = 0.005, n = Math.max(1, Math.round((b - a) / hop)), k0 = Math.round(a / hop);
  const sum = new Float32Array(n);
  for (const tr of song.tracks || []) {
    if (/guia|guide|cue|voz|vocal/i.test(tr.name)) continue;
    const w = /click|clique|metr/i.test(tr.name) ? 3 : /drum|bateria|batera|kick|bumbo|snare|caixa|perc/i.test(tr.name) ? 2 : 1;
    const o = await trackOnsets(tr.id); if (!o) continue;
    const at = (k) => o.on[Math.round((k0 + k) * hop / o.hop)] || 0;
    let mx = 0; for (let k = 0; k < n; k++) { const v = at(k); if (v > mx) mx = v; }
    if (mx < 1e-4) continue;
    for (let k = 0; k < n; k++) sum[k] += (at(k) / mx) * w;
  }
  return { a: k0 * hop, hop, on: sum };
}
/* PENTE FINO: segue as batidas da música inteira (mesmo se o andamento variar um pouco)
   e conta os compassos a partir do 1º tempo. Cada parte só pode cair numa cabeça de compasso. */
const gridCache = new Map();
async function barHeads(song) {
  const bpm = +song.bpm, beats = +song.beats || 4, off = +song.clickOffset || 0;
  if (!(bpm > 0)) return null;
  const key = [song.id, bpm, beats, off, (song.tracks || []).map((t) => t.id).join(',')].join('|');
  if (gridCache.has(key)) return gridCache.get(key);
  if (E.playing && E.song && E.song.id === song.id) return null; // nunca lê o áudio inteiro com a música tocando (memória)
  const hop = 0.005, P = (60 / bpm) / hop; // quadros por tempo
  // 1) curvas de ataque da música inteira: geral e só dos graves (bumbo + baixo)
  const parts = [];
  let dur = 0;
  for (const tr of song.tracks || []) {
    if (/guia|guide|cue|voz|vocal/i.test(tr.name)) continue;
    const click = /click|clique|metr/i.test(tr.name);
    const w = click ? 3 : /drum|bateria|batera|kick|bumbo|snare|caixa|perc/i.test(tr.name) ? 2 : 1;
    const o = await trackOnsets(tr.id);
    if (!o || o.mx < 1e-4) continue;
    parts.push({ o, w, click, bass: /bass|baixo/i.test(tr.name) }); dur = Math.max(dur, o.on.length * o.hop);
  }
  const N = Math.floor(dur / hop);
  if (!parts.length || N < P * 8) { gridCache.set(key, null); return null; }
  const on = new Float32Array(N), low = new Float32Array(N), clk = new Float32Array(N);
  for (const { o, w, click, bass } of parts) {
    for (let k = 0; k < N; k++) {
      const j = Math.round(k * hop / o.hop);
      on[k] += ((o.on[j] || 0) / o.mx) * w;
      if (o.mxL > 1e-4) low[k] += ((o.low[j] || 0) / o.mxL) * (bass ? 1.5 : 1);
      if (click) clk[k] += (o.on[j] || 0) / o.mx;
    }
  }
  let mean = 0; for (let k = 0; k < N; k++) mean += on[k]; mean /= N;
  let sd = 0; for (let k = 0; k < N; k++) sd += (on[k] - mean) ** 2; sd = Math.sqrt(sd / N) || 1;
  const nz = new Float32Array(N); for (let k = 0; k < N; k++) nz[k] = (on[k] - mean) / sd;
  // 2) segue as batidas do começo ao fim (cada batida procura a anterior a ~1 tempo de distância)
  const lo = Math.round(P * 0.75), hi = Math.round(P * 1.33), tight = 80;
  const pen = new Float32Array(hi + 1);
  for (let d = lo; d <= hi; d++) pen[d] = tight * Math.log(d / P) ** 2;
  const score = new Float32Array(N), back = new Int32Array(N).fill(-1);
  for (let t = 0; t < N; t++) {
    let best = -1e9, arg = -1;
    for (let d = lo; d <= hi && t - d >= 0; d++) { const v = score[t - d] - pen[d]; if (v > best) { best = v; arg = t - d; } }
    if (arg >= 0) { score[t] = nz[t] + best; back[t] = arg; } else score[t] = nz[t];
  }
  let end = N - 1; for (let t = Math.max(0, N - hi); t < N; t++) if (score[t] > score[end]) end = t;
  const bt = []; for (let t = end; t >= 0; t = back[t]) { bt.push(t); if (back[t] < 0) break; }
  bt.reverse();
  // posição exata de cada batida: o ataque mais forte a até 40 ms
  let at = bt.map((t) => { let m = t; for (let d = -8; d <= 8; d++) if (on[t + d] > on[m]) m = t + d; return m; });
  // trechos sem ritmo (intro só de pad, ponte sem bateria): refaz as batidas no andamento real dos vizinhos
  {
    const pk = (t) => { let m = 0; for (let d = -6; d <= 6; d++) { const v = on[t + d] || 0; if (v > m) m = v; } return m; };
    const F0 = at.map(pk), sorted = [...F0].sort((x, y) => x - y);
    const thr = (sorted[Math.floor(sorted.length * 0.9)] || 0) * 0.3;
    const rhy0 = F0.map((v) => v > thr);
    // ritmo de verdade = ataques seguidos; um ataque isolado (ex.: o "estalo" do início do arquivo) não conta
    const rhy = rhy0.map((r, i) => { if (!r) return false; let c = 0; for (let j = i - 3; j <= i + 3; j++) if (j !== i && rhy0[j]) c++; return c >= 2; });
    const idx = []; rhy.forEach((r, i) => { if (r) idx.push(i); });
    if (idx.length > 8) {
      const localInt = (i) => { // intervalo médio das batidas com ritmo perto de i
        const near = idx.filter((j) => Math.abs(j - i) <= 12);
        const ds = []; for (let k = 1; k < near.length; k++) if (near[k] === near[k - 1] + 1) ds.push(at[near[k]] - at[near[k - 1]]);
        ds.sort((x, y) => x - y); return ds.length ? ds[Math.floor(ds.length / 2)] : P;
      };
      const out = [];
      // antes do primeiro trecho com ritmo
      const r0 = idx[0], int0 = localInt(r0);
      for (let t = at[r0] - int0; t >= 0; t -= int0) out.unshift(Math.round(t)); // nunca cria batida falsa no 0:00
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k]; out.push(at[i]);
        const j = idx[k + 1]; if (j === undefined) break;
        if (j > i + 1) { // buraco sem ritmo entre i e j: espaça por igual
          const gap = at[j] - at[i], cnt = Math.max(1, Math.round(gap / ((localInt(i) + localInt(j)) / 2)));
          for (let q = 1; q < cnt; q++) out.push(Math.round(at[i] + gap * q / cnt));
        }
      }
      // depois do último trecho com ritmo
      const rl = idx[idx.length - 1], intl = localInt(rl);
      for (let t = at[rl] + intl; t < N; t += intl) out.push(Math.round(t));
      at = out;
    }
  }
  // 3) qual batida é o "1": o bumbo e o baixo caem no 1 (a caixa cai no 2 e no 4)
  const peak = (arr, t) => { let m = 0; for (let d = -6; d <= 6; d++) { const v = arr[t + d] || 0; if (v > m) m = v; } return m; };
  const L = at.map((t) => peak(low, t)), F = at.map((t) => peak(on, t)), C = at.map((t) => peak(clk, t));
  // fase pela contagem a partir do "1º tempo" (desempate)
  let i0 = 0; at.forEach((t, i) => { if (Math.abs(t * hop - off) < Math.abs(at[i0] * hop - off)) i0 = i; });
  const offPh = ((i0 % beats) + beats) % beats;
  const W = beats * 8; // decide a cada 8 compassos (aguenta pequenos tropeços no meio da música)
  const phaseOf = new Int8Array(at.length);
  // ponto de partida: o tempo 1 pela música inteira (o "1º tempo" informado só desempata 1 × 3)
  let lastPh = offPh;
  {
    const g = new Array(beats).fill(0), gn = new Array(beats).fill(0), f = new Array(beats).fill(0);
    for (let i = 0; i < at.length; i++) { g[i % beats] += L[i] * 2 + C[i] * 2; gn[i % beats]++; f[i % beats] += F[i] * F[i]; }
    const ga = g.map((v, j) => v / Math.max(1, gn[j]));
    let gp = 0; ga.forEach((v, j) => { if (v > ga[gp]) gp = j; });
    const half = beats % 2 === 0 && gp === (offPh + beats / 2) % beats;
    // 1 × 3: troca se os graves deixam claro (baixo no 1), ou se os graves e os pratos concordam
    const halfOk = ga[gp] > ga[offPh] * 1.5 || (ga[gp] > ga[offPh] * 1.2 && f[gp] > f[offPh] * 1.3);
    if (gp !== offPh && (half ? halfOk : ga[gp] > ga[offPh] * 1.1)) {
      lastPh = gp;
      // o "1º tempo" informado estava 1 tempo fora, então não serve para desempatar 1 × 3:
      // o 1 é onde caem os pratos de ataque (começo das partes)
      if (beats % 2 === 0) {
        const alt = (gp + beats / 2) % beats;
        if (ga[alt] > ga[gp] * 0.7 && f[alt] > f[gp] * 1.15) lastPh = alt;
      }
    }
  }
  for (let w0 = 0; w0 < at.length; w0 += W) {
    const sc = new Array(beats).fill(0), n = new Array(beats).fill(0);
    let clickAcc = 0;
    for (let i = Math.max(0, w0 - beats * 2); i < Math.min(at.length, w0 + W + beats * 2); i++) {
      const ph = i % beats;
      sc[ph] += L[i] * 2 + C[i] * 2; n[ph]++; clickAcc += C[i]; // graves (bumbo/baixo) e acento do click
    }
    const avg = sc.map((v, j) => v / Math.max(1, n[j]));
    const order = [...avg.keys()].sort((x, y) => avg[y] - avg[x]);
    let ph = order[0];
    const total = avg.reduce((x, y) => x + Math.abs(y), 0);
    if (total < 1e-3) ph = lastPh; // trecho sem ritmo: mantém a contagem
    else if (ph !== lastPh) {
      const half = beats % 2 === 0 && ph === (lastPh + beats / 2) % beats;
      // no meio da música: trocar o 1 pelo 3 só com prova muito forte; tropeço de 1 tempo precisa de prova clara
      if (half ? !(avg[ph] > avg[lastPh] * 2.5) : !(avg[ph] > avg[lastPh] * 1.25)) ph = lastPh;
    }
    for (let i = w0; i < Math.min(at.length, w0 + W); i++) phaseOf[i] = ph;
    lastPh = ph;
  }
  const heads = [];
  at.forEach((t, i) => { if (i % beats === phaseOf[i]) heads.push(t * hop); });
  // antes da primeira batida seguida: completa para trás no mesmo andamento
  const beatLen = 60 / bpm;
  while (heads.length && heads[0] - beatLen * beats > -0.02) heads.unshift(heads[0] - beatLen * beats);
  const out = heads.map((x) => Math.max(0, x));
  gridCache.set(key, out);
  if (gridCache.size > 12) gridCache.delete(gridCache.keys().next().value);
  return out;
}
async function refineBar(song, t, lag = 0) {
  const r2 = (x) => Math.max(0, Math.round(x * 100) / 100);
  const bpm = +song.bpm, beats = +song.beats || 4, off = +song.clickOffset || 0;
  const tt = t - lag;
  try {
    const heads = await barHeads(song);
    if (heads && heads.length) {
      let best = heads[0]; for (const h of heads) if (Math.abs(h - tt) < Math.abs(best - tt)) best = h;
      return r2(best);
    }
  } catch (e) { console.warn('pente fino', e); }
  if (!(bpm > 0)) return r2(tt);
  const bar = 60 / bpm * beats; // reserva: só a conta
  return r2(off + Math.round((tt - off) / bar) * bar);
}
// próxima cabeça de compasso depois de "t" (para o pulo no fim do compasso)
async function nextBarHead(song, t) {
  try {
    const heads = await barHeads(song);
    if (heads) for (const h of heads) if (h > t + 0.05) return h;
  } catch (e) { /* usa a conta */ }
  return null;
}
function snapToBar(t, bpm, beats, off, lag = 0) {
  bpm = +bpm; beats = +beats || 4; off = +off || 0;
  if (!(bpm > 0)) return Math.max(0, Math.round((t - lag) * 100) / 100);
  const bar = (60 / bpm) * beats;
  const n = Math.round((t - lag - off) / bar);
  return Math.max(0, Math.round((off + n * bar) * 100) / 100);
}
let sheetTime = 0, sheetMode = 'add';
$('#sheet-grid').innerHTML = PART_NAMES.map((n) => `<button data-part="${n}" style="--c:${secColor(n)}">${n}</button>`).join('');
function openPartSheet(mode, t) {
  if (!E.song) return toast('Carregue uma música');
  sheetMode = mode; sheetTime = Math.round(Math.max(0, t) * 100) / 100;
  $('#sheet-label').textContent = mode === 'rename' ? 'Renomear a parte em' : 'Marcar parte em';
  $('#sheet-time').textContent = fmt(sheetTime);
  $('#sheet-del').classList.toggle('hidden', mode !== 'rename');
  $('#sheet').classList.remove('hidden');
}
function setPartName(name) {
  name = String(name || '').trim().toUpperCase();
  if (!name || !E.song) return;
  E.song.markers = E.song.markers || [];
  const m = E.song.markers.find((x) => Math.abs(x.t - sheetTime) < 0.05);
  if (sheetMode === 'rename' && m) { m.name = name; m.auto = false; }
  else {
    placeMarker(E.song, name, sheetTime, 0.5, { fixed: true });
  }
  saveSongSoon(E.song); renderMarkers();
  $('#sheet').classList.add('hidden');
  toast(`${name} em ${fmt(sheetTime)}`);
}
$('#btn-mark').addEventListener('click', () => {
  if (!E.song) return toast('Carregue uma música');
  const s = E.song, t = E.pos, lag = E.playing ? 0.35 : 0; // ajusta à cabeça do compasso (descontando o atraso do toque)
  refineBar(s, t, lag).then((st) => openPartSheet('add', st));
});
$('#sheet-cancel').addEventListener('click', () => $('#sheet').classList.add('hidden'));
$('#sheet-custom').addEventListener('click', () => {
  const cur = E.song && (E.song.markers || []).find((x) => Math.abs(x.t - sheetTime) < 0.05);
  const name = prompt('Nome da parte:', cur ? cur.name : '');
  if (name) setPartName(name);
});
$('#sheet-del').addEventListener('click', () => {
  if (!E.song) return;
  E.song.markers = (E.song.markers || []).filter((x) => Math.abs(x.t - sheetTime) >= 0.05);
  saveSongSoon(E.song); renderMarkers();
  $('#sheet').classList.add('hidden'); toast('Parte excluída');
});
$('#sheet').addEventListener('click', (e) => {
  if (e.target.id === 'sheet') { $('#sheet').classList.add('hidden'); return; }
  const b = e.target.closest('[data-part]'); if (!b) return;
  setPartName(b.dataset.part);
});
function toggleLoop() {
  if (!E.song) return;
  if (E.loop) { E.setLoop(null); return; }
  const its = Arr.items();
  const sec = its && its[Arr.idx] ? its[Arr.idx] : currentSection();
  if (!sec || sec.b - sec.a < 0.5) return toast('Marque as seções da música primeiro');
  E.setLoop({ a: sec.a, b: sec.b });
  toast('Repetindo: ' + sec.name);
}
$('#btn-loop').addEventListener('click', toggleLoop);
$('#btn-halt').addEventListener('click', () => Halt.toggle());

$('#speed').addEventListener('change', () => renderPalco());
$('#speed').addEventListener('input', (e) => {
  const r = +e.target.value / 100;
  E.setRate(r); $('#speed-val').textContent = e.target.value + '%';
  if (E.song) { E.song.rate = r; saveSongSoon(E.song); }
});
$('#speed-reset').addEventListener('click', () => {
  E.setRate(1); $('#speed').value = 100; $('#speed-val').textContent = '100%';
  if (E.song) { E.song.rate = 1; saveSongSoon(E.song); }
  renderPalco();
});

function togglePad() {
  if (Pad.on) { Pad.stop(S.padXfade); renderPad(); return; }
  const k = E.song ? parseKey(E.song.key) : null;
  Pad.play(k ?? Pad.key ?? 0, S.padXfade).then(renderPad);
}
$('#pad-toggle').addEventListener('click', togglePad);
$('#pad-keys').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  Pad.play(+b.dataset.k, S.padXfade).then(renderPad);
});
$('#pad-follow').addEventListener('change', (e) => { S.padFollow = e.target.checked; saveS(); });
$('#pad-vol').addEventListener('input', (e) => { S.padVol = +e.target.value; saveS(); Pad.setVol(); });


const mixerRoot = $('#view-palco');
mixerRoot.addEventListener('input', (e) => {
  if (!e.target.classList.contains('fader')) return;
  const strip = e.target.closest('.strip');
  const val = +e.target.value, f = e.target.dataset.f || 'pa';
  const db = strip.querySelector(`.db[data-f="${f}"]`) || strip.querySelector('.db'); if (db) db.textContent = faderDb(val);
  const ln = e.target.closest('.flane'); const fk = ln && ln.querySelector('.fk'); if (fk) fk.style.bottom = val + '%'; // bolinha percorre a faixa inteira
  if (ln && ln.classList.contains('off') && Date.now() - (window.__offHint || 0) > 4000) {
    window.__offHint = Date.now(); toast(S.rehearsal ? 'Com o Fone comum ligado vale só o fader do PA' : 'Para ouvir no fone, deixe a faixa em PA+F');
  }
  onFader(strip.dataset.id, val, f);
});
// fader: arraste o dedo em QUALQUER ponto da faixa do canal (não só na bolinha); sobe e desce do jeito que o dedo anda
let fdr = null, lastTap = { el: null, t: 0 };
function setFader(input, v) { input.value = Math.max(0, Math.min(100, Math.round(v))); input.dispatchEvent(new Event('input', { bubbles: true })); }
mixerRoot.addEventListener('pointerdown', (e) => {
  const body = e.target.closest('.flane'); if (!body) return;
  const input = body.querySelector('.vfader'); if (!input) return;
  fdr = { body, input, y: e.clientY, x: e.clientX, v: +input.value, h: body.clientHeight || 160, moved: false, id: e.pointerId, axis: null };
});
mixerRoot.addEventListener('pointermove', (e) => {
  if (!fdr || e.pointerId !== fdr.id) return;
  const dx = e.clientX - fdr.x, dy = e.clientY - fdr.y;
  if (!fdr.axis) { if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return; fdr.axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x'; if (fdr.axis === 'y') { try { fdr.body.setPointerCapture(e.pointerId); } catch (er) { /* ok */ } } }
  if (fdr.axis !== 'y') return; // deslizando para o lado: rola o mixer
  e.preventDefault(); fdr.moved = true;
  setFader(fdr.input, fdr.v - dy / fdr.h * 100);
});
['pointerup', 'pointercancel'].forEach((ev) => mixerRoot.addEventListener(ev, (e) => {
  const f = fdr; fdr = null;
  // toque duplo no número do dB ou na faixa do fader: volta a 0 dB
  const db = e.target.closest && e.target.closest('.vstrip .db');
  const el = db ? db.closest('.vstrip').querySelector(`.flane[data-f="${db.dataset.f || 'pa'}"]`) : (f && !f.moved ? f.body : null);
  if (ev === 'pointerup' && el) {
    const now = Date.now();
    if (lastTap.el === el && now - lastTap.t < 380) {
      const input = el.querySelector('.vfader'); if (input) setFader(input, 91);
      lastTap = { el: null, t: 0 };
    } else lastTap = { el, t: now };
  }
}));
$('#masters').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.classList.contains('cue')) {
    if (!E.song) return toast('Carregue uma música');
    E.song.cueOn = !cueActive(E.song);
    if (E.song.cueOn && !S.cueOn) { S.cueOn = true; saveS(); }
    saveSongSoon(E.song); Guide.reset();
    toast(E.song.cueOn ? 'Guia falada ligada nesta música' : 'Guia falada desligada nesta música');
  } else if (b.dataset.link) {
    S[b.dataset.link] = !S[b.dataset.link]; saveS();
    toast(b.dataset.link === 'vsToFone'
      ? (S.vsToFone ? 'Instrumentos também no fone' : 'Instrumentos só no PA')
      : (S.foneToPa ? 'Click e guia também no PA' : 'Click e guia só no fone'));
  } else if (b.classList.contains('ob')) {
    setMst('clickOut', nextDest(clickDest(), 'fone'));
    toast('Click gerado: ' + { pa: 'só no PA', fone: 'só no fone', ambos: 'PA e fone' }[clickDest()]);
  } else return;
  renderMixer(); applyRouting();
});
$('#mixer').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || !E.song) return;
  if (b.classList.contains('ob')) {
    const t = E.song.tracks.find((x) => x.id === b.closest('.strip').dataset.id); if (!t) return;
    t.out = nextDest(trackDest(t), t.role) || undefined;
    saveSongSoon(E.song); renderMixer(); applyRouting();
    toast(t.name + ': ' + { pa: 'só no PA', fone: 'só no fone', ambos: 'PA e fone' }[trackDest(t)]);
    return;
  }
  const strip = b.closest('.strip');
  const t = E.song.tracks.find((x) => x.id === strip.dataset.id); if (!t) return;
  if (b.classList.contains('m')) { t.mute = !t.mute; b.classList.toggle('on', t.mute); strip.classList.toggle('muted', t.mute); }
  TV.dirty = true;
  if (b.classList.contains('s')) { t.solo = !t.solo; b.classList.toggle('on', t.solo); }
  applyGains(); saveSongSoon(E.song);
});

// nome da pista: um toque abre a janela para renomear
let nameTrack = null, nameSong = null;
function openTrackName(id) {
  const t = E.song && E.song.tracks.find((x) => x.id === id); if (!t) return;
  nameTrack = t; nameSong = E.song;
  $('#trname-input').value = t.name;
  $('#trname-sheet').classList.remove('hidden');
  $('#trname-input').focus(); $('#trname-input').select();
}
function closeTrackName() { $('#trname-input').blur(); $('#trname-sheet').classList.add('hidden'); nameTrack = nameSong = null; }
function saveTrackName() {
  const name = $('#trname-input').value.trim().slice(0, 60);
  if (!name) return toast('Escreva um nome para a pista');
  const s = nameSong, id = nameTrack && nameTrack.id;
  // a sincronização pode ter trocado a música por uma cópia nova: procura a pista de novo
  const live = s && ((E.song && E.song.id === s.id) ? E.song : songById(s.id)), t = live && live.tracks.find((x) => x.id === id);
  closeTrackName();
  if (!t || t.name === name) return;
  t.name = name; saveSongSoon(live);
  if (E.song === live) { renderPalco(); renderMixer(); applyRouting(); applyGains(); TV.dirty = true; }
  toast('Pista renomeada: ' + name);
}
$('#mixer').addEventListener('click', (e) => {
  const n = e.target.closest('.vname'); if (n) openTrackName(n.closest('.strip').dataset.id);
});
$('#trname-save').addEventListener('click', saveTrackName);
$('#trname-cancel').addEventListener('click', closeTrackName);
$('#trname-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveTrackName(); if (e.key === 'Escape') closeTrackName(); e.stopPropagation(); });
$('#trname-sheet').addEventListener('click', (e) => { if (e.target.id === 'trname-sheet') closeTrackName(); });

// knob de pan: um toque abre o pan grande na tela
const panLabel = (v) => (v == 50 ? 'Centro' : v < 50 ? 'Esquerda ' + Math.round((50 - v) * 2) + '%' : 'Direita ' + Math.round((v - 50) * 2) + '%');
let panTrack = null;
function openPan(id) {
  const t = E.song && E.song.tracks.find((x) => x.id === id); if (!t) return;
  panTrack = t;
  const v = t.pan === undefined ? 50 : +t.pan;
  $('#pan-title').textContent = 'Pan · ' + t.name;
  $('#pan-range').value = v; $('#pan-val').textContent = panLabel(v);
  const ambos = trackDest(t) === 'ambos';
  $('#pan-fone-row').classList.add('hidden'); void ambos; // agora o fone tem fader próprio no canal
  $('#pan-fone').value = t.fone === undefined ? 50 : t.fone;
  panNote();
  $('#pan-sheet').classList.remove('hidden');
}
function panNote() {
  $('#pan-note').classList.toggle('hidden', S.rehearsal);
  $('#pan-fc').textContent = S.rehearsal ? 'Fone comum: ligado' : 'Ligar Fone comum';
  $('#pan-fc').classList.toggle('on', S.rehearsal);
}
function setPan(v) {
  const t = panTrack; if (!t) return;
  v = Math.max(0, Math.min(100, Math.round(v)));
  if (Math.abs(v - 50) <= 2) v = 50; // gruda no centro
  t.pan = v; $('#pan-range').value = v; $('#pan-val').textContent = panLabel(v);
  const k = document.querySelector(`#mixer .strip[data-id="${t.id}"] .knob`);
  if (k) { k.dataset.k = v; k.style.setProperty('--a', (v - 50) * 2.7 + 'deg'); }
  saveSongSoon(E.song); applyRouting(true);
}
mixerRoot.addEventListener('click', (e) => {
  const k = e.target.closest('.knob[data-k]'); if (!k) return;
  const st = k.closest('.strip'); if (st && st.dataset.id && st.dataset.id[0] !== '_') openPan(st.dataset.id);
});
$('#pan-range').addEventListener('input', (e) => setPan(+e.target.value));
$('#pan-c').addEventListener('click', () => setPan(50));
$('#pan-l').addEventListener('click', () => setPan(0));
$('#pan-r').addEventListener('click', () => setPan(100));
$('#pan-fone').addEventListener('input', (e) => { if (!panTrack) return; panTrack.fone = +e.target.value; saveSongSoon(E.song); applyRouting(true); });
$('#pan-fc').addEventListener('click', () => { setRehearsal(!S.rehearsal); panNote(); });
$('#pan-close').addEventListener('click', () => { $('#pan-sheet').classList.add('hidden'); panTrack = null; });
$('#pan-sheet').addEventListener('click', (e) => { if (e.target.id === 'pan-sheet') { $('#pan-sheet').classList.add('hidden'); panTrack = null; } });

// loop de interface (posição e medidores)
function uiLoop() {
  requestAnimationFrame(uiLoop);
  TV.frame();
  if (typeof padMeters === 'function' && Pad.on && $('#view-palco').classList.contains('active')) padMeters();
  if (!$('#view-palco').classList.contains('active')) return;
  if (!seeking) {
    $('#t-pos').textContent = fmt(E.pos);
    seekEl.value = E.duration ? Math.max(0, E.pos) / E.duration * 1000 : 0;
  }
  const pb = $('#btn-play');
  if (pb.classList.contains('playing') !== E.playing) {
    pb.classList.toggle('playing', E.playing);
    $('#play-label').textContent = E.playing ? 'Pausar' : 'Tocar';
  }
  const sec = Arr.items() ? null : currentSection();
  if (Arr.items() && uiLoop.lastArr !== Arr.idx + (E.playing ? 1000 : 0)) { uiLoop.lastArr = Arr.idx + (E.playing ? 1000 : 0); renderArrCur(); }
  if (sec && sec.a !== uiLoop.lastSec) {
    uiLoop.lastSec = sec.a;
    document.querySelectorAll('#marker-list .mk').forEach((b) => b.classList.toggle('cur', +b.dataset.t === sec.a && sec.name !== 'Início'));
    $('#sec-now').textContent = sec.name !== 'Início' ? `${sec.name} · ${fmt(sec.a)}` : '';
  }
  const vu = (id, v) => {
    const h = (100 - Math.min(100, Math.sqrt(v || 0) * 100)) + '%';
    document.querySelectorAll(`.strip[data-id="${id}"] .vu i`).forEach((el) => { el.style.height = h; });
  };
  if (E.song) for (const t of E.song.tracks) vu(t.id, (E.peaks || {})[t.id]);
  vu('_click', E.clickPeak);
  vu('_cue', E.cuePeak);
  const op = E.outPeaks || [];
  const vsCh = chans(outCode('vs')), foneCh = chans(outCode('fone'));
  vu('_vs', Math.max(0, ...vsCh.map((c) => op[c] || 0)));
  vu('_fone', Math.max(0, ...foneCh.map((c) => op[c] || 0)));
}

/* ====================== MÚSICAS ====================== */
let draft = null, draftNewPcm = [], draftRemovedPcm = [];

function renderSongList() {
  $('#song-browse').classList.remove('hidden');
  $('#song-editor').classList.add('hidden');
  const songs = [...State.songs].sort((a, b) => a.name.localeCompare(b.name));
  $('#cat-find').classList.toggle('hidden', !songs.length);
  if (songs.length) renderCatalog(songs); // capas.js
  else $('#song-list').innerHTML = '<div class="empty">Nenhuma música ainda.<br>Toque em "+ Nova música" e adicione as pistas.</div>';
}
$('#song-list').addEventListener('click', async (e) => {
  const o = e.target.closest('[data-open]');
  if (!o) return;
  const song = songById(o.dataset.open);
  if (E.playing && !(E.song && E.song.id === song.id)) {
    if (o.dataset.confirm !== '1' || Date.now() > confirmSwitchUntil) {
      document.querySelectorAll('[data-open]').forEach((x) => (x.dataset.confirm = ''));
      o.dataset.confirm = '1'; confirmSwitchUntil = Date.now() + 2000;
      toast('Tem música tocando. Toque de novo para trocar');
      return;
    }
    E.stop();
  }
  confirmSwitchUntil = 0;
  $('#cat-q').blur(); $('#cat-q').value = ''; // ao voltar, a lista aparece inteira
  if (!(E.song && E.song.id === song.id)) await loadSong(song, activeList().findIndex((x) => x.id === song.id));
  showView('palco');
});
// valor digitado na mão: "Analisar de novo" respeita em vez de trocar (apagar o campo volta ao automático)
$('#ed-bpm').addEventListener('input', (e) => { if (draft) draft.bpmUser = !!e.target.value; });
$('#ed-beats').addEventListener('input', (e) => { if (draft) draft.beatsUser = !!e.target.value; });
$('#ed-key').addEventListener('input', (e) => { if (draft) draft.keyUser = !!e.target.value.trim(); });
['#ed-bpm-half', '#ed-bpm-double'].forEach((q) => $(q).addEventListener('click', () => { if (draft && $('#ed-bpm').value) draft.bpmUser = true; }));
$('#btn-new-song').addEventListener('click', () => openSongEditor(null));

function openSongEditor(song) {
  draft = song ? clone(song) : { id: uid(), name: '', bpm: '', key: '', beats: 4, countIn: 0, clickOffset: 0, clickGen: false, notes: '', tracks: [], markers: [], rate: 1 };
  draft._new = !song;
  draftNewPcm = []; draftRemovedPcm = [];
  $('#song-browse').classList.add('hidden');
  $('#song-editor').classList.remove('hidden');
  $('#ed-title').textContent = song ? 'Editar música' : 'Nova música';
  $('#ed-name').value = draft.name;
  $('#ed-bpm').value = draft.bpm;
  $('#ed-key').value = draft.key;
  $('#ed-beats').value = draft.beats || 4;
  $('#ed-count').value = String(draft.countIn || 0);
  $('#ed-offset').value = draft.clickOffset || 0;
  $('#ed-click').checked = !!draft.clickGen;
  $('#ed-notes').value = draft.notes || '';
  $('#ed-delete').classList.toggle('hidden', !song);
  renderDraftTracks(); renderDraftMarkers();
  if (typeof EV !== 'undefined') { EV.cursor = null; EV.setMarkMode(false); EV.load(); }
  window.scrollTo(0, 0);
}
function renderDraftTracks() {
  $('#ed-tracks').innerHTML = draft.tracks.length
    ? draft.tracks.map((t, i) => `<div class="item" data-i="${i}">
        <input type="text" class="grow tr-name" value="${esc(t.name)}">
        <select class="tr-role"><option value="vs" ${t.role === 'vs' ? 'selected' : ''}>PA</option><option value="fone" ${t.role === 'fone' ? 'selected' : ''}>Fone</option></select>
        <small class="hint">${fmt(t.dur)}</small>
        <button class="tr-up">↑</button><button class="tr-del danger">✕</button></div>`).join('')
    : '<div class="empty">Nenhuma pista ainda.</div>';
}
function renderDraftMarkers() {
  const mk = [...(draft.markers || [])].sort((a, b) => a.t - b.t);
  draft.markers = mk;
  $('#ed-markers').innerHTML = mk.length
    ? mk.map((m, i) => `<div class="item" data-i="${i}"><input type="text" class="grow mk-name" value="${esc(m.name)}"><input type="text" class="w80 mk-time" value="${fmt(m.t)}${(m.t % 1) ? '.' + String(Math.round((m.t % 1) * 100)).padStart(2, '0') : ''}"><button class="mk-del danger">✕</button></div>`).join('')
    : '<p class="hint">Nenhuma seção. Você também pode marcar durante a música, no Palco.</p>';
  if (typeof EV !== 'undefined') EV.draw();
  if (typeof renderArrEd === 'function') renderArrEd();
}
$('#ed-tracks').addEventListener('input', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  const t = draft.tracks[+it.dataset.i];
  if (e.target.classList.contains('tr-name')) t.name = e.target.value;
});
$('#ed-tracks').addEventListener('change', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  if (e.target.classList.contains('tr-role')) draft.tracks[+it.dataset.i].role = e.target.value;
});
$('#ed-tracks').addEventListener('click', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  const i = +it.dataset.i;
  if (e.target.classList.contains('tr-del')) {
    if (!confirm('Remover a pista "' + draft.tracks[i].name + '"?')) return;
    draftRemovedPcm.push(draft.tracks[i].id); draft.tracks.splice(i, 1); renderDraftTracks();
    if (typeof EV !== 'undefined') EV.load();
  }
  if (e.target.classList.contains('tr-up') && i > 0) {
    [draft.tracks[i - 1], draft.tracks[i]] = [draft.tracks[i], draft.tracks[i - 1]]; renderDraftTracks();
  }
});
$('#ed-markers').addEventListener('change', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  const m = draft.markers[+it.dataset.i];
  if (e.target.classList.contains('mk-name')) m.name = e.target.value;
  if (e.target.classList.contains('mk-time')) { const t = parseTime(e.target.value); if (isFinite(t)) { m.t = t; m.fixed = false; } renderDraftMarkers(); }
});
$('#ed-markers').addEventListener('click', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  if (e.target.classList.contains('mk-del')) { draft.markers.splice(+it.dataset.i, 1); renderDraftMarkers(); }
});
$('#ed-mk-add').addEventListener('click', () => {
  const name = $('#ed-mk-name').value.trim() || 'Seção';
  const t = parseTime($('#ed-mk-time').value);
  if (!isFinite(t)) return toast('Tempo inválido. Use o formato 1:23');
  placeMarker(draft, name, t, 0.05);
  $('#ed-mk-name').value = ''; $('#ed-mk-time').value = '';
  renderDraftMarkers();
});

$('#ed-files').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  let ok = 0; const fresh = [];
  for (let i = 0; i < files.length; i++) {
    loading(true, `Importando ${i + 1} de ${files.length}:\n${files[i].name}`);
    try {
      const track = await importFile(files[i]);
      draft.tracks.push(track); draftNewPcm.push(track.id); fresh.push(track); ok++;
    } catch (err) {
      console.error(err);
      toast('Não consegui abrir ' + files[i].name, 4000);
    }
  }
  loading(false);
  renderDraftTracks();
  if (typeof EV !== 'undefined') EV.load();
  const mixed = MixPad.onImport(fresh);
  if (ok) await runAnalysis(false, mixed ? `mixagem padrão em ${mixed} de ${fresh.length} pistas` : '');
});

$('#ed-detect').addEventListener('click', () => runAnalysis(true));
// ajustar o 1º tempo de 1 em 1 tempo (quando o acento do click não cai no "1" da música)
function nudgeOffset(dir) {
  const bpm = +$('#ed-bpm').value || +(draft && draft.bpm);
  if (!(bpm > 0)) return toast('Informe o BPM primeiro');
  const beat = 60 / bpm, beats = +$('#ed-beats').value || 4;
  let v = (+$('#ed-offset').value || 0) + dir * beat;
  if (v < 0) v += beat * beats; // não existe tempo negativo: vai para o mesmo tempo no compasso seguinte
  $('#ed-offset').value = v.toFixed(3);
  $('#ed-offset').dispatchEvent(new Event('change'));
  toast(`1º tempo agora em ${v.toFixed(2)} s. Confira com ▶ Ouvir daqui.`);
}
$('#ed-off-minus').addEventListener('click', () => nudgeOffset(-1));
$('#ed-off-plus').addEventListener('click', () => nudgeOffset(1));

function releaseDraftPlayback(unload) {
  if (typeof EV !== 'undefined') { EV.setMarkMode(false); if (EV.full) EV.setFull(false); }
  if (draft && E.song && E.song.id === draft.id) {
    if (E.playing) E.stop();
    if (unload) { E.song = null; E.duration = 0; E.send({ type: 'load', tracks: [], duration: 0 }); }
  }
}
async function closeEditorDiscard() {
  const wasLoaded = draft && E.song && E.song.id === draft.id;
  releaseDraftPlayback(true);
  if (wasLoaded && songById(draft.id)) loadSong(songById(draft.id), State.curIndex); // volta a versão salva
  for (const id of draftNewPcm) await DB.del('pcm', id).catch(() => {});
  draft = null; draftNewPcm = []; draftRemovedPcm = [];
  renderSongList();
}
$('#ed-cancel').addEventListener('click', closeEditorDiscard);
$('#ed-save').addEventListener('click', async () => {
  const name = $('#ed-name').value.trim();
  if (!name) return toast('Dê um nome para a música');
  releaseDraftPlayback(false);
  Object.assign(draft, {
    name,
    bpm: +$('#ed-bpm').value || '',
    key: $('#ed-key').value.trim(),
    beats: Math.max(1, Math.min(12, +$('#ed-beats').value || 4)),
    countIn: +$('#ed-count').value || 0,
    clickOffset: +$('#ed-offset').value || 0,
    clickGen: $('#ed-click').checked,
    notes: $('#ed-notes').value.trim(),
  });
  if ((draft.clickGen || draft.countIn) && !draft.bpm) return toast('Para click ou contagem, informe o BPM');
  // partes fora do compasso vão para o início do compasso mais próximo
  let snapped = 0;
  if (draft.bpm && draft.markers && draft.markers.length) {
    const seen = new Set();
    draft.markers = draft.markers.map((m) => {
      if (m.fixed) return m; // já encaixada ouvindo o áudio
      const t = m.t <= 0.05 ? 0 : snapToBar(m.t, draft.bpm, draft.beats, draft.clickOffset); // o começo fica no 0:00
      if (Math.abs(t - m.t) > 0.02) snapped++;
      return { ...m, t };
    }).filter((m) => { const k = m.t.toFixed(2); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a.t - b.t);
  }
  delete draft._new;
  const orig = songById(draft.id); // a capa pode ter chegado com o editor aberto
  if (orig && orig.cover !== undefined) { draft.cover = orig.cover; draft.coverFor = orig.coverFor; }
  cancelSongSave(draft.id);
  try { await DB.put('songs', draft); } catch (e) { return toast('Não consegui salvar: ' + e.message, 5000); }
  for (const id of draftRemovedPcm) await DB.del('pcm', id).catch(() => {}); // só apaga o áudio velho depois de salvar
  const i = State.songs.findIndex((s) => s.id === draft.id);
  if (i >= 0) State.songs[i] = draft; else State.songs.push(draft);
  const wasLoaded = E.song && E.song.id === draft.id;
  const saved = draft;
  draft = null; draftNewPcm = []; draftRemovedPcm = [];
  toast(snapped ? `Música salva · ${snapped} ${snapped === 1 ? 'parte ajustada' : 'partes ajustadas'} ao compasso` : 'Música salva');
  if (!E.playing) {
    // abre direto no Palco para ver as faixas
    const idx = activeList().findIndex((x) => x.id === saved.id);
    await loadSong(saved, idx);
    showView('palco');
    return;
  }
  if (wasLoaded) {
    // a música tocando passa a ser a versão salva (senão o mixer regravaria a versão antiga por cima)
    E.song = saved; applyRouting(); applyGains(); applyClick(); renderPalco();
    toast('Salva. Faixas novas entram quando você recarregar a música.');
  }
  renderSongList();
});
// exclui a música, as pistas dela e tira dos setlists
async function deleteSong(id, extraPcm = []) {
  const song = songById(id);
  cancelSongSave(id); // não deixa um salvamento pendente "ressuscitar" a música
  const name = song ? song.name : (draft && draft.name) || 'música';
  if (!confirm(`Excluir a música "${name}" e todas as pistas dela deste aparelho?${typeof Sync !== 'undefined' && Sync.on ? ' Ela sai também dos outros aparelhos sincronizados. No Drive, o áudio fica 30 dias na lixeira.' : ' Não dá para desfazer.'}`)) return false;
  if (E.song && E.song.id === id) {
    if (E.playing) { toast('Pare a música antes de excluir'); return false; }
    E.song = null; E.duration = 0; E.send({ type: 'load', tracks: [], duration: 0 });
  }
  const ids = new Set([...(song ? song.tracks.map((t) => t.id) : []), ...extraPcm]);
  for (const pid of ids) await DB.del('pcm', pid).catch(() => {});
  await DB.del('songs', id);
  State.songs = State.songs.filter((s) => s.id !== id);
  for (const sl of State.setlists) {
    if (sl.songIds.includes(id)) { sl.songIds = sl.songIds.filter((x) => x !== id); await DB.put('setlists', sl); }
  }
  toast('Música excluída');
  return true;
}
$('#ed-delete').addEventListener('click', async () => {
  if (!draft) return;
  if (!(await deleteSong(draft.id, draftNewPcm))) return;
  draft = null; draftNewPcm = [];
  renderSongList();
});

/* ====================== SETLISTS ====================== */
let slDraft = null;
function renderSetlists() {
  $('#setlist-browse').classList.remove('hidden');
  $('#setlist-editor').classList.add('hidden');
  $('#setlist-list').innerHTML = State.setlists.length
    ? State.setlists.map((s) => `<div class="item"><div class="t"><b>${esc(s.name)}</b><small>${s.songIds.length} ${s.songIds.length === 1 ? "música" : "músicas"}${s.id === S.activeSetlist ? ' · <span style="color:var(--ok)">no palco</span>' : ''}</small></div>
        <button data-use="${s.id}">Usar</button><button data-edit="${s.id}">Editar</button><button class="danger delbtn" data-del="${s.id}" aria-label="Excluir"><svg viewBox="0 0 24 24"><path d="M9 3h6l1 2h4v2H4V5h4zM6 9h12l-1 12H7z"/></svg></button></div>`).join('')
    : '<div class="empty">Nenhum setlist.<br>Crie um com a ordem das músicas do culto.</div>';
}
$('#setlist-list').addEventListener('click', async (e) => {
  const d = e.target.closest('[data-del]');
  if (d) { if (await deleteSetlist(d.dataset.del)) renderSetlists(); return; }
  const u = e.target.closest('[data-use]');
  if (u) { S.activeSetlist = u.dataset.use; saveS(); toast('Setlist no palco'); showView('palco'); return; }
  const b = e.target.closest('[data-edit]');
  if (b) openSetlistEditor(State.setlists.find((s) => s.id === b.dataset.edit));
});
$('#btn-new-setlist').addEventListener('click', () => openSetlistEditor(null));
function openSetlistEditor(sl) {
  slDraft = sl ? clone(sl) : { id: uid(), name: '', songIds: [] };
  slDraft._new = !sl;
  $('#setlist-browse').classList.add('hidden');
  $('#setlist-editor').classList.remove('hidden');
  $('#sl-name').value = slDraft.name;
  $('#sl-delete').classList.toggle('hidden', !sl);
  renderSlDraft();
}
function renderSlDraft() {
  $('#sl-songs').innerHTML = slDraft.songIds.length
    ? slDraft.songIds.map((id, i) => { const s = songById(id); return `<div class="item" data-i="${i}"><div class="t"><b>${i + 1}. ${esc(s ? s.name : '?')}</b><small>${s && s.key ? 'Tom ' + esc(s.key) : ''}${s && s.bpm ? ' · ' + s.bpm + ' BPM' : ''}</small></div><button class="up">↑</button><button class="down">↓</button><button class="rm danger">✕</button></div>`; }).join('')
    : '<div class="empty">Adicione músicas abaixo.</div>';
  const lib = [...State.songs].sort((a, b) => a.name.localeCompare(b.name));
  $('#sl-library').innerHTML = lib.length
    ? lib.map((s) => `<div class="item"><div class="t"><b>${esc(s.name)}</b></div><button data-add="${s.id}">+ Adicionar</button></div>`).join('')
    : '<p class="hint">Cadastre músicas na aba Músicas primeiro.</p>';
}
$('#sl-songs').addEventListener('click', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  const i = +it.dataset.i, a = slDraft.songIds;
  if (e.target.classList.contains('up') && i > 0) [a[i - 1], a[i]] = [a[i], a[i - 1]];
  if (e.target.classList.contains('down') && i < a.length - 1) [a[i + 1], a[i]] = [a[i], a[i + 1]];
  if (e.target.classList.contains('rm')) a.splice(i, 1);
  renderSlDraft();
});
$('#sl-library').addEventListener('click', (e) => {
  const b = e.target.closest('[data-add]'); if (!b) return;
  slDraft.songIds.push(b.dataset.add); renderSlDraft(); toast('Adicionada');
});
$('#sl-cancel').addEventListener('click', () => { slDraft = null; renderSetlists(); });
$('#sl-save').addEventListener('click', async () => {
  const name = $('#sl-name').value.trim();
  if (!name) return toast('Dê um nome para o setlist');
  slDraft.name = name;
  const isNew = slDraft._new; delete slDraft._new;
  await DB.put('setlists', slDraft);
  const i = State.setlists.findIndex((s) => s.id === slDraft.id);
  if (i >= 0) State.setlists[i] = slDraft; else State.setlists.push(slDraft);
  if (isNew) { S.activeSetlist = slDraft.id; saveS(); }
  slDraft = null; toast('Setlist salvo'); renderSetlists();
});
async function deleteSetlist(id) {
  const sl = State.setlists.find((s) => s.id === id); if (!sl) return false;
  if (!confirm(`Excluir o setlist "${sl.name}"? As músicas continuam salvas.`)) return false;
  await DB.del('setlists', id);
  State.setlists = State.setlists.filter((s) => s.id !== id);
  if (S.activeSetlist === id) { S.activeSetlist = ''; saveS(); }
  toast('Setlist excluído');
  return true;
}
$('#sl-delete').addEventListener('click', async () => {
  if (slDraft && (await deleteSetlist(slDraft.id))) { slDraft = null; renderSetlists(); }
});

/* ====================== AJUSTES ====================== */
function fixOutSettings() {
  const vsOpts = E.nOut >= 4 ? ['1', '12', '34'] : ['1', '12'];
  const foneOpts = E.nOut >= 4 ? ['2', '34', '12'] : ['2', '12'];
  if (!vsOpts.includes(S.vsOut)) S.vsOut = '1';
  if (!foneOpts.includes(S.foneOut)) S.foneOut = E.nOut >= 4 ? '34' : '2';
  saveS();
}
const outLabel = (c) => c.length === 1 ? 'Out ' + c : 'Out ' + c[0] + ' e ' + c[1];
async function renderAjustes() {
  $('#app-version').textContent = APP_VERSION;
  const st = $('#audio-status');
  if (!E.ready) {
    st.innerHTML = '<span class="warnc">Áudio ainda não ativado.</span> Toque em "Ativar áudio" (com a Scarlett já ligada).';
    $('#btn-audio-on').classList.remove('hidden');
  } else {
    const c = E.ctx;
    st.innerHTML = `Saídas que o aparelho mostra: <b class="${E.maxCh >= 4 ? 'okc' : 'warnc'}">${E.maxCh}</b> · usando <b>${E.nOut}</b><br>
      Taxa do app: ${c.sampleRate} Hz${E.hwRate && E.hwRate !== c.sampleRate ? ` · <span class="warnc">aparelho: ${E.hwRate} Hz (vai reajustar)</span>` : ''} · Latência: ${Math.round(((c.baseLatency || 0) + (c.outputLatency || 0)) * 1000)} ms<br>
      Estado: ${c.state === 'running' ? '<span class="okc">rodando</span>' : c.state}`;
    $('#btn-audio-on').classList.add('hidden');
  }
  const vsOpts = E.nOut >= 4 ? ['1', '12', '34'] : ['1', '12'];
  const foneOpts = E.nOut >= 4 ? ['2', '34', '12'] : ['2', '12'];
  $('#out-vs').innerHTML = vsOpts.map((o) => `<option value="${o}" ${o === S.vsOut ? 'selected' : ''}>${outLabel(o)}</option>`).join('');
  $('#out-fone').innerHTML = foneOpts.map((o) => `<option value="${o}" ${o === S.foneOut ? 'selected' : ''}>${outLabel(o)}</option>`).join('');
  $('#rehearsal').checked = S.rehearsal;
  $('#rehearsal-top').checked = S.rehearsal;
  renderSinks();
  renderPrefs();
  $('#out-tests').innerHTML = Array.from({ length: E.ready ? E.nOut : 2 }, (_, i) => `<button class="small" data-beep="${i}">Bip Out ${i + 1}</button>`).join('');

  const ss = $('#storage-status');
  try {
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
    ss.innerHTML = (est ? `Usado: <b>${(est.usage / 1048576).toFixed(0)} MB</b> de ~${(est.quota / 1073741824).toFixed(1)} GB disponíveis<br>` : '') +
      `${State.songs.length} músicas · ${State.setlists.length} setlists<br>` +
      (persisted ? '<span class="okc">Armazenamento protegido contra limpeza automática</span>' : '<span class="warnc">Armazenamento não protegido.</span> Instale o app na Tela de Início para o iPhone não apagar as músicas.');
  } catch (e) { ss.textContent = ''; }
  if (typeof renderBackup === 'function') renderBackup();
  if (typeof Sync !== 'undefined') Sync.render();
}
$('#btn-audio-on').addEventListener('click', async () => { await E.init(); await E.ctx.resume(); renderAjustes(); });
$('#out-vs').addEventListener('change', (e) => { S.vsOut = e.target.value; saveS(); applyRouting(); });
$('#out-fone').addEventListener('change', (e) => { S.foneOut = e.target.value; saveS(); applyRouting(); });
function renderPrefs() {
  $('#pref-click-sound').value = S.clickSound;
  $('#pref-click-vol').value = S.clickVol;
  $('#pref-fade').value = String(S.fadeSecs);
  $('#pref-pad-xfade').value = String(S.padXfade);
  $('#pref-count').value = S.countMode;
  $('#pref-jump').value = S.jumpMode;
  $('#pref-cue').checked = S.cueOn;
  $('#pref-rec').checked = !!S.recCompat;
  $('#pref-confirm').checked = S.confirmSwitch;
  $('#pref-awake').checked = S.keepAwake;
}
$('#pref-click-sound').addEventListener('change', (e) => { S.clickSound = e.target.value; saveS(); applyClick(); });
$('#pref-click-vol').addEventListener('input', (e) => { S.clickVol = +e.target.value; saveS(); if (E.song && E.song.mClickVol !== undefined) { delete E.song.mClickVol; saveSongSoon(E.song); } applyGains(); renderMixer(); });
$('#pref-fade').addEventListener('change', (e) => { S.fadeSecs = +e.target.value; saveS(); });
$('#pref-pad-xfade').addEventListener('change', (e) => { S.padXfade = +e.target.value; saveS(); });
$('#pref-count').addEventListener('change', (e) => { S.countMode = e.target.value; saveS(); });
$('#pref-jump').addEventListener('change', (e) => { S.jumpMode = e.target.value; saveS(); });
$('#pref-rec').addEventListener('change', (e) => {
  S.recCompat = e.target.checked; saveS();
  try { if (navigator.audioSession) navigator.audioSession.type = S.recCompat ? 'auto' : 'playback'; } catch (er) { /* ok */ }
  toast(S.recCompat ? 'Ligado. Tire o iPhone do silencioso.' : 'Desligado');
});
$('#pref-cue').addEventListener('change', (e) => { S.cueOn = e.target.checked; saveS(); Guide.reset(); renderMixer(); });
$('#pref-confirm').addEventListener('change', (e) => { S.confirmSwitch = e.target.checked; saveS(); });
$('#pref-awake').addEventListener('change', (e) => {
  S.keepAwake = e.target.checked; saveS();
  if (S.keepAwake) Wake.on(); else if (Wake.lock) { Wake.lock.release(); Wake.lock = null; }
});
$('#pref-click-test').addEventListener('click', async () => {
  await E.init(); await E.ctx.resume();
  if (E.playing) return toast('Pare a música para testar o click');
  // toca 1 compasso de click a 100 BPM só para ouvir
  const keep = E.song;
  E.send({ type: 'click', ck: { on: true, bpm: 100, beats: 4, offset: 0, sound: S.clickSound } });
  E.send({ type: 'play', pos: -2.4, countEnd: 0 });
  setTimeout(() => { E.send({ type: 'stop' }); if (keep) applyClick(); else E.send({ type: 'click', ck: { on: false } }); }, 2300);
});
function setRehearsal(on) {
  S.rehearsal = on; saveS(); applyRouting(); renderMixer();
  $('#mix-fone-comum').classList.toggle('on', on);
  $('#rehearsal').checked = on; $('#rehearsal-top').checked = on;
}
$('#rehearsal').addEventListener('change', (e) => setRehearsal(e.target.checked));
$('#mix-fone-comum').addEventListener('click', () => setRehearsal(!S.rehearsal));
$('#mix-fone-comum').classList.toggle('on', !!S.rehearsal);
$('#rehearsal-top').addEventListener('change', (e) => setRehearsal(e.target.checked));
// escolher a saída de áudio (só onde o navegador permite; no iPhone é o próprio iPhone que escolhe)
async function renderSinks() {
  const can = E.ctx && typeof E.ctx.setSinkId === 'function' && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices;
  $('#sink-box').classList.toggle('hidden', !can);
  $('#sink-ios').classList.toggle('hidden', !!can);
  if (!can) return;
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
    const cur = S.sinkId || '';
    $('#sink-select').innerHTML = '<option value="">Padrão do aparelho</option>' +
      devs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc(d.label || 'Saída ' + (i + 1))}</option>`).join('');
  } catch (e) { /* sem permissão */ }
}
$('#sink-select').addEventListener('change', async (e) => {
  try {
    await E.ctx.setSinkId(e.target.value);
    S.sinkId = e.target.value; saveS();
    toast('Saída de áudio trocada');
  } catch (err) { toast('Não consegui usar essa saída: ' + err.message, 5000); }
});
$('#out-tests').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-beep]'); if (!b) return;
  await E.init(); await E.ctx.resume();
  const ch = +b.dataset.beep, c = E.ctx, now = c.currentTime;
  const o = c.createOscillator(); o.frequency.value = 330 + ch * 220;
  const g = c.createGain(); g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(0.3, now + 0.02); g.gain.setValueAtTime(0.3, now + 0.5); g.gain.linearRampToValueAtTime(0, now + 0.6);
  g.channelCount = 1; g.channelCountMode = 'explicit';
  o.connect(g).connect(E.merger, 0, ch); o.start(now); o.stop(now + 0.65);
  renderAjustes();
});

/* ====================== trava anti-toque ====================== */
let lockTimer = null, lockStart = 0;
$('#btn-lock').addEventListener('click', () => $('#lock-overlay').classList.remove('hidden'));
const lockEl = $('#lock-overlay');
function lockDown(e) {
  e.preventDefault(); lockStart = performance.now();
  const step = () => {
    const p = (performance.now() - lockStart) / 1000;
    $('#lock-progress').style.width = Math.min(100, p * 100) + '%';
    if (p >= 1) { lockEl.classList.add('hidden'); lockUp(); return; }
    lockTimer = requestAnimationFrame(step);
  };
  lockTimer = requestAnimationFrame(step);
}
function lockUp() { cancelAnimationFrame(lockTimer); $('#lock-progress').style.width = '0'; }
lockEl.addEventListener('pointerdown', lockDown);
lockEl.addEventListener('pointerup', lockUp);
lockEl.addEventListener('pointercancel', lockUp);
lockEl.addEventListener('pointerleave', lockUp);

/* ====================== pedal / teclado ====================== */
document.addEventListener('keydown', (e) => {
  if (e.repeat) return; // pedal/tecla segurada não repete comandos (não troca de música sozinho)
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (tag === 'textarea' || tag === 'select') return;
  const k = e.key;
  if (k === ' ' || k === 'Enter') { e.preventDefault(); E.playing ? E.pause() : E.play(); }
  else if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown') { e.preventDefault(); gotoSong(+1); }
  else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') { e.preventDefault(); gotoSong(-1); }
  else if (k === 'f' || k === 'F') { if (E.playing) E.fade(S.fadeSecs); }
  else if (k === 'p' || k === 'P') togglePad();
  else if (k === 'r' || k === 'R') toggleLoop();
});

/* ====================== automação do Pad Mix ====================== */
setInterval(() => { if (typeof Pad !== 'undefined') Pad.autoTick(); }, 150);

/* ====================== taxa de áudio do aparelho ====================== */
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') E.checkRate(true); });
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => setTimeout(() => E.checkRate(true), 800));
// (antes conferia a cada 5 s criando um áudio de teste; isso pesava no iPhone e podia recriar o áudio à toa.
//  Agora confere só ao voltar para o app, ao ligar/desligar a interface e logo depois de abrir.)

/* ====================== toque no iPhone ====================== */
document.addEventListener('touchstart', () => {}, { passive: true }); // ativa o efeito de toque nos botões
let lastTouchEnd = 0;
document.addEventListener('touchend', (e) => {
  const now = Date.now();
  if (now - lastTouchEnd < 350 && e.target.closest('button, .mk, .chip')) e.preventDefault(); // sem zoom no toque duplo
  lastTouchEnd = now;
}, { passive: false });

/* ====================== lembrar onde parou ====================== */
// o iPhone às vezes fecha o app em segundo plano (pouca memória). Ao voltar, a música e o ponto continuam
function rememberPlace() {
  try { localStorage.setItem('meu-vs.place', JSON.stringify({ id: E.song ? E.song.id : '', pos: Math.max(0, E.pos || 0), at: Date.now() })); } catch (e) { /* ok */ }
}
setInterval(() => { if (E.song) rememberPlace(); }, 3000);
async function restorePlace() {
  let p = null;
  try { p = JSON.parse(localStorage.getItem('meu-vs.place') || 'null'); } catch (e) { /* ok */ }
  if (!p || !p.id || Date.now() - p.at > 12 * 3600e3) return;
  // se o app fechou da última vez justo ao reabrir esta música, não tenta de novo (evita ficar fechando em ciclo)
  if (localStorage.getItem('meu-vs.restoring')) { localStorage.removeItem('meu-vs.restoring'); return; }
  const song = songById(p.id); if (!song) return;
  const list = activeList();
  localStorage.setItem('meu-vs.restoring', '1');
  try { await loadSong(song, list.findIndex((x) => x.id === song.id)); }
  finally { localStorage.removeItem('meu-vs.restoring'); }
  if (p.pos > 1 && E.song && E.song.id === p.id && !E.playing) E.seek(p.pos);
}

/* ====================== início ====================== */
// ativa o áudio no primeiro toque (o iPhone exige um toque do usuário)
document.addEventListener('pointerdown', function first() {
  document.removeEventListener('pointerdown', first, true);
  if (E.ctx) E.ctx.resume().catch(() => {}); // ainda dentro do toque (o iPhone exige)
  E.init().then(() => E.ctx.resume()).catch(() => {});
  Wake.on();
}, true);

(async function start() {
  try {
    await DB.open();
    State.songs = await DB.all('songs');
    await restorePending();
    State.setlists = await DB.all('setlists');
    if (typeof PadBank !== 'undefined') { await PadBank.load(); renderPadSets(); }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  } catch (e) {
    toast('Erro ao abrir o banco de dados: ' + e.message, 6000);
  }
  TV.init();
  renderPalco();
  requestAnimationFrame(uiLoop);
  restorePlace().catch(() => {});
  State.ready = !!DB.db; // a sincronização só começa com as músicas já lidas
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then((reg) => reg.update()).catch(() => {});
    // nova versão instalada: NÃO recarrega sozinho. Mostra um aviso; só atualiza quando você tocar nele
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || $('#update-bar')) return;
      const bar = document.createElement('button');
      bar.id = 'update-bar'; bar.className = 'update-bar';
      bar.textContent = 'Versão nova disponível · toque aqui para atualizar';
      bar.addEventListener('click', () => {
        if (E.playing && !confirm('A música está tocando. Atualizar agora vai parar o som. Continuar?')) return;
        location.reload();
      });
      document.body.appendChild(bar);
    });
  }
})();

// grade de compassos do editor acompanha BPM, compasso e 1º tempo
['#ed-bpm', '#ed-beats', '#ed-offset'].forEach((id) => $(id).addEventListener('change', () => { if (typeof EV !== 'undefined') EV.draw(); }));
