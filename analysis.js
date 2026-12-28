'use strict';
// Meu VS — análise das pistas: BPM, onde cai cada tempo e partes da música.
// Tudo roda no próprio aparelho, sem internet.

const AN_HOP = 0.005; // resolução da análise: 5 ms
const CLICK_RE = /click|clique|metr[oô]/i;

function bpmFromName(s) {
  const m = String(s || '').match(/(\d{2,3}(?:[.,]\d+)?)\s*-?\s*bpm/i) || String(s || '').match(/bpm\s*-?\s*(\d{2,3}(?:[.,]\d+)?)/i);
  if (!m) return null;
  const v = parseFloat(m[1].replace(',', '.'));
  return v >= 40 && v <= 240 ? v : null;
}

// pico absoluto por janela
function envelope(pcm, sr, hop) {
  const step = Math.max(1, sr * hop); // exato: arredondar aqui atrasava o BPM em 44,1 kHz (116 virava 115,74)
  const n = Math.floor(pcm.length / step);
  const e = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    const o = Math.round(i * step), end = Math.min(pcm.length, Math.round((i + 1) * step));
    for (let j = o; j < end; j++) { const v = pcm[j]; const a = v < 0 ? -v : v; if (a > m) m = a; }
    e[i] = m / 32768;
  }
  return e;
}

// resumo da onda para desenhar (n colunas)
function wavePeaks(pcm, n) {
  const out = new Float32Array(n);
  const step = pcm.length / n;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * step), b = Math.min(pcm.length, Math.floor((i + 1) * step));
    let m = 0;
    for (let j = a; j < b; j += 4) { const v = pcm[j]; const x = v < 0 ? -v : v; if (x > m) m = x; }
    out[i] = m / 32768;
  }
  return out;
}

