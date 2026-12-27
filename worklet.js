// Meu VS — motor de áudio (roda na thread de áudio)
// Toca todas as pistas em sincronia, gera click/contagem, aplica volumes,
// roteia cada pista para as saídas da interface e limita o volume final.

class VSProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.tracks = [];          // {id, d:Int16Array, len, sr, g, target, ch:[], peak}
    this.pos = 0;              // posição na música em segundos (negativa = contagem)
    this.playing = false;
    this.rate = 1;
    this.duration = 0;
    this.m = 0;                // ganho master atual (para fades)
    this.mTarget = 1;
    this.mStep = 0;
    this.after = null;         // 'pause' | 'stop' | 'fade' quando o fade termina
    this.ck = { on: false, bpm: 0, beats: 4, offset: 0, gain: 0.5, ch: [1], sound: 'seco' };
    this.countEnd = -1e9;
    this.loop = null;          // {a, b}
    this.blocks = 0;
    this.clickPeak = 0;
    this.outPeak = [];
    this.cueBufs = {};         // id -> Float32Array (voz da guia)
    this.cueQ = [];            // [{at, id}] avisos agendados (tempo da música)
    this.voices = [];          // avisos tocando agora [{b, i}]
    this.cueGain = 0.8;
    this.cuePeak = 0;
    this.jump = null;          // {at, to} pulo agendado
    this.halt = null;          // {at, to, idx} parar no fim da parte
    this.haltTo = null;        // parada em andamento: onde a música fica
    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  onMsg(m) {
    switch (m.type) {
      case 'load':
        this.playing = false;
        this.pos = 0;
        this.loop = null;
        this.jump = null; this.cueQ = []; this.voices = []; this.after = null; this.m = 0;
        this.halt = null; this.haltTo = null;
        this.tracks = m.tracks.map((t) => {
          const d = new Int16Array(t.buf);
          return { id: t.id, d, len: d.length, sr: t.sr, g: 0, target: 0, ch: [0], cg: [1], cgc: [1], peak: 0 };
        });
        this.duration = m.duration;
        break;
      case 'gains':
        for (const t of this.tracks) if (m.g[t.id] !== undefined) t.target = m.g[t.id];
        if (m.click !== undefined) this.ck.gain = m.click;
        break;
      case 'route':
        // cada destino: [canal, ganho do master daquele lado]
        for (const t of this.tracks) {
          const r = m.r[t.id]; if (!r) continue;
          const old = {}; t.ch.forEach((c, k) => { old[c] = t.cgc[k]; });
          t.ch = r.map((x) => x[0]); t.cg = r.map((x) => x[1]);
          t.cgc = r.map((x) => (old[x[0]] !== undefined ? old[x[0]] : x[1]));
        }
        if (m.click) {
          const old = {}; (this.ck.ch || []).forEach((c, k) => { old[c] = (this.ck.cgc || [])[k]; });
          this.ck.ch = m.click.map((x) => x[0]); this.ck.cg = m.click.map((x) => x[1]);
          this.ck.cgc = m.click.map((x) => (old[x[0]] !== undefined ? old[x[0]] : x[1]));
        }
        break;
      case 'click':
        Object.assign(this.ck, m.ck);
        break;
      case 'play':
        this.pos = m.pos;
        this.countEnd = m.countEnd ?? -1e9;
        this.playing = true;
        this.m = 0; this.mTarget = 1; this.mStep = 1 / (0.01 * sampleRate);
        this.after = null; this.voices = []; this.haltTo = null;
        // começa as pistas já no volume certo
        for (const t of this.tracks) t.g = t.target;
        break;
      case 'pause':
        if (this.playing) this.fadeTo(0.02, 'pause');
        break;
      case 'stop':
        if (this.playing) this.fadeTo(0.02, 'stop');
        else { this.pos = 0; this.loop = null; }
        break;
      case 'fade':
        if (this.playing) this.fadeTo(m.secs, 'fade');
        break;
      case 'panic':
        if (this.playing) this.fadeTo(0.03, 'stop');
        break;
      case 'seek':
        this.pos = m.pos;
        this.halt = null; this.haltTo = null;
        this.jump = null; this.cueQ = []; this.voices = [];
        break;
      case 'rate':
        this.rate = m.r;
        break;
      case 'loop':
        this.loop = m.loop;
        break;
      case 'cueBufs':
        this.cueBufs = m.bufs;
        break;
      case 'cue':
        this.cueQ.push({ at: m.at, id: m.id });
        break;
      case 'cueClear':
        this.cueQ = [];
        if (m.voices) this.voices = [];
        break;
      case 'cueGain':
        this.cueGain = m.g;
        break;
      case 'jump':
        this.jump = m.jump; // null cancela
        break;
      case 'halt':
        this.halt = m.halt; // null cancela
        break;
    }
  }

  fadeTo(secs, after) {
    if (this.m === 0) { // já está em silêncio (ex.: play e stop no mesmo instante): para na hora
      this.playing = false; this.after = null; this.mTarget = 0;
      if (after !== 'pause') { this.pos = 0; this.loop = null; }
      this.jump = null; this.cueQ = []; this.voices = [];
      this.port.postMessage({ type: 'stopped', reason: after, pos: this.pos });
      return;
    }
    this.mTarget = 0;
    this.mStep = 1 / (Math.max(secs, 0.005) * sampleRate);
    this.after = after;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const nch = out.length;
    if (this.outPeak.length !== nch) this.outPeak = new Array(nch).fill(0);

    if (this.playing) {
      const n = out[0].length;
      const dt = this.rate / sampleRate;
      const tracks = this.tracks;
      const ck = this.ck;
      const beatLen = ck.bpm > 0 ? 60 / ck.bpm : 0;

      for (let i = 0; i < n; i++) {
        // master / fades
        if (this.m !== this.mTarget) {
          if (this.m < this.mTarget) this.m = Math.min(this.mTarget, this.m + this.mStep);
          else this.m = Math.max(this.mTarget, this.m - this.mStep);
          if (this.m === 0 && this.after) {
            const reason = this.after;
            this.after = null;
            this.playing = false;
            const h = reason === 'section' ? this.haltTo : null;
            this.halt = null; this.haltTo = null;
            if (h) { this.pos = h.to; this.loop = null; }
            else if (reason !== 'pause') { this.pos = 0; this.loop = null; }
            this.jump = null; this.cueQ = []; this.voices = [];
            this.port.postMessage({ type: 'stopped', reason, pos: this.pos, idx: h ? h.idx : undefined });
            break;
          }
        }

        const p = this.pos;
        // parar no fim da parte: some em 40 ms e termina junto com a parte
        if (this.halt && !this.after && p >= this.halt.at - 0.045 * this.rate && p < this.halt.at + 0.1) {
          this.haltTo = this.halt; this.halt = null;
          this.mTarget = 0; this.mStep = 1 / (0.04 * sampleRate); this.after = 'section';
        }
        if (p >= 0) {
          for (let k = 0; k < tracks.length; k++) {
            const t = tracks[k];
            t.g += (t.target - t.g) * 0.003;
            const x = p * t.sr;
            const i0 = x | 0;
            if (i0 < t.len - 1) {
              const a = t.d[i0];
              const s = (a + (t.d[i0 + 1] - a) * (x - i0)) * (t.g / 32768);
              const as = s < 0 ? -s : s;
              if (as > t.peak) t.peak = as;
              const ch = t.ch, cg = t.cg, cgc = t.cgc;
              for (let c = 0; c < ch.length; c++) {
                cgc[c] += (cg[c] - cgc[c]) * 0.003;
                if (ch[c] < nch) out[ch[c]][i] += s * cgc[c];
              }
            }
          }
        }

        // click gerado e contagem
        if (beatLen > 0 && (ck.on || p < this.countEnd)) {
          const tt = p - ck.offset;
          const b = Math.floor(tt / beatLen);
          const ph = tt - b * beatLen;
          if (ph < 0.04) {
            const acc = ((b % ck.beats) + ck.beats) % ck.beats === 0;
            let s;
            if (ck.sound === 'madeira') {
              // bloco de madeira: dois parciais e decaimento rápido
              const f = acc ? 1250 : 950;
              s = (Math.sin(6.283185307 * f * ph) + 0.5 * Math.sin(6.283185307 * f * 2.7 * ph)) * Math.exp(-ph * 160) * 0.75;
            } else if (ck.sound === 'beep') {
              // bip eletrônico mais longo
              const f = acc ? 1600 : 1050;
              s = Math.sin(6.283185307 * f * ph) * Math.exp(-ph * 110);
            } else {
              // seco (padrão): "tick" curto e agudo, no estilo do metrônomo de DAW
              const f = acc ? 2100 : 1500;
              const env = Math.exp(-ph * 320);
              const tr = ph < 0.0015 ? (Math.random() * 2 - 1) * (1 - ph / 0.0015) * 0.6 : 0; // ataque
              s = (Math.sin(6.283185307 * f * ph) * env + tr) * 1.1;
            }
            s *= ck.gain * (acc ? 1 : 0.68);
            const as = s < 0 ? -s : s;
            if (as > this.clickPeak) this.clickPeak = as;
            const cg = ck.cg || [], cgc = ck.cgc || [];
            for (let c = 0; c < ck.ch.length; c++) {
              if (cgc[c] === undefined) cgc[c] = cg[c] ?? 1;
              cgc[c] += ((cg[c] ?? 1) - cgc[c]) * 0.05;
              if (ck.ch[c] < nch) out[ck.ch[c]][i] += s * cgc[c];
            }
          }
        }

        // guia falada: dispara os avisos agendados e mistura as vozes nas saídas do click
        if (this.cueQ.length) {
          for (let q = this.cueQ.length - 1; q >= 0; q--) {
            const c = this.cueQ[q];
            if (p >= c.at) {
              if (p < c.at + 0.25 && this.cueBufs[c.id]) this.voices.push({ b: this.cueBufs[c.id], i: 0 });
              this.cueQ.splice(q, 1);
            }
          }
        }
        if (this.voices.length) {
          let s = 0;
          for (let v = this.voices.length - 1; v >= 0; v--) {
            const vo = this.voices[v];
            s += vo.b[vo.i++];
            if (vo.i >= vo.b.length) this.voices.splice(v, 1);
          }
          s *= this.cueGain;
          const as = s < 0 ? -s : s;
          if (as > this.cuePeak) this.cuePeak = as;
          const cgc = ck.cgc || [];
          for (let c = 0; c < ck.ch.length; c++) if (ck.ch[c] < nch) out[ck.ch[c]][i] += s * (cgc[c] ?? 1);
        }

        // master + limitador suave
        const m = this.m;
        for (let c = 0; c < nch; c++) {
          let v = out[c][i] * m;
          const av = v < 0 ? -v : v;
          if (av > 0.85) {
            const lim = 0.85 + 0.15 * Math.tanh((av - 0.85) / 0.15);
            v = v < 0 ? -lim : lim;
          }
          out[c][i] = v;
          const a2 = v < 0 ? -v : v;
          if (a2 > this.outPeak[c]) this.outPeak[c] = a2;
        }

        this.pos += dt;
        if (this.jump && this.pos >= this.jump.at) {
          const j = this.jump; this.jump = null;
          this.pos = j.to + (this.pos - j.at);
          this.port.postMessage({ type: 'jumped', to: j.to });
        } else if (this.loop && this.pos >= this.loop.b) this.pos = this.loop.a;
        if (this.duration > 0 && this.pos >= this.duration) {
          this.playing = false;
          this.pos = 0;
          this.jump = null; this.cueQ = []; this.voices = [];
          this.port.postMessage({ type: 'stopped', reason: 'ended', pos: 0 });
          break;
        }
      }
    }

    // envia posição e medidores ~ a cada 20 ms
    if (++this.blocks >= 8) {
      this.blocks = 0;
      const peaks = {};
      for (const t of this.tracks) { peaks[t.id] = t.peak; t.peak = 0; }
      this.port.postMessage({
        type: 'pos', pos: this.pos, playing: this.playing,
        peaks, click: this.clickPeak, cue: this.cuePeak, out: this.outPeak.slice(), jump: this.jump,
      });
      this.clickPeak = 0; this.cuePeak = 0;
      this.outPeak.fill(0);
    }
    return true;
  }
}

registerProcessor('vs-processor', VSProcessor);
