/* The Counter Desk: optional account + sync.
   Everything here is a bolt-on. With no account the desk behaves exactly as before: it lives in this
   browser and in the files you save. Signing in adds one thing: a copy of the desk kept under your
   account, so it follows you to other devices. If the server has accounts switched off (or the page was
   opened as a plain file), none of this appears.

   Rules it follows:
   - Local always wins offline. Edits are saved here first, and pushed to the account when there is a connection.
   - Nothing is overwritten silently. If this device and the account disagree, you are asked which to keep,
     and a checkpoint is taken before anything local is replaced. */
(function () {
  'use strict';
  if (window.__acct) return; window.__acct = true;

  var SK = 'counterdesk.sync';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };

  /* ---------- state kept between visits (this browser only) ---------- */
  var st = (function () { try { return JSON.parse(localStorage.getItem(SK)) || {}; } catch (e) { return {}; } })();
  function saveSt() { try { localStorage.setItem(SK, JSON.stringify(st)); } catch (e) {} }
  // st = { email, base (account version last seen), pending (local edits not yet sent), paused, lastSync }

  var available = false;        // does the server have accounts switched on?
  var user = null;              // { email } when signed in
  var status = 'idle';          // idle | syncing | synced | offline | paused | error | toolarge
  var busy = false, applying = false, pushTimer = null, retryTimer = null, lastFocus = null;
  var view = 'auth', mode = 'signin', conflict = null, notice = '';

  /* ---------- talking to the server ---------- */
  function api(method, path, body) {
    var opt = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, data: d }; });
    }).catch(function () { return { ok: false, status: 0, data: {} }; });
  }

  /* ---------- helpers on the desk ---------- */
  function filled(m) {            // a map with at least one value that is not empty
    return Object.keys(m || {}).some(function (k) {
      var v = m[k];
      return Array.isArray(v) ? v.length > 0 : (v && typeof v === 'object') ? Object.keys(v).length > 0 : !!v;
    });
  }
  function hasContent(o) {
    if (!o) return false;
    return filled(o.counters) || filled(o.hold) || filled(o.log) || filled(o.evidence) ||
      (o.events || []).length > 0 || (o.extra || []).length > 0;
  }
  function countersOf(o) {
    var c = (o && o.counters) || {};
    return Object.keys(c).filter(function (k) { return c[k] && Object.keys(c[k]).length; }).length;
  }
  function when(ms) { return ms ? new Date(ms).toLocaleString() : 'never'; }
  function say(m) { try { toast(m); } catch (e) {} }

  /* ---------- the chip in the header, and the card in section 09 ---------- */
  var LABEL = { idle: 'signed in', syncing: 'syncing…', synced: 'synced', offline: 'offline', paused: 'paused', error: 'retrying', toolarge: 'too large' };
  function draw() {
    var chip = $('acctChip'); if (!chip) return;
    chip.style.display = (available || st.email) ? '' : 'none';
    var dot = $('acctDot');
    dot.className = 'dot' + (user && status === 'synced' ? ' ok' : '') + (user && (status === 'syncing' || st.pending) && status !== 'synced' ? ' on' : '');
    $('acctTxt').textContent = user ? LABEL[status] || 'signed in' : 'sign in';
    chip.title = user ? 'Signed in as ' + user.email + '. Click for account options.' : 'Optional. Sign in to keep a copy of your desk in your account.';
    var card = $('acctCard');
    if (card) {
      card.style.display = (available || st.email) ? '' : 'none';
      $('acctCardState').innerHTML = user
        ? 'Signed in as <b>' + esc(user.email) + '</b> &middot; ' + statusSentence()
        : 'Not signed in. Everything still works and stays in this browser.';
      $('acctCardBtn').textContent = user ? 'Account options' : 'Sign in or create an account';
    }
    if ($('acct') && $('acct').classList.contains('open')) render();
  }
  function statusSentence() {
    if (!user) return '';
    if (status === 'syncing') return 'syncing now.';
    if (status === 'offline') return 'offline. Changes are kept here and will be sent when you are back online.';
    if (status === 'paused') return 'sync is paused until you choose which copy to keep.';
    if (status === 'toolarge') return 'this desk is too large to sync. Save it to a file instead.';
    if (status === 'error') return 'could not reach the server, will retry.';
    if (st.pending) return 'changes waiting to be sent.';
    return 'last synced ' + when(st.lastSync) + '.';
  }
  function setStatus(s) { status = s; draw(); }

  /* ---------- the dialog ---------- */
  function ensureDialog() {
    if ($('acct')) return;
    var d = document.createElement('div');
    d.id = 'acct'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'acctT');
    d.innerHTML = '<div class="box" id="acctBox"></div>';
    document.body.appendChild(d);
    d.addEventListener('mousedown', function (e) { if (e.target === d && view !== 'conflict') closeDialog(); });
    document.addEventListener('keydown', function (e) {       // listens on the document so it works wherever focus is
      if (!d.classList.contains('open')) return;
      if (e.key === 'Escape' && view !== 'conflict') { e.preventDefault(); closeDialog(); return; }
      if (e.key !== 'Tab') return;                                // keep Tab inside the dialog
      var f = [].filter.call(d.querySelectorAll('input,button,summary,[tabindex]'), function (n) { return !n.disabled && n.offsetParent !== null; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (!d.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    d.addEventListener('click', onClick);
    d.addEventListener('submit', onSubmit);
  }
  function openDialog(v) {
    ensureDialog();
    lastFocus = document.activeElement;
    if (v) view = v; else view = user ? 'account' : 'auth';
    $('acct').classList.add('open');
    render(true);
  }
  function closeDialog() {
    var d = $('acct'); if (!d) return;
    d.classList.remove('open'); notice = '';
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} }
  }
  function render(focus) {
    var box = $('acctBox'); if (!box) return;
    var keep = {};
    ['acctEmail', 'acctPw', 'acctDelPw'].forEach(function (id) { var el = $(id); if (el) keep[id] = el.value; });
    if (view === 'conflict') box.innerHTML = conflictHtml();
    else if (user) box.innerHTML = accountHtml();
    else box.innerHTML = authHtml();
    Object.keys(keep).forEach(function (id) { if ($(id)) $(id).value = keep[id]; });
    if (focus) {
      var f = (view === 'auth' || !user && view !== 'conflict') ? box.querySelector('input') : box.querySelector('button.pri');
      if (!f) f = box.querySelector('button');
      if (f) f.focus();
    }
  }
  function authHtml() {
    var up = mode === 'signup';
    return '<h2 id="acctT">' + (up ? 'Create an account' : 'Sign in') + '</h2>' +
      '<p class="v">Optional. The desk works without one.</p>' +
      '<div class="tabs" role="tablist">' +
        '<button type="button" role="tab" aria-selected="' + !up + '" data-act="mode-signin" class="' + (!up ? 'on' : '') + '">Sign in</button>' +
        '<button type="button" role="tab" aria-selected="' + up + '" data-act="mode-signup" class="' + (up ? 'on' : '') + '">Create account</button></div>' +
      '<form id="acctForm" novalidate>' +
        '<label class="af"><span>Email</span><input id="acctEmail" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required></label>' +
        '<label class="af"><span>Password' + (up ? ' <em>at least 8 characters</em>' : '') + '</span>' +
          '<span class="pw"><input id="acctPw" type="password" autocomplete="' + (up ? 'new-password' : 'current-password') + '" required minlength="8">' +
          '<button type="button" class="ghost sm" data-act="showpw" aria-label="Show password">Show</button></span></label>' +
        '<p class="err" id="acctErr" role="alert" aria-live="assertive">' + esc(notice) + '</p>' +
        '<div class="row"><button type="button" data-act="close">Not now</button><button type="submit" class="pri" id="acctGo">' + (up ? 'Create account' : 'Sign in') + '</button></div>' +
      '</form>' +
      '<p class="fine">Signing in saves a copy of your desk under your account, so it follows you to your phone and other computers. ' +
        'It is stored on this site&rsquo;s server and is <b>not</b> end-to-end encrypted. ' +
        (up ? 'There is no password reset by email, so keep this password safe. Your desk on this device is not affected if you lose it.' : 'Forgot your password? There is no email reset yet. Your desk on this device is untouched, and you can save it to a file from section 09.') +
      '</p>';
  }
  function accountHtml() {
    return '<h2 id="acctT">Your account</h2>' +
      '<p class="v">' + esc(user.email) + '</p>' +
      '<p class="stat" id="acctStat">' + statusSentence() + '</p>' +
      '<p class="err" id="acctErr" role="alert" aria-live="assertive">' + esc(notice) + '</p>' +
      '<div class="row l"><button type="button" class="pri" data-act="syncnow">Sync now</button><button type="button" data-act="logout">Sign out</button></div>' +
      '<p class="fine">Your whole desk (figures, evidence, holdings, journal, alerts and settings) is kept under this account. AI keys are never sent. ' +
        'Signing out leaves the desk in this browser. To remove it from a shared computer, use &ldquo;Clear everything&rdquo; in section 09.</p>' +
      '<details class="danger-zone"><summary>Delete this account</summary>' +
        '<p class="fine" style="margin-top:8px">This permanently removes the copy stored on the server. The desk in this browser and any files you saved stay as they are.</p>' +
        '<form id="acctDelForm"><label class="af"><span>Confirm with your password</span><input id="acctDelPw" type="password" autocomplete="current-password"></label>' +
        '<div class="row l"><button type="submit" class="dng">Delete my account</button></div></form></details>' +
      '<div class="row"><button type="button" data-act="close">Close</button></div>';
  }
  function conflictHtml() {
    var c = conflict || {}, n = countersOf(DB);
    return '<h2 id="acctT">Which copy do you want to keep?</h2>' +
      '<p class="v">' + (c.first ? 'This device and your account both already hold research.' : 'Your account was changed from another device while this one had its own changes.') + '</p>' +
      '<div class="cmp"><div><b>This device</b><span>' + n + ' counter' + (n === 1 ? '' : 's') + ' with figures</span></div>' +
      '<div><b>Your account</b><span>' + countersOf(c.data) + ' counter' + (countersOf(c.data) === 1 ? '' : 's') + ' with figures<br>saved ' + esc(when(c.updatedAt)) + '</span></div></div>' +
      '<p class="err" id="acctErr" role="alert">' + esc(notice) + '</p>' +
      '<div class="stack"><button type="button" class="pri" data-act="use-cloud">Use my account&rsquo;s copy</button>' +
      '<button type="button" data-act="use-local">Keep this device&rsquo;s copy (replaces the account copy)</button>' +
      '<button type="button" class="ghost" data-act="later">Decide later (pause sync)</button></div>' +
      '<p class="fine">Whichever you choose, a checkpoint of what is on this device is taken first (section 09 &rarr; Checkpoints), so a wrong click can be undone.</p>';
  }

  /* ---------- dialog actions ---------- */
  function onClick(e) {
    var b = e.target.closest('[data-act]'); if (!b) return;
    var a = b.getAttribute('data-act');
    if (a === 'close') closeDialog();
    else if (a === 'mode-signin' || a === 'mode-signup') { mode = a === 'mode-signup' ? 'signup' : 'signin'; notice = ''; render(true); }
    else if (a === 'showpw') { var p = $('acctPw'); var show = p.type === 'password'; p.type = show ? 'text' : 'password'; b.textContent = show ? 'Hide' : 'Show'; b.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); }
    else if (a === 'syncnow') { st.paused = false; saveSt(); notice = ''; reconcile(true); }
    else if (a === 'logout') logout();
    else if (a === 'use-cloud') chooseCloud();
    else if (a === 'use-local') chooseLocal();
    else if (a === 'later') { st.paused = true; saveSt(); view = 'account'; setStatus('paused'); closeDialog(); }
  }
  function onSubmit(e) {
    e.preventDefault();
    if (e.target.id === 'acctForm') submitAuth();
    else if (e.target.id === 'acctDelForm') deleteAccount();
  }
  function setErr(m) { notice = m || ''; var el = $('acctErr'); if (el) el.textContent = notice; }

  function submitAuth() {
    var email = $('acctEmail').value.trim(), pw = $('acctPw').value;
    if (!email || !pw) return setErr('Enter your email and password.');
    if (mode === 'signup' && pw.length < 8) return setErr('Use at least 8 characters for the password.');
    var go = $('acctGo'); go.disabled = true; go.textContent = 'Working…'; setErr('');
    api('POST', mode === 'signup' ? '/api/signup' : '/api/login', { email: email, password: pw }).then(function (r) {
      go.disabled = false; go.textContent = mode === 'signup' ? 'Create account' : 'Sign in';
      if (!r.ok) return setErr(r.status === 0 ? 'You appear to be offline. Signing in needs a connection.' : (r.data.message || 'That did not work. Try again.'));
      var em = r.data.user.email;
      if (st.email !== em) st = { email: em, base: 0, pending: false };   // a different person: start their sync fresh
      st.email = em; st.paused = false; saveSt();
      user = { email: em }; notice = ''; view = 'account';
      closeDialog(); say(mode === 'signup' ? 'Account created' : 'Signed in');
      draw(); reconcile(false);
    });
  }
  function logout() {
    var pend = st.pending ? '\n\nSome recent changes have not reached your account yet. They stay in this browser.' : '';
    if (!confirm('Sign out? Your desk stays in this browser.' + pend)) return;
    api('POST', '/api/logout', {}).then(function () {
      clearTimeout(pushTimer); user = null; st = {}; saveSt(); status = 'idle'; notice = '';
      closeDialog(); draw(); say('Signed out');
    });
  }
  function deleteAccount() {
    var pw = $('acctDelPw').value;
    if (!pw) return setErr('Enter your password to confirm.');
    if (!confirm('Delete your account and its saved copy for good? This cannot be undone.')) return;
    api('POST', '/api/account/delete', { password: pw }).then(function (r) {
      if (!r.ok) return setErr(r.data.message || 'Could not delete the account.');
      clearTimeout(pushTimer); user = null; st = {}; saveSt(); status = 'idle'; notice = '';
      closeDialog(); draw(); say('Account deleted');
    });
  }

  /* ---------- sync ---------- */
  function applyCloud(c) {
    var r = window.inspectFile ? window.inspectFile(c.data) : { fatal: [] };
    if (r.fatal && r.fatal.length) { say('The saved copy could not be read, so nothing was changed'); return false; }
    var before = JSON.stringify(DB);
    applying = true;
    try { window.snapshotSave('syncing from your account'); window.applyLoaded(c.data); }
    catch (e) {                                           // never leave the desk half-replaced
      try { window.applyLoaded(JSON.parse(before)); } catch (e2) {}
      applying = false; st.paused = true; saveSt(); setStatus('paused');
      say('The copy in your account could not be opened, so nothing was changed. Sync is paused.');
      return false;
    }
    finally { applying = false; }
    st.base = c.updatedAt; st.pending = false; st.lastSync = Date.now(); saveSt();
    return true;
  }
  function chooseCloud() {
    if (!conflict) return closeDialog();
    if (applyCloud(conflict)) { st.paused = false; saveSt(); conflict = null; closeDialog(); setStatus('synced'); say('Using your account’s copy'); }
  }
  function chooseLocal() {
    if (!conflict) return closeDialog();
    try { window.snapshotSave('keeping this device over the account copy'); } catch (e) {}
    st.base = conflict.updatedAt; st.paused = false; saveSt();
    var c = conflict; conflict = null;
    pushNow(true).then(function (ok) { if (ok) { closeDialog(); say('Account updated from this device'); } else { conflict = c; setErr('Could not send it just now. Try again.'); } });
  }
  function askConflict(c, first) {
    conflict = { data: c.data, updatedAt: c.updatedAt, first: !!first };
    setStatus('paused'); openDialog('conflict');
  }

  function pushNow(force) {
    if (!user) return Promise.resolve(false);
    clearTimeout(pushTimer);
    var snap = JSON.stringify(DB);
    if (snap.length > 1500000) { setStatus('toolarge'); return Promise.resolve(false); }
    setStatus('syncing');
    return api('PUT', '/api/desk', { data: JSON.parse(snap), base: st.base || 0, force: !!force }).then(function (r) {
      if (r.ok) {
        st.base = r.data.updatedAt; st.lastSync = Date.now();
        if (JSON.stringify(DB) === snap) st.pending = false; else { st.pending = true; schedule(); }
        saveSt(); setStatus(st.pending ? 'syncing' : 'synced'); return true;
      }
      if (r.status === 409) { api('GET', '/api/desk').then(function (g) { if (g.ok) askConflict(g.data, false); else setStatus('error'); }); return false; }
      if (r.status === 401) { sessionEnded(); return false; }
      if (r.status === 413) { setStatus('toolarge'); return false; }
      setStatus(r.status === 0 ? 'offline' : 'error'); retryLater(); return false;
    });
  }
  function schedule() { clearTimeout(pushTimer); pushTimer = setTimeout(function () { if (user && !st.paused && !busy) pushNow(false); }, 3000); }
  function retryLater() { clearTimeout(retryTimer); retryTimer = setTimeout(function () { if (user && st.pending && !st.paused) reconcile(false); }, 30000); }
  function sessionEnded() {
    user = null; status = 'idle'; draw();
    say('Your sign-in ended. Sign in again to keep syncing. Nothing on this device was lost.');
  }
  function localChanged() {
    if (!user || applying) return;
    st.pending = true; saveSt();
    if (st.paused) return;
    if (!navigator.onLine) { setStatus('offline'); return; }
    draw(); schedule();
  }

  /* Bring this device and the account into agreement, asking only when they truly disagree. */
  function reconcile(manual) {
    if (!user || busy) return Promise.resolve();
    if (st.paused && !manual) return Promise.resolve();
    if (!navigator.onLine) { setStatus('offline'); return Promise.resolve(); }
    busy = true; setStatus('syncing');
    return api('GET', '/api/desk').then(function (r) {
      if (r.status === 401) { sessionEnded(); return; }
      if (!r.ok) { setStatus(r.status === 0 ? 'offline' : 'error'); if (st.pending) retryLater(); return; }
      var cloud = r.data, base = st.base || 0, local = DB, localHas = hasContent(local), cloudHas = cloud.data && hasContent(cloud.data);
      if (!cloud.data) {                                   // nothing in the account yet
        if (localHas) return pushNow(false); setStatus('synced'); return;
      }
      if (cloud.updatedAt === base) {                      // account unchanged since we last looked
        if (st.pending) return pushNow(false);
        st.lastSync = st.lastSync || Date.now(); saveSt(); setStatus('synced'); return;
      }
      if (!base) {                                         // first time on this device with this account
        if (!localHas) { if (applyCloud(cloud)) { setStatus('synced'); say('Loaded your desk from your account'); } return; }
        if (!cloudHas) return pushNow(true);
        if (JSON.stringify(window.hydrate(cloud.data)) === JSON.stringify(window.hydrate(local))) { st.base = cloud.updatedAt; st.pending = false; st.lastSync = Date.now(); saveSt(); setStatus('synced'); return; }
        return askConflict(cloud, true);
      }
      if (!st.pending) { if (applyCloud(cloud)) { setStatus('synced'); say('Updated from your account'); } return; }
      return askConflict(cloud, false);                    // both sides changed
    }).then(function () { busy = false; }, function (e) { busy = false; setStatus('error'); try { console.error('sync', e); } catch (x) {} });
  }

  /* ---------- start up ---------- */
  function build() {
    var bar = document.querySelector('.board-in'), ai = $('aiChip');
    if (bar && !$('acctChip')) {
      var c = document.createElement('div');
      c.className = 'chip click'; c.id = 'acctChip'; c.style.display = 'none';
      c.setAttribute('role', 'button'); c.setAttribute('tabindex', '0');
      c.innerHTML = '<span class="dot" id="acctDot"></span>Account <b id="acctTxt">sign in</b>';
      c.addEventListener('click', function () { openDialog(); });
      c.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDialog(); } });
      bar.insertBefore(c, ai || null);
    }
    var card = $('acctCard');
    if (card) {
      card.innerHTML = '<div class="chead"><h3 class="ch">Account &amp; sync <em class="unit">optional</em></h3></div>' +
        '<p style="margin:0 0 12px;font-size:13px;line-height:1.55;color:var(--ink-2)">Sign in to keep a copy of your desk under your account, so it is there on your phone and other computers. ' +
        'Without an account, nothing leaves this browser. The stored copy is not end-to-end encrypted; use &ldquo;Save &amp; lock&rdquo; for a file only you can open.</p>' +
        '<div class="btnrow"><button class="ghost" id="acctCardBtn" type="button">Sign in</button></div>' +
        '<div style="margin-top:10px;font-size:12.5px;color:var(--ink-3)" id="acctCardState"></div>';
      $('acctCardBtn').addEventListener('click', function () { openDialog(); });
    }
  }
  function css() {
    var s = document.createElement('style'); s.id = 'acctCss';
    s.textContent =
      '#acctDot.ok{background:#4fbf8a;box-shadow:0 0 0 3px rgba(79,191,138,.18)}' +
      '#acct{position:fixed;inset:0;z-index:130;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.6);padding:16px}' +
      '#acct.open{display:flex}' +
      '#acct .box{max-width:420px;width:100%;max-height:90vh;overflow:auto;background:var(--card);color:var(--ink);border:1px solid var(--rule);border-radius:14px;padding:22px 24px;box-shadow:0 20px 60px rgba(0,0,0,.5)}' +
      '#acct h2{margin:0 0 2px;font-size:20px}' +
      '#acct .v{color:var(--ink-3);font-size:12.5px;margin:0 0 14px;word-break:break-all}' +
      '#acct .stat{font-size:13.5px;color:var(--ink-2);margin:0 0 10px;line-height:1.5}' +
      '#acct .tabs{display:flex;gap:6px;margin:0 0 14px}' +
      '#acct .tabs button{flex:1;padding:8px 10px;background:transparent;color:var(--ink-2)}' +
      '#acct .tabs button.on{background:var(--paper-2);color:var(--ink);border-color:var(--bottle)}' +
      '#acct label.af{display:block;margin-bottom:12px}' +
      '#acct label.af>span:first-child{display:block;font-size:11.5px;font-weight:600;color:var(--ink-2);margin-bottom:4px}' +
      '#acct label.af em{font-style:normal;color:var(--ink-3);font-weight:400}' +
      '#acct input[type=email],#acct input[type=password],#acct input[type=text]{width:100%;padding:9px 10px;border:1px solid var(--rule);border-radius:var(--r,6px);background:var(--chalk);color:var(--ink);font-family:var(--f-mono);font-size:14px;box-sizing:border-box}' +
      '#acct input:focus{outline:2px solid var(--bottle-lite);outline-offset:1px}' +
      '#acct .pw{display:flex;gap:6px}#acct .pw input{flex:1;min-width:0}#acct .sm{padding:6px 10px;font-size:12px}' +
      '#acct .err{min-height:18px;margin:2px 0 8px;font-size:12.5px;color:var(--brick,#e8705e)}' +
      '#acct .row{display:flex;gap:8px;justify-content:flex-end;margin-top:6px}#acct .row.l{justify-content:flex-start;flex-wrap:wrap}' +
      '#acct .stack{display:flex;flex-direction:column;gap:8px;margin:10px 0}' +
      '#acct .row button,#acct .stack button{padding:9px 16px;border-radius:8px}' +
      '#acct button.pri{background:var(--bottle);border-color:var(--bottle);color:#04120c;font-weight:700}' +
      ':root[data-theme="light"] #acct button.pri{color:#fff}' +
      '#acct button.dng{background:transparent;color:var(--brick,#e8705e);border-color:rgba(232,112,94,.5)}' +
      '#acct .fine{font-size:12px;line-height:1.55;color:var(--ink-3);margin:12px 0 0}' +
      '#acct .cmp{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 10px}' +
      '#acct .cmp div{border:1px solid var(--rule);border-radius:10px;padding:10px 12px;font-size:12.5px;color:var(--ink-2);line-height:1.5}' +
      '#acct .cmp b{display:block;color:var(--ink);font-size:13px;margin-bottom:2px}' +
      '#acct .danger-zone{margin-top:16px;border-top:1px solid var(--rule);padding-top:12px;font-size:13px;color:var(--ink-2)}' +
      '#acct .danger-zone summary{cursor:pointer;color:var(--ink-3)}' +
      '@media print{#acct,#acctChip{display:none!important}}';
    document.head.appendChild(s);
  }

  function hook() {                       // learn about every local save without touching the app's own code
    ['markDirty', 'flush'].forEach(function (n) {
      var f = window[n]; if (typeof f !== 'function') return;
      window[n] = function () { var r = f.apply(this, arguments); try { localChanged(); } catch (e) {} return r; };
    });
  }

  function start() {
    css(); build(); hook();
    api('GET', '/api/me').then(function (r) {
      if (r.status === 0) {                                   // offline, or opened as a file
        if (st.email && location.protocol.indexOf('http') === 0) { available = true; user = { email: st.email }; setStatus('offline'); }
        else draw();
        return;
      }
      if (r.status === 503 || r.status === 404 || !r.ok) { available = false; draw(); return; }
      available = true;
      if (r.data.user) { user = r.data.user; if (st.email !== user.email) st = { email: user.email, base: 0, pending: false }; saveSt(); draw(); reconcile(false); }
      else { if (st.email) { st = {}; saveSt(); say('You were signed out. Your desk is still here.'); } draw(); }
    });
    window.addEventListener('online', function () { if (user) reconcile(false); });
    window.addEventListener('offline', function () { if (user) setStatus('offline'); });
    document.addEventListener('visibilitychange', function () {
      if (!user) return;
      if (document.visibilityState === 'hidden') { if (st.pending && !st.paused && !busy) pushNow(false); }
      else reconcile(false);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