/* ---------- pista de click: mede as batidas (preciso) ---------- */
function clickOnsets(pcm, sr) {
  const hop = 0.002;
  const e = envelope(pcm, sr, hop);
  let mx = 0;
  for (let i = 0; i < e.length; i++) if (e[i] > mx) mx = e[i];
  if (mx < 0.01) return null;
  const thr = mx * 0.3;
  const on = [], amp = [];
  let last = -1e9;
  for (let i = 1; i < e.length; i++) {
    if (e[i] >= thr && e[i - 1] < thr && (i - last) * hop > 0.1) {
      let pk = 0;
      for (let j = i; j < Math.min(e.length, i + 15); j++) if (e[j] > pk) pk = e[j];
      on.push(i * hop); amp.push(pk); last = i;
    }
  }
  return on.length >= 8 ? { on, amp } : null;
}
// ajusta t0 para um período fixo; devolve o erro médio (s)
function fitPhase(on, beatLen, t0) {
  for (let it = 0; it < 3; it++) {
    const res = [];
    for (const o of on) {
      const k = Math.round((o - t0) / beatLen);
      const r = o - k * beatLen;
      if (Math.abs(r - t0) < beatLen * 0.15) res.push(r);
    }
    if (!res.length) break;
    res.sort((x, y) => x - y);
    t0 = res[res.length >> 1];
  }
  let err = 0, n = 0;
  for (const o of on) {
    const k = Math.round((o - t0) / beatLen);
    const r = Math.abs(o - t0 - k * beatLen);
    if (r < beatLen * 0.15) { err += r; n++; }
  }
  return { t0, err: n ? err / n : 1, n };
}
// média do volume de cada posição (resto da divisão por m)
function residueAmps(on, amp, t0, beatLen, m) {
  const s = new Array(m).fill(0), c = new Array(m).fill(0);
  for (let i = 0; i < on.length; i++) {
    const x = (on[i] - t0) / beatLen;
    const k = Math.round(x);
    if (Math.abs(x - k) > 0.15) continue; // ignora colcheias (batidas entre os tempos)
    const r = ((k % m) + m) % m;
    s[r] += amp[i]; c[r]++;
  }
  return s.map((x, i) => (c[i] ? x / c[i] : 0));
}
function contrastOf(arr) {
  const mx = Math.max(...arr);
  const rest = (arr.reduce((a, b) => a + b, 0) - mx) / Math.max(1, arr.length - 1);
  return rest > 0 ? mx / rest : 1;
}
const meterTxt = (b) => (b === 6 || b === 9 || b === 12 ? b + '/8' : b + '/4');
// force = { bpm, beats } digitados pelo usuário (opcional)
function clickTempo(pcm, sr, force = {}) {
  const o = clickOnsets(pcm, sr);
  if (!o) return null;
  const { on, amp } = o;
  const iv = [];
  for (let i = 1; i < on.length; i++) { const d = on[i] - on[i - 1]; if (d > 0.15 && d < 2) iv.push(d); }
  if (iv.length < 6) return null;
  const med = [...iv].sort((a, b) => a - b)[iv.length >> 1];
  // período exato por regressão
  let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
  for (let i = 0; i < on.length; i++) {
    const k = Math.round((on[i] - on[0]) / med);
    if (Math.abs(on[i] - on[0] - k * med) > med * 0.15) continue;
    sx += k; sy += on[i]; sxx += k * k; sxy += k * on[i]; n++;
  }
  if (n < 6) return null;
  let beatLen = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  let t0 = (sy - beatLen * sx) / n;
  // click com colcheias? (as batidas do meio mais fracas, ou rápido demais)
  const r4 = residueAmps(on, amp, t0, beatLen, 4);
  const top = r4.indexOf(Math.max(...r4));
  const rot = (i) => r4[(top + i) % 4];
  // 6/8: uma batida forte a cada 6, e a 4ª batida não é mais fraca que as outras (senão é 3/4 com colcheias)
  const r6 = residueAmps(on, amp, t0, beatLen, 6), p6 = r6.indexOf(Math.max(...r6)), q6 = (i) => r6[(p6 + i) % 6];
  const six = q6(0) > 1.08 * Math.max(q6(1), q6(2), q6(3), q6(4), q6(5)) && q6(3) >= 0.97 * Math.max(q6(1), q6(2), q6(4), q6(5));
  const sub = !six && rot(2) > 1.12 * Math.max(rot(1), rot(3)) || !six && 60 / beatLen > 165;
  if (sub) {
    const r2 = residueAmps(on, amp, t0, beatLen, 2);
    if (r2[1] > r2[0]) t0 += beatLen;
    beatLen *= 2;
  }
  if (force.bpm) beatLen = 60 / force.bpm;
  // BPM inteiro (ou ,5) se encaixar tão bem quanto
  let bpm = 60 / beatLen;
  let fit = fitPhase(on, beatLen, t0);
  for (const cand of [Math.round(bpm), Math.round(bpm * 2) / 2]) {
    if (Math.abs(cand - bpm) > 0.6) continue;
    const f2 = fitPhase(on, 60 / cand, fit.t0);
    if (f2.err <= Math.max(fit.err * 1.5, 0.006) && f2.n >= fit.n * 0.9) { bpm = cand; beatLen = 60 / cand; fit = f2; break; }
  }
  t0 = fit.t0;
  // compasso: 3 ou 4 pelo acento
  const c3 = contrastOf(residueAmps(on, amp, t0, beatLen, 3));
  const c4 = contrastOf(residueAmps(on, amp, t0, beatLen, 4));
  const beats = force.beats || (six && !force.bpm ? 6 : c3 > c4 * 1.06 && c3 > 1.08 ? 3 : 4);
  const rb = residueAmps(on, amp, t0, beatLen, beats);
  const bestR = contrastOf(rb) > 1.08 ? rb.indexOf(Math.max(...rb)) : 0;
  const barLen = beatLen * beats;
  const down = t0 + bestR * beatLen;
  return { bpm, beats, offset: ((down % barLen) + barLen) % barLen, first: on[0], src: 'click' };
}

