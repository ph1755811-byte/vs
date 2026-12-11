'use strict';
// Meu VS — montar versões do arranjo no editor da música.
// Tocar na parte = repetir logo depois · segurar = tirar · arrastar = mudar a ordem · "+" = adicionar parte

function arrSecs() { return draft ? sectionList(draft, (typeof EV !== 'undefined' && EV.dur) || E.duration || 0) : []; }
function arrCur() { return draft && draft.arrSel ? (draft.arrs || []).find((x) => x.id === draft.arrSel) : null; }

function renderArrEd() {
  const box = $('#ed-arr'); if (!box) return;
  if (!draft) { box.innerHTML = ''; return; }
  const secs = arrSecs();
  if (!secs.length) { box.innerHTML = '<p class="hint">Marque as partes da música para montar versões.</p>'; return; }
  const a = arrCur();
  if (a) a.items = a.items.filter((id) => secs.some((q) => q.id === id)); // tira partes que não existem mais
  const tabs = [{ id: '', name: 'Original' }, ...(draft.arrs || [])]
    .map((v) => `<button class="vpill ${(draft.arrSel || '') === v.id ? 'on' : ''}" data-v="${v.id}">${esc(v.name)}</button>`).join('') +
    '<button class="vpill add-v" data-new="1">+ nova</button>';
  const items = a ? a.items.map((id) => secs.find((q) => q.id === id)).filter(Boolean) : secs;
  const cards = items.map((it, i) => `<div class="mk arr-card ${a ? '' : 'ro'}" data-i="${i}" style="--c:${secColor(it.name)}"><b>${esc(it.name)}</b><small>${fmt(it.a)}</small></div>`).join('') +
    (a ? '<button class="arr-add" aria-label="Adicionar parte">+</button>' : '');
  const total = items.reduce((t, it) => t + Math.max(0, it.b - it.a), 0);
  box.innerHTML = `<div class="arr-tabs">${tabs}</div>
    <div class="sec-grid arr-grid">${cards}</div>
    <p class="hint">${a ? 'Toque para repetir · segure para tirar · arraste para mudar a ordem' : 'Esta é a ordem da gravação. Toque em "+ nova" para montar a sua versão.'}<span class="mono" style="float:right">${fmt(total)}</span></p>
    ${a ? `<div class="row wrap"><button id="arr-play" class="small">▶ Ouvir arranjo</button><button id="arr-ren" class="small">Renomear</button><button id="arr-del" class="small danger">Excluir versão</button></div>` : ''}`;
}

// arrastar / segurar / tocar nos cartões
let arrDrag = null;
$('#ed-arr').addEventListener('pointerdown', (e) => {
  const c = e.target.closest('.arr-card'); if (!c || c.classList.contains('ro')) return;
  arrDrag = { i: +c.dataset.i, x: e.clientX, y: e.clientY, moved: false, held: false };
  try { $('#ed-arr').setPointerCapture(e.pointerId); } catch (err) { /* ok */ }
  arrDrag.timer = setTimeout(() => { // segurou: tira a parte
    if (!arrDrag || arrDrag.moved) return;
    arrDrag.held = true;
    const a = arrCur(); if (!a) return;
    a.items.splice(arrDrag.i, 1);
    renderArrEd();
  }, 550);
});
$('#ed-arr').addEventListener('pointermove', (e) => {
  if (!arrDrag || arrDrag.held) return;
  if (!arrDrag.moved && Math.hypot(e.clientX - arrDrag.x, e.clientY - arrDrag.y) < 10) return;
  arrDrag.moved = true; clearTimeout(arrDrag.timer); e.preventDefault();
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const over = el && el.closest('.arr-card'); if (!over) return;
  const j = +over.dataset.i; const a = arrCur(); if (!a || j === arrDrag.i) return;
  const [it] = a.items.splice(arrDrag.i, 1); a.items.splice(j, 0, it);
  arrDrag.i = j; renderArrEd();
  const now = $(`#ed-arr .arr-card[data-i="${j}"]`); if (now) now.classList.add('dragging');
});
$('#ed-arr').addEventListener('pointercancel', () => { if (arrDrag) { clearTimeout(arrDrag.timer); arrDrag = null; renderArrEd(); } });
['pointerup'].forEach((ev) => $('#ed-arr').addEventListener(ev, () => {
  if (!arrDrag) return;
  clearTimeout(arrDrag.timer);
  const d = arrDrag; arrDrag = null;
  if (d.moved || d.held) { renderArrEd(); return; }
  const a = arrCur(); if (!a) return; // tocou: repete a parte logo depois
  a.items.splice(d.i + 1, 0, a.items[d.i]);
  renderArrEd();
}));
$('#ed-arr').addEventListener('contextmenu', (e) => { if (e.target.closest('.arr-card')) e.preventDefault(); });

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
  if (e.target.closest('.arr-add')) {
    const a = arrCur(); if (!a) return;
    openPickList('Adicionar parte', arrSecs().map((q) => ({ id: q.id, label: q.name, meta: fmt(q.a) })), (id) => { a.items.push(id); renderArrEd(); });
    return;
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
