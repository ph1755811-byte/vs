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
    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  onMsg(m) {
    switch (m.type) {
      case 'load':
        this.playing = false;
        this.pos = 0;
        this.loop = null;
        this.tracks = m.tracks.map((t) => {
          const d = new Int16Array(t.buf);
          return { id: t.id, d, len: d.length, sr: t.sr, g: 0, target: 0, ch: [0], peak: 0 };
        });
        this.duration = m.duration;
        break;
      case 'gains':
        for (const t of this.tracks) if (m.g[t.id] !== undefined) t.target = m.g[t.id];
        if (m.click !== undefined) this.ck.gain = m.click;
        break;
      case 'route':
        for (const t of this.tracks) if (m.r[t.id]) t.ch = m.r[t.id];
        if (m.clickCh) this.ck.ch = m.clickCh;
        break;
      case 'click':
        Object.assign(this.ck, m.ck);
        break;
      case 'play':
        this.pos = m.pos;
        this.countEnd = m.countEnd ?? -1e9;
        this.playing = true;
        this.m = 0; this.mTarget = 1; this.mStep = 1 / (0.01 * sampleRate);
        this.after = null;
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
        break;
      case 'rate':
        this.rate = m.r;
        break;
      case 'loop':
        this.loop = m.loop;
        break;
    }
  }

  fadeTo(secs, after) {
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
            if (reason !== 'pause') { this.pos = 0; this.loop = null; }
            this.port.postMessage({ type: 'stopped', reason, pos: this.pos });
            break;
          }
        }

        const p = this.pos;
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
              const ch = t.ch;
              for (let c = 0; c < ch.length; c++) if (ch[c] < nch) out[ch[c]][i] += s;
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
            for (let c = 0; c < ck.ch.length; c++) if (ck.ch[c] < nch) out[ck.ch[c]][i] += s;
          }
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
        if (this.loop && this.pos >= this.loop.b) this.pos = this.loop.a;
        if (this.duration > 0 && this.pos >= this.duration) {
          this.playing = false;
          this.pos = 0;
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
        peaks, click: this.clickPeak, out: this.outPeak.slice(),
      });
      this.clickPeak = 0;
      this.outPeak.fill(0);
    }
    return true;
  }
}

registerProcessor('vs-processor', VSProcessor);