/* ---------- tom da música ---------- */
const KS_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const KEY_MAJ = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const KEY_MIN = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];
const NO_KEY_RE = /drum|bateria|batera|perc|kick|bumbo|snare|caixa|hat|prato|cymbal|loop|click|clique|metr|guia|guide|cue|count/i;
const FFT_N = 4096;
let _fft = null;
function fftSetup() {
  if (_fft) return _fft;
  const N = FFT_N, win = new Float32Array(N), cos = new Float32Array(N / 2), sin = new Float32Array(N / 2), rev = new Uint32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N); }
  const bits = Math.log2(N);
  for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  _fft = { win, cos, sin, rev, re: new Float32Array(N), im: new Float32Array(N) };
  return _fft;
}
function fftInPlace(re, im, F) {
  const N = re.length;
  for (let i = 0; i < N; i++) { const j = F.rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let i = 0; i < N; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half;
        const tr = re[b] * F.cos[k] - im[b] * F.sin[k];
        const ti = re[b] * F.sin[k] + im[b] * F.cos[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}
// soma o "cromagrama" (quanto de cada nota) da pista em acc[12]
function addChroma(pcm, sr, acc) {
  const F = fftSetup(), N = FFT_N, hopS = Math.round(sr * 0.5);
  const kMin = Math.ceil(60 * N / sr), kMax = Math.min(N / 2 - 1, Math.floor(2000 * N / sr));
  const pc = new Int8Array(N / 2);
  for (let k = kMin; k <= kMax; k++) pc[k] = ((Math.round(12 * Math.log2(k * sr / N / 440) + 69) % 12) + 12) % 12;
  const fr = new Float32Array(12);
  for (let o = 0; o + N < pcm.length; o += hopS) {
    let energy = 0;
    for (let i = 0; i < N; i++) { const v = pcm[o + i] / 32768; F.re[i] = v * F.win[i]; F.im[i] = 0; energy += v * v; }
    if (energy / N < 1e-6) continue; // silêncio
    fftInPlace(F.re, F.im, F);
    fr.fill(0);
    let sum = 0;
    for (let k = kMin; k <= kMax; k++) { const m = Math.sqrt(F.re[k] * F.re[k] + F.im[k] * F.im[k]); fr[pc[k]] += m; sum += m; }
    if (sum > 0) for (let i = 0; i < 12; i++) acc[i] += fr[i] / sum;
  }
}
function keyFromChroma(c) {
  const corr = (x, y) => {
    const mx = x.reduce((a, b) => a + b, 0) / 12, my = y.reduce((a, b) => a + b, 0) / 12;
    let n = 0, dx = 0, dy = 0;
    for (let i = 0; i < 12; i++) { n += (x[i] - mx) * (y[i] - my); dx += (x[i] - mx) ** 2; dy += (y[i] - my) ** 2; }
    return dx && dy ? n / Math.sqrt(dx * dy) : 0;
  };
  if (c.every((v) => v === 0)) return null;
  let best = { score: -2 };
  for (let r = 0; r < 12; r++) {
    const rot = Array.from({ length: 12 }, (_, i) => c[(i + r) % 12]);
    const ma = corr(rot, KS_MAJ), mi = corr(rot, KS_MIN);
    if (ma > best.score) best = { score: ma, root: r, minor: false };
    if (mi > best.score) best = { score: mi, root: r, minor: true };
  }
  return { name: best.minor ? KEY_MIN[best.root] : KEY_MAJ[best.root], score: best.score };
}

/* ---------- tom pela sequência de acordes ---------- */
// Cada meio segundo vira um acorde (somando as pistas). O tom é aquele em que os acordes fazem mais sentido.
// Assim a quinta (o Lá que soa junto de todo Ré) não é confundida com o tom, e Dm com Lá maior continua Dm.
function addChordFrames(pcm, sr, T) {
  const st = sr > 32000 ? 2 : 1; // metade da taxa: dobra a precisão nas notas graves
  sr /= st;
  const F = fftSetup(), N = FFT_N, hz = sr / N, total = Math.floor(pcm.length / st);
  const kMin = Math.max(2, Math.ceil(50 / hz)), kMax = Math.min(N / 2 - 2, Math.floor(1600 / hz));
  const mag = new Float32Array(N / 2);
  for (let j = 0, o = 0; o + N < total; j++, o = Math.round(j * 0.5 * sr)) {
    let energy = 0;
    for (let i = 0; i < N; i++) { const q = (o + i) * st, v = (st === 2 ? (pcm[q] + pcm[q + 1]) / 2 : pcm[q]) / 32768; F.re[i] = v * F.win[i]; F.im[i] = 0; energy += v * v; }
    if (energy / N < 1e-6) continue;
    fftInPlace(F.re, F.im, F);
    let top = 0;
    for (let k = kMin - 1; k <= kMax + 1; k++) { mag[k] = Math.hypot(F.re[k], F.im[k]); if (mag[k] > top) top = mag[k]; }
    const fr = T[j] || (T[j] = { c: new Float32Array(12), b: new Float32Array(12) });
    const pk = [];
    for (let k = kMin; k <= kMax; k++) {
      const a = mag[k - 1], b = mag[k], c = mag[k + 1];
      if (b < top * 0.03 || b < a || b <= c) continue;
      const d = a - 2 * b + c;
      pk.push({ f: (k + (d ? 0.5 * (a - c) / d : 0)) * hz, m: b });
    }
    for (const p of pk) {
      let w = p.m;
      // 3º, 5º e 6º harmônicos de uma nota mais grave: quase não contam
      for (const h of [3, 5, 6]) if (pk.some((q) => Math.abs(q.f * h / p.f - 1) < 0.02 && q.m > p.m * 0.6)) { w *= 0.15; break; }
      // baixo grave e guitarra com drive: a nota de base some, mas o 5º harmônico dela soa como uma terça MAIOR
      // (o Fá# dentro de um Ré). Ele sai 14 centésimos mais grave que a terça tocada: é assim que se separa um do outro.
      for (const h of [5, 10]) {
        const f0 = p.f / h; if (f0 < 28 || f0 > 420) continue;
        const has = (k, tol) => pk.some((q) => q.m > p.m * 0.3 && Math.abs(q.f / k / f0 - 1) < tol);
        if ((has(4, 0.0045) || has(2, 0.0045) || has(8, 0.0045)) && (has(3, 0.012) || has(6, 0.012)) && (has(1, 0.03) || has(2, 0.012))) { w *= 0.05; break; }
      }
      // guitarra com muito drive: o 19º harmônico soa como uma terça MENOR, bem mais fraca que as notas de base
      if (p.f > 530) {
        const f0 = p.f / 19;
        if ([2, 3, 4, 6, 8].filter((k) => pk.some((q) => q.m > p.m * 2 && Math.abs(q.f / k / f0 - 1) < 0.012)).length >= 3) w *= 0.05;
      }
      const n = ((Math.round(12 * Math.log2(p.f / 440) + 69) % 12) + 12) % 12;
      fr.c[n] += w;
      if (p.f < 180) fr.b[n] += w;
    }
  }
}
// peso de cada acorde dentro do tom: [semitons acima da tônica, é menor?, peso]
const FN_MAJ = [[0, 0, 1], [5, 0, 0.7], [7, 0, 0.7], [9, 1, 0.6], [2, 1, 0.45], [4, 1, 0.35], [10, 0, 0]];
const FN_MIN = [[0, 1, 1], [5, 1, 0.65], [7, 0, 0.65], [7, 1, 0.45], [8, 0, 0.6], [10, 0, 0.6], [3, 0, 0.6]];
function keyFromFrames(T) {
  const H = new Float32Array(24), G = new Float32Array(12), P = new Float32Array(24), L = [];
  let tot = 0, first = -1, last = -1;
  for (const fr of T) {
    if (!fr) continue;
    let sum = 0, bs = 0;
    for (let i = 0; i < 12; i++) { sum += fr.c[i]; bs += fr.b[i]; }
    if (!sum) continue;
    let best = -9, ch = 0;
    for (let r = 0; r < 12; r++) for (let mi = 0; mi < 2; mi++) {
      const s = (fr.c[r] + fr.c[(r + (mi ? 3 : 4)) % 12] * 1.2 + fr.c[(r + 7) % 12] * 0.8 - fr.c[(r + (mi ? 4 : 3)) % 12] * 0.6) / sum + (bs ? 0.35 * fr.b[r] / bs : 0);
      if (s > best) { best = s; ch = r * 2 + mi; }
    }
    const w = Math.sqrt(sum); // trecho forte pesa mais, mas sem dominar
    // terça fraca (só tônica e quinta soando): quem decide se é maior ou menor é a soma dos trechos com a mesma tônica
    const rt = ch >> 1, M = fr.c[(rt + 4) % 12] / sum, m = fr.c[(rt + 3) % 12] / sum;
    P[rt * 2] += M * w; P[rt * 2 + 1] += m * w;
    L.push({ ch, w, weak: Math.max(M, m) < 0.07 || Math.min(M, m) > Math.max(M, m) * 0.6 });
    tot += w;
    for (let i = 0; i < 12; i++) G[i] += fr.c[i] / sum * w;
  }
  if (!tot) return null;
  for (const l of L) {
    if (l.weak) { const rt = l.ch >> 1; l.ch = rt * 2 + (P[rt * 2 + 1] > P[rt * 2] ? 1 : 0); }
    H[l.ch] += l.w; last = l.ch; if (first < 0) first = l.ch;
  }
  const mean = G.reduce((a, b) => a + b, 0) / 12;
  const corr = (r, P) => {
    const mp = P.reduce((a, b) => a + b, 0) / 12;
    let n = 0, dx = 0, dy = 0;
    for (let i = 0; i < 12; i++) { const x = G[(i + r) % 12] - mean, y = P[i] - mp; n += x * y; dx += x * x; dy += y * y; }
    return dx && dy ? n / Math.sqrt(dx * dy) : 0;
  };
  let out = { score: -9 };
  for (let r = 0; r < 12; r++) for (let mi = 0; mi < 2; mi++) {
    let s = 0;
    for (let ch = 0; ch < 24; ch++) {
      if (!H[ch]) continue;
      const f = (mi ? FN_MIN : FN_MAJ).find((x) => (r + x[0]) % 12 === ch >> 1 && x[1] === (ch & 1));
      s += H[ch] / tot * (f ? f[2] : -0.5);
    }
    const tonic = r * 2 + mi;
    s += 0.4 * corr(r, mi ? KS_MIN : KS_MAJ) + (first === tonic ? 0.06 : 0) + (last === tonic ? 0.1 : 0);
    if (s > out.score) out = { score: s, root: r, minor: !!mi };
  }
  return { name: out.minor ? KEY_MIN[out.root] : KEY_MAJ[out.root], score: out.score };
}

/* ---------- música sem click ---------- */
function tempoFromOnset(f) {
  const hop = AN_HOP;
  let s = 0;
  while (s < f.length && f[s] < 1e-4) s++;
  const n = Math.min(f.length - s, Math.round(120 / hop));
  if (n < Math.round(8 / hop)) return null;
  const g = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) { g[i] = f[s + i]; mean += g[i]; }
  mean /= n;
  for (let i = 0; i < n; i++) g[i] -= mean;
  const minLag = Math.round(60 / 190 / hop), maxLag = Math.round(60 / 55 / hop);
  const ac = new Float32Array(maxLag + 2);
  let best = -Infinity, bestLag = 0;
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let a = 0;
    for (let i = 0; i + lag < n; i++) a += g[i] * g[i + lag];
    ac[lag] = a;
    if (lag < minLag || lag > maxLag) continue;
    const bpm = 60 / (lag * hop);
    const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.8, 2));
    if (a * w > best) { best = a * w; bestLag = lag; }
  }
  if (!bestLag || ac[bestLag] <= 0) return null;
  const y0 = ac[bestLag - 1], y1 = ac[bestLag], y2 = ac[bestLag + 1];
  const den = y0 - 2 * y1 + y2;
  const lag = bestLag + (den ? 0.5 * (y0 - y2) / den : 0);
  return 60 / (lag * hop);
}

