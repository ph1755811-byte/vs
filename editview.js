'use strict';
// Meu VS — faixas no editor da música: ver as ondas e anotar/renomear as partes do seu jeito.
// (só visualização e anotação; não muda a criação automática das partes)

const EV = {
  cv: null, st: null, peaks: {}, dur: 0, cursor: null, bandH: 34, rowH: 34, rows: [], loading: false, w: 0, h: 0, dpr: 1,
  sheetMode: null, sheetIndex: -1, sheetTime: 0, markMode: false,
  v0: 0, vd: 0,          // janela visível: começa em v0 e mostra vd segundos (zoom)
  drag: null,            // arrastando: {kind:'mk'|'pan', ...}

  init() {
    this.cv = $('#ed-canvas');
    this.cv.addEventListener('pointerdown', (e) => this.down(e));
    this.cv.addEventListener('pointermove', (e) => this.move(e));
    this.cv.addEventListener('pointerup', (e) => this.up(e));
    this.cv.addEventListener('pointercancel', () => { this.drag = null; this.draw(); });
    window.addEventListener('resize', () => { if (draft) this.draw(); });
    $('#ed-zoom-in').addEventListener('click', () => this.zoom(0.5));
    $('#ed-zoom-out').addEventListener('click', () => this.zoom(2));
    $('#ed-zoom-all').addEventListener('click', () => { this.v0 = 0; this.vd = this.dur; this.draw(); });
    $('#ed-full').addEventListener('click', () => this.setFull(true));
    $('#ed-full-close').addEventListener('click', () => this.setFull(false));
    window.addEventListener('orientationchange', () => setTimeout(() => { if (draft) this.draw(); }, 300));
  },
  // tela cheia: as faixas ocupam a tela toda (bom com o celular deitado)
  full: false,
  setFull(on) {
    this.full = on;
    document.querySelector('.ed-view').classList.toggle('ed-full', on);
    document.body.classList.toggle('noscroll', on);
    this.draw();
  },
  // tempo ↔ posição na tela, levando o zoom em conta
  tx(t) { return (t - this.v0) / this.vd * this.w; },
  tt(x) { return this.v0 + x / this.w * this.vd; },
  clampView() {
    this.vd = Math.max(2, Math.min(this.dur, this.vd || this.dur));
    this.v0 = Math.max(0, Math.min(this.dur - this.vd, this.v0));
  },
  // zoom no ponto que interessa: a parte selecionada, o cursor, a música tocando ou o meio da tela
  zoom(f) {
    if (!this.dur) return;
    const mine = E.song && draft && E.song.id === draft.id && (E.playing || E.pos > 0);
    const c = this.cursor !== null ? this.cursor : mine ? E.pos : this.v0 + this.vd / 2;
    this.vd = (this.vd || this.dur) * f;
    this.v0 = c - this.vd / 2;
    this.clampView(); this.draw();
  },
  // lê as pistas e calcula o desenho das ondas (uma vez por pista)
  async load() {
    if (!draft) return;
    this.loading = true; this.draw();
    let dur = 0;
    for (const t of draft.tracks) {
      if (this.peaks[t.id]) { dur = Math.max(dur, this.peaks[t.id].dur); continue; }
      const p = await DB.get('pcm', t.id);
      if (!p) continue;
      const d = p.len / p.sr;
      this.peaks[t.id] = { pk: wavePeaks(new Int16Array(p.data), Math.max(200, Math.ceil(d * 100))), dur: d }; // 100 pontos por segundo: dá zoom
      dur = Math.max(dur, p.len / p.sr);
      await new Promise((r) => setTimeout(r, 0));
    }
    this.dur = dur || 0;
    this.v0 = 0; this.vd = this.dur;
    this.loading = false;
    this.draw();
  },
  sections() {
    const mk = [...(draft.markers || [])].sort((a, b) => a.t - b.t);
    return mk.map((m, i) => ({ i, name: m.name, a: m.t, b: i + 1 < mk.length ? mk[i + 1].t : this.dur }));
  },
  draw() {
    if (!this.cv || !draft) return;
    const w = this.cv.clientWidth; if (!w) return;
    this.rows = draft.tracks.map((t) => t);
    const n = Math.max(1, this.rows.length);
    let h;
    if (this.full) {
      // usa toda a altura que sobra: faixas altas, faixa das partes maior (alça mais fácil de pegar)
      this.cv.style.height = '';
      const avail = Math.max(160, this.cv.clientHeight || (window.innerHeight - 120));
      this.bandH = 44;
      this.rowH = Math.max(34, Math.min(160, Math.floor((avail - this.bandH - 2) / n)));
      h = avail;
    } else {
      this.bandH = 34; this.rowH = 34;
      h = this.bandH + n * this.rowH + 2;
    }
    const dpr = window.devicePixelRatio || 1;
    if (!this.full) this.cv.style.height = h + 'px';
    this.cv.width = Math.round(w * dpr); this.cv.height = Math.round(h * dpr);
    this.w = w; this.h = h; this.dpr = dpr;
    const c = this.cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#0d0c09'; c.fillRect(0, 0, w, h);
    c.font = '12px -apple-system, Segoe UI, Roboto, sans-serif'; c.textBaseline = 'middle';
    if (!draft.tracks.length) { c.fillStyle = '#a8a28c'; c.fillText('Adicione as pistas para ver as faixas', 10, h / 2); return; }
    if (this.loading || !this.dur) { c.fillStyle = '#a8a28c'; c.fillText('Carregando as faixas...', 10, h / 2); return; }
    this.clampView();
    const D = this.dur, V0 = this.v0, VD = this.vd, X = (t) => (t - V0) / VD * w;
    // linhas de compasso (e de tempo, com bastante zoom)
    const bpm = +$('#ed-bpm').value || +draft.bpm, beats = +$('#ed-beats').value || 4, off = +$('#ed-offset').value || 0;
    if (bpm > 0) {
      const beat = 60 / bpm, bar = beat * beats;
      const k0 = Math.floor((V0 - off) / beat) - 1, k1 = Math.ceil((V0 + VD - off) / beat) + 1;
      const showBeats = w / (VD / beat) > 10, showBars = w / (VD / bar) > 3;
      for (let k = k0; k <= k1; k++) {
        const t = off + k * beat, head = ((k % beats) + beats) % beats === 0;
        if (t < 0 || t > D) continue;
        if (head && showBars) { c.fillStyle = 'rgba(243,238,226,0.13)'; c.fillRect(Math.round(X(t)), this.bandH, 1, h); }
        else if (!head && showBeats) { c.fillStyle = 'rgba(243,238,226,0.05)'; c.fillRect(Math.round(X(t)), this.bandH, 1, h); }
      }
    }
    // partes
    const secs = this.sections();
    if (!secs.length) { c.fillStyle = '#26241c'; c.fillRect(0, 0, w, this.bandH - 2); c.fillStyle = '#a8a28c'; c.fillText('Sem partes · toque nas faixas para marcar', 8, this.bandH / 2); }
    for (const sc of secs) {
      const x0 = X(sc.a), x1 = X(sc.b);
      if (x1 < 0 || x0 > w) continue;
      c.fillStyle = secColor(sc.name); c.globalAlpha = 0.9;
      c.fillRect(x0, 0, Math.max(1, x1 - x0 - 1), this.bandH - 2);
      c.globalAlpha = 1; c.fillStyle = '#15170a';
      c.save(); c.beginPath(); c.rect(Math.max(0, x0), 0, x1 - Math.max(0, x0) - 2, this.bandH); c.clip();
      c.font = 'bold 11px -apple-system, Segoe UI, Roboto, sans-serif';
      c.fillText(sc.name, Math.max(0, x0) + 10, this.bandH / 2 - 1); c.restore();
      // início da parte: linha forte e "alça" para arrastar
      c.fillStyle = 'rgba(243,238,226,0.55)'; c.fillRect(x0 - 1, this.bandH, 2, h);
      c.fillStyle = '#f3eee2'; c.fillRect(x0 - 3, 0, 6, this.bandH - 2);
    }
    // faixas
    c.font = '12px -apple-system, Segoe UI, Roboto, sans-serif';
    this.rows.forEach((t, i) => {
      const y = this.bandH + i * this.rowH, mid = y + this.rowH / 2;
      c.fillStyle = i % 2 ? '#14130f' : '#1a1914'; c.fillRect(0, y, w, this.rowH);
      const color = trackColor(t), p = this.peaks[t.id];
      if (p) {
        c.fillStyle = color;
        const amp = this.rowH / 2 - 3, pk = p.pk, rate = pk.length / p.dur;
        for (let x = 0; x < w; x++) {
          const ta = V0 + x / w * VD, tb = V0 + (x + 1) / w * VD;
          if (ta >= p.dur) break;
          const a = Math.floor(ta * rate), b = Math.max(a + 1, Math.floor(tb * rate));
          let m = 0; for (let j = a; j < b && j < pk.length; j++) if (pk[j] > m) m = pk[j];
          const hh = Math.max(0.5, Math.sqrt(m) * amp);
          c.fillRect(x, mid - hh, 1, hh * 2);
        }
      }
      const tw = c.measureText(t.name).width + 12;
      c.fillStyle = 'rgba(13,12,9,0.78)'; c.fillRect(0, y + 4, tw, this.rowH - 8);
      c.fillStyle = '#f3eee2'; c.fillText(t.name, 6, mid);
    });
    // régua de tempo e nível de zoom
    c.font = '10px -apple-system, Segoe UI, Roboto, sans-serif';
    c.fillStyle = 'rgba(13,12,9,0.8)'; c.fillRect(w - 112, h - 16, 112, 16);
    c.fillStyle = '#a8a28c';
    c.fillText(`${fmt(V0)} – ${fmt(V0 + VD)}${VD < D - 0.5 ? ' · zoom' : ''}`, w - 106, h - 8);
    this.st = c.getImageData(0, 0, this.cv.width, this.cv.height);
    this.overlay();
  },
  // cursor escolhido e posição tocando (desenhados por cima, sem redesenhar as ondas)
  overlay() {
    if (!this.st || !this.dur) return;
    const c = this.cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.putImageData(this.st, 0, 0);
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.cursor !== null) {
      const x = this.tx(this.cursor);
      c.fillStyle = '#e0a83e'; c.fillRect(x - 1, 0, 2, this.h);
    }
    if (E.song && draft && E.song.id === draft.id && (E.playing || E.pos > 0)) {
      // com zoom, a tela acompanha a música tocando
      const pp = Math.max(0, E.pos);
      if (E.playing && !this.drag && this.vd < this.dur - 0.5 && (pp > this.v0 + this.vd * 0.95 || pp < this.v0)) {
        const old = this.v0;
        this.v0 = pp - this.vd * 0.1; this.clampView();
        if (Math.abs(this.v0 - old) > 0.01) { this.draw(); return; } // só redesenha se a janela andou de verdade
      }
      const x = this.tx(Math.max(0, E.pos));
      c.fillStyle = '#f3eee2'; c.fillRect(x - 1, 0, 2, this.h);
    }
    if (this.drag && this.drag.kind === 'mk') {
      const x = this.tx(this.drag.t), label = fmt(this.drag.t) + '.' + String(Math.round((this.drag.t % 1) * 100)).padStart(2, '0');
      c.fillStyle = '#e0b44c'; c.fillRect(x - 1, 0, 3, this.h);
      c.font = 'bold 12px -apple-system, Segoe UI, Roboto, sans-serif';
      const lw = c.measureText(label).width + 10, lx = Math.min(this.w - lw, Math.max(0, x + 6));
      c.fillStyle = '#e0b44c'; c.fillRect(lx, this.bandH + 2, lw, 18);
      c.fillStyle = '#1a1400'; c.fillText(label, lx + 5, this.bandH + 11);
    }
  },
  snap(t) {
    // encaixa no começo do compasso mais próximo, se a música tiver BPM
    const bpm = +$('#ed-bpm').value || +draft.bpm, beats = +$('#ed-beats').value || 4, off = +$('#ed-offset').value || 0;
    if (!(bpm > 0)) return Math.round(t * 100) / 100;
    const bar = 60 / bpm * beats;
    const n = Math.round((t - off) / bar);
    return Math.max(0, Math.round((off + n * bar) * 100) / 100);
  },
  markSnap(t, lag = 0.35) { // a gente sempre aperta um pouquinho depois da virada
    const song = { ...draft, bpm: +$('#ed-bpm').value || +draft.bpm, beats: +$('#ed-beats').value || 4, clickOffset: +$('#ed-offset').value || 0 };
    return refineBar(song, t, lag);
  },
  setMarkMode(on) {
    this.markMode = on;
    $('#ed-markmode').classList.toggle('on', on);
    $('#ed-markmode').textContent = on ? '✓ Sair da marcação' : '🎯 Marcar ouvindo';
    $('#ed-cursor').textContent = on
      ? 'Modo marcação: dê ▶ e aperte ⏸ quando começar uma parte nova. O app acerta no compasso.'
      : 'Arraste a alça branca de uma parte para mudar onde ela começa · use 🔍+ para dar zoom · toque nas faixas para marcar';
  },
  // toque: marca/renomeia · arrastar a alça branca de uma parte: muda onde ela começa · arrastar o resto (com zoom): rola
  down(e) {
    if (!draft || !this.dur) return;
    const r = this.cv.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const secs = this.sections();
    let hit = null, best = 16; // até 16 px da alça
    for (const sc of secs) { const d = Math.abs(this.tx(sc.a) - x); if (d < best) { best = d; hit = sc; } }
    if (hit) {
      this.drag = { kind: 'mk', i: hit.i, t: hit.a, t0: hit.a, x0: x, moved: false, y };
    } else {
      this.drag = { kind: 'pan', x0: x, v0: this.v0, moved: false, y, t: this.tt(x) };
    }
    try { this.cv.setPointerCapture(e.pointerId); } catch (err) { /* ok */ }
  },
  move(e) {
    const d = this.drag; if (!d) return;
    const r = this.cv.getBoundingClientRect(), x = e.clientX - r.left;
    if (Math.abs(x - d.x0) > 6) d.moved = true;
    if (!d.moved) return;
    e.preventDefault();
    if (d.kind === 'mk') {
      // não deixa passar das partes vizinhas
      const mk = [...draft.markers].sort((a, b) => a.t - b.t);
      const prev = d.i > 0 ? mk[d.i - 1].t + 0.2 : 0, next = d.i + 1 < mk.length ? mk[d.i + 1].t - 0.2 : this.dur;
      d.t = Math.max(prev, Math.min(next, d.t0 + (x - d.x0) / this.w * this.vd));
      d.t = Math.round(d.t * 100) / 100;
      this.overlay();
    } else if (this.vd < this.dur - 0.5) {
      this.v0 = d.v0 - (x - d.x0) / this.w * this.vd; this.clampView(); this.draw();
    }
  },
  up(e) {
    const d = this.drag; this.drag = null;
    if (!d) return;
    if (d.kind === 'mk' && d.moved) {
      const mk = [...draft.markers].sort((a, b) => a.t - b.t);
      if (mk[d.i]) { mk[d.i].t = d.t; mk[d.i].fixed = true; mk[d.i].auto = false; }
      draft.markers = mk;
      this.cursor = d.t;
      renderDraftMarkers();
      $('#ed-cursor').textContent = `${mk[d.i].name} agora começa em ${fmt(d.t)}.${String(Math.round((d.t % 1) * 100)).padStart(2, '0')} · toque em "▶ Ouvir daqui" para conferir`;
      return;
    }
    if (d.moved) { this.draw(); return; }
    // foi um toque
    if (d.y < this.bandH) {
      const t = this.tt(d.x0), sc = this.sections().find((q) => t >= q.a && t < q.b);
      if (sc) this.openSheet('rename', sc.i, sc.a);
      return;
    }
    const t = Math.max(0, Math.min(this.dur, this.tt(d.x0)));
    if (d.kind === 'mk') { this.cursor = d.t0; this.overlay(); return; } // tocou na alça: só posiciona o cursor
    this.markSnap(t, 0).then((st) => {
      this.cursor = st;
      $('#ed-cursor').textContent = 'Ponto escolhido: ' + fmt(this.cursor);
      this.overlay();
      this.openSheet('add', -1, this.cursor);
    });
  },
  openSheet(mode, i, t) {
    this.sheetMode = mode; this.sheetIndex = i; this.sheetTime = t;
    $('#ed-sheet-title').innerHTML = mode === 'rename'
      ? `Renomear a parte em <b>${fmt(t)}</b>`
      : this.markMode ? `Qual parte começa em <b>${fmt(t)}</b>?` : `Marcar uma parte em <b>${fmt(t)}</b>`;
    $('#ed-sheet-del').classList.toggle('hidden', mode !== 'rename');
    $('#ed-sheet').classList.remove('hidden');
  },
  closeSheet() { $('#ed-sheet').classList.add('hidden'); },
};

