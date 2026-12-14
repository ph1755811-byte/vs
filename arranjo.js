'use strict';
// Meu VS — montar versões do arranjo no editor da música.
// Lista com botões visíveis: ⧉ repetir · ✕ tirar · ≡ arrastar · partes embaixo = colocar no fim

function arrSecs() { return draft ? sectionList(draft, (typeof EV !== 'undefined' && EV.dur) || E.duration || 0) : []; }
function arrCur() { return draft && draft.arrSel ? (draft.arrs || []).find((x) => x.id === draft.arrSel) : null; }

const durTxt = (sec) => (sec >= 60 ? fmt(sec) : Math.round(sec) + ' s');
function renderArrEd() {
  const box = $('#ed-arr'); if (!box) return;
  if (!draft) { box.innerHTML = ''; return; }
  const secs = arrSecs();
  if (!secs.length) { box.innerHTML = '<p class="hint">Marque as partes da música para montar versões.</p>'; return; }
  const a = arrCur();
  if (a) a.items = a.items.filter((id) => secs.some((q) => q.id === id)); // tira partes que não existem mais
  const tabs = [{ id: '', name: 'Original' }, ...(draft.arrs || [])]
    .map((v) => `<button class="vpill ${(draft.arrSel || '') === v.id ? 'on' : ''}" data-v="${v.id}">${esc(v.name)}</button>`).join('') +
    '<button class="vpill add-v" data-new="1">+ Nova versão</button>';
  const items = a ? a.items.map((id) => secs.find((q) => q.id === id)).filter(Boolean) : secs;
  const rows = items.map((it, i) => `<div class="arr-row ${a ? '' : 'ro'}" data-i="${i}" style="--c:${secColor(it.name)}">
      ${a ? '<span class="arr-grip" aria-label="Arrastar">≡</span>' : '<span class="arr-grip"></span>'}<span class="arr-n mono">${i + 1}</span><span class="arr-bar"></span>
      <span class="arr-nm">${esc(it.name)}<small class="mono">${fmt(it.a)} · ${durTxt(Math.max(0, it.b - it.a))}</small></span>
      ${a ? `<button class="arr-ic" data-dup="${i}" aria-label="Repetir">⧉</button><button class="arr-ic del" data-del="${i}" aria-label="Tirar">✕</button>` : ''}</div>`).join('')
    || '<p class="hint" style="padding:12px">Nenhuma parte. Toque nas partes abaixo para montar.</p>';
  const total = items.reduce((t, it) => t + Math.max(0, it.b - it.a), 0);
  const seen = new Set();
  const chips = secs.filter((q) => { const k = q.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .map((q) => `<button class="arr-chip" data-add="${q.id}" style="--c:${secColor(q.name)}"><span>+</span>${esc(q.name)}</button>`).join('');
  box.innerHTML = `<div class="arr-tabs">${tabs}</div>
    ${a ? '' : '<p class="hint">Original é a ordem da gravação. Toque em <b>+ Nova versão</b> para montar a sua (ex.: Culto).</p>'}
    <div class="arr-step"><b>1</b>${a ? 'Ordem desta versão' : 'Ordem da gravação'}</div>
    <div class="arr-list">${rows}</div>
    <div class="arr-total"><span>${a ? '≡ arraste para mudar a ordem · ⧉ repetir · ✕ tirar' : ''}</span><span class="mono">Total ${fmt(total)}</span></div>
    ${a ? `<div class="arr-step"><b>2</b>Toque para colocar no fim</div><div class="arr-chips">${chips}</div>
    <div class="arr-acts"><button id="arr-play" class="primary">▶ Ouvir versão</button><button id="arr-ren">Renomear</button><button id="arr-del" class="danger">Apagar versão</button></div>` : ''}`;
}

// arrastar pela alça ≡ para mudar a ordem
let arrDrag = null;
$('#ed-arr').addEventListener('pointerdown', (e) => {
  const g = e.target.closest('.arr-row:not(.ro) .arr-grip'); if (!g) return;
  e.preventDefault();
  arrDrag = { i: +g.closest('.arr-row').dataset.i };
  g.closest('.arr-row').classList.add('dragging');
  try { $('#ed-arr').setPointerCapture(e.pointerId); } catch (err) { /* ok */ }
});
$('#ed-arr').addEventListener('pointermove', (e) => {
  if (!arrDrag) return;
  e.preventDefault();
  const rows = [...$('#ed-arr').querySelectorAll('.arr-row')];
  let j = rows.findIndex((r) => { const b = r.getBoundingClientRect(); return e.clientY >= b.top && e.clientY < b.bottom; });
  if (j < 0) { const f = rows[0].getBoundingClientRect(); j = e.clientY < f.top ? 0 : rows.length - 1; }
  const a = arrCur(); if (!a || j === arrDrag.i) return;
  const [it] = a.items.splice(arrDrag.i, 1); a.items.splice(j, 0, it);
  arrDrag.i = j; renderArrEd();
  const now = $(`#ed-arr .arr-row[data-i="${j}"]`); if (now) now.classList.add('dragging');
});
['pointerup', 'pointercancel'].forEach((ev) => $('#ed-arr').addEventListener(ev, () => { if (arrDrag) { arrDrag = null; renderArrEd(); } }));

$('#ed-arr').addEventListener('click', async (e) => {
  if (!draft) return;
  const v = e.target.closest('.vpill');
  if (v && v.dataset.new) {
    const name = String(prompt('Nome da versão:', (draft.arrs || []).length ? 'Versão ' + ((draft.arrs || []).length + 1) : 'Culto') || '').trim();
    if (!name) return;
    ensureMarkerIds(draft);
    draft.arrs = draft.arrs || [];
    const id = 'a' + Math.random().toString(36).slice(2, 9);
    draft.arrs.push({ id, name, items: arrSecs().map((q) => q.id) });
    draft.arrSel = id; renderArrEd(); return;
  }
  if (v) { draft.arrSel = v.dataset.v; if (E.song === draft) Arr.idx = 0; renderArrEd(); return; }
  const dup = e.target.closest('[data-dup]'), del = e.target.closest('[data-del]'), add = e.target.closest('[data-add]');
  if (dup || del || add) {
    const a = arrCur(); if (!a) return;
    if (dup) { const k = +dup.dataset.dup; a.items.splice(k + 1, 0, a.items[k]); }
    else if (del) a.items.splice(+del.dataset.del, 1);
    else a.items.push(add.dataset.add);
    renderArrEd(); return;
  }
  if (e.target.id === 'arr-ren') {
    const a = arrCur(); if (!a) return;
    const name = String(prompt('Nome da versão:', a.name) || '').trim();
    if (name) { a.name = name; renderArrEd(); }
    return;
  }
  if (e.target.id === 'arr-del') {
    const a = arrCur(); if (!a || !confirm(`Excluir a versão "${a.name}"?`)) return;
    draft.arrs = draft.arrs.filter((x) => x !== a); draft.arrSel = ''; renderArrEd(); return;
  }
  if (e.target.id === 'arr-play') {
    if (!draft.tracks.length) return toast('Adicione as pistas primeiro');
    const mine = E.song && E.song.id === draft.id;
    if (E.playing && mine) { E.stop(); return; }
    if (E.playing) return toast('Pare a música do Palco primeiro');
    if (!mine || E.song !== draft) await E.load(draft);
    Arr.preview = true; Arr.idx = 0; E.seek(0); E.play();
  }
});