function smooth3(f) {
  const g = new Float32Array(f.length);
  for (let i = 0; i < f.length; i++) g[i] = 0.5 * (f[i - 1] || 0) + f[i] + 0.5 * (f[i + 1] || 0);
  return g;
}
function combScore(g, P, phi) {
  let s = 0, c = 0;
  for (let x = phi; x < g.length - 1; x += P) { s += g[Math.round(x)]; c++; }
  return c ? s / c : 0;
}
function bestPhase(g, P) {
  let best = -1, bp = 0;
  for (let phi = 0; phi < P; phi += 1) {
    const s = combScore(g, P, phi);
    if (s > best) { best = s; bp = phi; }
  }
  return { phi: bp, score: best };
}
// acha o BPM exato, a fase, o compasso (3 ou 4) e onde cai o tempo 1
function fitGrid(f, est, fixed, meter) {
  const g = smooth3(f);
  const hop = AN_HOP;
  const evalBpm = (bpm) => { const P = 60 / bpm / hop; const r = bestPhase(g, P); return { bpm, P, ...r }; };
  let best = evalBpm(est);
  if (!fixed) {
    for (let b = est * 0.985; b <= est * 1.015; b += 0.02) {
      const r = evalBpm(b);
      if (r.score > best.score) best = r;
    }
    for (const cand of [Math.round(best.bpm), Math.round(best.bpm * 2) / 2]) {
      if (Math.abs(cand - best.bpm) < 0.12) {
        const r = evalBpm(cand);
        if (r.score >= best.score * 0.97) { best = r; break; }
      }
    }
  }
  const barScores = (m) => Array.from({ length: m }, (_, j) => combScore(g, best.P * m, best.phi + j * best.P));
  const s3 = barScores(3), s4 = barScores(4);
  const beats = meter || (contrastOf(s3) > contrastOf(s4) * 1.06 ? 3 : 4);
  const sb = beats === 3 ? s3 : beats === 4 ? s4 : barScores(beats);
  const bestJ = sb.indexOf(Math.max(...sb));
  const barLen = (60 / best.bpm) * beats;
  const down = (best.phi + bestJ * best.P) * hop;
  return { bpm: best.bpm, beats, offset: ((down % barLen) + barLen) % barLen };
}

