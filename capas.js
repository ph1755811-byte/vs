'use strict';
// Meu VS — catálogo da aba Músicas: capas, setas < >, pesquisa e troca de capa.
// A capa fica dentro da própria música (song.cover, JPEG pequeno), então funciona offline e vai no backup.

const COVER_PX = 240;
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// tira do nome o que atrapalha a busca (BPM, "multitrack", "vs", parênteses...)
function coverTerm(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[([{].*?[)\]}]/g, ' ').replace(/\b\d{2,3}\s*bpm\b/gi, ' ')
    .replace(/\b(multi\s?tracks?|vs|playback|stems?|tom|ao vivo)\b/gi, ' ').replace(/[_\-–|]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const initials = (n) => String(n || '?').trim().split(/\s+/).filter((w) => w.length > 2 || /^\d/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || String(n || '?')[0].toUpperCase();
function coverColor(name) { let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 28% 26%)`; }
const coverHtml = (s) => (s.cover ? `<img src="${esc(s.cover)}" alt="" draggable="false">` : `<span class="cv-ini" style="background:${coverColor(s.name)}">${esc(initials(s.name))}</span>`);

/* ---------- catálogo ---------- */
// pesquisa: todas as palavras digitadas precisam aparecer no nome (sem ligar para acento e maiúscula)
function catFilter(songs) {
  const w = plain($('#cat-q').value).split(/\s+/).filter(Boolean);
  return w.length ? songs.filter((s) => { const n = plain(s.name); return w.every((x) => n.includes(x)); }) : songs;
}
function renderCatalog(all) {
  const row = $('#cat-row'), q = $('#cat-q').value.trim(), songs = catFilter(all);
  const x = row && row.dataset.q === q ? row.scrollLeft : 0;
  $('#cat-x').classList.toggle('hidden', !$('#cat-q').value);
  if (!songs.length) { $('#song-list').innerHTML = `<div class="empty">Nenhuma música com “${esc(q)}”.</div>`; return; }
  $('#song-list').innerHTML = `<div class="cat"><div class="cat-top"><span>${q ? songs.length + ' de ' + all.length : all.length} ${all.length === 1 ? 'música' : 'músicas'}</span>
    <button class="cat-ar" data-dir="-1" aria-label="Músicas anteriores"><svg viewBox="0 0 24 24" class="ico"><path d="M15 5l-7 7 7 7"/></svg></button>
    <button class="cat-ar" data-dir="1" aria-label="Próximas músicas"><svg viewBox="0 0 24 24" class="ico"><path d="M9 5l7 7-7 7"/></svg></button></div>
    <div id="cat-row" class="cat-row">${songs.map((s) => `<div class="cat-it ${E.song && E.song.id === s.id ? 'cur' : ''}" data-song="${s.id}">
      <button class="cat-open" data-open="${s.id}"><span class="cat-cv">${coverHtml(s)}${typeof Sync !== 'undefined' ? Sync.badge(s) : ''}</span><b>${esc(s.name)}</b></button>
      <div class="cat-meta"><span class="mono">${s.bpm ? esc(s.bpm) + ' BPM' : '– BPM'}</span><span class="mono">Tom ${esc(s.key) || '–'}</span></div>
      <button class="cat-more" data-more="${s.id}" aria-label="Opções de ${esc(s.name)}">•••</button></div>`).join('')}</div></div>`;
  const r = $('#cat-row');
  r.dataset.q = q;
  r.scrollLeft = x;
  r.addEventListener('scroll', catArrows, { passive: true });
  catArrows();
  autoCovers();
}
function catArrows() {
  const r = $('#cat-row'); if (!r) return;
  const [a, b] = document.querySelectorAll('.cat-ar');
  a.disabled = r.scrollLeft < 4;
  b.disabled = r.scrollLeft > r.scrollWidth - r.clientWidth - 4;
}
window.addEventListener('resize', catArrows);
$('#cat-q').addEventListener('input', renderSongList);
$('#cat-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('#cat-x').addEventListener('click', () => { $('#cat-q').value = ''; renderSongList(); });
$('#song-list').addEventListener('click', (e) => {
  const ar = e.target.closest('.cat-ar');
  if (ar) {
    const r = $('#cat-row'), it = r.querySelector('.cat-it'); if (!it) return;
    const w = it.offsetWidth + 12;
    r.scrollBy({ left: +ar.dataset.dir * w * Math.max(1, Math.floor((r.clientWidth + 12) / w)), behavior: 'smooth' });
    return;
  }
  const m = e.target.closest('[data-more]');
  if (m) openSongMenu(m.dataset.more);
});

/* ---------- opções da música ---------- */
function openSongMenu(id) {
  const s = songById(id); if (!s) return;
  openPickList(s.name, [{ id: 'edit', label: 'Editar música' }, { id: 'cover', label: 'Trocar a capa' }, { id: 'del', label: 'Excluir música' }], async (what) => {
    if (what === 'edit') openSongEditor(songById(id));
    else if (what === 'cover') openCover(id);
    else if (what === 'del' && await deleteSong(id)) { renderSongList(); renderPalco(); }
  });
}

/* ---------- busca de capas (catálogo público da Apple Music) ---------- */
async function searchCovers(term, limit = 12) {
  // sem "media=music": com ele o iPhone é desviado para o app Música e a busca falha
  const r = await fetch('https://itunes.apple.com/search?country=BR&entity=song&limit=' + limit + '&term=' + encodeURIComponent(term));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const seen = new Set();
  return ((await r.json()).results || []).filter((x) => x.artworkUrl100 && !seen.has(x.artworkUrl100) && seen.add(x.artworkUrl100))
    .map((x) => ({ url: x.artworkUrl100, title: x.trackName || '', artist: x.artistName || '', gospel: /religi|gospel|christian|crist/i.test(x.primaryGenreName || '') }));
}
async function toCover(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement('canvas');
    c.width = c.height = COVER_PX;
    c.getContext('2d').drawImage(img, (img.naturalWidth - k) / 2, (img.naturalHeight - k) / 2, k, k, 0, 0, COVER_PX, COVER_PX);
    return c.toDataURL('image/jpeg', 0.82);
  } finally { URL.revokeObjectURL(url); }
}
async function fetchCover(url) {
  const r = await fetch(url.replace('100x100bb', '400x400bb'));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return toCover(await r.blob());
}
async function saveCover(id, patch) {
  const s = songById(id); if (!s) return;
  Object.assign(s, patch);
  if (E.song && E.song.id === id && E.song !== s) Object.assign(E.song, patch);
  await DB.put('songs', s);
  const cv = document.querySelector(`.cat-it[data-song="${id}"] .cat-cv`);
  if (cv) cv.innerHTML = coverHtml(s) + (typeof Sync !== 'undefined' ? Sync.badge(s) : '');
}
// procura sozinho a capa das músicas que ainda não têm (uma vez por nome; nunca durante a música)
let coverBusy = false;
async function autoCovers() {
  if (coverBusy || !navigator.onLine) return;
  coverBusy = true;
  try {
    for (let n = 0; ; n++) {
      const s = State.songs.find((x) => !x.cover && x.coverFor !== x.name);
      if (!s || E.playing || !$('#view-musicas').classList.contains('active')) break;
      const name = s.name, term = coverTerm(name);
      let cover = '';
      if (term) {
        const words = plain(term).split(' ').filter((w) => w.length > 2);
        const ok = (await searchCovers(term)).filter((r) => { const t = plain(r.title + ' ' + r.artist); return words.length && words.every((w) => t.includes(w)); });
        const best = ok.find((r) => r.gospel) || ok[0];
        if (best) cover = await fetchCover(best.url);
      }
      const now = songById(s.id);
      if (now && !now.cover) await saveCover(s.id, cover ? { cover, coverFor: name } : { coverFor: name });
      await new Promise((r) => setTimeout(r, n < 8 ? 300 : 3200)); // a busca tem limite por minuto
    }
  } catch (e) { /* sem internet ou limite da busca: tenta de novo na próxima vez que abrir a aba */ }
  coverBusy = false;
}

/* ---------- trocar a capa ---------- */
let coverId = null, coverSeq = 0;
function openCover(id) {
  const s = songById(id); if (!s) return;
  coverId = id;
  $('#cover-title').textContent = 'Capa · ' + s.name;
  $('#cover-q').value = coverTerm(s.name);
  $('#cover-sheet').classList.remove('hidden');
  runCoverSearch();
}
function closeCover() { coverSeq++; coverId = null; $('#cover-sheet').classList.add('hidden'); }
async function runCoverSearch() {
  const q = $('#cover-q').value.trim(), box = $('#cover-res'), seq = ++coverSeq;
  if (!q) { box.innerHTML = '<p class="hint">Digite a música e o artista.</p>'; return; }
  box.innerHTML = '<p class="hint">Procurando…</p>';
  try {
    const list = await searchCovers(q, 24);
    if (seq !== coverSeq) return;
    box.innerHTML = list.map((r) => `<button class="cv-pick" data-url="${esc(r.url)}"><img src="${esc(r.url)}" alt=""><small>${esc(r.artist)}</small></button>`).join('')
      || '<p class="hint">Nada encontrado. Tente com o nome do artista.</p>';
  } catch (e) { if (seq === coverSeq) box.innerHTML = '<p class="hint">Não consegui buscar. Confira a internet e tente de novo.</p>'; }
}
async function applyCover(get) {
  const id = coverId; if (!id) return;
  try { const cover = await get(); const s = songById(id); if (s) await saveCover(id, { cover, coverFor: s.name }); if (coverId === id) closeCover(); } catch (e) { toast('Não consegui usar essa imagem'); }
}
$('#cover-form').addEventListener('submit', (e) => { e.preventDefault(); $('#cover-q').blur(); runCoverSearch(); });
$('#cover-res').addEventListener('click', (e) => { const b = e.target.closest('.cv-pick'); if (b) applyCover(() => fetchCover(b.dataset.url)); });
$('#cover-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) applyCover(() => toCover(f)); });
$('#cover-none').addEventListener('click', () => applyCover(async () => ''));
$('#cover-close').addEventListener('click', closeCover);
$('#cover-sheet').addEventListener('click', (e) => { if (e.target.id === 'cover-sheet') closeCover(); });
