'use strict';
// Mixagem padrão: guarda os volumes, o pan e as saídas de uma música e aplica nas pistas novas ao importar.
// Primeiro procura uma pista com o mesmo nome; se não houver, usa a média do mesmo tipo de instrumento.
const MixPad = {
  undo: null, // {song, tracks} para desfazer o último "aplicar"
  key: (name) => plain(name).replace(/[^a-z0-9]+/g, ' ').trim(),
  read(t) {
    const o = { vol: +t.vol, pan: t.pan === undefined ? 50 : +t.pan, out: t.out || '', role: t.role };
    if (t.role === 'vs') o.vf = Math.round(t.vf !== undefined ? +t.vf : Math.min(100, foneFaderVal(t)));
    return o;
  },
  save(song) {
    const names = {}, groups = {}, fams = {};
    for (const t of song.tracks) {
      const o = this.read(t), k = this.key(t.name), f = trackFamily(t).name;
      if (k) names[k] = { ...o, mute: !!t.mute };
      if (f !== 'Outros' && !t.mute) (groups[f + '|' + t.role] = groups[f + '|' + t.role] || []).push(o);
    }
    const avg = (l, k) => Math.round(l.reduce((a, x) => a + x[k], 0) / l.length);
    const same = (l, k, d) => (l.every((x) => x[k] === l[0][k]) ? l[0][k] : d);
    for (const [k, l] of Object.entries(groups)) {
      fams[k] = { vol: avg(l, 'vol'), pan: same(l, 'pan', 50), out: same(l, 'out', ''), role: l[0].role };
      if (l[0].vf !== undefined) fams[k].vf = avg(l, 'vf');
    }
    S.mixPad = { on: true, from: song.name, names, fams };
    saveS();
  },
  // devolve quantas pistas receberam o padrão
  apply(tracks) {
    const p = S.mixPad; if (!p) return 0;
    let n = 0;
    for (const t of tracks) {
      let o = p.names[this.key(t.name)];
      if (!o || o.role !== t.role) o = p.fams[trackFamily(t).name + '|' + t.role];
      if (!o) continue;
      t.vol = o.vol;
      if (o.vf !== undefined) t.vf = o.vf;
      if (o.pan === 50) delete t.pan; else t.pan = o.pan;
      if (o.out) t.out = o.out; else delete t.out;
      if (o.mute !== undefined) t.mute = o.mute;
      n++;
    }
    return n;
  },
  onImport(tracks) { return S.mixPad && S.mixPad.on ? this.apply(tracks) : 0; },
  refresh() { applyRouting(); applyGains(); renderMixer(); saveSongSoon(E.song); },
  render() {
    const p = S.mixPad, s = E.song, u = this.undo && this.undo.song === s;
    $('#mixpad-info').innerHTML = p
      ? `Padrão salvo da música <b>${esc(p.from)}</b>. ${p.on ? 'Entra sozinho quando você importa pistas novas.' : 'Desligado: as pistas novas entram em 0 dB.'}`
      : 'Deixe os volumes de uma música do seu jeito e salve como padrão. As próximas músicas já entram com essa mixagem.';
    $('#mixpad-save').disabled = !(s && s.tracks.length);
    $('#mixpad-save').textContent = p ? 'Trocar o padrão pela mixagem desta música' : 'Salvar a mixagem desta música como padrão';
    $('#mixpad-apply').disabled = !(s && s.tracks.length);
    $('#mixpad-apply').classList.toggle('hidden', !p);
    $('#mixpad-undo').classList.toggle('hidden', !u);
    $('#mixpad-auto-row').classList.toggle('hidden', !p);
    $('#mixpad-auto').checked = !!(p && p.on);
  },
};
$('#mix-padrao').addEventListener('click', () => { MixPad.render(); $('#mixpad-sheet').classList.remove('hidden'); });
$('#mixpad-close').addEventListener('click', () => $('#mixpad-sheet').classList.add('hidden'));
$('#mixpad-sheet').addEventListener('click', (e) => { if (e.target.id === 'mixpad-sheet') e.target.classList.add('hidden'); });
$('#mixpad-save').addEventListener('click', () => {
  if (!E.song) return;
  MixPad.save(E.song); MixPad.render(); toast('Mixagem padrão salva');
});
$('#mixpad-apply').addEventListener('click', () => {
  const s = E.song; if (!s) return;
  const before = clone(s.tracks);
  const n = MixPad.apply(s.tracks);
  if (!n) return toast('Nenhuma pista desta música combina com o padrão');
  MixPad.undo = { song: s, tracks: before };
  MixPad.refresh(); MixPad.render();
  toast(`Padrão aplicado em ${n} de ${s.tracks.length} pistas`);
});
$('#mixpad-undo').addEventListener('click', () => {
  const u = MixPad.undo; if (!u || u.song !== E.song) return;
  for (const t of u.song.tracks) {
    const b = u.tracks.find((x) => x.id === t.id); if (!b) continue;
    for (const k of ['vol', 'vf', 'pan', 'out', 'mute']) if (b[k] === undefined) delete t[k]; else t[k] = b[k];
  }
  MixPad.undo = null; MixPad.refresh(); MixPad.render(); toast('Mixagem anterior de volta');
});
$('#mixpad-auto').addEventListener('change', (e) => { if (S.mixPad) { S.mixPad.on = e.target.checked; saveS(); MixPad.render(); } });