/* ---------- partes da música ---------- */
// envs: [{name, e:Float32Array}] (envelopes a cada AN_HOP), sem a pista de click
function detectSections(envs, bpm, offset, beats, dur, forcedCuts) {
  const barLen = (60 / bpm) * beats;
  const nb = Math.floor((dur - offset) / barLen);
  if (nb < 8 || !envs.length) return [];
  const T = envs.length;
  const V = [];
  for (let b = 0; b < nb; b++) {
    const a = Math.floor((offset + b * barLen) / AN_HOP), z = Math.floor((offset + (b + 1) * barLen) / AN_HOP);
    const v = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      const e = envs[t].e;
      let s = 0, c = 0;
      for (let i = a; i < z && i < e.length; i++) { s += e[i]; c++; }
      const m = c ? s / c : 0;
      const db = 20 * Math.log10(m + 1e-5);
      v[t] = Math.max(0, Math.min(1, (db + 50) / 50));
    }
    V.push(v);
  }
  const meanVec = (a, b) => {
    const v = new Float32Array(T);
    for (let i = a; i < b; i++) for (let t = 0; t < T; t++) v[t] += V[i][t];
    for (let t = 0; t < T; t++) v[t] /= Math.max(1, b - a);
    return v;
  };
  const dist = (x, y) => { let s = 0; for (let t = 0; t < T; t++) s += Math.abs(x[t] - y[t]); return s / T; };
  const energy = (v) => { let s = 0; for (let t = 0; t < T; t++) s += v[t]; return s / T; };

  // novidade: compara os 4 compassos antes e depois de cada ponto
  // (janelas de 4 e de 2 compassos, para pegar também partes curtas como o pré-refrão)
  const nov = new Float32Array(nb);
  for (let b = 2; b <= nb - 2; b++) {
    const n2 = dist(meanVec(b - 2, b), meanVec(b, b + 2));
    const n4 = b >= 4 && b <= nb - 4 ? dist(meanVec(b - 4, b), meanVec(b, b + 4)) : n2;
    nov[b] = (n2 + n4) / 2;
  }
  const cands = [];
  // só corta em mudanças claras, de preferência a cada 4 compassos
  for (let b = 2; b < nb - 1; b++) {
    if (nov[b] < nov[b - 1] || nov[b] < nov[b + 1]) continue;
    const s = nov[b] * (b % 4 === 0 ? 1 : b % 2 === 0 ? 0.7 : 0.45);
    if (s < 0.06) continue;
    cands.push({ b, s });
  }
  cands.sort((x, y) => y.s - x.s);
  const cuts = [];
  const maxCuts = Math.max(3, Math.min(12, Math.round(nb / 6)));
  for (const c of cands) {
    if (cuts.length >= maxCuts) break;
    if (cuts.every((x) => Math.abs(x - c.b) >= 4) && c.b >= 2 && nb - c.b >= 2) cuts.push(c.b);
  }
  cuts.sort((a, b) => a - b);
  // viradas vindas da guia: valem exatamente como a guia avisou
  if (forcedCuts && forcedCuts.length) {
    cuts.length = 0;
    for (const b of [...new Set(forcedCuts)].sort((x, y) => x - y)) if (b > 0 && b < nb) cuts.push(b);
  }
  const bounds = [0, ...cuts, nb];
  const segs = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const v = meanVec(bounds[i], bounds[i + 1]);
    segs.push({ a: bounds[i], b: bounds[i + 1], v, en: energy(v), cl: -1 });
  }
  // agrupa partes parecidas (mesma letra)
  const clusters = [];
  for (const s of segs) {
    let bestC = -1, bestD = 0.08;
    clusters.forEach((c, i) => { const d = dist(s.v, c.v); if (d < bestD) { bestD = d; bestC = i; } });
    if (bestC < 0) { clusters.push({ v: s.v, n: 1, en: s.en, first: segs.indexOf(s) }); s.cl = clusters.length - 1; }
    else { const c = clusters[bestC]; c.n++; c.en = Math.max(c.en, s.en); s.cl = bestC; }
  }
  const ens = segs.map((s) => s.en).sort((a, b) => a - b);
  const medEn = ens[ens.length >> 1];
  const L = segs.length;
  const label = new Array(L).fill(null);
  // INTRO e FINAL: começo e fim mais vazios que o resto
  if (L > 2 && segs[0].en < medEn * 0.85) label[0] = 'INTRO';
  if (L > 2 && segs[L - 1].en < medEn * 0.85) label[L - 1] = 'FINAL';
  const body = segs.map((s, i) => i).filter((i) => !label[i]);
  // REFRÃO: o grupo que se repete com mais energia (se nada repete, a parte mais forte)
  let chorus = -1, chorusEn = -1;
  clusters.forEach((c, i) => {
    const n = body.filter((j) => segs[j].cl === i).length;
    if (n >= 2 && c.en > chorusEn) { chorusEn = c.en; chorus = i; }
  });
  if (chorus < 0 && body.length) chorus = segs[body.reduce((m, j) => (segs[j].en > segs[m].en ? j : m), body[0])].cl;
  for (const j of body) if (segs[j].cl === chorus) label[j] = 'REFRÃO';
  const chorusIdx = body.filter((j) => label[j] === 'REFRÃO');
  const firstChorus = chorusIdx.length ? chorusIdx[0] : L;
  // PRÉ-REFRÃO: grupo curto que aparece logo antes do refrão (2+ vezes, ou 1 vez com até 4 compassos)
  const before = {};
  for (const j of chorusIdx) {
    const k = j - 1;
    if (k >= 0 && !label[k] && segs[k].cl !== chorus) (before[segs[k].cl] = before[segs[k].cl] || []).push(k);
  }
  const firstVerseCl = (() => { const j = body.find((x) => !label[x]); return j === undefined ? -1 : segs[j].cl; })();
  let pre = -1;
  for (const [cl, idx] of Object.entries(before)) {
    const len = idx.reduce((a, k) => a + (segs[k].b - segs[k].a), 0) / idx.length;
    const ok = (idx.length >= 2 || len <= 4) && len <= 8 && (+cl !== firstVerseCl || idx.length >= 2 && clusters[cl].n === idx.length);
    if (ok && (pre < 0 || idx.length > before[pre].length)) pre = +cl;
  }
  if (pre >= 0) for (const j of body) if (!label[j] && segs[j].cl === pre) label[j] = 'PRÉ-REFRÃO';
  // refrão com algum instrumento a mais (ou a menos) continua sendo refrão
  if (chorus >= 0) {
    const cv = clusters[chorus].v, cen = clusters[chorus].en;
    for (const j of body) if (!label[j] && dist(segs[j].v, cv) < 0.16 && segs[j].en >= cen * 0.93) label[j] = 'REFRÃO';
  }
  // VERSO A: o primeiro grupo depois da intro; VERSO B: outro grupo que aparece antes do refrão
  let verseA = -1, verseB = -1;
  for (const j of body) {
    if (label[j]) continue;
    const cl = segs[j].cl;
    if (verseA < 0) verseA = cl;
    if (cl === verseA) { label[j] = 'VERSO A'; continue; }
    if (j < firstChorus || (verseB >= 0 && cl === verseB) || clusters[cl].n >= 2) {
      if (verseB < 0) verseB = cl;
      if (cl === verseB) { label[j] = 'VERSO B'; continue; }
    }
    // PONTE: parte nova que aparece depois do refrão
    label[j] = j > firstChorus ? 'PONTE' : 'VERSO B';
  }
  // junta partes vizinhas com o mesmo nome (menos quando a guia separou)
  const out = [];
  segs.forEach((s, i) => {
    const prev = out[out.length - 1];
    if (prev && prev.name === label[i] && !(forcedCuts && forcedCuts.length)) return;
    out.push({ name: label[i], t: Math.round((s.a === 0 ? 0 : offset + s.a * barLen) * 100) / 100, auto: true });
  });
  return out;
}

