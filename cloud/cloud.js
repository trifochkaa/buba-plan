/*
 * «Мой планер» — облако: вход через Google и синхронизация между устройствами (Firebase).
 *
 * Модуль подключается при сборке сайта (см. .github/build.py), сам index.html править не нужно.
 * Планер синхронизируется через интерфейс window.bubaCloud.use('db' | 'user' | 'assets' | 'downloads'),
 * который здесь реализован поверх Firebase Auth + Cloud Firestore.
 *
 * Данные: users/{uid}/recs/{id}  — записи планера (JSON в поле j)
 *         users/{uid}/img/{id}   — изображения (base64 в поле b)
 * Изоляция пользователей — правилами Firestore (firestore.rules): читать и писать можно только users/{свой uid}.
 */
(function () {
  'use strict';
  var CFG = window.BUBA_FIREBASE || {};
  if (!CFG.apiKey || !CFG.projectId) {
    console.warn('[cloud] Firebase не настроен (cloud/config.js) — планер работает без облака.');
    return;
  }

  var OWNER_KEY = 'bubacloud.owner';
  var me = document.currentScript && document.currentScript.src;
  var BASE = me ? me.replace(/[^/]*$/, '') : 'cloud/';
  var SDK = CFG.sdkBase || BASE + 'vendor/';
  var IMG_MAX = 700 * 1024; // байт до base64: документ Firestore ≤ 1 МиБ

  /* ---------- загрузка SDK ---------- */
  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = function () { rej(new Error('Не загрузился ' + src)); };
      document.head.appendChild(s);
    });
  }
  var auth, fs, currentUser = null;
  var sdkReady = loadScript(SDK + 'firebase-app-compat.js')
    .then(function () { return Promise.all([loadScript(SDK + 'firebase-auth-compat.js'), loadScript(SDK + 'firebase-firestore-compat.js')]); })
    .then(function () {
      var app = firebase.initializeApp(CFG);
      auth = app.auth();
      fs = app.firestore();
      if (CFG.emulator) { auth.useEmulator('http://' + CFG.emulator.auth); var h = CFG.emulator.firestore.split(':'); fs.useEmulator(h[0], +h[1]); }
      try { fs.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}
      auth.languageCode = 'ru';
      auth.getRedirectResult().catch(showErr);
      auth.onAuthStateChanged(onAuth);
    });
  sdkReady.catch(function (e) { ui.show('error', 'Не удалось загрузить модуль входа. Проверьте интернет и обновите страницу.'); console.error(e); });

  var resolveUser, userReady = new Promise(function (r) { resolveUser = r; });

  /* ---------- вход / выход ---------- */
  function signIn() {
    var p = new firebase.auth.GoogleAuthProvider();
    p.setCustomParameters({ prompt: 'select_account' });
    ui.show('busy');
    auth.signInWithPopup(p).catch(function (e) {
      if (e && /popup-blocked|operation-not-supported|web-storage-unsupported/.test(e.code)) return auth.signInWithRedirect(p);
      throw e;
    }).catch(showErr);
  }
  function showErr(e) {
    if (!e) return;
    var c = e.code || '';
    if (/popup-closed-by-user|cancelled-popup-request/.test(c)) { ui.show('login'); return; }
    var msg = /unauthorized-domain/.test(c) ? 'Этот адрес сайта не разрешён в настройках Firebase (Authentication → Settings → Authorized domains).'
      : /network-request-failed/.test(c) ? 'Нет связи с сервером входа. Проверьте интернет.'
      : 'Не удалось войти: ' + (e.message || c);
    ui.show('login', msg);
    console.error(e);
  }
  async function signOut() {
    var pend = inflight;
    try { pend += ((JSON.parse(localStorage.getItem('bubaplan.v1') || '{}') || {}).q || []).length; } catch (e) {}
    try { pend = Math.max(pend, (await idb(function (d) { return reqP(d.transaction('kv').objectStore('kv').get('imgq')); }) || []).length); } catch (e) {}
    if (pend && !confirm('Ещё не все изменения сохранились в облаке (' + pend + '). Если выйти сейчас, они пропадут. Выйти?')) return;
    ui.show('busy');
    try { await auth.signOut(); } catch (e) {}
    await wipeLocal();
    try { await fs.terminate(); await fs.clearPersistence(); } catch (e) {}
    location.reload();
  }

  /* ---------- локальные данные планера в браузере ---------- */
  function idb(fn) {
    return new Promise(function (res) {
      try {
        var r = indexedDB.open('bubaplan', 1);
        r.onupgradeneeded = function () { var d = r.result; ['kv', 'img'].forEach(function (s) { if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); }); };
        r.onsuccess = function () { var d = r.result; Promise.resolve(fn(d)).then(function (v) { d.close(); res(v); }, function () { d.close(); res(null); }); };
        r.onerror = r.onblocked = function () { res(null); };
      } catch (e) { res(null); }
    });
  }
  function reqP(q) { return new Promise(function (res, rej) { q.onsuccess = function () { res(q.result); }; q.onerror = function () { rej(q.error); }; }); }
  function localCount() {
    var n = 0;
    try { var d = JSON.parse(localStorage.getItem('bubaplan.v1') || 'null'); if (d && d.recs) n = d.recs.length; } catch (e) {}
    return idb(function (d) { return reqP(d.transaction('kv').objectStore('kv').get('state')); }).then(function (s) {
      return Math.max(n, s && s.recs ? s.recs.length : 0);
    });
  }
  // После очистки страница всегда перезагружается; до перезагрузки планер не должен записать данные обратно.
  function freezeLocal() {
    var si = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (String(k).indexOf('bubaplan') === 0) return; return si.call(this, k, v); };
    var put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { if (this.transaction.db.name === 'bubaplan') throw new DOMException('frozen', 'InvalidStateError'); return put.apply(this, arguments); };
  }
  function wipeLocal() {
    freezeLocal();
    var keep = localStorage.getItem(OWNER_KEY);
    try {
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('bubaplan') === 0) localStorage.removeItem(k); });
      if (keep) localStorage.setItem(OWNER_KEY, keep);
    } catch (e) {}
    return idb(function (d) {
      var t = d.transaction(['kv', 'img'], 'readwrite');
      t.objectStore('kv').clear(); t.objectStore('img').clear();
      return new Promise(function (r) { t.oncomplete = t.onerror = t.onabort = r; });
    });
  }

  /* Первое подключение устройства к аккаунту и смена пользователя */
  async function prepareDevice(u) {
    var owner = localStorage.getItem(OWNER_KEY);
    if (owner === u.uid) return true;
    if (owner && owner !== u.uid) { // в браузере данные другого пользователя — удаляем
      await wipeLocal(); localStorage.setItem(OWNER_KEY, u.uid); location.reload(); return false;
    }
    var local = await localCount();
    if (!local) { localStorage.setItem(OWNER_KEY, u.uid); return true; }
    var remote;
    try { remote = !(await recsRef(u.uid).limit(1).get({ source: 'server' })).empty; }
    catch (e) { ui.show('login', 'Нет связи с облаком. Проверьте интернет и обновите страницу.'); return false; }
    if (!remote) { // аккаунт пустой — переносим в облако то, что есть в этом браузере
      localStorage.setItem('bubaplan.synced', 'false'); localStorage.setItem(OWNER_KEY, u.uid); return true;
    }
    var choice = await ui.ask(local);
    if (choice === 'cloud') { await wipeLocal(); localStorage.setItem(OWNER_KEY, u.uid); location.reload(); return false; }
    localStorage.setItem('bubaplan.synced', 'false'); localStorage.setItem(OWNER_KEY, u.uid); return true; // объединить
  }

  async function onAuth(u) {
    currentUser = u;
    if (!u) { ui.show('login'); return; }
    ui.show('busy');
    if (!(await prepareDevice(u))) return;
    ui.hide(); ui.account(u); resolveUser(u);
  }

  /* ---------- Firestore ---------- */
  function recsRef(uid) { return fs.collection('users').doc(uid).collection('recs'); }
  function imgRef(uid) { return fs.collection('users').doc(uid).collection('img'); }
  function enc(id) { return String(id).replace(/%/g, '%25').replace(/\//g, '%2F'); }
  function dec(id) { return id.replace(/%2F/g, '/').replace(/%25/g, '%'); }
  function mapErr(e) {
    var c = e && e.code;
    var x = new Error(e && e.message || String(e));
    x.code = c === 'invalid-argument' ? 'invalid_argument' : c === 'resource-exhausted' ? 'quota_exceeded' : c;
    throw x;
  }
  function wrapDoc(d) {
    return { id: dec(d.id), data: function () { var v = d.data() || {}; try { return JSON.parse(v.j); } catch (e) { return {}; } } };
  }
  var inflight = 0;
  function track(p) { inflight++; return p.then(function (v) { inflight--; return v; }, function (e) { inflight--; throw e; }); }
  function wrapSnap(s) {
    try { s.docChanges().forEach(function (c) { if (c.type !== 'removed') scanIds((c.doc.data() || {}).j); }); pump(); } catch (e) {}
    return {
      metadata: s.metadata, size: s.size, empty: s.empty,
      docs: s.docs.map(wrapDoc),
      docChanges: function () { return s.docChanges().map(function (c) { return { type: c.type, doc: wrapDoc(c.doc) }; }); }
    };
  }
  function makeCollection() {
    var ref = recsRef(currentUser.uid);
    return {
      doc: function (id) {
        var d = ref.doc(enc(id));
        return {
          set: function (o) { return track(d.set({ j: JSON.stringify(o), u: (o && o.u) || Date.now() }).catch(mapErr)); },
          delete: function () { return track(d.delete().catch(mapErr)); }
        };
      },
      onSnapshot: function (next, err) {
        return ref.onSnapshot({ includeMetadataChanges: true }, function (s) { next(wrapSnap(s)); }, function (e) { console.error('[cloud]', e); if (err) err(e); });
      }
    };
  }

  /* ---------- изображения ---------- */
  function b64(blob) { return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result).split(',')[1]); }; r.onerror = rej; r.readAsDataURL(blob); }); }
  function unb64(s, type) { var bin = atob(s), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], { type: type || 'image/jpeg' }); }
  async function shrink(blob) {
    if (blob.size <= IMG_MAX || !/^image\/(jpeg|png|webp|gif|heic)/.test(blob.type || 'image/jpeg')) return blob;
    var bmp = await createImageBitmap(blob);
    var steps = [[1600, .82], [1280, .78], [1024, .72], [800, .66], [640, .6]];
    for (var i = 0; i < steps.length; i++) {
      var k = Math.min(1, steps[i][0] / Math.max(bmp.width, bmp.height));
      var c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      var out = await new Promise(function (r) { c.toBlob(r, 'image/jpeg', steps[i][1]); });
      if (out && out.size <= IMG_MAX) return out;
    }
    var e = new Error('изображение слишком большое'); e.code = 'unsupported_type'; throw e;
  }
  var imgCache = new Map();
  function getImg(id) {
    if (imgCache.has(id)) return imgCache.get(id);
    var p = userReady.then(function (u) { return imgRef(u.uid).doc(enc(id)).get(); })
      .then(function (d) { if (!d.exists) { imgCache.delete(id); return null; } var v = d.data(); return unb64(v.b, v.t); })
      .catch(function () { imgCache.delete(id); return null; });
    imgCache.set(id, p);
    return p;
  }
  var putting = new Map(); // запись, которую облако ещё не подтвердило, второй раз не отправляем
  var assets = {
    put: function (id, blob) {
      if (putting.has(id)) return putting.get(id);
      var p = track((async function () {
        var u = await userReady, b = await shrink(blob);
        await imgRef(u.uid).doc(enc(id)).set({ b: await b64(b), t: b.type || 'image/jpeg', s: b.size, at: Date.now() }).catch(mapErr);
        imgCache.set(id, Promise.resolve(b));
        return { id: id };
      })());
      putting.set(id, p); var done = function () { putting.delete(id); }; p.then(done, done);
      return p;
    },
    upload: async function (blob) {
      var u = await userReady;
      var b = await shrink(blob);
      var id = 'fb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      await imgRef(u.uid).doc(id).set({ b: await b64(b), t: b.type || 'image/jpeg', s: b.size, at: Date.now() }).catch(mapErr);
      imgCache.set(id, Promise.resolve(b));
      return { id: id };
    }
  };
  // планер берёт картинки облака по адресу /_blob/{id} — отдаём их из Firestore
  var ofetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var m = /^(?:https?:\/\/[^/]+)?\/_blob\/([^?#]+)/.exec(url);
    if (m && (url.charAt(0) === '/' || url.indexOf(location.origin + '/_blob/') === 0)) {
      return getImg(decodeURIComponent(m[1])).then(function (b) {
        return b ? new Response(b, { status: 200, headers: { 'Content-Type': b.type } }) : new Response('', { status: 404 });
      });
    }
    return ofetch(input, init);
  };
  // Картинки, добавленные на других устройствах, заранее кладём в память браузера (IndexedDB планера),
  // где планер ищет их в первую очередь, и сразу показываем на странице.
  var want = new Set(), pumping = false;
  function scanIds(text) { var re = /"(fb_[a-z0-9]+)"/g, m; while ((m = re.exec(text || ''))) want.add(m[1]); }
  // запись пришла раньше картинки (её ещё отправляет другое устройство) — спросим ещё раз чуть позже
  var tries = new Map();
  function again(id) { var n = (tries.get(id) || 0) + 1; tries.set(id, n); if (n <= 8) setTimeout(function () { want.add(id); pump(); }, 5000 * n); }
  async function pump() {
    if (pumping || !want.size) return;
    pumping = true;
    try {
      var have = new Set(await idb(function (d) { return reqP(d.transaction('img').objectStore('img').getAllKeys()); }) || []);
      while (want.size) {
        var id = want.values().next().value; want.delete(id);
        if (have.has(id)) continue;
        var b = await getImg(id);
        if (!b) { again(id); continue; }
        await idb(function (d) { var t = d.transaction('img', 'readwrite'); t.objectStore('img').put(b, id); return new Promise(function (r) { t.oncomplete = t.onerror = r; }); });
        have.add(id); paint(id, b);
      }
    } finally { pumping = false; if (want.size) setTimeout(pump, 500); }
  }
  function paint(id, b) {
    var u = URL.createObjectURL(b);
    document.querySelectorAll('img[data-img="' + CSS.escape(id) + '"]').forEach(function (im) { im.src = u; im.alt = ''; im.classList.remove('noimg-f'); });
    var bg = document.getElementById('bgx');
    if (bg && bg.style.backgroundImage.indexOf('/_blob/' + id) >= 0) bg.style.backgroundImage = 'url("' + u + '")';
  }

  var downloads = {
    save: function (o) {
      var u = URL.createObjectURL(o.data), a = document.createElement('a');
      a.href = u; a.download = o.filename; a.rel = 'noopener'; a.style.display = 'none';
      document.body.appendChild(a); a.click();
      setTimeout(function () { a.remove(); URL.revokeObjectURL(u); }, 5000);
      return Promise.resolve(true);
    }
  };

  /* ---------- интерфейс, который ожидает планер ---------- */
  window.bubaCloud = {
    use: function (name) {
      if (name === 'downloads') return Promise.resolve(downloads);
      return sdkReady.then(function () {
        if (name === 'db') return { collection: function () { return makeCollection(); } };
        if (name === 'user') return { id: function () { return userReady.then(function (u) { return u.uid; }); } };
        if (name === 'assets') return assets;
        return null;
      });
    }
  };

  /* ---------- экран входа и аккаунт ---------- */
  var ui = (function () {
    var css = '#bcl{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--bg,#F3ECF8);font-family:var(--ff,"Onest"),system-ui,sans-serif;color:var(--ink,#352744)}' +
      '#bcl .c{max-width:380px;width:100%;text-align:center;background:var(--card,#fff);border:1px solid var(--line,#0001);border-radius:24px;padding:32px 24px;box-shadow:0 20px 60px #3527441f}' +
      '#bcl .st{width:44px;height:44px;margin:0 auto 10px;color:var(--p,#68417F)}#bcl h1{font-size:24px;margin:0 0 8px}#bcl p{margin:0 0 20px;opacity:.75;line-height:1.45}' +
      '#bcl .g{display:inline-flex;align-items:center;gap:10px;border:1px solid var(--line,#0002);background:#fff;color:#1f1f1f;border-radius:999px;padding:11px 20px;font:500 15px/1 inherit;cursor:pointer}' +
      '#bcl .g:hover{box-shadow:0 2px 10px #0002}#bcl .b2{display:block;width:100%;margin-top:10px;border:0;border-radius:14px;padding:12px;font:500 15px inherit;cursor:pointer;background:var(--p,#68417F);color:#fff}#bcl .b2.o{background:transparent;color:var(--p,#68417F);border:1px solid var(--line,#0002)}' +
      '#bcl .er{color:#b3261e;font-size:14px;margin-top:14px}#bcl .sp{width:26px;height:26px;border:3px solid #0001;border-top-color:var(--p,#68417F);border-radius:50%;margin:8px auto;animation:bclr 1s linear infinite}@keyframes bclr{to{transform:rotate(1turn)}}' +
      '.bca{display:flex;align-items:center;gap:8px;padding:6px 12px;margin-bottom:4px;font-size:13px}.bca img,.bca .av{width:26px;height:26px;border-radius:50%;flex:none;object-fit:cover}' +
      '.bca .av,.bcm .av{display:inline-flex;align-items:center;justify-content:center;background:var(--p,#68417F);color:#fff;font-weight:600;border-radius:50%;flex:none}.bcm img{border-radius:50%;object-fit:cover}.bca .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.bca button{border:0;background:none;color:var(--p,#68417F);cursor:pointer;padding:2px 4px;font:inherit}.bcm{border:0;background:none;padding:0 4px;margin-left:6px;cursor:pointer;display:inline-flex;flex:none}.bcm img,.bcm .av{width:30px;height:30px}' +
      'html.bcl-lock .shell,html.bcl-lock .bnav,html.bcl-lock .fabf{visibility:hidden}' +
      '.bcp{position:fixed;z-index:999;right:10px;top:56px;background:var(--card2,#fff);border:1px solid var(--line,#0002);border-radius:16px;padding:12px 14px;box-shadow:0 10px 30px #0002;font-size:14px}.bcp button{margin-top:8px;width:100%;border:0;border-radius:10px;padding:9px;background:var(--p,#68417F);color:#fff;font:inherit;cursor:pointer}';
    var star = '<svg class="st" viewBox="0 0 24 24"><path d="M12 2.5l1.7 6.4a2 2 0 0 0 1.4 1.4l6.4 1.7-6.4 1.7a2 2 0 0 0-1.4 1.4L12 21.5l-1.7-6.4a2 2 0 0 0-1.4-1.4L2.5 12l6.4-1.7a2 2 0 0 0 1.4-1.4z" fill="currentColor"/></svg>';
    var gl = '<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
    var el = null, askRes = null, touched = false;
    function esc(s) { return String(s || '').replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
    function addCss() {
      if (!document.getElementById('bcl-css')) { var s = document.createElement('style'); s.id = 'bcl-css'; s.textContent = css; (document.head || document.documentElement).appendChild(s); }
    }
    function root() {
      addCss();
      if (!el) { el = document.createElement('div'); el.id = 'bcl'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); }
      if (!el.isConnected) (document.body || document.documentElement).appendChild(el);
      return el;
    }
    function appName() { try { return localStorage.getItem('bubaplan.appn') || 'Мой планер'; } catch (e) { return 'Мой планер'; } }
    function show(state, msg) {
      touched = true;
      var r = root(), h = '<div class="c">' + star;
      if (state === 'busy') h += '<h1>' + esc(appName()) + '</h1><div class="sp" aria-label="Загрузка"></div>';
      else if (state === 'error') h += '<h1>' + esc(appName()) + '</h1><p>' + esc(msg) + '</p>';
      else if (state === 'ask') h += '<h1>В облаке уже есть данные</h1><p>В этом аккаунте уже сохранён планер, а в этом браузере есть свои записи (' + msg + '). Что сделать?</p>' +
        '<button class="b2" data-k="cloud">Взять данные из облака</button><button class="b2 o" data-k="merge">Объединить с данными этого браузера</button>';
      else h += '<h1>' + esc(appName()) + '</h1><p>Войдите, чтобы планер синхронизировался между устройствами. Ваши записи видите только вы.</p><button class="g" data-k="in">' + gl + 'Войти через Google</button>' + (msg ? '<div class="er">' + esc(msg) + '</div>' : '');
      r.innerHTML = h + '</div>';
      r.onclick = function (e) {
        var b = e.target.closest('[data-k]'); if (!b) return;
        var k = b.getAttribute('data-k');
        if (k === 'in') signIn(); else if (askRes) { var f = askRes; askRes = null; show('busy'); f(k); }
      };
    }
    function hide() { touched = true; document.documentElement.classList.remove('bcl-lock'); if (el) el.remove(); }
    function ask(n) { return new Promise(function (res) { askRes = res; show('ask', n); }); }
    function avatar(u) {
      var n = u.displayName || u.email || '?';
      return u.photoURL ? '<img src="' + esc(u.photoURL) + '" alt="" referrerpolicy="no-referrer">' : '<span class="av">' + esc(n.charAt(0).toUpperCase()) + '</span>';
    }
    function account(u) {
      function put() {
        var name = u.displayName || u.email || 'Аккаунт';
        var sync = document.getElementById('sync');
        if (sync && !document.querySelector('.bca')) {
          var d = document.createElement('div'); d.className = 'bca';
          d.innerHTML = avatar(u) + '<span class="nm" title="' + esc(u.email) + '">' + esc(name) + '</span><button type="button">Выйти</button>';
          d.querySelector('button').onclick = signOut;
          sync.parentNode.insertBefore(d, sync);
        }
        var tm = document.querySelector('.mtop .tmq');
        if (tm && !document.querySelector('.bcm')) {
          var b = document.createElement('button'); b.type = 'button'; b.className = 'bcm'; b.setAttribute('aria-label', 'Аккаунт');
          b.innerHTML = avatar(u);
          b.onclick = function (e) {
            e.stopPropagation();
            var p = document.querySelector('.bcp'); if (p) { p.remove(); return; }
            p = document.createElement('div'); p.className = 'bcp';
            p.innerHTML = '<div><b>' + esc(name) + '</b></div><div style="opacity:.7">' + esc(u.email) + '</div><button type="button">Выйти</button>';
            p.querySelector('button').onclick = signOut;
            document.body.appendChild(p);
            setTimeout(function () { document.addEventListener('click', function f(ev) { if (!p.contains(ev.target)) { p.remove(); document.removeEventListener('click', f); } }); });
          };
          tm.parentNode.insertBefore(b, tm);
        }
        if (!sync && !tm && !document.querySelector('.bcm')) { // разметка планера изменилась — запасной вариант
          var f = document.createElement('div'); f.className = 'bca'; f.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:50;background:var(--card,#fff);border-radius:999px;border:1px solid var(--line,#0002)';
          f.innerHTML = avatar(u) + '<button type="button">Выйти</button>'; f.querySelector('button').onclick = signOut; document.body.appendChild(f);
          f.classList.add('bcm');
        }
      }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', put); else put();
    }
    return { show: show, hide: hide, ask: ask, account: account, lock: function () { addCss(); document.documentElement.classList.add('bcl-lock'); }, first: function () { if (!touched) show('busy'); } };
  })();

  // экран загрузки сразу, чтобы до входа не мелькали данные
  ui.lock();
  if (document.body) ui.first(); else document.addEventListener('DOMContentLoaded', ui.first);
})();
