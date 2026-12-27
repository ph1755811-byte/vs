'use strict';
// Meu VS — aba Click: metrônomo para os músicos (sai só pela saída do fone), sem precisar de multitrack.

const METERS = {
  '2/4': { beats: 2, accents: [0] },
  '3/4': { beats: 3, accents: [0] },
  '4/4': { beats: 4, accents: [0] },
  '5/4': { beats: 5, accents: [0] },
  '6/8': { beats: 6, accents: [0, 3] }, // em 6/8 o BPM conta as colcheias; acento no 1 e no 4
  '7/8': { beats: 7, accents: [0, 2, 4] },
};
S.metro = Object.assign({ bpm: 120, meter: '4/4', sub: 1, accent: true }, S.metro || {});

const Metro = {
  on: false, ctx: null, out: null, bufs: {}, timer: null, step: 0, nextTime: 0, taps: [],

  ensure() {
    if (this.out && this.ctx === E.ctx) return;
    this.ctx = E.ctx; this.bufs = {};
    this.out = E.ctx.createGain();
    this.out.channelCount = 1; this.out.channelCountMode = 'explicit'; this.out.channelInterpretation = 'speakers';
    this.route(); this.setVol();
  },
  route() {
    if (!this.out || this.ctx !== E.ctx) return;
    this.out.disconnect();
    for (const [ch] of destRoute(clickDest())) this.out.connect(E.merger, 0, ch);
  },
  setVol() { if (this.out) this.out.gain.setTargetAtTime(faderGain(S.clickVol) * faderGain(clickDest() === 'pa' ? S.vsVol : S.foneVol) * 0.8, E.ctx.currentTime, 0.02); },

  // mesmo som do click das músicas (Preferências → Som do click)
  buffer(kind) {
    const key = S.clickSound + ':' + kind;
    if (this.bufs[key]) return this.bufs[key];
    const sr = E.ctx.sampleRate, len = Math.round(sr * 0.05);
    const buf = E.ctx.createBuffer(1, len, sr), d = buf.getChannelData(0);
    const acc = kind === 'acc', sub = kind === 'sub';
    for (let i = 0; i < len; i++) {
      const ph = i / sr;
      let s;
      if (S.clickSound === 'madeira') {
        const f = acc ? 1250 : sub ? 800 : 950;
        s = (Math.sin(6.283185307 * f * ph) + 0.5 * Math.sin(6.283185307 * f * 2.7 * ph)) * Math.exp(-ph * 160) * 0.75;
      } else if (S.clickSound === 'beep') {
        const f = acc ? 1600 : sub ? 800 : 1050;
        s = Math.sin(6.283185307 * f * ph) * Math.exp(-ph * 110);
      } else {
        const f = acc ? 2100 : sub ? 1100 : 1500;
        const tr = ph < 0.0015 ? (Math.random() * 2 - 1) * (1 - ph / 0.0015) * 0.6 : 0;
        s = (Math.sin(6.283185307 * f * ph) * Math.exp(-ph * 320) + tr) * 1.1;
      }
      d[i] = s * (acc ? 1 : sub ? 0.4 : 0.68);
    }
    this.bufs[key] = buf;
    return buf;
  },

  async start() {
    await E.init();
    if (E.ctx.state !== 'running') await E.ctx.resume();
    this.ensure();
    this.on = true; this.step = 0;
    this.nextTime = E.ctx.currentTime + 0.08;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 25);
    this.tick();
    Wake.on();
    renderMetroState();
  },
  stop() {
    this.on = false;
    clearInterval(this.timer); this.timer = null;
    renderMetroState();
  },
  // agenda os próximos clicks com antecedência (timing preciso, sem atraso do navegador)
  tick() {
    if (!this.on || this.ctx !== E.ctx) { if (this.on) this.stop(); return; }
    const m = METERS[S.metro.meter] || METERS['4/4'];
    const sub = Math.max(1, +S.metro.sub || 1);
    const spb = 60 / Math.max(20, +S.metro.bpm || 120) / sub;
    const ahead = E.ctx.currentTime + 0.12;
    while (this.nextTime < ahead) {
      const beatIdx = Math.floor(this.step / sub) % m.beats;
      const onBeat = this.step % sub === 0;
      const kind = !onBeat ? 'sub' : (S.metro.accent && m.accents.includes(beatIdx) ? (beatIdx === 0 ? 'acc' : 'beat') : 'beat');
      const src = E.ctx.createBufferSource();
      src.buffer = this.buffer(kind);
      src.connect(this.out); src.start(this.nextTime);
      if (onBeat) {
        const delay = Math.max(0, (this.nextTime - E.ctx.currentTime) * 1000);
        setTimeout(() => flashBeat(beatIdx), delay);
      }
      this.nextTime += spb;
      this.step++;
    }
  },
  tap() {
    const now = performance.now();
    if (this.taps.length && now - this.taps[this.taps.length - 1] > 2000) this.taps = [];
    this.taps.push(now);
    if (this.taps.length > 6) this.taps.shift();
    if (this.taps.length >= 2) {
      const iv = [];
      for (let i = 1; i < this.taps.length; i++) iv.push(this.taps[i] - this.taps[i - 1]);
      const avg = iv.reduce((a, b) => a + b, 0) / iv.length;
      setMetroBpm(Math.round(60000 / avg));
    }
  },
};

