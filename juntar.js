'use strict';
// Meu VS — junta as edições de vários aparelhos sem perder nada. (Só contas, sem tela nem internet.)
//
// Cada música/setlist/set de pads vira uma lista de campos: "bpm", "markers", "tracks/<id>/vol"...
// Cada campo leva { v: valor, s: marca de hora, p: última marca que quem editou já conhecia, d: aparelho }.
//  · campos diferentes mudados em aparelhos diferentes: ficam os dois
//  · mesmo campo: vale o mais novo; se um não conhecia a mudança do outro, é conflito e o valor que saiu fica guardado
const Merge = (() => {
  const LISTS = { songs: ['tracks', 'arrs'], setlists: [], pads: [] };
  const MAPS = { songs: [], setlists: [], pads: ['keys'] };
  const canon = (v) => (v === undefined ? 'u' : JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((q) => [q, x[q]])) : x)));
  const same = (a, b) => canon(a) === canon(b);
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const goodId = (id) => typeof id === 'string' && /^[\w-]{1,60}$/.test(id);

  // objeto → campos
  function flatten(kind, o) {
    const f = {};
    for (const k of Object.keys(o)) {
      if (k === 'id' || k[0] === '_' || k.includes('/') || o[k] === undefined) continue;
      if (LISTS[kind].includes(k) && Array.isArray(o[k])) {
        f[k + '/#'] = o[k].map((x) => x.id);
        for (const it of o[k]) {
          f[`${k}/${it.id}/_`] = 1;
          for (const q of Object.keys(it)) if (q !== 'id' && q[0] !== '_' && it[q] !== undefined) f[`${k}/${it.id}/${q}`] = copy(it[q]);
        }
      } else if (MAPS[kind].includes(k) && o[k] && typeof o[k] === 'object') {
        for (const q of Object.keys(o[k])) f[`${k}/${q}`] = copy(o[k][q]);
      } else f[k] = copy(o[k]);
    }
    return f;
  }
  // campos → objeto
  function build(kind, id, f) {
    const o = { id };
    const val = (k) => (f[k] ? f[k].v : undefined);
    for (const l of LISTS[kind]) {
      if (val(l + '/#') === undefined) continue;
      const items = new Map();
      for (const k of Object.keys(f)) {
        const [a, iid, q] = k.split('/');
        if (a !== l || !q || !goodId(iid) || q === '__proto__' || val(`${l}/${iid}/_`) !== 1 || f[k].v === undefined) continue;
        if (!items.has(iid)) items.set(iid, { id: iid });
        if (q !== '_') items.get(iid)[q] = copy(f[k].v);
      }
      const order = (val(l + '/#') || []).filter((x, i, a) => items.has(x) && a.indexOf(x) === i);
      const rest = [...items.keys()].filter((x) => !order.includes(x)).sort();
      o[l] = [...order, ...rest].map((x) => items.get(x));
    }
    for (const m of MAPS[kind]) o[m] = {};
    for (const k of Object.keys(f)) {
      if (f[k].v === undefined || k === '_del' || k === '__proto__') continue;
      const [a, q, z] = k.split('/');
      if (q === undefined) { if (!LISTS[kind].includes(a) && !MAPS[kind].includes(a)) o[a] = copy(f[k].v); }
      else if (z === undefined && MAPS[kind].includes(a) && q !== '__proto__') o[a][q] = copy(f[k].v);
    }
    return o;
  }
  const maxStamp = (f, skipDel) => { let m = 0; for (const k of Object.keys(f)) if (!(skipDel && k === '_del') && f[k].s > m) m = f[k].s; return m; };
  // excluída só vale se ninguém mexeu nela sem saber da exclusão
  const deleted = (f) => !!(f._del && f._del.v === 1 && maxStamp(f, true) <= f._del.p);

  const next = (prev, v, stamp, me) => { const n = { s: stamp, p: prev ? (prev.d === me ? prev.p : prev.s) : 0, d: me }; if (v !== undefined) n.v = v; return n; };

  // marca o que mudou aqui desde a última sincronização. cur = objeto atual do app (ou null se foi excluído por você)
  function localChanges(kind, f, cur, stamp, me) {
    let changed = false;
    if (!cur) {
      if (!deleted(f)) { f._del = { v: 1, s: stamp, p: maxStamp(f, true), d: me }; changed = true; }
      return changed;
    }
    if (deleted(f)) { f._del = { v: 0, s: stamp, p: f._del.s, d: me }; changed = true; }
    const now = flatten(kind, cur);
    // itens que chegaram de fora entram no fim da lista: isso não é uma mudança sua
    const was = flatten(kind, build(kind, 'x', f));
    for (const l of LISTS[kind]) if (f[l + '/#'] && same(now[l + '/#'], was[l + '/#'])) now[l + '/#'] = f[l + '/#'].v;
    for (const k of Object.keys(now)) if (!f[k] || !same(f[k].v, now[k])) { f[k] = next(f[k], now[k], stamp, me); changed = true; }
    for (const k of Object.keys(f)) {
      if (k === '_del' || k in now || f[k].v === undefined) continue;
      const [a, iid, q] = k.split('/');
      if (q === '_') { if (f[k].v !== 0) f[k] = next(f[k], 0, stamp, me); } // item tirado da lista
      else if (q !== undefined && LISTS[kind].includes(a) && !(`${a}/${iid}/_` in now)) continue; // dados do item tirado: ficam guardados
      else f[k] = next(f[k], undefined, stamp, me);
      if (f[k].s === stamp) changed = true;
    }
    return changed;
  }

  const SILENT = /(^|\/)(#|_|_del|solo|dur|cover|coverFor|arrSel|bpmUser|keyUser|beatsUser)$/;
  const noIds = (k, v) => (k === 'markers' && Array.isArray(v) ? v.map((m) => { const c = { ...m }; delete c.id; return c; }) : v);

  // as versões de arranjo apontam para o id de cada parte: refaz a ligação quando as partes vêm do outro aparelho
  function relink(f, from, to) {
    if (!Array.isArray(from) || !Array.isArray(to)) return;
    const ids = new Set(to.map((m) => m.id)), map = {};
    for (const m of from) {
      if (!m.id || ids.has(m.id)) continue;
      const c = to.filter((x) => x.id && x.name === m.name && Math.abs(x.t - m.t) < 3).sort((x, y) => Math.abs(x.t - m.t) - Math.abs(y.t - m.t))[0];
      if (c) map[m.id] = c.id;
    }
    if (!Object.keys(map).length) return;
    for (const k of Object.keys(f)) if (/^arrs\/[^/]+\/items$/.test(k) && Array.isArray(f[k].v)) f[k] = { ...f[k], v: f[k].v.map((i) => map[i] || i) };
  }

  // junta os campos r (outro aparelho) em f (este). Devolve os conflitos
  function mergeInto(f, r) {
    const conf = [];
    const mk = f.markers && f.markers.v, rk = r.markers && r.markers.v;
    for (const k of Object.keys(r)) {
      const a = f[k], b = r[k];
      if (!b || typeof b.s !== 'number' || k === '__proto__') continue;
      if (!a) { f[k] = b; continue; }
      if (a.s === b.s && a.d === b.d) continue;
      const bWins = b.s > a.s || (b.s === a.s && b.d > a.d);
      const hi = bWins ? b : a, lo = bWins ? a : b;
      f[k] = hi;
      if (hi.d === lo.d || hi.p >= lo.s || SILENT.test(k) || same(noIds(k, hi.v), noIds(k, lo.v))) continue;
      conf.push({ k, win: hi, lose: lo });
    }
    const w = f.markers && f.markers.v;
    if (w) { if (mk && mk !== w) relink(f, mk, w); if (rk && rk !== w) relink(f, rk, w); }
    return conf;
  }
  return { relink, flatten, build, localChanges, mergeInto, deleted, maxStamp, same, canon, goodId, copy };
})();
if (typeof module !== 'undefined') module.exports = Merge;