/* ---------- avisos de voz na pista de guia ---------- */
// Acha cada aviso falado ("Verse", "Chorus", "Refrão"... + contagem) e devolve o compasso
// em que a parte começa: o compasso seguinte ao aviso, como as guias funcionam.
function guideCueBars(e, bpm, offset, beats, dur) {
  const hop = AN_HOP, barLen = (60 / bpm) * beats;
  const k = 8, sm = new Float32Array(e.length);
  let acc = 0, mx = 0;
  for (let i = 0; i < e.length; i++) { acc += e[i]; if (i >= k) acc -= e[i - k]; sm[i] = acc / Math.min(i + 1, k); if (sm[i] > mx) mx = sm[i]; }
  if (mx < 0.01) return null;
  const thr = mx * 0.12;
  const segs = [];
  let on = -1, last = -1, voiced = 0;
  for (let i = 0; i < sm.length; i++) {
    if (sm[i] > thr) { if (on < 0) on = i; last = i; voiced++; }
    else if (on >= 0 && (i - last) * hop > 0.25) { segs.push([on * hop, last * hop]); on = -1; }
  }
  if (on >= 0) segs.push([on * hop, last * hop]);
  // guia cantada (voz o tempo todo) não serve para isso
  if (voiced * hop > dur * 0.35) return null;
  // aviso + contagem bem juntos = um aviso só
  const groups = [];
  for (const sg of segs) {
    const g = groups[groups.length - 1];
    if (g && sg[0] - g.end < barLen * 0.9) g.end = sg[1];
    else groups.push({ start: sg[0], end: sg[1], firstEnd: sg[1] }); // firstEnd: fim da palavra do aviso
  }
  if (groups.length < 3) return null;
  for (const g of groups) {
    g.bar = g.start < offset + barLen * 0.5 ? 0 // aviso da introdução
      : Math.floor((g.start + 0.3 * barLen - offset) / barLen) + 1;
  }
  const bars = [...new Set(groups.map((g) => g.bar))].filter((b) => b >= 0).sort((a, b) => a - b);
  return { bars, groups };
}