/* ---------- tela ---------- */
function setMetroBpm(v) {
  v = Math.max(30, Math.min(260, Math.round(+v * 10) / 10 || 120));
  S.metro.bpm = v; saveS();
  $('#m-bpm').value = v;
  $('#m-bpm-range').value = Math.round(v);
}
function renderMetroDots() {
  const m = METERS[S.metro.meter] || METERS['4/4'];
  $('#m-dots').innerHTML = Array.from({ length: m.beats }, (_, i) => `<i class="${m.accents.includes(i) && S.metro.accent ? 'acc' : ''}">${i + 1}</i>`).join('');
}
function flashBeat(i) {
  const dots = document.querySelectorAll('#m-dots i');
  dots.forEach((d, j) => d.classList.toggle('lit', j === i));
}
function renderMetroState() {
  const b = $('#m-start');
  b.classList.toggle('playing', Metro.on);
  $('#m-start-label').textContent = Metro.on ? 'Parar click' : 'Iniciar click';
  if (!Metro.on) document.querySelectorAll('#m-dots i').forEach((d) => d.classList.remove('lit'));
}
function renderMetro() {
  $('#m-bpm').value = S.metro.bpm;
  $('#m-bpm-range').value = Math.round(S.metro.bpm);
  $('#m-meter').value = S.metro.meter;
  $('#m-sub').value = String(S.metro.sub);
  $('#m-accent').checked = !!S.metro.accent;
  $('#m-vol').value = S.clickVol;
  const songs = State.songs.filter((s) => +s.bpm).sort((a, b) => a.name.localeCompare(b.name));
  $('#m-song').innerHTML = '<option value="">Escolher uma música salva...</option>' +
    songs.map((s) => `<option value="${s.id}">${esc(s.name)} · ${s.bpm} BPM${s.beats && +s.beats !== 4 ? ' · ' + meterTxt(+s.beats) : ''}</option>`).join('');
  renderMetroDots(); renderMetroState();
}

$('#m-start').addEventListener('click', () => (Metro.on ? Metro.stop() : Metro.start()));
$('#m-tap').addEventListener('pointerdown', (e) => { e.preventDefault(); Metro.tap(); const t = $('#m-tap'); t.classList.add('hit'); setTimeout(() => t.classList.remove('hit'), 90); });
$('#m-bpm').addEventListener('change', (e) => setMetroBpm(e.target.value));
$('#m-bpm-range').addEventListener('input', (e) => setMetroBpm(e.target.value));
document.querySelectorAll('[data-mstep]').forEach((b) => b.addEventListener('click', () => setMetroBpm(S.metro.bpm + +b.dataset.mstep)));
$('#m-meter').addEventListener('change', (e) => { S.metro.meter = e.target.value; saveS(); renderMetroDots(); Metro.step = 0; });
$('#m-sub').addEventListener('change', (e) => { S.metro.sub = +e.target.value; saveS(); Metro.step = Math.ceil(Metro.step / 12) * 12; });
$('#m-accent').addEventListener('change', (e) => { S.metro.accent = e.target.checked; saveS(); renderMetroDots(); });
$('#m-vol').addEventListener('input', (e) => { S.clickVol = +e.target.value; saveS(); Metro.setVol(); applyGains(); });
$('#m-song').addEventListener('change', (e) => {
  const s = songById(e.target.value); if (!s) return;
  setMetroBpm(+s.bpm);
  const meter = +s.beats === 3 ? '3/4' : +s.beats === 2 ? '2/4' : '4/4';
  S.metro.meter = meter; saveS(); $('#m-meter').value = meter; renderMetroDots();
  toast(`${s.name}: ${s.bpm} BPM em ${meter}`);
});