// janela com os 7 nomes
$('#ed-sheet-grid').innerHTML = PART_NAMES.map((n) => `<button data-part="${n}" style="--c:${secColor(n)}">${n}</button>`).join('');
$('#ed-sheet').addEventListener('click', (e) => {
  if (e.target.id === 'ed-sheet') { EV.closeSheet(); return; }
  const b = e.target.closest('[data-part]');
  if (!b || !draft) return;
  const name = b.dataset.part;
  draft.markers = [...(draft.markers || [])].sort((a, c) => a.t - c.t);
  if (EV.sheetMode === 'rename' && draft.markers[EV.sheetIndex]) {
    draft.markers[EV.sheetIndex].name = name;
    draft.markers[EV.sheetIndex].auto = false;
  } else {
    draft.markers = draft.markers.filter((m) => Math.abs(m.t - EV.sheetTime) > 0.3);
    draft.markers.push({ name, t: EV.sheetTime, auto: false, fixed: true });
  }
  EV.closeSheet();
  renderDraftMarkers();
  toast(`${name} em ${fmt(EV.sheetTime)}`);
});
$('#ed-sheet-del').addEventListener('click', () => {
  if (!draft) return;
  draft.markers = [...(draft.markers || [])].sort((a, c) => a.t - c.t);
  draft.markers.splice(EV.sheetIndex, 1);
  EV.closeSheet(); renderDraftMarkers(); toast('Parte excluída');
});
$('#ed-sheet-cancel').addEventListener('click', () => EV.closeSheet());
// nome livre (além dos 7 padrões)
$('#ed-sheet-custom').addEventListener('click', () => {
  if (!draft) return;
  draft.markers = [...(draft.markers || [])].sort((a, c) => a.t - c.t);
  const cur = EV.sheetMode === 'rename' ? draft.markers[EV.sheetIndex] : null;
  let name = prompt('Nome da parte:', cur ? cur.name : '');
  name = String(name || '').trim().toUpperCase();
  if (!name) return;
  if (cur) { cur.name = name; cur.auto = false; }
  else {
    draft.markers = draft.markers.filter((m) => Math.abs(m.t - EV.sheetTime) > 0.3);
    draft.markers.push({ name, t: EV.sheetTime, auto: false, fixed: true });
  }
  EV.closeSheet(); renderDraftMarkers(); toast(`${name} em ${fmt(EV.sheetTime)}`);
});

