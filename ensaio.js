'use strict';
// Meu VS — aba Ensaio: repetir um trecho, contar as voltas e acelerar aos poucos.

const Ensaio = {
  a: 0, b: 0,          // índices das partes (início e fim do trecho)
  pickStep: 0,         // 0 = próximo toque escolhe o início; 1 = escolhe o fim
  active: false, lap: 0, lastPos: 0, prevRate: 1,
  secs() { return E.song ? sectionList(E.song, E.duration) : []; },
  range() {
    const s = this.secs(); if (!s.length) return null;
    const i = Math.min(this.a, this.b), j = Math.max(this.a, this.b);
    if (!s[i] || !s[j]) return null;
    return { A: s[i].a, B: s[j].b, from: s[i].name, to: s[j].name };
  },
  rateFor(lap) {
    const start = +$('#ens-start').value / 100, step = +$('#ens-step').value / 100;
    return Math.min(1, start + step * Math.max(0, lap - 1));
  },
  async start() {
    if (!E.song) return toast('Carregue uma música no Palco');
    const r = this.range(); if (!r) return toast('Esta música não tem partes marcadas');
    this.starting = true;
    if (E.playing) E.stop();
    Jump.clear();
    this.prevRate = E.song.rate || 1; this.songId = E.song.id; this.idle = 0;
    this.lap = 1; this.active = true;
    E.setRate(this.rateFor(1));
    E.seek(r.A);
    E.setLoop({ a: r.A, b: r.B });
    this.lastPos = r.A;
    try { await E.play(); } finally { this.starting = false; }
    this.lastPos = E.pos; // com contagem, começa antes do trecho
    this.status();
  },
  finish(msg) {
    if (!this.active) return;
    this.active = false;
    if (E.playing) E.stop(); else E.setLoop(null);
    if (E.song && E.song.id === this.songId) E.setRate(this.prevRate); // só volta o andamento da mesma música
    this.status(msg || 'Parado');
  },
  // chamado ~a cada 20 ms tocando
  tick() {
    if (!this.active) return;
    const pos = E.pos;
    if (pos < 0) { this.lastPos = pos; return; } // ainda na contagem
    if (pos < this.lastPos - 0.3) { // deu a volta
      this.lap++;
      const laps = +$('#ens-laps').value;
      if (laps && this.lap > laps) { this.lastPos = pos; this.finish(`Pronto: ${laps} voltas`); return; }
      E.setRate(this.rateFor(this.lap));
      this.status();
    }
    this.lastPos = pos;
  },
  status(txt) {
    const el = $('#ens-status'); if (!el) return;
    if (txt) { el.textContent = txt; return; }
    const laps = +$('#ens-laps').value;
    el.textContent = `Volta ${this.lap}${laps ? ' de ' + laps : ''} · ${Math.round(E.rate * 100)}%`;
  },
};

function renderEnsaio() {
  $('#ens-song').textContent = E.song ? E.song.name : 'Carregue uma música no Palco';
  const s = Ensaio.secs();
  if (Ensaio.a >= s.length) Ensaio.a = 0;
  if (Ensaio.b >= s.length) Ensaio.b = Ensaio.a;
  const i = Math.min(Ensaio.a, Ensaio.b), j = Math.max(Ensaio.a, Ensaio.b);
  $('#ens-parts').innerHTML = s.length
    ? s.map((q, k) => `<button class="mk ${k >= i && k <= j ? 'cur' : ''}" data-i="${k}" style="--c:${secColor(q.name)}"><b>${esc(q.name)}</b><small>${fmt(q.a)}</small></button>`).join('')
    : '<p class="hint">Sem partes marcadas nesta música.</p>';
  const r = Ensaio.range();
  $('#ens-range').textContent = r ? (r.from === r.to && i === j ? `${r.from} · ${fmt(r.B - r.A)}` : `${r.from} → ${r.to} · ${fmt(r.B - r.A)}`) : '';
  $('#ens-start-v').textContent = $('#ens-start').value + '%';
  if (!Ensaio.active) Ensaio.status('Parado');
}

$('#ens-parts').addEventListener('click', (e) => {
  const b = e.target.closest('.mk'); if (!b) return;
  const k = +b.dataset.i;
  if (Ensaio.pickStep === 0) { Ensaio.a = k; Ensaio.b = k; Ensaio.pickStep = 1; }
  else { Ensaio.b = k; Ensaio.pickStep = 0; }
  if (Ensaio.active) { const r = Ensaio.range(); if (r) { E.setLoop({ a: r.A, b: r.B }); if (E.pos < r.A || E.pos > r.B) E.seek(r.A); Ensaio.lastPos = E.pos; } }
  renderEnsaio();
});
$('#ens-start').addEventListener('input', () => { $('#ens-start-v').textContent = $('#ens-start').value + '%'; });
$('#ens-play').addEventListener('click', () => (Ensaio.active && E.playing ? Ensaio.finish() : Ensaio.start()));
$('#ens-stop').addEventListener('click', () => Ensaio.finish());
// se a música parou por outro motivo (Palco, fim da música), encerra o ensaio e volta o andamento
setInterval(() => {
  if (!Ensaio.active || Ensaio.starting) return;
  if (E.song && E.song.id !== Ensaio.songId) { Ensaio.finish(); return; } // trocou de música no Palco
  Ensaio.idle = E.playing ? 0 : Ensaio.idle + 1;
  if (Ensaio.idle >= 2) Ensaio.finish(); // parado por 2 conferências seguidas
}, 400);
