// Admin inbox: read emails received through Brevo and reply to them.
// Talks to Supabase (see supabase/README.md). Message text is always inserted as plain text, never as HTML.
(function () {
  'use strict';

  var cfg = window.ADMIN_CONFIG || {};
  var $ = function (id) { return document.getElementById(id); };
  var VIEWS = ['setup', 'login', 'denied', 'app'];
  var SECTIONS = ['inbox', 'customers', 'products', 'proformas', 'invoices'];
  var SECTION_TITLE = { inbox: 'Inbox', customers: 'Customers', products: 'Products', proformas: 'Proformas', invoices: 'Invoices' };

  var LIST_COLS = 'id,direction,thread_key,from_name,from_email,reply_to,to_email,subject,snippet,received_at,is_read,archived,attachments,mailbox_id';
  var MSG_COLS = 'id,direction,from_name,from_email,reply_to,to_email,subject,body_text,has_html,attachments,received_at';
  var POLL_MS = 30000;

  var sb = null;
  window.AdminApp = {
    sections: {},
    get sb() { return sb; },
    get role() { return state.role; },
    h: function () { return h.apply(null, arguments); },
    errorText: function (e) { return errorText(e); },
    sessionExpired: function (e) { return sessionExpired(e); },
    signOut: function () { return signOut(); },
    go: function (name, id) { setSection(name); var s = this.sections[name]; if (s && s.openById && id) return s.openById(id); }
  };
  var state = { role: '', mailbox: 'all', boxes: [], tab: 'inbox', onlyUnread: false, q: '', threads: [], activeKey: null, messages: [], drafts: {}, timer: null, signedIn: false };

  // ---------- small helpers ----------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var kids = Array.isArray(arguments[i]) ? arguments[i] : [arguments[i]];
      kids.forEach(function (kid) { if (kid !== null && kid !== undefined && kid !== false) el.append(kid); });
    }
    return el;
  }

  var MAIL_MODE = document.body.classList.contains('adm-mailmode');   // mail.html: the installable mailbox-only app
  var section = 'inbox';
  function setView(id, hidden) { var el = $('view-' + id); if (el) el.hidden = hidden; }

  function show(name) {
    VIEWS.forEach(function (v) { $('view-' + v).hidden = v !== name; });
    $('sign-out').hidden = name !== 'app';
    $('user-email').hidden = name !== 'app';
    $('adm-nav').hidden = name !== 'app' || MAIL_MODE;
    if (name === 'app') setSection(section); else ['customers', 'products', 'proformas', 'invoices'].forEach(function (id) { setView(id, true); });
  }

  // Inbox, Customers, Products: one visible at a time.
  function setSection(name) {
    section = MAIL_MODE || SECTIONS.indexOf(name) === -1 ? 'inbox' : name;
    $('view-app').hidden = section !== 'inbox';
    ['customers', 'products', 'proformas', 'invoices'].forEach(function (id) { setView(id, section !== id); });
    document.querySelectorAll('#adm-nav [data-section]').forEach(function (b) {
      var on = b.getAttribute('data-section') === section;
      b.classList.toggle('is-on', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    $('adm-title').textContent = MAIL_MODE ? 'Mail' : SECTION_TITLE[section];
    var api = window.AdminApp;
    if (section !== 'inbox' && api.sections[section]) api.sections[section].open();
  }

  function fmtShort(iso) {
    var d = new Date(iso), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function fmtLong(iso) { return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
  function fmtSize(n) {
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function setStatus(text, isError) {
    var el = $('reply-status');
    el.textContent = text || '';
    el.classList.toggle('adm-error', !!isError);
  }

  async function errorText(error) {
    try {
      if (error && error.context && typeof error.context.json === 'function') {
        var body = await error.context.json();
        if (body && body.error) return body.error;
      }
    } catch (e) { /* fall through */ }
    return (error && error.message) || 'Something went wrong';
  }

  function sessionExpired(error) {
    return !!error && (error.code === 'PGRST301' || /jwt|token/i.test(error.message || ''));
  }

  // ---------- conversations list ----------
  function buildThreads(rows) {
    var map = new Map();
    rows.forEach(function (r) {
      var t = map.get(r.thread_key);
      if (!t) { t = { key: r.thread_key, rows: [] }; map.set(r.thread_key, t); }
      t.rows.push(r);
    });
    return Array.from(map.values()).map(function (t) {
      var latest = t.rows[0];                      // rows are newest first
      var oldest = t.rows[t.rows.length - 1];
      var firstIn = t.rows.slice().reverse().find(function (r) { return r.direction === 'in'; });
      var who = firstIn ? (firstIn.from_name || firstIn.from_email) : latest.to_email;
      var whoEmail = firstIn ? firstIn.from_email : latest.to_email;
      var subject = oldest.subject || '(no subject)';
      return {
        key: t.key,
        latest: latest,
        subject: subject,
        who: who,
        unread: t.rows.filter(function (r) { return r.direction === 'in' && !r.is_read; }).length,
        count: t.rows.length,
        archived: !!latest.archived,
        mailbox: (t.rows.find(function (r) { return r.mailbox_id; }) || {}).mailbox_id || null,
        attachments: t.rows.some(function (r) { return (r.attachments || []).length > 0; }),
        search: [subject, who, whoEmail, latest.snippet].join(' ').toLowerCase()
      };
    });
  }

  function visibleThreads() {
    var q = state.q.trim().toLowerCase();
    return state.threads.filter(function (t) {
      if ((state.tab === 'archived') !== t.archived) return false;
      if (state.mailbox !== 'all' && t.mailbox !== state.mailbox) return false;
      if (state.onlyUnread && t.unread === 0) return false;
      return !q || t.search.indexOf(q) !== -1;
    });
  }

  function boxName(id) {
    var b = state.boxes.find(function (x) { return x.id === id; });
    return b ? b.name : '';
  }

  // ---------- mailboxes ----------
  function renderBoxControls() {
    var filter = $('mailbox-filter');
    var keep = state.mailbox;
    filter.replaceChildren.apply(filter, [h('option', { value: 'all', text: 'All mailboxes' })].concat(
      state.boxes.map(function (b) { return h('option', { value: b.id, text: b.name + (b.active ? '' : ' (off)') }); })));
    if (keep !== 'all' && !state.boxes.some(function (b) { return b.id === keep; })) keep = state.mailbox = 'all';
    filter.value = keep;

    var from = $('compose-from');
    var chosen = from.value;
    var active = state.boxes.filter(function (b) { return b.active; });
    from.replaceChildren.apply(from, [h('option', { value: '', text: 'Default sender' })].concat(
      active.map(function (b) { return h('option', { value: b.id, text: b.name + ' <' + b.address + '>' }); })));
    if (chosen && active.some(function (b) { return b.id === chosen; })) from.value = chosen;
    else if (keep !== 'all' && active.some(function (b) { return b.id === keep; })) from.value = keep;
    else if (active.length) from.value = active[0].id;

    var list = $('mailbox-list');
    list.replaceChildren.apply(list, state.boxes.map(function (b) {
      return h('li', { class: b.active ? '' : 'is-off' },
        h('span', { class: 'box-info' },
          h('b', { text: b.name }),
          h('span', { class: 'box-addr', text: b.address }),
          h('span', { class: 'box-addr', text: 'Receives at ' + b.inbound_local + '@reply.topsuppliesonline.com' })),
        h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: b.active ? 'Switch off' : 'Switch on',
          onclick: function () { toggleBox(b); } }));
    }));
  }

  async function loadBoxes() {
    var res = await sb.from('mailboxes').select('id,name,address,inbound_local,active').order('created_at', { ascending: true });
    if (res.error) return;
    state.boxes = res.data || [];
    renderBoxControls();
  }

  function setBoxStatus(text, isError) {
    var el = $('mailbox-status');
    el.textContent = text || '';
    el.classList.toggle('adm-error', !!isError);
  }

  function openMailboxes() {
    if (state.activeKey) state.drafts[state.activeKey] = $('reply-text').value;
    state.activeKey = null;
    state.messages = [];
    $('read-empty').hidden = true;
    $('read-body').hidden = true;
    $('compose-form').hidden = true;
    $('team-panel').hidden = true;
    $('mailbox-panel').hidden = false;
    $('view-app').classList.add('is-reading');
    setBoxStatus('');
    $('mailbox-help').textContent = '';
    renderList();
    $('mailbox-title').focus({ preventScroll: true });
  }

  async function createBox(ev) {
    ev.preventDefault();
    var name = $('mailbox-name').value.trim();
    var local = $('mailbox-local').value.trim().toLowerCase();
    if (!name || !local) return setBoxStatus('Fill in the name and the address.', true);
    var button = $('mailbox-create');
    button.disabled = true;
    setBoxStatus('Creating...');
    var res = await sb.functions.invoke('manage-mailbox', { body: { action: 'create', name: name, local: local } });
    button.disabled = false;
    if (res.error) return setBoxStatus(await errorText(res.error), true);
    $('mailbox-name').value = '';
    $('mailbox-local').value = '';
    setBoxStatus('Created ' + res.data.mailbox.address + '.');
    $('mailbox-help').textContent = 'Customers can write to ' + res.data.inbound_address + ' and it lands here. To also receive mail sent to ' +
      res.data.mailbox.address + ', forward that address to ' + res.data.inbound_address + ' in your domain email settings.';
    await loadBoxes();
  }

  async function toggleBox(b) {
    var res = await sb.functions.invoke('manage-mailbox', { body: { action: 'update', id: b.id, active: !b.active } });
    if (res.error) return setBoxStatus(await errorText(res.error), true);
    await loadBoxes();
  }

  // ---------- team (owner only) ----------
  var ROLE_LABEL = { owner: 'Owner', sales: 'Sales', accounting: 'Accounting' };

  function setTeamStatus(text, isError) {
    var el = $('team-status');
    el.textContent = text || '';
    el.classList.toggle('adm-error', !!isError);
  }

  async function loadTeam() {
    var res = await sb.functions.invoke('manage-staff', { body: { action: 'list' } });
    if (res.error) return setTeamStatus(await errorText(res.error), true);
    var me = res.data.me;
    var list = $('team-list');
    list.replaceChildren.apply(list, res.data.members.map(function (m) {
      var select = h('select', { 'aria-label': 'Role of ' + (m.name || m.email) },
        ['owner', 'sales', 'accounting'].map(function (r) { return h('option', { value: r, text: ROLE_LABEL[r], selected: r === m.role }); }));
      select.addEventListener('change', function () { teamAction({ action: 'update', user_id: m.user_id, role: select.value }); });
      return h('li', null,
        h('span', { class: 'box-info' },
          h('b', { text: (m.name || m.email) + (m.user_id === me ? ' (you)' : '') }),
          h('span', { class: 'box-addr', text: m.email })),
        select,
        h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'New password', onclick: function () {
          var pw = window.prompt('New password for ' + (m.name || m.email) + ' (10 characters or more):');
          if (pw) teamAction({ action: 'reset', user_id: m.user_id, password: pw }, 'Password changed.');
        } }),
        m.user_id === me ? null : h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Remove', onclick: function () {
          if (window.confirm('Remove ' + (m.name || m.email) + '? They will no longer be able to sign in.')) teamAction({ action: 'remove', user_id: m.user_id }, 'Removed.');
        } }));
    }));
  }

  async function teamAction(body, okText) {
    var res = await sb.functions.invoke('manage-staff', { body: body });
    if (res.error) { setTeamStatus(await errorText(res.error), true); return loadTeam(); }
    setTeamStatus(okText || 'Saved.');
    await loadTeam();
  }

  async function openTeam() {
    if (state.activeKey) state.drafts[state.activeKey] = $('reply-text').value;
    state.activeKey = null;
    state.messages = [];
    ['read-empty', 'read-body', 'compose-form', 'mailbox-panel'].forEach(function (id) { $(id).hidden = true; });
    $('team-panel').hidden = false;
    $('view-app').classList.add('is-reading');
    setTeamStatus('');
    renderList();
    $('team-title').focus({ preventScroll: true });
    await loadTeam();
  }

  async function createMember(ev) {
    ev.preventDefault();
    var body = { action: 'create', name: $('team-name').value.trim(), email: $('team-email').value.trim(), role: $('team-role').value, password: $('team-password').value };
    if (!body.name || !body.email || !body.password) return setTeamStatus('Fill in every field.', true);
    var button = $('team-create');
    button.disabled = true;
    setTeamStatus('Adding...');
    var res = await sb.functions.invoke('manage-staff', { body: body });
    button.disabled = false;
    if (res.error) return setTeamStatus(await errorText(res.error), true);
    ['team-name', 'team-email', 'team-password'].forEach(function (id) { $(id).value = ''; });
    setTeamStatus('Added ' + body.email + '. Give them the password so they can sign in.');
    await loadTeam();
  }

  function renderList() {
    var list = $('threads');
    var items = visibleThreads();
    list.replaceChildren.apply(list, items.map(function (t) {
      var latest = t.latest;
      var snippet = (latest.direction === 'out' ? 'You: ' : '') + (latest.snippet || '');
      return h('li', null,
        h('button', {
          type: 'button',
          class: 'thr' + (t.unread ? ' is-unread' : '') + (t.key === state.activeKey ? ' is-active' : ''),
          'data-key': t.key,
          onclick: function () { openThread(t.key); }
        },
          h('span', { class: 'thr-top' },
            h('b', { class: 'thr-who', text: t.who }),
            h('time', { datetime: latest.received_at, text: fmtShort(latest.received_at) })),
          h('span', { class: 'thr-subject', text: t.subject }),
          h('span', { class: 'thr-snippet', text: snippet }),
          h('span', { class: 'thr-meta' },
            t.unread ? h('span', { class: 'badge badge-new', text: t.unread + ' new' }) : null,
            t.count > 1 ? h('span', { class: 'badge', text: t.count + ' messages' }) : null,
            t.attachments ? h('span', { class: 'badge', text: 'attachment' }) : null,
            state.mailbox === 'all' && boxName(t.mailbox) ? h('span', { class: 'thr-box', text: boxName(t.mailbox) }) : null)));
    }));

    var empty = $('list-empty');
    empty.hidden = items.length > 0;
    if (!items.length) {
      empty.textContent = state.q || state.onlyUnread ? 'No conversation matches.' : state.tab === 'archived' ? 'Nothing archived.' : 'No emails yet.';
    }

    var unreadThreads = state.threads.filter(function (t) { return !t.archived && t.unread > 0; }).length;
    $('count-inbox').textContent = unreadThreads ? '(' + unreadThreads + ')' : '';
    document.title = (unreadThreads ? '(' + unreadThreads + ') ' : '') + (MAIL_MODE ? 'Mail' : 'Inbox') + ' | TOP Supplies & Infrastructures';
    try {
      if (navigator.setAppBadge) { if (unreadThreads) navigator.setAppBadge(unreadThreads); else navigator.clearAppBadge(); }
    } catch (e) { /* badges are optional */ }
  }

  // A system notification for new mail, while the app is open or running in the background (a real push needs a server).
  function notifyNew(silent, unreadBefore) {
    if (!MAIL_MODE || !silent || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
    var unreadNow = state.threads.reduce(function (n, t) { return n + t.unread; }, 0);
    if (unreadNow <= unreadBefore) return;
    var newest = state.threads.filter(function (t) { return t.unread > 0; })[0];
    if (!newest) return;
    var title = newest.who, body = newest.subject;
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then(function (reg) { return reg.showNotification(title, { body: body, icon: '/assets/img/mail-192.png', tag: 'top-mail-new' }); }).catch(function () {});
    } else {
      try { new Notification(title, { body: body, icon: '/assets/img/mail-192.png' }); } catch (e) { /* ignore */ }
    }
  }

  function setupApp() {
    if (!MAIL_MODE) return;
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () { /* the app works without it */ });
    var btn = $('notify-btn');
    if (btn && 'Notification' in window && Notification.permission === 'default') {
      btn.hidden = false;
      btn.addEventListener('click', function () {
        Notification.requestPermission().then(function () { btn.hidden = true; });
      });
    }
  }

  async function loadList(silent) {
    var res = await sb.from('emails').select(LIST_COLS).order('received_at', { ascending: false }).limit(500);
    if (res.error) {
      if (sessionExpired(res.error)) return signOut();
      if (!silent) $('list-empty').textContent = 'Could not load the emails: ' + res.error.message;
      return;
    }
    var before = state.threads.find(function (t) { return t.key === state.activeKey; });
    var unreadBefore = state.threads.reduce(function (n, t) { return n + t.unread; }, 0);
    state.threads = buildThreads(res.data || []);
    notifyNew(silent, unreadBefore);
    renderList();
    var after = state.threads.find(function (t) { return t.key === state.activeKey; });
    // New message in the conversation that is open: show it without losing what is typed.
    if (after && before && after.latest.id !== before.latest.id) await loadThread(state.activeKey);
  }

  // ---------- one conversation ----------
  function replyTarget() {
    var m = state.messages;
    for (var i = m.length - 1; i >= 0; i--) if (m[i].direction === 'in') return m[i];
    return m[m.length - 1] || null;
  }

  function attachmentButton(msg, index, a) {
    var label = a.name || 'attachment';
    var btn = h('button', { type: 'button', class: 'att', text: label + (a.size ? ' (' + fmtSize(a.size) + ')' : '') });
    btn.addEventListener('click', async function () {
      btn.disabled = true;
      setStatus('Downloading ' + label + '...');
      var res = await sb.functions.invoke('get-attachment', { body: { email_id: msg.id, index: index } });
      btn.disabled = false;
      if (res.error) return setStatus(await errorText(res.error), true);
      setStatus('');
      var url = URL.createObjectURL(new Blob([res.data], { type: a.type || 'application/octet-stream' }));
      var link = h('a', { href: url, download: label });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    });
    return btn;
  }

  function formattedButton(msg, host) {
    var btn = h('button', { type: 'button', class: 'adm-link', text: 'View formatted' });
    btn.addEventListener('click', async function () {
      if (host.firstChild) { host.replaceChildren(); btn.textContent = 'View formatted'; return; }
      var res = await sb.from('emails').select('body_html').eq('id', msg.id).maybeSingle();
      if (res.error || !res.data || !res.data.body_html) return setStatus('No formatted version of this message.', true);
      // Sandboxed: no scripts, no remote images (tracking pixels), links open in a new tab.
      var doc = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'"><base target="_blank">' + res.data.body_html;
      host.replaceChildren(h('iframe', { class: 'msg-frame', sandbox: 'allow-popups allow-popups-to-escape-sandbox', referrerpolicy: 'no-referrer', srcdoc: doc, title: 'Formatted email' }));
      btn.textContent = 'Hide formatted';
    });
    return btn;
  }

  function messageEl(m) {
    var out = m.direction === 'out';
    var frameHost = h('div', { class: 'msg-frame-host' });
    var atts = (m.attachments || []).map(function (a, i) { return attachmentButton(m, i, a); });
    return h('article', { class: 'msg ' + (out ? 'msg-out' : 'msg-in') },
      h('header', { class: 'msg-head' },
        h('b', { text: out ? 'You' : (m.from_name || m.from_email) }),
        h('span', { class: 'adm-muted', text: out ? ' to ' + m.to_email : ' <' + m.from_email + '>' }),
        h('time', { datetime: m.received_at, text: fmtLong(m.received_at) })),
      h('div', { class: 'msg-body', text: m.body_text || '(empty message)' }),
      atts.length ? h('div', { class: 'msg-atts' }, h('span', { class: 'adm-muted', text: 'Attachments: ' }), atts) : null,
      !out && m.has_html ? h('div', { class: 'msg-tools' }, formattedButton(m, frameHost)) : null,
      frameHost);
  }

  function renderThread() {
    var msgs = state.messages;
    if (!msgs.length) return;
    $('read-subject').textContent = msgs[0].subject || '(no subject)';
    var box = $('messages');
    box.replaceChildren.apply(box, msgs.map(messageEl));
    var t = state.threads.find(function (x) { return x.key === state.activeKey; });
    $('archive').textContent = t && t.archived ? 'Move to inbox' : 'Archive';
    var target = replyTarget();
    var to = target ? (target.direction === 'in' ? (target.reply_to || target.from_email) : target.to_email) : '';
    $('reply-to').textContent = to ? 'To: ' + to : '';
    $('reply-text').value = state.drafts[state.activeKey] || '';
  }

  async function loadThread(key) {
    var res = await sb.from('emails').select(MSG_COLS).eq('thread_key', key).order('received_at', { ascending: true });
    if (state.activeKey !== key) return; // another conversation was opened meanwhile
    if (res.error) return setStatus('Could not open this conversation: ' + res.error.message, true);
    var keepDraft = $('reply-text').value;
    state.messages = res.data || [];
    renderThread();
    if (keepDraft) $('reply-text').value = keepDraft;
  }

  // Open a conversation at its newest message, like a mail program.
  function scrollToLatest() {
    var pane = $('read-pane');
    var last = $('messages').lastElementChild;
    if (!last || state.activeKey === null) return;
    var top = last.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
    pane.scrollTop = Math.max(0, top - 100);
  }

  async function openThread(key) {
    if (state.activeKey) state.drafts[state.activeKey] = $('reply-text').value;
    state.activeKey = key;
    state.messages = [];
    setStatus('');
    $('read-empty').hidden = true;
    $('compose-form').hidden = true;
    $('mailbox-panel').hidden = true;
    $('team-panel').hidden = true;
    $('read-body').hidden = false;
    $('view-app').classList.add('is-reading');
    renderList();
    await loadThread(key);
    scrollToLatest();
    $('read-subject').focus({ preventScroll: true });
    var t = state.threads.find(function (x) { return x.key === key; });
    if (t && t.unread) {
      var res = await sb.from('emails').update({ is_read: true }).eq('thread_key', key).eq('is_read', false);
      if (!res.error) { t.unread = 0; renderList(); }
    }
  }

  function closeThread() {
    if (state.activeKey) state.drafts[state.activeKey] = $('reply-text').value;
    state.activeKey = null;
    state.messages = [];
    $('read-body').hidden = true;
    $('compose-form').hidden = true;
    $('mailbox-panel').hidden = true;
    $('team-panel').hidden = true;
    $('read-empty').hidden = false;
    $('view-app').classList.remove('is-reading');
    renderList();
  }

  async function sendReply(ev) {
    ev.preventDefault();
    var text = $('reply-text').value.trim();
    var target = replyTarget();
    if (!target) return;
    if (!text) return setStatus('Write a reply first.', true);
    var button = $('reply-send');
    button.disabled = true;
    setStatus('Sending...');
    var res = await sb.functions.invoke('send-reply', { body: { reply_to_id: target.id, text: text } });
    button.disabled = false;
    if (res.error) return setStatus(await errorText(res.error), true);
    delete state.drafts[state.activeKey];
    $('reply-text').value = '';
    setStatus((res.data && res.data.warning) || 'Sent.');
    await loadThread(state.activeKey);
    await loadList(true);
  }

  // ---------- writing a new email ----------
  function setComposeStatus(text, isError) {
    var el = $('compose-status');
    el.textContent = text || '';
    el.classList.toggle('adm-error', !!isError);
  }

  function openCompose() {
    if (state.activeKey) state.drafts[state.activeKey] = $('reply-text').value;
    state.activeKey = null;
    state.messages = [];
    $('read-empty').hidden = true;
    $('read-body').hidden = true;
    $('mailbox-panel').hidden = true;
    $('team-panel').hidden = true;
    $('compose-form').hidden = false;
    $('view-app').classList.add('is-reading');
    setComposeStatus('');
    renderList();
    $('compose-to').focus();
  }

  async function sendCompose(ev) {
    ev.preventDefault();
    var to = $('compose-to').value.trim();
    var subject = $('compose-subject').value.trim();
    var text = $('compose-text').value.trim();
    if (!to || !subject || !text) return setComposeStatus('Fill in the address, the subject and the message.', true);
    var button = $('compose-send');
    button.disabled = true;
    setComposeStatus('Sending...');
    var res = await sb.functions.invoke('send-reply', { body: { to: to, subject: subject, text: text, mailbox_id: $('compose-from').value || undefined } });
    button.disabled = false;
    if (res.error) return setComposeStatus(await errorText(res.error), true);
    $('compose-to').value = '';
    $('compose-subject').value = '';
    $('compose-text').value = '';
    setComposeStatus('');
    await loadList(true);
    if (res.data && res.data.thread_key) {
      await openThread(res.data.thread_key);
      setStatus(res.data.warning || 'Sent.');
    } else {
      closeThread();
      $('list-empty').hidden = false;
      $('list-empty').textContent = res.data && res.data.warning ? res.data.warning : 'Sent.';
    }
  }

  async function toggleArchive() {
    var t = state.threads.find(function (x) { return x.key === state.activeKey; });
    if (!t) return;
    var res = await sb.from('emails').update({ archived: !t.archived }).eq('thread_key', t.key);
    if (res.error) return setStatus('Could not update: ' + res.error.message, true);
    closeThread();
    await loadList(true);
  }

  // ---------- sign in / out ----------
  async function enter(session) {
    var res = await sb.rpc('is_admin');
    if (res.error || res.data !== true) return show('denied');
    state.signedIn = true;
    $('user-email').textContent = session.user && session.user.email ? session.user.email : '';
    var roleRes = await sb.rpc('my_role');
    state.role = typeof roleRes.data === 'string' ? roleRes.data : '';
    $('team-open').hidden = state.role !== 'owner';
    show('app');
    await loadBoxes();
    await loadList();
    clearInterval(state.timer);
    state.timer = setInterval(function () { if (!document.hidden) loadList(true); }, POLL_MS);
  }

  async function signOut() {
    state.signedIn = false;
    clearInterval(state.timer);
    state.threads = []; state.messages = []; state.activeKey = null; state.drafts = {}; state.boxes = []; state.mailbox = 'all'; state.role = ''; $('team-open').hidden = true; section = 'inbox';
    await sb.auth.signOut();
    document.title = 'Inbox | TOP Supplies & Infrastructures';
    closeThread();
    $('login-password').value = '';
    show('login');
  }

  async function login(ev) {
    ev.preventDefault();
    var err = $('login-error');
    err.hidden = true;
    var button = $('login-button');
    button.disabled = true;
    var res = await sb.auth.signInWithPassword({ email: $('login-email').value.trim(), password: $('login-password').value });
    button.disabled = false;
    if (res.error || !res.data || !res.data.session) {
      err.textContent = 'Wrong email or password.';
      err.hidden = false;
      return;
    }
    await enter(res.data.session);
  }

  // ---------- start ----------
  function init() {
    if (!cfg.supabaseUrl || !cfg.supabaseKey || !window.supabase) return show('setup');
    setupApp();
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });

    $('login-form').addEventListener('submit', login);
    $('sign-out').addEventListener('click', signOut);
    $('denied-out').addEventListener('click', signOut);
    $('reply-form').addEventListener('submit', sendReply);
    $('compose-open').addEventListener('click', openCompose);
    $('mailboxes-open').addEventListener('click', openMailboxes);
    $('mailbox-back').addEventListener('click', closeThread);
    $('team-open').addEventListener('click', openTeam);
    document.querySelectorAll('#adm-nav [data-section]').forEach(function (b) {
      b.addEventListener('click', function () { setSection(b.getAttribute('data-section')); });
    });
    $('team-back').addEventListener('click', closeThread);
    $('team-form').addEventListener('submit', createMember);
    $('mailbox-form').addEventListener('submit', createBox);
    $('mailbox-filter').addEventListener('change', function (e) { state.mailbox = e.target.value; closeThread(); });
    $('compose-form').addEventListener('submit', sendCompose);
    $('compose-cancel').addEventListener('click', closeThread);
    $('compose-back').addEventListener('click', closeThread);
    $('archive').addEventListener('click', toggleArchive);
    $('back').addEventListener('click', closeThread);
    $('refresh').addEventListener('click', function () { loadList(); });
    $('q').addEventListener('input', function (e) { state.q = e.target.value; renderList(); });
    $('only-unread').addEventListener('change', function (e) { state.onlyUnread = e.target.checked; renderList(); });
    document.querySelectorAll('.adm-tabs [data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.tab = btn.getAttribute('data-tab');
        document.querySelectorAll('.adm-tabs [data-tab]').forEach(function (b) {
          var on = b === btn;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        closeThread();
      });
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && state.signedIn) loadList(true); });

    sb.auth.getSession().then(function (r) {
      if (r.data && r.data.session) enter(r.data.session); else show('login');
    });
  }

  init();
})();
