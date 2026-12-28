'use strict';
// Meu VS — sincronização com o Google Drive (usa juntar.js para unir as edições).
// Cada aparelho grava só os próprios arquivos em "Dados", então um nunca apaga o que o outro fez.
// O áudio sobe uma vez por pista (WAV) e só desce quando você pede.

const Sync = {
  CLIENT: '1019689035828-44ahsod2feol3j3b2a09k49m4ok3bqml.apps.googleusercontent.com',
  SCOPE: 'https://www.googleapis.com/auth/drive.file',
  API: 'https://www.googleapis.com/',
  KINDS: ['songs', 'setlists', 'pads'],
  db: null, ready: false, on: false, busy: false, msg: '', err: '', free: null, otherTab: false,
  meta: null, F: new Map(), conf: {}, snaps: [], have: new Set(), pcm: new Map(), listed: false,

  /* ---------- guardado neste aparelho (banco separado do das músicas) ---------- */
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('meu-vs-sync', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  kvAll() {
    return new Promise((res, rej) => {
      const out = new Map(), c = this.db.transaction('kv').objectStore('kv').openCursor();
      c.onsuccess = () => { const x = c.result; if (!x) return res(out); out.set(x.key, x.value); x.continue(); };
      c.onerror = () => rej(c.error);
    });
  },
  kvPut(obj) {
    return new Promise((res, rej) => {
      const tx = this.db.transaction('kv', 'readwrite'), o = tx.objectStore('kv');
      for (const k of Object.keys(obj)) o.put(obj[k], k);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('abort'));
    });
  },
  saveMeta() { return this.kvPut({ meta: this.meta }); },

  async start() {
    await this.open();
    const all = await this.kvAll();
    this.meta = Object.assign({ on: false, acct: '', dev: uid(), docIds: {}, hashes: {}, seen: {}, dels: {}, names: {}, at: 0, last: 0 }, all.get('meta'));
    this.meta.names[this.meta.dev] = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Android/.test(navigator.userAgent) ? 'Celular' : 'Computador';
    this.conf = all.get('conf') || {};
    this.snaps = all.get('snaps') || [];
    for (const [k, v] of all) if (k.startsWith('f:')) this.F.set(k.slice(2), v);
    this.have = new Set(await DB.req('pcm', 'readonly', (o) => o.getAllKeys()));
    this.on = this.meta.on; this.want = this.readWant();
    await this.saveMeta();
    if (navigator.locks) { // com duas abas abertas, só uma sincroniza
      const mine = await new Promise((res) => {
        navigator.locks.request('meu-vs-sync', { ifAvailable: true }, (l) => { res(!!l); return l ? new Promise(() => {}) : undefined; }).catch(() => res(true));
      });
      this.otherTab = !mine;
    }
    this.ready = true;
    this.render();
    if (this.back === 'ok') await this.afterLogin();
    else if (this.back) { this.err = this.back; this.render(); toast(this.back, 6000); }
    else this.run(false);
  },

  /* ---------- entrar no Google ---------- */
  token() {
    try { const t = JSON.parse(localStorage.getItem('meu-vs.gtoken') || 'null'); return t && t.exp > Date.now() + 30000 ? t.t : ''; } catch (e) { return ''; }
  },
  login(pick) {
    if (E.playing) return toast('Pare a música antes de entrar no Google');
    if (this.dirty()) return toast('Salve ou cancele a edição aberta antes de entrar no Google');
    if (!navigator.onLine) return toast('Sem internet agora');
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('meu-vs.gstate', JSON.stringify({ state, at: Date.now() }));
    const p = new URLSearchParams({ client_id: this.CLIENT, redirect_uri: new URL('./', location.href).href, response_type: 'token', scope: this.SCOPE, state });
    if (pick || !this.meta.acct) p.set('prompt', 'select_account'); else p.set('login_hint', this.meta.acct);
    this.go('https://accounts.google.com/o/oauth2/v2/auth?' + p);
  },
  go(url) { location.href = url; },
  // volta do Google: o acesso vem depois do # do endereço
  readReturn() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (!h.get('state') || !(h.get('access_token') || h.get('error'))) return '';
    history.replaceState(null, '', location.pathname + location.search);
    let st = null;
    try { st = JSON.parse(localStorage.getItem('meu-vs.gstate') || 'null'); } catch (e) { /* ok */ }
    localStorage.removeItem('meu-vs.gstate');
    if (!st || st.state !== h.get('state') || Date.now() - st.at > 15 * 60e3) return 'O login do Google não foi concluído. Tente de novo.';
    if (h.get('error')) return h.get('error') === 'access_denied' ? 'Você não autorizou o acesso ao Drive.' : 'O Google respondeu: ' + h.get('error');
    if (!(h.get('scope') || '').split(' ').includes(this.SCOPE)) return 'Faltou marcar a permissão do Google Drive. Entre de novo e marque a caixinha.';
    localStorage.setItem('meu-vs.gtoken', JSON.stringify({ t: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 0) * 1000 }));
    return 'ok';
  },
  async afterLogin() {
    try {
      await this.about();
      const mail = this.mail;
      if (this.meta.acct && this.meta.acct !== mail) {
        if (!confirm(`Antes este aparelho usava a conta ${this.meta.acct}.\nTrocar para ${mail}? As músicas daqui serão enviadas para a conta nova.`)) {
          localStorage.removeItem('meu-vs.gtoken'); this.render(); return;
        }
        Object.assign(this.meta, { docIds: {}, hashes: {}, seen: {} });
      }
      this.meta.acct = mail; this.meta.on = this.on = true;
      if (!this.snaps.length) await this.snapshot('Antes da 1ª sincronização');
      await this.saveMeta();
      await this.run(true);
    } catch (e) { this.fail(e); }
  },
  async about() {
    const a = await (await this.req('drive/v3/about?fields=user(emailAddress),storageQuota(limit,usage)')).json();
    this.mail = a.user.emailAddress;
    this.free = a.storageQuota && a.storageQuota.limit ? a.storageQuota.limit - a.storageQuota.usage : null;
  },
  async disconnect() {
    if (!confirm('Desconectar este aparelho do Drive? As músicas continuam aqui e também no Drive.')) return;
    localStorage.removeItem('meu-vs.gtoken');
    this.meta.on = this.on = false;
    await this.saveMeta(); this.render();
  },

  /* ---------- conversa com o Drive ---------- */
  async req(path, opt = {}, tries = 3) {
    const url = path.startsWith('https:') ? path : this.API + path;
    for (let n = 1; ; n++) {
      const t = this.token();
      if (!t) throw Object.assign(new Error('Entre no Google de novo para sincronizar'), { login: true });
      let r;
      try { r = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + t } }); } catch (e) {
        if (n >= tries) throw Object.assign(new Error('A internet caiu no meio. O app tenta de novo depois.'), { net: true });
        await this.wait(700 * n); continue;
      }
      if (r.ok) return r;
      const body = await r.text().catch(() => '');
      if (r.status === 401) { localStorage.removeItem('meu-vs.gtoken'); throw Object.assign(new Error('Entre no Google de novo para sincronizar'), { login: true }); }
      if (/storageQuotaExceeded/.test(body)) throw new Error('O Google Drive está cheio. Libere espaço nessa conta.');
      if ((r.status === 429 || r.status >= 500 || /rateLimitExceeded/i.test(body)) && n < tries) { await this.wait(1500 * n); continue; }
      throw Object.assign(new Error('O Drive respondeu com erro ' + r.status), { status: r.status });
    }
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  json: (method, o) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }),
  async list() {
    const out = [];
    let page = '';
    do {
      const q = new URLSearchParams({ q: 'trashed=false', pageSize: '1000', spaces: 'drive', fields: 'nextPageToken,files(id,name,md5Checksum,size,createdTime,appProperties)' });
      if (page) q.set('pageToken', page);
      const j = await (await this.req('drive/v3/files?' + q)).json();
      out.push(...(j.files || [])); page = j.nextPageToken || '';
    } while (page);
    const files = out.filter((f) => f.appProperties && f.appProperties.mv).sort((a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : a.id < b.id ? -1 : 1));
    this.dirs = {}; this.pcm = new Map(); this.dups = [];
    for (const f of files) {
      const a = f.appProperties;
      if (a.mv === 'dir') { if (!this.dirs[a.n]) this.dirs[a.n] = { id: f.id, name: f.name }; }
      else if (a.mv === 'pcm') { if (this.pcm.has(a.pid)) this.dups.push(f); else this.pcm.set(a.pid, f); }
    }
    this.listed = true;
    return files;
  },
  async dir(n, name, parent) {
    if (this.dirs[n]) {
      if (this.dirs[n].name !== name) { await this.req('drive/v3/files/' + this.dirs[n].id, this.json('PATCH', { name })); this.dirs[n].name = name; }
      return this.dirs[n].id;
    }
    const body = { name, mimeType: 'application/vnd.google-apps.folder', appProperties: { mv: 'dir', n } };
    if (parent) body.parents = [parent];
    const j = await (await this.req('drive/v3/files?fields=id', this.json('POST', body))).json();
    this.dirs[n] = { id: j.id, name };
    return j.id;
  },
  root() { return this.dir('root', 'Meu VS'); },
  async upload(meta, blob, id) {
    const r = await this.req(`upload/drive/v3/files${id ? '/' + id : ''}?uploadType=resumable&fields=id`, { ...this.json(id ? 'PATCH' : 'POST', meta) });
    const to = r.headers.get('Location');
    if (!to) throw new Error('O Drive não aceitou o envio');
    return (await (await this.req(to, { method: 'PUT', body: blob })).json()).id;
  },
  trash(id) { return this.req('drive/v3/files/' + id, this.json('PATCH', { trashed: true })).catch((e) => { if (e.status !== 404) throw e; }); },

  /* ---------- quando pode mexer nas músicas ---------- */
  dirty: () => !!(draft || slDraft),
  idle() { return !E.playing && !this.dirty() && !this.touching && !saveTimers.size && $('#loading').classList.contains('hidden'); },
  async untilIdle(ms) { for (const end = Date.now() + ms; !this.idle();) { if (Date.now() > end) return false; await this.wait(150); } return true; },
  arr(kind) { return kind === 'songs' ? State.songs : kind === 'setlists' ? State.setlists : PadBank.sets; },
  stamp() { // sempre maior que tudo que este aparelho já viu, mesmo com o relógio errado
    let h = 0; for (const c of this.meta.dev) h = (h * 31 + c.charCodeAt(0)) % 1000;
    this.meta.last = Math.max(Date.now(), Math.floor(this.meta.last / 1000) + 1) * 1000 + h;
    return this.meta.last;
  },

  /* ---------- sincronizar ---------- */
  async run(full) {
    if (!this.ready || !this.on || this.otherTab) return;
    if (this.busy) { if (full) this.again = true; return; }
    if (!this.token()) { this.render(); return; }
    if (!navigator.onLine) { if (full) toast('Sem internet agora'); return; }
    this.busy = true; this.err = ''; this.msg = 'Procurando mudanças…'; this.render();
    try {
      const files = await this.list();
      const docs = files.filter((f) => f.appProperties.mv === 'doc' && f.appProperties.dev !== this.meta.dev && f.md5Checksum !== this.meta.seen[f.id]);
      const got = [];
      for (let i = 0; i < docs.length; i += 6) {
        if (docs.length > 6) this.say(`Lendo edições ${i + 1} de ${docs.length}…`);
        got.push(...await Promise.all(docs.slice(i, i + 6).map(async (f) => ({ f, j: await (await this.req(`drive/v3/files/${f.id}?alt=media`)).json().catch(() => null) }))));
      }
      if (!(await this.untilIdle(full ? 8000 : 1500))) { this.busy = false; this.msg = ''; this.pending = true; this.render(); return; }
      this.pending = false;
      await this.apply(got);
      await this.sendDocs(files);
      await this.clean();
      if (full) await this.sendAudio();
      this.meta.at = Date.now();
      await this.saveMeta();
      if (full) await this.about().catch(() => {});
    } catch (e) { this.fail(e); }
    this.busy = false; this.msg = ''; this.render();
    if (this.queue().length && !this.err && Date.now() >= this.retryAt) return this.pump();
    if (this.again) { this.again = false; this.run(true); }
  },
  fail(e) { console.error(e); this.err = e.message; this.render(); },
  say(m) { this.msg = m; this.render(); },

  // junta tudo de uma vez, sem pausas no meio, para não atropelar uma edição sua
  async apply(got) {
    const M = Merge, me = this.meta.dev, touched = new Set();
    for (const { j } of got) if (j && j.f) this.meta.last = Math.max(this.meta.last, M.maxStamp(j.f));
    const before = this.snapDocs();
    const st = this.stamp();
    for (const kind of this.KINDS) for (const o of this.arr(kind)) {
      if (!M.goodId(o.id)) continue;
      const key = kind + '/' + o.id;
      if (!this.F.has(key)) this.F.set(key, {});
      if (M.localChanges(kind, this.F.get(key), o, st, me)) touched.add(key);
    }
    for (const key of Object.keys(this.meta.dels)) { // o que você excluiu aqui
      const [kind, id] = key.split('/');
      if (this.F.has(key) && !this.arr(kind).some((x) => x.id === id) && M.localChanges(kind, this.F.get(key), null, st, me)) touched.add(key);
      delete this.meta.dels[key];
    }
    for (const { f, j } of got) {
      if (!j || !j.f || !this.KINDS.includes(j.k) || !M.goodId(j.id)) continue;
      const key = j.k + '/' + j.id;
      if (!this.F.has(key)) this.F.set(key, {});
      for (const c of M.mergeInto(this.F.get(key), j.f)) this.conf[key + '|' + c.k] = { key, k: c.k, win: c.win, lose: c.lose };
      if (j.dev && j.name) this.meta.names[j.dev] = String(j.name).slice(0, 30);
      this.meta.seen[f.id] = f.md5Checksum;
      touched.add(key);
    }
    // exclusão em massa vinda de fora: confirma antes
    const gone = [...this.F].filter(([key, f]) => key.startsWith('songs/') && M.deleted(f) && songById(key.slice(6)));
    if (gone.length > 2 && !confirm(`${gone.length} músicas foram excluídas em outro aparelho. Excluir daqui também?\n\nToque em Cancelar para manter todas.`)) {
      const s2 = this.stamp();
      for (const [key, f] of gone) { M.localChanges('songs', f, songById(key.slice(6)), s2, me); touched.add(key); }
    }
    const res = this.writeLocal();
    for (const k of Object.keys(this.conf)) { const c = this.conf[k], f = this.F.get(c.key); if (M.deleted(f) || !f[c.k] || f[c.k].s !== c.win.s) delete this.conf[k]; }
    if (res.changed.length || res.removed.length) await this.snapshot(res.removed.length ? 'Antes de uma exclusão' : 'Antes de receber mudanças', before, res.removed.length > 0);
    await this.persist(res, touched);
    if (res.removed.length) toast('Excluída no outro aparelho: ' + res.removed.map((r) => r.o.name).join(', '), 6000);
    this.refresh(res);
  },
  // passa o resultado para as listas do app (mexe nos mesmos objetos, para o palco continuar ligado neles)
  writeLocal() {
    const M = Merge, res = { changed: [], removed: [] };
    for (const [key, f] of this.F) {
      const [kind, id] = key.split('/'), list = this.arr(kind), i = list.findIndex((x) => x.id === id);
      if (M.deleted(f)) { if (i >= 0) { res.removed.push({ kind, o: list[i] }); list.splice(i, 1); } continue; }
      if (!f.name || f.name.v === undefined) continue; // arquivo incompleto
      const b = M.build(kind, id, f);
      if (kind === 'songs' && !b.tracks) b.tracks = [];
      if (kind === 'setlists' && !b.songIds) b.songIds = [];
      if (i < 0) { list.push(b); res.changed.push({ kind, o: b, isNew: true }); continue; }
      const o = list[i];
      if (M.same(M.flatten(kind, o), M.flatten(kind, b))) continue;
      const ids = (x) => (x.tracks || []).map((t) => t.id).sort().join();
      const tracksChanged = kind === 'songs' && ids(o) !== ids(b);
      this.assign(o, b);
      res.changed.push({ kind, o, tracksChanged });
    }
    return res;
  },
  assign(o, b) {
    const put = (x, y) => { for (const k of Object.keys(x)) if (k[0] !== '_' && !(k in y)) delete x[k]; Object.assign(x, y); return x; };
    if (b.tracks && o.tracks) b.tracks = b.tracks.map((t) => { const old = o.tracks.find((x) => x.id === t.id); return old ? put(old, t) : t; });
    put(o, b);
  },
  async persist(res, touched) {
    for (const c of res.changed) await this.rawPut(c.kind, c.o);
    for (const r of res.removed) {
      await this.rawDel(r.kind, r.o.id);
      for (const pid of r.kind === 'songs' ? (r.o.tracks || []).map((t) => t.id) : r.kind === 'pads' ? Object.values(r.o.keys || {}) : []) await DB.del('pcm', pid).catch(() => {});
    }
    // por último: se algo falhar antes daqui, a próxima vez refaz a conta sem perder nada
    const kv = { meta: this.meta, conf: this.conf };
    for (const k of touched) kv['f:' + k] = this.F.get(k);
    await this.kvPut(kv);
  },
  refresh(res) {
    if (!res.changed.length && !res.removed.length) return;
    const has = (kind) => res.changed.some((c) => c.kind === kind) || res.removed.some((c) => c.kind === kind);
    if (has('pads')) {
      for (const r of res.removed) if (r.kind === 'pads' && S.padLayers) { S.padLayers.forEach((l) => { if (l.src === r.o.id) l.src = 'syn:warm'; }); saveS(); }
      PadBank.cache.clear(); renderPadSets();
    }
    if (res.removed.some((r) => r.o.id === S.activeSetlist)) { S.activeSetlist = ''; saveS(); }
    if (E.song) {
      const c = res.changed.find((x) => x.o.id === E.song.id);
      if (res.removed.some((r) => r.o.id === E.song.id)) { E.song = null; E.duration = 0; E.send({ type: 'load', tracks: [], duration: 0 }); }
      else if (c) {
        E.song = c.o;
        if (c.tracksChanged) loadSong(c.o, State.curIndex);
        else { E.setRate(c.o.rate || 1); applyRouting(); applyGains(); applyClick(); }
      }
    }
    renderPalco(); TV.dirty = true;
    if ($('#view-musicas').classList.contains('active')) renderSongList();
    if ($('#view-setlists').classList.contains('active')) renderSetlists();
  },

  hash(s) { let a = 0xdeadbeef, b = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } return (a >>> 0).toString(36) + (b >>> 0).toString(36); },
  async sendDocs(files) {
    const mine = new Map(files.filter((f) => f.appProperties.mv === 'doc' && f.appProperties.dev === this.meta.dev).map((f) => [f.appProperties.k + '/' + f.appProperties.id, f.id]));
    const todo = [];
    for (const [key, f] of this.F) {
      const known = this.meta.docIds[key];
      if (known && !mine.has(key) && Date.now() - known.at > 60000) delete this.meta.docIds[key]; // sumiu do Drive: cria de novo
      const h = this.hash(Merge.canon(f));
      if (!(this.meta.docIds[key] || mine.has(key)) || this.meta.hashes[key] !== h) todo.push([key, f, h]);
    }
    if (!todo.length) return;
    const dir = await this.dir('dados', 'Dados', await this.root());
    let n = 0;
    for (const [key, f, h] of todo) {
      n++; if (todo.length > 3) this.say(`Enviando edições ${n} de ${todo.length}…`);
      const [k, id] = key.split('/');
      const name = `${this.fileName((f.name && f.name.v) || id)} (${this.meta.names[this.meta.dev]}) ${id}.json`;
      const blob = new Blob([JSON.stringify({ v: 1, app: 'Meu VS', dev: this.meta.dev, name: this.meta.names[this.meta.dev], k, id, f })], { type: 'application/json' });
      const old = mine.get(key) || (this.meta.docIds[key] && this.meta.docIds[key].id);
      const meta = old ? { name } : { name, parents: [dir], appProperties: { mv: 'doc', k, id, dev: this.meta.dev } };
      const fid = await this.upload(meta, blob, old);
      this.meta.docIds[key] = { id: fid, at: Date.now() }; this.meta.hashes[key] = h;
      await this.saveMeta();
    }
  },
  fileName: (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'sem nome',
  // áudio de música ou pista que você excluiu vai para a lixeira do Drive
  async clean() {
    for (const [pid, file] of this.pcm) {
      const f = this.F.get(file.appProperties.doc || '');
      if (!f) continue;
      const t = f[`tracks/${pid}/_`];
      if (Merge.deleted(f) || (t && t.v === 0)) { await this.trash(file.id); this.pcm.delete(pid); }
    }
    for (const f of this.dups) await this.trash(f.id);
    this.dups = [];
  },

  /* ---------- áudio ---------- */
  audioOf() { // todas as pistas e pads: [{pid, doc, name, dirKey, dirName, group}]
    const out = [];
    for (const s of State.songs) for (const t of s.tracks || []) out.push({ pid: t.id, doc: 'songs/' + s.id, name: t.name, dirKey: 's:' + s.id, dirName: s.name, group: ['musicas', 'Músicas'] });
    for (const p of PadBank.sets) for (const k of Object.keys(p.keys || {})) out.push({ pid: p.keys[k], doc: 'pads/' + p.id, name: KEYS[k] || k, dirKey: 'p:' + p.id, dirName: p.name, group: ['pads', 'Pads'] });
    return out;
  },
  toSend() { return this.audioOf().filter((a) => this.have.has(a.pid) && !this.pcm.has(a.pid)); },
  missing(song) { return (song.tracks || []).filter((t) => !this.have.has(t.id)); },
  wav(p) {
    const n = p.data.byteLength, h = new DataView(new ArrayBuffer(44)), w = (o, s) => { for (let i = 0; i < 4; i++) h.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); h.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
    h.setUint32(24, p.sr, true); h.setUint32(28, p.sr * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, n, true);
    return new Blob([h.buffer, p.data], { type: 'audio/wav' });
  },
  unwav(ab) {
    const v = new DataView(ab), tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    if (ab.byteLength < 44 || tag(0) !== 'RIFF' || tag(36) !== 'data' || v.getUint16(22, true) !== 1 || v.getUint16(34, true) !== 16) throw new Error('Arquivo de áudio diferente do esperado');
    const n = v.getUint32(40, true);
    if (n !== ab.byteLength - 44) throw new Error('O áudio chegou incompleto');
    return { sr: v.getUint32(24, true), len: n / 2, data: ab.slice(44) };
  },
  async sendAudio() {
    const todo = this.toSend();
    let n = 0;
    for (const a of todo) {
      n++;
      if (E.playing) { this.pending = true; return; } // nunca disputa com a música
      if (this.queue().length) { this.sendLater = true; return; } // baixar o que você pediu vem antes de enviar
      this.say(`Enviando áudio ${n} de ${todo.length}: ${a.dirName} · ${a.name}`);
      const p = await DB.get('pcm', a.pid);
      if (!p) { this.have.delete(a.pid); continue; }
      const parent = await this.dir(a.dirKey, this.fileName(a.dirName), await this.dir(a.group[0], a.group[1], await this.root()));
      const appProperties = { mv: 'pcm', pid: a.pid, doc: a.doc };
      const id = await this.upload({ name: this.fileName(a.name) + '.wav', parents: [parent], appProperties }, this.wav(p));
      this.pcm.set(a.pid, { id, size: p.data.byteLength + 44, appProperties });
    }
  },
  /* O pedido de baixar fica guardado no aparelho até terminar: login vencido, tela apagada, internet ruim
     ou app fechado só pausam; o app continua de onde parou. */
  want: null, first: '', bad: new Set(), retryAt: 0, fails: 0,
  readWant() { try { const w = JSON.parse(localStorage.getItem('meu-vs.baixar') || 'null'); return w === 'all' || Array.isArray(w) ? w : null; } catch (e) { return null; } },
  setWant(w) { this.want = w && w.length ? w : null; try { if (this.want) localStorage.setItem('meu-vs.baixar', JSON.stringify(this.want)); else localStorage.removeItem('meu-vs.baixar'); } catch (e) { /* ok */ } },
  toGet() { return this.audioOf().filter((a) => !this.have.has(a.pid)); },
  queue() { // o que falta baixar do que foi pedido; a música tocada por último vem primeiro
    if (!this.on || !this.want) return [];
    const l = this.toGet().filter((a) => !this.bad.has(a.pid) && (this.want === 'all' || this.want.includes(a.doc)));
    return this.first ? [...l.filter((a) => a.doc === this.first), ...l.filter((a) => a.doc !== this.first)] : l;
  },
  ask(what) { // what: 'all' ou 'songs/<id>'
    if (this.otherTab) return toast('O Meu VS está aberto em outra aba. Feche a outra para baixar.', 5000);
    if (E.playing) return toast('Pare a música antes de baixar');
    this.bad.clear(); this.fails = 0; this.retryAt = 0;
    if (what === 'all') this.setWant('all');
    else { this.first = what; if (this.want !== 'all') this.setWant([...new Set([...(this.want || []), what])]); }
    if (!navigator.onLine) { this.render(); return toast('Sem internet agora. O download começa quando ela voltar.', 5000); }
    if (!this.token()) return this.login(); // na volta do Google o download começa sozinho
    if (this.busy) toast(this.getting ? 'Essa música é a próxima a baixar' : 'O download começa em instantes');
    else this.pump();
  },
  downloadSong(id) { return this.ask('songs/' + id); },
  stopGet() { this.setWant(null); this.first = ''; this.render(); toast('Download parado. O que já baixou continua aqui.', 4000); },
  async fetchPcm(f) {
    for (let n = 1; ; n++) {
      try { return this.unwav(await (await this.req(`drive/v3/files/${f.id}?alt=media`)).arrayBuffer()); } catch (e) {
        if (e.login || (e.status && e.status < 500 && e.status !== 429) || n >= 4) throw e;
        await this.wait(1500 * n);
      }
    }
  },
  async holdScreen() { // tela acesa enquanto baixa: com ela apagada o iPhone corta a internet do app
    try { if (this.getting && !this.lock && navigator.wakeLock && document.visibilityState === 'visible') { this.lock = await navigator.wakeLock.request('screen'); this.lock.addEventListener('release', () => { this.lock = null; }); } } catch (e) { /* sem suporte */ }
  },
  async pump() {
    if (this.busy || !this.ready || !this.on || this.otherTab || E.playing || !this.token() || !navigator.onLine || !this.queue().length) return;
    this.busy = this.getting = true; this.err = ''; this.say('Preparando o download…'); this.holdScreen();
    const missing = []; let ok = 0, last = '', stop = false;
    try {
      await this.list();
      for (;;) {
        const q = this.queue(); if (!q.length) break;
        if (E.playing) { toast('Download pausado enquanto a música toca'); stop = true; break; }
        const a = q[0], f = this.pcm.get(a.pid);
        if (!f) { this.bad.add(a.pid); missing.push(a); continue; }
        this.say(`Baixando ${ok + 1} de ${ok + q.length}: ${a.dirName} · ${a.name}`);
        let w;
        try { w = await this.fetchPcm(f); } catch (e) {
          if (e.login || e.net || !navigator.onLine || !e.status && !/áudio/i.test(e.message)) throw e;
          this.bad.add(a.pid); this.err = `Não consegui baixar "${a.name}" de ${a.dirName}: ${e.message}`; continue; // uma pista ruim não para as outras
        }
        await DB.put('pcm', { id: a.pid, ...w }); w = null; ok++; this.fails = 0; last = a.dirName;
        const s = a.doc.startsWith('songs/') && songById(a.doc.slice(6));
        if (s && !this.missing(s).length) {
          if (this.first === a.doc) this.first = '';
          if ($('#view-musicas').classList.contains('active') && !draft) renderSongList();
          if (E.song && E.song.id === s.id && !E.playing) await loadSong(E.song, State.curIndex);
        }
      }
    } catch (e) {
      stop = true;
      if (e.name === 'QuotaExceededError') { this.setWant(null); e = new Error('Sem espaço neste aparelho. Libere espaço no iPhone e toque em Baixar de novo.'); }
      else if (!e.login) { this.fails++; this.retryAt = Date.now() + Math.min(300, 15 * this.fails) * 1000; e = new Error(e.net || e.name === 'TypeError' ? 'A internet falhou no meio do download. O app continua sozinho de onde parou.' : 'O download parou: ' + e.message); }
      this.fail(e); toast(this.err, 7000);
    }
    this.busy = this.getting = false; this.msg = '';
    if (this.lock) { this.lock.release().catch(() => {}); this.lock = null; }
    if (ok) PadBank.cache.clear();
    if (!stop) {
      this.setWant(null); this.first = '';
      if (missing.length) { const n = missing.length, m = [...new Set(missing.map((a) => a.dirName))]; this.err = `${n} ${n === 1 ? 'pista ainda não está' : 'pistas ainda não estão'} no Drive (${m.join(', ')}). Abra o app no outro aparelho e toque em Sincronizar.`; toast(this.err, 8000); }
      else if (ok && !this.err) toast(this.toGet().length ? `${last} pronta para tocar sem internet` : 'Tudo baixado, pronto para tocar sem internet', 4000);
    }
    if ($('#view-musicas').classList.contains('active') && !draft) renderSongList();
    this.render();
    if (!stop && this.sendLater) { this.sendLater = false; this.run(true); }
  },

  /* ---------- cópias das edições (sem o áudio) ---------- */
  snapDocs() { return Merge.copy({ songs: State.songs, setlists: State.setlists, pads: PadBank.sets }); },
  async snapshot(why, docs, force) {
    // guarda a primeira de todas e as 5 mais novas; no máximo uma automática por hora (menos quando algo vai sair daqui)
    const last = this.snaps[this.snaps.length - 1];
    if (docs && !force && last && Date.now() - last.at < 3600e3) return;
    this.snaps.push({ at: Date.now(), why, docs: docs || this.snapDocs() });
    while (this.snaps.length > 6) this.snaps.splice(1, 1);
    await this.kvPut({ snaps: this.snaps });
  },
  openSnaps() {
    if (!this.snaps.length) return toast('Ainda não há cópias guardadas');
    const rows = this.snaps.map((s, i) => ({ id: String(i), label: s.why, meta: new Date(s.at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) })).reverse();
    openPickList('Voltar a uma cópia', rows, async (i) => {
      const s = this.snaps[+i];
      if (!this.idle() || this.busy) return toast('Pare a música e feche as edições abertas antes');
      if (!confirm('Voltar volumes, partes, arranjos, tons e setlists para como estavam nessa cópia? As edições de agora também ficam guardadas numa cópia.')) return;
      const docs = Merge.copy(s.docs);
      await this.snapshot('Antes de voltar a uma cópia');
      const res = { changed: [], removed: [] };
      for (const kind of this.KINDS) for (const b of docs[kind] || []) {
        const o = this.arr(kind).find((x) => x.id === b.id);
        if (o) { this.assign(o, b); res.changed.push({ kind, o, tracksChanged: kind === 'songs' }); }
        else { this.arr(kind).push(b); res.changed.push({ kind, o: b, isNew: true }); }
      }
      for (const c of res.changed) await this.rawPut(c.kind, c.o);
      this.refresh(res); toast('Pronto, voltou à cópia'); this.kick();
    });
  },

  /* ---------- mesma coisa mudada nos dois aparelhos ---------- */
  groupOf(k) {
    if (/^tracks\/[^/]+\/name$/.test(k)) return 'Nome das pistas';
    if (k.startsWith('tracks/')) return 'Mixer';
    if (k.startsWith('arrs/')) return 'Arranjo';
    if (k.startsWith('keys/')) return 'Pads';
    return { markers: 'Partes', songIds: 'Ordem das músicas', bpm: 'BPM e compasso', beats: 'BPM e compasso', countIn: 'BPM e compasso', clickOffset: 'BPM e compasso', clickGen: 'BPM e compasso', key: 'Tom', name: 'Nome', notes: 'Anotações' }[k] || 'Outros ajustes';
  },
  groups() {
    const g = new Map();
    for (const ck of Object.keys(this.conf)) {
      const c = this.conf[ck], pair = [c.win.d, c.lose.d].sort(), id = [c.key, this.groupOf(c.k), ...pair].join('|');
      if (!g.has(id)) g.set(id, { id, key: c.key, title: this.groupOf(c.k), pair, items: [] });
      g.get(id).items.push({ ck, ...c });
    }
    return [...g.values()];
  },
  valueText(key, k, v) {
    const f = this.F.get(key), [a, id, q] = k.split('/');
    if (v === undefined) return 'vazio';
    if (k === 'markers') return `${v.length} partes: ` + [...v].sort((x, y) => x.t - y.t).slice(0, 4).map((m) => `${m.name} ${fmt(m.t)}`).join(', ') + (v.length > 4 ? '…' : '');
    if (k === 'songIds') return v.length + ' músicas: ' + v.slice(0, 4).map((i) => (songById(i) || { name: '?' }).name).join(', ') + (v.length > 4 ? '…' : '');
    if (a === 'tracks') {
      const nm = f[`tracks/${id}/name`] ? f[`tracks/${id}/name`].v : 'Pista';
      if (q === 'vol') return `${nm} no PA: ${faderDb(+v)} dB`;
      if (q === 'vf') return `${nm} no fone: ${faderDb(+v)} dB`;
      if (q === 'mute') return `${nm}: ${v ? 'mudo' : 'com som'}`;
      if (q === 'pan') return `${nm}: pan ${panLabel(+v)}`;
      if (q === 'out') return `${nm}: saída ${OUT_LABEL[v] || 'padrão'}`;
      return `${nm}: ${typeof v === 'object' ? 'outro ajuste' : v}`;
    }
    if (a === 'arrs') { const nm = f[`arrs/${id}/name`] ? f[`arrs/${id}/name`].v : 'Versão'; return q === 'items' ? `${nm}: ${v.length} partes` : `Nome: ${v}`; }
    const M = { mVsVol: 'VS · PA', mVsFoneVol: 'VS · FONE', mFoneVol: 'FONE', mClickVol: 'Click gerado', mCueVol: 'Guia voz' }[k];
    if (M) return `${M}: ${faderDb(+v)} dB`;
    if (k === 'mClickOut') return `Click gerado: saída ${OUT_LABEL[v] || 'padrão'}`;
    const L = { bpm: 'BPM', beats: 'Tempos', countIn: 'Contagem', clickOffset: '1º tempo', clickGen: 'Click gerado', key: 'Tom', name: 'Nome', notes: 'Anotações' }[k] || k;
    return `${L}: ${typeof v === 'boolean' ? (v ? 'sim' : 'não') : typeof v === 'object' ? 'ajuste' : v}`;
  },
  devName(d) { const n = this.meta.names[d] || 'Outro aparelho'; return d === this.meta.dev ? `${n} (este)` : n; },
  openConflicts() {
    const gs = this.groups(), box = $('#sync-conf');
    if (!gs.length) { $('#sync-sheet').classList.add('hidden'); return; }
    box.innerHTML = gs.map((g) => {
      const nm = this.F.get(g.key).name;
      const opt = (d) => `<button class="sy-opt" data-g="${esc(g.id)}" data-d="${esc(d)}"><b>${esc(this.devName(d))}</b>${g.items.slice(0, 5).map((c) => `<span>${esc(this.valueText(c.key, c.k, (c.win.d === d ? c.win : c.lose).v))}</span>`).join('')}${g.items.length > 5 ? `<span>e mais ${g.items.length - 5}</span>` : ''}</button>`;
      return `<div class="sy-g"><div class="sy-t"><b>${esc(nm ? nm.v : '')}</b> · ${esc(g.title)}</div><div class="sy-opts">${g.pair.map(opt).join('')}</div></div>`;
    }).join('');
    $('#sync-sheet').classList.remove('hidden');
  },
  async choose(gid, d) {
    const g = this.groups().find((x) => x.id === gid); if (!g) return;
    if (this.busy) return toast('Aguarde a sincronização terminar');
    if (!this.idle()) return toast('Pare a música e feche as edições abertas antes');
    // edições feitas agora mesmo entram antes da escolha
    const st0 = this.stamp(), f = this.F.get(g.key), [kind, id] = g.key.split('/'), cur = this.arr(kind).find((x) => x.id === id);
    if (cur) Merge.localChanges(kind, f, cur, st0, this.meta.dev);
    const st = this.stamp();
    for (const c of g.items) {
      const pick = c.win.d === d ? c.win : c.lose, old = f[c.k] && f[c.k].v, n = { s: st, p: Math.max(f[c.k].s, c.win.s, c.lose.s), d: this.meta.dev };
      if (pick.v !== undefined) n.v = Merge.copy(pick.v);
      f[c.k] = n;
      if (c.k === 'markers') Merge.relink(f, old, n.v);
      delete this.conf[c.ck];
    }
    const res = this.writeLocal();
    await this.persist(res, new Set([g.key]));
    this.refresh(res); this.openConflicts(); this.render(); this.kick();
  },

  /* ---------- sozinho, em segundo plano ---------- */
  kick() { clearTimeout(this.kickT); this.kickT = setTimeout(() => this.run(false), 4000); },

  /* ---------- tela ---------- */
  render() {
    if (!this.meta) return;
    const pill = $('#sync-pill'), st = $('#sync-status'); if (!pill) return;
    const n = this.groups().length, tk = !!this.token(), send = this.on && this.listed ? this.toSend().length : 0, get = this.on ? this.toGet().length : 0;
    const hhmm = this.meta.at ? new Date(this.meta.at).toLocaleString('pt-BR', Date.now() - this.meta.at < 72e6 ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    let t, cls = '';
    if (this.otherTab) t = 'App aberto em outra aba';
    else if (!this.on) t = 'Conectar ao Drive';
    else if (this.busy) { t = /áudio|Baixando/.test(this.msg) ? this.msg.replace(/:.*$/, '') : 'Sincronizando…'; cls = 'busy'; }
    else if (n) { t = `${n} ${n === 1 ? 'escolha pendente' : 'escolhas pendentes'}`; cls = 'warn'; }
    else if (!tk) { t = this.want ? 'Entrar no Google para continuar o download' : 'Tocar para sincronizar'; cls = 'warn'; }
    else if (this.err) { t = get ? `Faltam ${get} pistas · tocar para baixar` : 'Não sincronizou'; cls = 'warn'; }
    else if (get) { t = get === 1 ? 'Falta 1 pista · tocar para baixar' : `Faltam ${get} pistas · tocar para baixar`; cls = 'warn'; }
    else if (send) { t = `Enviar ${send} ${send === 1 ? 'pista' : 'pistas'}`; cls = 'warn'; }
    else { t = hhmm ? 'Sincronizado ' + hhmm : 'Sincronizar'; cls = 'ok'; }
    pill.className = 'sync-pill ' + cls;
    pill.querySelector('span').textContent = t;
    const names = State.songs.map((s) => plain(s.name).trim()), dup = [...new Set(names.filter((x, i) => names.indexOf(x) !== i))].map((x) => State.songs.find((s) => plain(s.name).trim() === x).name);
    st.innerHTML = this.otherTab ? 'O Meu VS está aberto em outra aba. Só uma sincroniza por vez.' : !this.on
      ? 'Suas músicas e edições ficam iguais no celular e no computador. A primeira sincronização <b>só junta</b>: não apaga nada, e o app guarda uma cópia das edições antes.'
      : `Conta: <b>${esc(this.meta.acct)}</b>${this.free !== null ? ` · livre: <b>${(this.free / 1e9).toFixed(1).replace('.', ',')} GB</b>` : ''}<br>` +
        (this.busy ? esc(this.msg) + (this.getting ? '<br>Deixe o app aberto e a tela acesa até terminar.' : '') : this.err ? `<span class="warnc">${esc(this.err)}</span>` : hhmm ? `Última sincronização: ${hhmm}` : 'Ainda não sincronizou') +
        (!tk && !this.busy ? '<br><span class="warnc">O acesso do Google venceu.</span> Toque em Sincronizar para renovar.' : '') +
        (send ? `<br>${send} ${send === 1 ? 'pista' : 'pistas'} para enviar` : '') + (get ? `<br>${get} ${get === 1 ? 'pista' : 'pistas'} do Drive para baixar neste aparelho` : '') +
        (dup.length ? `<br><span class="warnc">Com o mesmo nome:</span> ${esc(dup.join(', '))}. Confira qual está certa e exclua a outra.` : '');
    $('#sync-go').textContent = this.on ? 'Sincronizar agora' : 'Conectar ao Google Drive';
    $('#sync-go').disabled = this.busy || this.otherTab;
    $('#sync-conf-btn').classList.toggle('hidden', !n); $('#sync-conf-btn').textContent = `Resolver ${n} ${n === 1 ? 'escolha' : 'escolhas'}`;
    $('#sync-all').classList.toggle('hidden', !get); $('#sync-all').disabled = this.busy && !this.getting; $('#sync-all').textContent = this.getting ? 'Parar download' : 'Baixar tudo que falta';
    $('#sync-snap').classList.toggle('hidden', !this.snaps.length);
    $('#sync-off').classList.toggle('hidden', !this.on); $('#sync-acct').classList.toggle('hidden', !this.on);
  },
  tap() {
    if (this.busy || this.otherTab || !this.ready) return;
    if (!this.on || !this.token()) this.login(); else this.run(true);
  },
  badge(s) {
    const m = this.on ? this.missing(s).length : 0;
    return m ? `<span class="cat-dl" title="Áudio no Drive">↓ Baixar</span>` : '';
  },
};
Sync.back = Sync.readReturn();

/* ---------- ligação com o resto do app ---------- */
// guarda e apaga continuam iguais; aqui o app só fica sabendo que algo mudou
Sync.rawPut = DB.put; Sync.rawDel = DB.del;
DB.put = async (store, v) => {
  const r = await Sync.rawPut(store, v);
  if (store === 'pcm') Sync.have.add(v.id);
  if (Sync.KINDS.includes(store)) Sync.kick();
  return r;
};
DB.del = async (store, id) => {
  const r = await Sync.rawDel(store, id);
  if (store === 'pcm') Sync.have.delete(id);
  if (Sync.KINDS.includes(store) && Sync.F.has(store + '/' + id)) { Sync.meta.dels[store + '/' + id] = 1; await Sync.saveMeta().catch(() => {}); Sync.kick(); }
  return r;
};
const syncLoad = E.load;
E.load = async function (song) {
  const r = await syncLoad.call(E, song);
  const m = Sync.on ? Sync.missing(song).length : 0;
  if (m) toast(`Faltam ${m} ${m === 1 ? 'pista' : 'pistas'} de "${song.name}" neste aparelho. Baixe na aba Músicas.`, 6000);
  return r;
};
// tocar numa música sem áudio aqui: baixa em vez de abrir vazia
$('#song-list').addEventListener('click', (e) => {
  const o = e.target.closest('[data-open]'), s = o && songById(o.dataset.open);
  if (!s || !Sync.on || !Sync.missing(s).length) return;
  e.stopImmediatePropagation(); e.preventDefault();
  Sync.downloadSong(s.id);
}, true);
const askAll = () => {
  const l = Sync.toGet(); if (!l.length) return;
  const b = l.reduce((a, x) => a + (+((Sync.pcm.get(x.pid) || {}).size) || 0), 0);
  if (confirm(`Baixar ${l.length} ${l.length === 1 ? 'pista' : 'pistas'}${b ? ` (${mb(b)})` : ''}? Prefira o Wi-Fi e deixe o app aberto.`)) Sync.ask('all');
};
$('#sync-pill').addEventListener('click', () => {
  if (Sync.busy || Sync.otherTab) return;
  if (Sync.on && Sync.groups().length) Sync.openConflicts();
  else if (Sync.on && Sync.want) Sync.ask(Sync.want === 'all' ? 'all' : Sync.want[0]);
  else if (Sync.on && Sync.token() && Sync.toGet().length) askAll();
  else if (!Sync.on || Sync.err) { showView('ajustes'); $('#sync-panel').scrollIntoView({ block: 'start' }); } else Sync.tap();
});
$('#sync-go').addEventListener('click', () => Sync.tap());
$('#sync-all').addEventListener('click', () => { if (Sync.getting) Sync.stopGet(); else askAll(); });
$('#sync-conf-btn').addEventListener('click', () => Sync.openConflicts());
$('#sync-snap').addEventListener('click', () => Sync.openSnaps());
$('#sync-off').addEventListener('click', () => Sync.disconnect());
$('#sync-acct').addEventListener('click', () => Sync.login(true));
$('#sync-conf').addEventListener('click', (e) => { const b = e.target.closest('.sy-opt'); if (b) Sync.choose(b.dataset.g, b.dataset.d); });
$('#sync-close').addEventListener('click', () => $('#sync-sheet').classList.add('hidden'));
document.addEventListener('pointerdown', () => { Sync.touching = true; }, true);
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => { Sync.touching = false; }, true);
document.addEventListener('visibilitychange', () => { Sync.touching = false; if (document.visibilityState === 'visible') { Sync.retryAt = 0; Sync.holdScreen(); Sync.run(false); } });
window.addEventListener('online', () => { Sync.retryAt = 0; Sync.run(false); });
setInterval(() => { if (document.visibilityState === 'visible') { if (Sync.on && !E.playing) Sync.run(false); else Sync.render(); } }, 20000);
(async () => {
  while (!State.ready) await Sync.wait(60);
  try { await Sync.start(); } catch (e) { console.error('sync', e); }
})();
