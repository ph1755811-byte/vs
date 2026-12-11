'use strict';
// Meu VS — backup e restauração das músicas e setlists.
// Formato do arquivo (.meuvs): [áudio das pistas, um atrás do outro][resumo em JSON][tamanho do resumo: 8 bytes][MEUVS1]
// O resumo fica no fim para o app poder gravar o áudio sem precisar carregar tudo de uma vez.

const BK_MAGIC = 'MEUVS1';

function backupSongsFor(choice) {
  if (!choice) return [...State.songs];
  const sl = State.setlists.find((s) => s.id === choice);
  return sl ? sl.songIds.map(songById).filter(Boolean) : [];
}
function approxSize(songs) {
  let secs = 0;
  for (const s of songs) for (const t of s.tracks) secs += t.dur || 0;
  return secs * 48000 * 2; // áudio guardado em mono 16 bits
}
const mb = (b) => (b / 1048576 >= 1024 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB');

function renderBackup() {
  const sel = $('#bk-choice');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = `<option value="">Todas as músicas (${State.songs.length})</option>` +
    State.setlists.map((s) => `<option value="${s.id}">Setlist: ${esc(s.name)} (${s.songIds.length})</option>`).join('');
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
  updateBackupInfo();
}
function updateBackupInfo() {
  const songs = backupSongsFor($('#bk-choice').value);
  const size = approxSize(songs);
  $('#bk-info').innerHTML = songs.length
    ? `${songs.length} ${songs.length === 1 ? 'música' : 'músicas'} · arquivo de aproximadamente <b>${mb(size)}</b>` +
      (size > 1.2 * 1073741824 ? '<br><span class="warnc">Arquivo muito grande para o iPhone. Faça o backup por setlist.</span>' : '')
    : 'Nenhuma música para salvar.';
}

async function makeBackup(choice, onStep) {
  const songs = backupSongsFor(choice);
  if (!songs.length) throw new Error('Nenhuma música para salvar');
  const songIds = new Set(songs.map((s) => s.id));
  const setlists = choice
    ? State.setlists.filter((s) => s.id === choice)
    : [...State.setlists];
  let blob = new Blob([]);
  const pcm = [];
  let offset = 0, n = 0;
  const total = songs.reduce((a, s) => a + s.tracks.length, 0);
  for (const s of songs) {
    for (const t of s.tracks) {
      n++;
      if (onStep) onStep(`Preparando backup ${n} de ${total}:\n${s.name} · ${t.name}`);
      const p = await DB.get('pcm', t.id);
      if (!p) continue;
      blob = new Blob([blob, p.data]); // vai juntando sem copiar tudo de novo
      pcm.push({ id: p.id, sr: p.sr, len: p.len, offset, bytes: p.data.byteLength });
      offset += p.data.byteLength;
    }
  }
  // backup completo leva também os sets de "Meus pads"
  const pads = !choice && typeof PadBank !== 'undefined' ? PadBank.sets : [];
  for (const set of pads) {
    for (const pid of Object.values(set.keys)) {
      if (onStep) onStep(`Preparando backup dos pads:\n${set.name}`);
      const p = await DB.get('pcm', pid);
      if (!p) continue;
      blob = new Blob([blob, p.data]);
      pcm.push({ id: p.id, sr: p.sr, len: p.len, offset, bytes: p.data.byteLength });
      offset += p.data.byteLength;
    }
  }
  const meta = {
    app: 'Meu VS', version: APP_VERSION, created: new Date().toISOString(),
    pads,
    songs, setlists: setlists.map((sl) => ({ ...sl, songIds: sl.songIds.filter((id) => songIds.has(id)) })), pcm,
  };
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const len = new DataView(new ArrayBuffer(8));
  len.setUint32(0, json.length, true);
  return new Blob([blob, json, len.buffer, BK_MAGIC], { type: 'application/octet-stream' });
}

async function saveBackupFile(blob, name) {
  const file = new File([blob], name, { type: 'application/octet-stream' });
  // iPhone: menu de compartilhar (Salvar em Arquivos, Drive...)
  if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return 'share';
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancel';
      // se falhar, tenta baixar
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  return 'download';
}

async function readBackupMeta(file) {
  if (file.size < 14) throw new Error('Arquivo inválido');
  const tail = new Uint8Array(await file.slice(file.size - 14).arrayBuffer());
  const magic = new TextDecoder().decode(tail.slice(8));
  if (magic !== BK_MAGIC) throw new Error('Este arquivo não é um backup do Meu VS');
  const jsonLen = new DataView(tail.buffer).getUint32(0, true);
  const jsonStart = file.size - 14 - jsonLen;
  const meta = JSON.parse(await file.slice(jsonStart, file.size - 14).text());
  return meta;
}

async function restoreBackup(file, onStep) {
  const meta = await readBackupMeta(file);
  const byId = new Map(meta.pcm.map((p) => [p.id, p]));
  let n = 0;
  const total = meta.pcm.length - (meta.pads || []).reduce((a, s) => a + Object.keys(s.keys).length, 0);
  for (const s of meta.songs) {
    // se a música já existe, remove o áudio antigo que não está no backup
    const old = await DB.get('songs', s.id);
    if (old) {
      const keep = new Set(s.tracks.map((t) => t.id));
      for (const t of old.tracks) if (!keep.has(t.id)) await DB.del('pcm', t.id).catch(() => {});
    }
    for (const t of s.tracks) {
      const p = byId.get(t.id);
      if (!p) continue;
      n++;
      if (onStep) onStep(`Restaurando ${n} de ${total}:\n${s.name} · ${t.name}`);
      const data = await file.slice(p.offset, p.offset + p.bytes).arrayBuffer();
      await DB.put('pcm', { id: p.id, sr: p.sr, len: p.len, data });
    }
    await DB.put('songs', s);
  }
  for (const set of meta.pads || []) {
    if (onStep) onStep(`Restaurando pads:\n${set.name}`);
    for (const pid of Object.values(set.keys)) {
      const p = byId.get(pid);
      if (!p) continue;
      const data = await file.slice(p.offset, p.offset + p.bytes).arrayBuffer();
      await DB.put('pcm', { id: p.id, sr: p.sr, len: p.len, data });
    }
    await DB.put('pads', set);
  }
  if ((meta.pads || []).length && typeof PadBank !== 'undefined') { await PadBank.load(); PadBank.cache.clear(); renderPadSets(); }
  for (const sl of meta.setlists || []) {
    const old = await DB.get('setlists', sl.id);
    if (old) sl.songIds = [...new Set([...old.songIds.filter((id) => !sl.songIds.includes(id)), ...sl.songIds])];
    await DB.put('setlists', sl);
  }
  State.songs = await DB.all('songs');
  if (E.song) { const n = State.songs.find((x) => x.id === E.song.id); if (n) { E.song = n; applyRouting(); applyGains(); } else E.song = null; }
  State.setlists = await DB.all('setlists');
  return { songs: meta.songs.length, setlists: (meta.setlists || []).length };
}

$('#bk-choice').addEventListener('change', updateBackupInfo);
$('#bk-save').addEventListener('click', async () => {
  const choice = $('#bk-choice').value;
  let blob;
  try {
    loading(true, 'Preparando backup...');
    blob = await makeBackup(choice, (m) => loading(true, m));
  } catch (e) {
    loading(false); toast('Não consegui criar o backup: ' + e.message, 6000); return;
  }
  loading(false);
  const sl = State.setlists.find((s) => s.id === choice);
  const date = new Date().toISOString().slice(0, 10);
  const name = `meu-vs-backup-${sl ? sl.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() + '-' : ''}${date}.meuvs`;
  const how = await saveBackupFile(blob, name);
  if (how === 'share') toast('Backup pronto. Guarde o arquivo em local seguro (Arquivos ou Drive).', 5000);
  else if (how === 'download') toast('Backup baixado: ' + name, 5000);
  else toast('Backup cancelado');
});
$('#bk-restore').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (E.playing) return toast('Pare a música antes de restaurar');
  let meta;
  try { meta = await readBackupMeta(file); } catch (err) { toast(err.message, 5000); return; }
  const exists = meta.songs.filter((s) => songById(s.id)).length;
  if (!confirm(`Restaurar ${meta.songs.length} ${meta.songs.length === 1 ? 'música' : 'músicas'} e ${meta.setlists.length} setlist(s) deste backup?` +
    (exists ? `\n\n${exists} já existe(m) no app e será(ão) substituída(s) pela versão do backup.` : ''))) return;
  try {
    loading(true, 'Restaurando...');
    const r = await restoreBackup(file, (m) => loading(true, m));
    loading(false);
    toast(`Pronto: ${r.songs} ${r.songs === 1 ? 'música restaurada' : 'músicas restauradas'}`, 5000);
  } catch (err) {
    console.error(err); loading(false); toast('Erro ao restaurar: ' + err.message, 6000);
  }
  renderAjustes(); renderBackup();
});
