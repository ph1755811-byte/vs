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
  const h = Math.max(1, Math.round(sr * hop));
  const n = Math.floor(pcm.length / h);
  const e = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    const o = i * h;
    for (let j = 0; j < h; j++) { const v = pcm[o + j]; const a = v < 0 ? -v : v; if (a > m) m = a; }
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
function clickTempo(pcm, sr, beats) {
  const hop = 0.002;
  const e = envelope(pcm, sr, hop);
  let mx = 0;
  for (let i = 0; i < e.length; i++) if (e[i] > mx) mx = e[i];
  if (mx < 0.01) return null;
  const thr = mx * 0.3;
  const on = [], amp = [];
  let last = -1e9;
  for (let i = 1; i < e.length; i++) {
    if (e[i] >= thr && e[i - 1] < thr && (i - last) * hop > 0.12) {
      let pk = 0;
      for (let j = i; j < Math.min(e.length, i + 15); j++) if (e[j] > pk) pk = e[j];
      on.push(i * hop); amp.push(pk); last = i;
    }
  }
  if (on.length < 8) return null;
  const iv = [];
  for (let i = 1; i < on.length; i++) { const d = on[i] - on[i - 1]; if (d > 0.2 && d < 2) iv.push(d); }
  if (iv.length < 6) return null;
  const med = [...iv].sort((a, b) => a - b)[iv.length >> 1];
  // período exato: regressão das batidas sobre o número da batida
  let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
  for (let i = 0; i < on.length; i++) {
    const k = Math.round((on[i] - on[0]) / med);
    if (Math.abs(on[i] - on[0] - k * med) > med * 0.15) continue;
    sx += k; sy += on[i]; sxx += k * k; sxy += k * on[i]; n++;
  }
  if (n < 6) return null;
  const beatLen = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const t0 = (sy - beatLen * sx) / n;
  // tempo 1 do compasso: a batida mais forte (acento)
  const sums = new Array(beats).fill(0), cnt = new Array(beats).fill(0);
  for (let i = 0; i < on.length; i++) {
    const k = Math.round((on[i] - t0) / beatLen);
    const r = ((k % beats) + beats) % beats;
    sums[r] += amp[i]; cnt[r]++;
  }
  let bestR = 0, bestA = -1, other = 0;
  for (let r = 0; r < beats; r++) {
    const a = cnt[r] ? sums[r] / cnt[r] : 0;
    other += a;
    if (a > bestA) { bestA = a; bestR = r; }
  }
  const avgOther = (other - bestA) / Math.max(1, beats - 1);
  if (bestA < avgOther * 1.08) bestR = 0; // sem acento claro
  const barLen = beatLen * beats;
  const down = t0 + bestR * beatLen;
  return { bpm: 60 / beatLen, offset: ((down % barLen) + barLen) % barLen, src: 'click' };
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
// acha o BPM exato e a fase (onde cai o tempo 1) para a música inteira
function fitGrid(f, est, beats, fixed) {
  const g = smooth3(f);
  const hop = AN_HOP;
  const evalBpm = (bpm) => { const P = 60 / bpm / hop; const r = bestPhase(g, P); return { bpm, P, ...r }; };
  let best = evalBpm(est);
  if (!fixed) {
    for (let b = est * 0.985; b <= est * 1.015; b += 0.02) {
      const r = evalBpm(b);
      if (r.score > best.score) best = r;
    }
    // músicas de estúdio costumam ter BPM inteiro (ou ,5)
    for (const cand of [Math.round(best.bpm), Math.round(best.bpm * 2) / 2]) {
      if (Math.abs(cand - best.bpm) < 0.12) {
        const r = evalBpm(cand);
        if (r.score >= best.score * 0.97) { best = r; break; }
      }
    }
  }
  // tempo 1: a fase do compasso com mais ataques
  let bestJ = 0, bestS = -1;
  for (let j = 0; j < beats; j++) {
    const s = combScore(g, best.P * beats, best.phi + j * best.P);
    if (s > bestS) { bestS = s; bestJ = j; }
  }
  const barLen = (60 / best.bpm) * beats;
  const down = (best.phi + bestJ * best.P) * hop;
  return { bpm: best.bpm, offset: ((down % barLen) + barLen) % barLen };
}

/* ---------- partes da música ---------- */
// envs: [{name, e:Float32Array}] (envelopes a cada AN_HOP), sem a pista de click
function detectSections(envs, bpm, offset, beats, dur) {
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
  const W = 4;
  const nov = new Float32Array(nb);
  for (let b = W; b <= nb - W; b++) nov[b] = dist(meanVec(b - W, b), meanVec(b, b + W));
  const cands = [];
  for (let b = 2; b < nb - 1; b++) {
    if (nov[b] < 0.045) continue;
    if (nov[b] < nov[b - 1] || nov[b] < nov[b + 1]) continue;
    cands.push({ b, s: nov[b] * (b % 4 === 0 ? 1 : b % 2 === 0 ? 0.8 : 0.6) });
  }
  cands.sort((x, y) => y.s - x.s);
  const cuts = [];
  for (const c of cands) {
    if (cuts.length >= 13) break;
    if (cuts.every((x) => Math.abs(x - c.b) >= 4) && c.b >= 2 && nb - c.b >= 2) cuts.push(c.b);
  }
  cuts.sort((a, b) => a - b);
  const bounds = [0, ...cuts, nb];
  const segs = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const v = meanVec(bounds[i], bounds[i + 1]);
    segs.push({ a: bounds[i], b: bounds[i + 1], v, en: energy(v), cl: -1 });
  }
  // agrupa partes parecidas (mesma letra)
  const clusters = [];
  for (const s of segs) {
    let bestC = -1, bestD = 0.075;
    clusters.forEach((c, i) => { const d = dist(s.v, c.v); if (d < bestD) { bestD = d; bestC = i; } });
    if (bestC < 0) { clusters.push({ v: s.v, n: 1, en: s.en, first: segs.indexOf(s) }); s.cl = clusters.length - 1; }
    else { const c = clusters[bestC]; c.n++; c.en = Math.max(c.en, s.en); s.cl = bestC; }
  }
  const ens = segs.map((s) => s.en).sort((a, b) => a - b);
  const medEn = ens[ens.length >> 1];
  // refrão: grupo que se repete com mais energia
  let chorus = -1, chorusEn = -1;
  clusters.forEach((c, i) => { if (c.n >= 2 && c.en > chorusEn) { chorusEn = c.en; chorus = i; } });
  const names = {};
  if (chorus >= 0) names[chorus] = 'Refrão';
  const firstChorusSeg = segs.findIndex((s) => s.cl === chorus);
  let letter = 0, ponteUsed = false;
  const labels = segs.map((s, i) => {
    // começo e fim mais vazios que o resto da música
    if (i === 0 && s.cl !== chorus && s.en < medEn * 0.85) return 'Intro';
    if (i === segs.length - 1 && segs.length > 2 && s.cl !== chorus && s.en < medEn * 0.85) return 'Final';
    if (names[s.cl]) return names[s.cl];
    if (!ponteUsed && clusters[s.cl].n === 1 && firstChorusSeg >= 0 && i > firstChorusSeg && i < segs.length - 1) {
      ponteUsed = true; names[s.cl] = 'Ponte'; return 'Ponte';
    }
    names[s.cl] = 'Parte ' + String.fromCharCode(65 + letter++);
    return names[s.cl];
  });
  // junta partes vizinhas com o mesmo nome
  const out = [];
  segs.forEach((s, i) => {
    const prev = out[out.length - 1];
    if (prev && prev.label === labels[i]) return;
    out.push({ label: labels[i], t: s.a === 0 ? 0 : offset + s.a * barLen });
  });
  // numera repetições: Refrão, Refrão 2...
  const count = {};
  return out.map((o) => {
    count[o.label] = (count[o.label] || 0) + 1;
    return { name: count[o.label] > 1 ? `${o.label} ${count[o.label]}` : o.label, t: Math.round(o.t * 100) / 100, auto: true };
  });
}