// ouvir a música a partir do ponto escolhido (para conferir onde cada parte começa)
$('#ed-play').addEventListener('click', async () => {
  if (!draft || !draft.tracks.length) return toast('Adicione as pistas primeiro');
  const mine = E.song && E.song.id === draft.id;
  if (E.playing && mine) {
    const t = E.pos;
    E.pause();
    if (EV.markMode) { // pausou = começa uma parte nova aqui, na cabeça do compasso (ouvindo o áudio)
      const st = await EV.markSnap(t);
      EV.cursor = st; EV.overlay();
      EV.openSheet('add', -1, st);
    }
    return;
  }
  if (E.playing) return toast('Pare a música do Palco primeiro');
  if (!mine) await E.load(draft);
  if (!EV.markMode) E.seek(EV.cursor !== null ? EV.cursor : 0);
  // no modo marcação continua de onde pausou
  E.play();
});
$('#ed-markmode').addEventListener('click', async () => {
  if (!draft || !draft.tracks.length) return toast('Adicione as pistas primeiro');
  if (EV.markMode) { if (E.playing && E.song && E.song.id === draft.id) E.pause(); EV.setMarkMode(false); return; }
  if (E.playing && !(E.song && E.song.id === draft.id)) return toast('Pare a música do Palco primeiro');
  if ((draft.markers || []).length && confirm('Apagar as partes atuais e marcar de novo, ouvindo a música?\n\n(Se cancelar, as partes atuais ficam e as novas são somadas.)')) {
    draft.markers = []; renderDraftMarkers();
  }
  if (!E.song || E.song.id !== draft.id) await E.load(draft);
  E.stop(); E.seek(0);
  EV.setMarkMode(true);
  EV.cursor = 0; EV.overlay();
  // primeira parte: começa no 0:00
  if (!(draft.markers || []).some((m) => m.t < 0.3)) EV.openSheet('add', -1, 0);
});
function edPlayLoop() {
  requestAnimationFrame(edPlayLoop);
  if (!draft || $('#song-editor').classList.contains('hidden')) return;
  const mine = E.song && E.song.id === draft.id;
  const label = mine && E.playing ? (EV.markMode ? '⏸ Pausar e marcar' : '⏸ Pausar') : (EV.markMode ? '▶ Play' : '▶ Ouvir daqui');
  if ($('#ed-play').textContent !== label) $('#ed-play').textContent = label;
  if (mine && E.playing) EV.overlay();
}
EV.init();
requestAnimationFrame(edPlayLoop);
