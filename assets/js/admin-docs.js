// Admin: proformas and invoices (shared editor), payments, email sending, print / PDF.
// Saving goes through database functions (numbering, checks and totals happen there).
(function () {
  'use strict';
  var app = window.AdminApp;
  if (!app) return;
  var h = app.h;
  var $ = function (id) { return document.getElementById(id); };

  var SHARED = { customers: [], products: [], settings: null, boxes: [] };

  function role() { return app.role; }
  function canWrite(kind) { return kind === 'invoices' ? ['owner', 'sales', 'accounting'].indexOf(role()) !== -1 : ['owner', 'sales'].indexOf(role()) !== -1; }
  function canPay() { return role() === 'owner' || role() === 'accounting'; }
  function r2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
  function today(offsetDays) {
    var d = new Date(); d.setDate(d.getDate() + (offsetDays || 0));
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function money(v, cur) {
    var n = Number(v);
    if (!isFinite(n)) n = 0;
    return (n < 0 ? '-' : '') + (cur === 'HTG' ? 'G ' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function num(v) { var n = Number(String(v).replace(',', '.')); return isFinite(n) ? n : NaN; }
  function field(label, input, cls) { return h('label', { class: 'field' + (cls ? ' ' + cls : '') }, label, input); }
  function dbMessage(error) { return ((error && error.message) || 'Something went wrong').replace(/^.*?ERROR:\s*/, ''); }

  function totals(items, discount, taxPct, shipping) {
    var sub = 0;
    items.forEach(function (i) { sub = r2(sub + r2(Number(i.qty) * Number(i.unit_price))); });
    var net = r2(sub - (Number(discount) || 0));
    var tax = r2(net * (Number(taxPct) || 0) / 100);
    return { subtotal: sub, net: net, tax: tax, total: r2(net + tax + (Number(shipping) || 0)) };
  }

  var METHODS = { cash: 'Cash', bank_transfer: 'Bank transfer', wire: 'Wire', check: 'Check', card: 'Card', moncash: 'MonCash', natcash: 'NatCash', other: 'Other' };

  // ---------- company details (owner), shared ----------
  var COMPANY = [
    ['legal_name', 'Legal name', 160, true], ['address', 'Address', 300, true], ['email', 'Email', 254], ['phone', 'Phone', 40],
    ['website', 'Website', 120], ['tax_id', 'Tax ID', 60], ['payment_info', 'Payment information (bank, wire, MonCash, etc.)', 1000, true, 'textarea'],
    ['default_terms', 'Default terms on new proformas', 2000, true, 'textarea'], ['invoice_terms', 'Default terms on invoices', 2000, true, 'textarea']
  ];
  function openCompany(dialog, after) {
    var c = SHARED.settings || {}, inputs = {};
    var kids = COMPANY.map(function (d) {
      var input = d[4] === 'textarea' ? h('textarea', { rows: '3', maxlength: d[2] }) : h('input', { type: 'text', maxlength: d[2] });
      input.value = c[d[0]] || '';
      inputs[d[0]] = input;
      return field(d[1], input, d[3] ? 'adm-field-full' : '');
    });
    var days = h('input', { type: 'number', min: '1', max: '365', value: c.validity_days || 30 });
    var due = h('input', { type: 'number', min: '0', max: '365', value: c.invoice_due_days === undefined ? 15 : c.invoice_due_days });
    kids.push(field('Proforma valid for (days)', days), field('Invoice due after (days)', due));
    var err = h('p', { class: 'adm-error', role: 'alert', hidden: true });
    var form = h('form', { class: 'adm-dialog-form', novalidate: true }, h('h2', { text: 'Company details' }),
      h('div', { class: 'adm-dialog-grid' }, kids), err,
      h('div', { class: 'adm-reply-foot' }, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Cancel', onclick: function () { dialog.close(); } }), h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Save' })));
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var patch = {};
      COMPANY.forEach(function (d) { patch[d[0]] = inputs[d[0]].value.trim(); });
      patch.validity_days = Math.round(num(days.value));
      patch.invoice_due_days = Math.round(num(due.value));
      if (!(patch.validity_days >= 1 && patch.validity_days <= 365)) { err.textContent = 'Validity must be 1 to 365 days.'; err.hidden = false; return; }
      if (!(patch.invoice_due_days >= 0 && patch.invoice_due_days <= 365)) { err.textContent = 'Invoice due days must be 0 to 365.'; err.hidden = false; return; }
      var res = await app.sb.from('company_settings').update(patch).eq('id', 1);
      if (res.error) { err.textContent = 'Could not save: ' + res.error.message; err.hidden = false; return; }
      dialog.close();
      await after();
    });
    dialog.replaceChildren(form);
    dialog.showModal();
  }

  async function loadShared() {
    var sb = app.sb;
    var res = await Promise.all([
      sb.from('customers').select('id,name,contact_name,email,address,city,country').order('name').limit(2000),
      sb.from('products').select('id,sku,name,unit,price_usd,price_htg,active').order('name').limit(2000),
      sb.from('company_settings').select('*').eq('id', 1).maybeSingle(),
      sb.from('mailboxes').select('id,name,address,active').eq('active', true).order('created_at')
    ]);
    var failed = res.slice(0, 3).find(function (r) { return r.error; });
    if (failed) return failed.error;
    SHARED.customers = res[0].data || []; SHARED.products = res[1].data || []; SHARED.settings = res[2].data || {}; SHARED.boxes = res[3].data || [];
    return null;
  }

  // =====================================================================================
  function makeSection(cfg) {
    var root = $('view-' + cfg.key);
    var S = { rows: [], q: '', status: 'all', loaded: false, editing: null, lines: [], locked: false, payments: [] };
    var els = {};
    var isInv = cfg.key === 'invoices';

    // ---------- statuses ----------
    function paidOf(p) { return r2((p.payments || []).reduce(function (a, x) { return a + Number(x.amount); }, 0)); }
    function totalOf(p) { return isInv ? Number(p.total) : totals(p.proforma_items || [], p.discount, p.tax_percent, p.shipping).total; }
    function balanceOf(p) { return r2(totalOf(p) - paidOf(p)); }
    function statusOf(p) {
      if (!isInv) return p.status;
      if (p.status !== 'issued') return p.status;
      var bal = balanceOf(p);
      if (bal <= 0) return 'paid';
      if (p.due_date && p.due_date < today(0)) return 'overdue';
      return paidOf(p) > 0 ? 'partial' : 'issued';
    }
    function lockedFor(p) { return !canWrite(cfg.key) || (!!p && (isInv ? p.status !== 'draft' : p.status === 'accepted')); }

    // ---------- list ----------
    function buildList() {
      els.search = h('input', { type: 'search', placeholder: 'Search number or customer', 'aria-label': 'Search ' + cfg.plural });
      els.search.addEventListener('input', function () { S.q = els.search.value; renderList(); });
      els.statusFilter = h('select', { 'aria-label': 'Status' },
        [h('option', { value: 'all', text: 'All statuses' })].concat(Object.keys(cfg.status).map(function (k) { return h('option', { value: k, text: cfg.status[k] }); })));
      els.statusFilter.addEventListener('change', function () { S.status = els.statusFilter.value; renderList(); });
      els.add = h('button', { type: 'button', class: 'btn btn-red btn-sm', text: 'New ' + cfg.noun, onclick: function () { openEditor(null); } });
      els.company = h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Company details', onclick: function () { openCompany(els.companyDialog, loadAll); } });
      els.count = h('span', { class: 'adm-muted' });
      els.status = h('p', { class: 'adm-muted adm-data-status', role: 'status' });
      els.kpis = h('div', { class: 'adm-kpis', hidden: true });
      els.body = h('tbody');
      els.empty = h('p', { class: 'adm-empty', hidden: true });
      var cols = isInv ? ['Number', 'Customer', 'Date', 'Due', 'Status', 'Total', 'Balance'] : ['Number', 'Customer', 'Date', 'Status', 'Total'];
      var head = cols.map(function (t) { return h('th', { scope: 'col', text: t }); }).concat([h('th', { scope: 'col' })]);
      els.list = h('div', { class: 'adm-pf-list' },
        h('div', { class: 'adm-data-tools' }, els.search, els.statusFilter, els.count, els.company, els.add),
        els.kpis, els.status,
        h('div', { class: 'adm-data-wrap' }, h('table', { class: 'adm-table' }, h('thead', null, h('tr', null, head)), els.body), els.empty));
      els.editor = h('div', { class: 'adm-pf-editor', hidden: true });
      els.companyDialog = h('dialog', { class: 'adm-dialog', 'aria-label': 'Company details' });
      els.sendDialog = h('dialog', { class: 'adm-dialog', 'aria-label': 'Send by email' });
      root.replaceChildren(els.list, els.editor, els.companyDialog, els.sendDialog);
    }

    function renderKpis() {
      if (!isInv) return;
      var by = { USD: { out: 0, over: 0, overN: 0, month: 0 }, HTG: { out: 0, over: 0, overN: 0, month: 0 } };
      var monthPrefix = today(0).slice(0, 7);
      S.rows.forEach(function (p) {
        var b = by[p.currency];
        (p.payments || []).forEach(function (x) { if (String(x.paid_on).slice(0, 7) === monthPrefix) b.month = r2(b.month + Number(x.amount)); });
        if (p.status !== 'issued') return;
        var bal = balanceOf(p);
        if (bal <= 0) return;
        b.out = r2(b.out + bal);
        if (p.due_date && p.due_date < today(0)) { b.over = r2(b.over + bal); b.overN++; }
      });
      function card(label, key, cls) {
        return h('div', { class: 'adm-kpi ' + (cls || '') }, h('span', { class: 'adm-kpi-label', text: label }),
          h('b', { text: money(by.USD[key], 'USD') }), h('b', { class: 'adm-kpi-htg', text: money(by.HTG[key], 'HTG') }));
      }
      els.kpis.replaceChildren(card('Outstanding', 'out'), card('Overdue (' + (by.USD.overN + by.HTG.overN) + ')', 'over', by.USD.over + by.HTG.over > 0 ? 'is-bad' : ''), card('Collected this month', 'month'));
      els.kpis.hidden = !S.loaded;
    }

    function renderList() {
      var q = S.q.trim().toLowerCase();
      var rows = S.rows.filter(function (p) {
        return (S.status === 'all' || statusOf(p) === S.status) && (!q || (p.number + ' ' + p.customer_name).toLowerCase().indexOf(q) !== -1);
      });
      els.body.replaceChildren.apply(els.body, rows.map(function (p) {
        var st = statusOf(p);
        var cells = [
          h('td', { 'data-label': 'Number' }, h('b', { text: p.number })),
          h('td', { 'data-label': 'Customer', text: p.customer_name }),
          h('td', { 'data-label': 'Date', text: p.issue_date })];
        if (isInv) cells.push(h('td', { 'data-label': 'Due', text: p.due_date || '' }));
        cells.push(h('td', { 'data-label': 'Status' }, h('span', { class: 'badge adm-st-' + st, text: cfg.status[st] })));
        cells.push(h('td', { 'data-label': 'Total', text: money(totalOf(p), p.currency) }));
        if (isInv) cells.push(h('td', { 'data-label': 'Balance', text: p.status === 'issued' ? money(balanceOf(p), p.currency) : '' }));
        cells.push(h('td', { class: 'adm-actions' }, h('button', { type: 'button', class: 'adm-link', text: canWrite(cfg.key) ? 'Open' : 'View', onclick: function () { openEditor(p); } })));
        return h('tr', null, cells);
      }));
      els.empty.hidden = rows.length > 0;
      els.empty.textContent = S.loaded ? (S.q || S.status !== 'all' ? 'Nothing matches.' : 'No ' + cfg.plural + ' yet.' + (canWrite(cfg.key) ? ' Use "New ' + cfg.noun + '" to create one.' : '')) : '';
      els.count.textContent = S.loaded ? rows.length + (rows.length === 1 ? ' ' + cfg.noun : ' ' + cfg.plural) : '';
      els.add.hidden = !canWrite(cfg.key);
      els.company.hidden = role() !== 'owner';
      renderKpis();
    }

    async function loadAll() {
      els.status.textContent = S.loaded ? '' : 'Loading...';
      var q = app.sb.from(cfg.table).select('*, ' + cfg.embed).order('issue_date', { ascending: false }).order('number', { ascending: false }).limit(1000);
      var res = await Promise.all([q, loadShared()]);
      var failed = res[0].error || res[1];
      if (failed) {
        if (app.sessionExpired(failed)) return app.signOut();
        els.status.textContent = 'Could not load: ' + failed.message;
        return;
      }
      els.status.textContent = '';
      S.rows = res[0].data || [];
      S.loaded = true;
      renderList();
    }

    // ---------- editor ----------
    function blankLine() { return { product_id: null, description: '', unit: 'pcs', qty: 1, unit_price: 0 }; }

    async function openEditor(p) {
      var items = [];
      if (p) {
        var res = await app.sb.from(cfg.itemsTable).select('*').eq(cfg.fk, p.id).order('position');
        if (res.error) { els.status.textContent = 'Could not open: ' + res.error.message; return; }
        items = res.data || [];
        if (isInv) {
          var pr = await app.sb.from('payments').select('*').eq('invoice_id', p.id).order('paid_on').order('created_at');
          S.payments = pr.data || [];
        }
      } else S.payments = [];
      S.editing = p;
      S.locked = lockedFor(p);
      S.lines = items.map(function (i) { return { product_id: i.product_id, description: i.description, unit: i.unit, qty: Number(i.qty), unit_price: Number(i.unit_price) }; });
      if (!S.lines.length) S.lines = [blankLine()];
      renderEditor(p || null, null);
    }

    function duplicate(p) {
      var copy = {
        customer_id: p.customer_id, customer_name: p.customer_name, customer_contact: p.customer_contact, customer_email: p.customer_email,
        customer_address: p.customer_address, currency: p.currency, discount: p.discount, tax_percent: p.tax_percent, shipping: p.shipping,
        notes: p.notes, terms: p.terms, status: 'draft'
      };
      S.editing = null; S.locked = false; S.payments = [];
      renderEditor(copy, null, true);
    }

    function renderEditor(p, message, isCopy) {
      var isNew = !S.editing;
      var days = isInv ? ((SHARED.settings && SHARED.settings.invoice_due_days) === undefined ? 15 : SHARED.settings.invoice_due_days) : ((SHARED.settings && SHARED.settings.validity_days) || 30);
      var v = p || {};
      var locked = S.locked;
      var f = els.f = {};
      f.customer = h('select', { disabled: locked }, [h('option', { value: '', text: 'Type a name below' })].concat(
        SHARED.customers.map(function (c) { return h('option', { value: c.id, text: c.name }); })));
      f.customer.value = v.customer_id || '';
      f.name = h('input', { type: 'text', maxlength: '120', value: v.customer_name || '', disabled: locked, required: true });
      f.contact = h('input', { type: 'text', maxlength: '120', value: v.customer_contact || '', disabled: locked });
      f.email = h('input', { type: 'email', maxlength: '254', value: v.customer_email || '', disabled: locked });
      f.address = h('textarea', { rows: '2', maxlength: '400', disabled: locked });
      f.address.value = v.customer_address || '';
      f.currency = h('select', { disabled: locked }, [h('option', { value: 'USD', text: 'USD, US dollar' }), h('option', { value: 'HTG', text: 'HTG, goud' })]);
      f.currency.value = v.currency || 'USD';
      f.issue = h('input', { type: 'date', value: v.issue_date || today(0), disabled: locked });
      f.valid = h('input', { type: 'date', value: v[cfg.dateField] || (isNew ? today(days) : ''), disabled: locked });
      f.discount = h('input', { type: 'number', min: '0', step: '0.01', value: Number(v.discount) || 0, disabled: locked });
      f.tax = h('input', { type: 'number', min: '0', max: '100', step: '0.01', value: Number(v.tax_percent) || 0, disabled: locked });
      f.shipping = h('input', { type: 'number', min: '0', step: '0.01', value: Number(v.shipping) || 0, disabled: locked });
      f.notes = h('textarea', { rows: '3', maxlength: '2000', disabled: locked });
      f.notes.value = v.notes || '';
      f.terms = h('textarea', { rows: '4', maxlength: '2000', disabled: locked });
      var defTerms = isInv ? ((SHARED.settings && (SHARED.settings.invoice_terms || SHARED.settings.default_terms)) || '') : ((SHARED.settings && SHARED.settings.default_terms) || '');
      f.terms.value = isNew && !isCopy ? defTerms : (v.terms || '');
      f.linesBox = h('div', { class: 'adm-lines' });
      f.totals = h('dl', { class: 'adm-totals' });
      f.error = h('p', { class: 'adm-error', role: 'alert', hidden: true });
      f.message = h('p', { class: 'adm-muted', role: 'status', text: message || '' });

      f.customer.addEventListener('change', function () {
        var c = SHARED.customers.find(function (x) { return x.id === f.customer.value; });
        if (!c) return;
        f.name.value = c.name; f.contact.value = c.contact_name || ''; f.email.value = c.email || '';
        f.address.value = [c.address, c.city, c.country].filter(Boolean).join(', ');
      });
      f.currency.addEventListener('change', function () {
        var key = f.currency.value === 'HTG' ? 'price_htg' : 'price_usd';
        S.lines.forEach(function (l) {
          var prod = l.product_id && SHARED.products.find(function (x) { return x.id === l.product_id; });
          if (prod) l.unit_price = prod[key] === null || prod[key] === undefined ? 0 : Number(prod[key]);
        });
        renderLines();
      });
      [f.discount, f.tax, f.shipping].forEach(function (i) { i.addEventListener('input', renderTotals); });

      var st = S.editing ? statusOf(S.editing) : 'draft';
      var bar = [];
      var back = h('button', { type: 'button', class: 'adm-link adm-back-inline', text: '← All ' + cfg.plural, onclick: closeEditor });
      var title = h('h2', { text: S.editing ? S.editing.number : (isCopy ? 'New ' + cfg.noun + ' (copy)' : 'New ' + cfg.noun) });
      if (S.editing) {
        var cur = S.editing;
        bar.push(h('span', { class: 'badge adm-st-' + st, text: cfg.status[st] }));
        if (!isInv && canWrite('proformas')) {
          var sel = h('select', { 'aria-label': 'Change status' }, ['draft', 'sent', 'accepted', 'declined'].map(function (k) { return h('option', { value: k, text: 'Mark as ' + cfg.status[k].toLowerCase() }); }));
          sel.value = cur.status;
          sel.addEventListener('change', function () { setStatus(sel.value); });
          bar.push(sel);
        }
        if (isInv && cur.status === 'draft' && canWrite('invoices')) bar.push(h('button', { type: 'button', class: 'btn btn-red btn-sm', text: 'Issue invoice', onclick: issue }));
        bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Print / PDF', onclick: printDoc }));
        var sendable = isInv ? cur.status === 'issued' : cur.status !== 'declined';
        if (sendable && canWrite(cfg.key)) bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Email to customer', onclick: openSend }));
        if (!isInv) {
          if (canWrite('proformas')) bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Duplicate', onclick: function () { duplicate(cur); } }));
          if (canWrite('invoices') && cur.status !== 'declined') bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Create invoice', onclick: toInvoice }));
        }
        if (canWrite(cfg.key) && cur.status === 'draft') bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm adm-danger', text: 'Delete', onclick: remove }));
        if (isInv && cur.status === 'issued' && canPay() && !S.payments.length) bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm adm-danger', text: 'Void', onclick: voidInvoice }));
      }
      var lockNote = null;
      if (S.editing && !isInv && S.editing.status === 'accepted' && canWrite('proformas')) lockNote = h('p', { class: 'adm-muted', text: 'This proforma is accepted, so it is locked. Use Duplicate to make a changed copy.' });
      else if (S.editing && isInv && S.editing.status !== 'draft') lockNote = h('p', { class: 'adm-muted', text: S.editing.status === 'void' ? 'This invoice is void.' : 'An issued invoice cannot be edited. Void it and create a new one if it is wrong.' });
      else if (!canWrite(cfg.key)) lockNote = h('p', { class: 'adm-muted', text: 'You can read ' + cfg.plural + ' but not change them.' });

      var save = h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Save ' + cfg.noun, hidden: locked });
      var kids = [
        h('div', { class: 'adm-pf-head' }, back, title, h('div', { class: 'adm-pf-actions' }, bar)),
        lockNote,
        h('section', null, h('h3', { text: 'Customer' }),
          h('div', { class: 'adm-dialog-grid' },
            field('Saved customer', f.customer), field('Name *', f.name), field('Contact', f.contact), field('Email', f.email), field('Address', f.address, 'adm-field-full'))),
        h('section', null, h('h3', { text: 'Details' }),
          h('div', { class: 'adm-dialog-grid adm-grid3' }, field('Currency', f.currency), field('Issue date', f.issue), field(cfg.dateLabel, f.valid))),
        h('section', null, h('h3', { text: 'Lines' }), f.linesBox,
          locked ? null : h('div', { class: 'adm-pf-addrow' }, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Add line', onclick: function () { S.lines.push(blankLine()); renderLines(); } }))),
        h('section', { class: 'adm-pf-sum' },
          h('div', { class: 'adm-dialog-grid adm-grid3' }, field('Discount', f.discount), field('Tax %', f.tax), field('Shipping', f.shipping)), f.totals)];
      if (isInv && S.editing && S.editing.status !== 'draft') kids.push(paymentsSection());
      kids.push(
        h('section', null, h('div', { class: 'adm-dialog-grid' }, field('Notes (shown on the document)', f.notes, 'adm-field-full'), field('Terms', f.terms, 'adm-field-full'))),
        f.error,
        h('div', { class: 'adm-reply-foot' }, f.message, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Close', onclick: closeEditor }), save));
      var form = h('form', { class: 'adm-pf-form', novalidate: true }, kids);
      form.addEventListener('submit', save_);
      els.editor.replaceChildren(form);
      els.list.hidden = true;
      els.editor.hidden = false;
      renderLines();
      title.setAttribute('tabindex', '-1');
      title.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }

    function curCur() { return els.f.currency.value; }

    function renderLines() {
      var locked = S.locked;
      var cur = curCur();
      var key = cur === 'HTG' ? 'price_htg' : 'price_usd';
      var head = h('div', { class: 'adm-line adm-line-head', 'aria-hidden': 'true' },
        h('span', { text: 'Product' }), h('span', { text: 'Description' }), h('span', { text: 'Unit' }), h('span', { text: 'Qty' }), h('span', { text: 'Price' }), h('span', { text: 'Amount' }), h('span'));
      var rows = S.lines.map(function (l, idx) {
        var prod = h('select', { 'aria-label': 'Product', disabled: locked },
          [h('option', { value: '', text: 'Custom line' })].concat(SHARED.products.filter(function (x) { return x.active || x.id === l.product_id; })
            .map(function (x) { return h('option', { value: x.id, text: (x.sku ? x.sku + ' ' : '') + x.name }); })));
        prod.value = l.product_id || '';
        prod.addEventListener('change', function () {
          var x = SHARED.products.find(function (q) { return q.id === prod.value; });
          l.product_id = x ? x.id : null;
          if (x) {
            l.description = x.name; l.unit = x.unit || 'pcs';
            l.unit_price = x[key] === null || x[key] === undefined ? 0 : Number(x[key]);
          }
          renderLines();
        });
        var desc = h('input', { type: 'text', maxlength: '300', value: l.description, 'aria-label': 'Description', disabled: locked });
        desc.addEventListener('input', function () { l.description = desc.value; });
        var unit = h('input', { type: 'text', maxlength: '20', value: l.unit, 'aria-label': 'Unit', disabled: locked });
        unit.addEventListener('input', function () { l.unit = unit.value; });
        var qty = h('input', { type: 'number', min: '0', step: 'any', value: l.qty, 'aria-label': 'Quantity', disabled: locked });
        var price = h('input', { type: 'number', min: '0', step: '0.01', value: l.unit_price, 'aria-label': 'Unit price', disabled: locked });
        var amount = h('output', { class: 'adm-line-amount', text: money(r2((Number(l.qty) || 0) * (Number(l.unit_price) || 0)), cur) });
        function upd() {
          l.qty = num(qty.value); l.unit_price = num(price.value);
          amount.textContent = money(r2((Number(l.qty) || 0) * (Number(l.unit_price) || 0)), curCur());
          renderTotals();
        }
        qty.addEventListener('input', upd); price.addEventListener('input', upd);
        var del = h('button', { type: 'button', class: 'adm-link adm-danger', text: 'Remove', 'aria-label': 'Remove line ' + (idx + 1), hidden: locked,
          onclick: function () { S.lines.splice(idx, 1); if (!S.lines.length) S.lines.push(blankLine()); renderLines(); } });
        return h('div', { class: 'adm-line' },
          h('label', { 'data-label': 'Product' }, prod), h('label', { 'data-label': 'Description' }, desc), h('label', { 'data-label': 'Unit' }, unit),
          h('label', { 'data-label': 'Qty' }, qty), h('label', { 'data-label': 'Price' }, price), h('span', { 'data-label': 'Amount' }, amount), del);
      });
      els.f.linesBox.replaceChildren.apply(els.f.linesBox, [head].concat(rows));
      renderTotals();
    }

    function currentTotals() {
      var items = S.lines.map(function (l) { return { qty: Number(l.qty) || 0, unit_price: Number(l.unit_price) || 0 }; });
      return totals(items, num(els.f.discount.value) || 0, num(els.f.tax.value) || 0, num(els.f.shipping.value) || 0);
    }

    function renderTotals() {
      var t = currentTotals(), cur = curCur();
      function row(k, v, strong) { return [h('dt', { text: k }), h('dd', { class: strong ? 'is-total' : '', text: money(v, cur) })]; }
      var kids = [].concat(row('Subtotal', t.subtotal));
      if (num(els.f.discount.value) > 0) kids = kids.concat(row('Discount', -num(els.f.discount.value)));
      if (num(els.f.tax.value) > 0) kids = kids.concat(row('Tax ' + num(els.f.tax.value) + '%', t.tax));
      if (num(els.f.shipping.value) > 0) kids = kids.concat(row('Shipping', num(els.f.shipping.value)));
      kids = kids.concat(row('Total', t.total, true));
      if (isInv && S.editing && S.editing.status !== 'draft') {
        var paid = r2(S.payments.reduce(function (a, x) { return a + Number(x.amount); }, 0));
        kids = kids.concat(row('Paid', -paid), row('Balance due', r2(t.total - paid), true));
      }
      els.f.totals.replaceChildren.apply(els.f.totals, kids);
    }

    function payload() {
      var f = els.f;
      var o = {
        id: S.editing ? S.editing.id : undefined,
        customer_id: f.customer.value || null,
        customer_name: f.name.value.trim(), customer_contact: f.contact.value.trim(), customer_email: f.email.value.trim(), customer_address: f.address.value.trim(),
        currency: f.currency.value, issue_date: f.issue.value || null,
        discount: num(f.discount.value) || 0, tax_percent: num(f.tax.value) || 0, shipping: num(f.shipping.value) || 0,
        notes: f.notes.value.trim(), terms: f.terms.value.trim(),
        items: S.lines.map(function (l) { return { product_id: l.product_id || null, description: String(l.description).trim(), unit: String(l.unit).trim() || 'pcs', qty: Number(l.qty), unit_price: Number(l.unit_price) }; })
      };
      o[cfg.dateField] = f.valid.value || null;
      return o;
    }

    function showError(msg) { var e = els.f.error; e.textContent = msg; e.hidden = false; e.scrollIntoView({ block: 'nearest' }); }

    async function reopen(id, message) {
      await loadAll();
      var row = S.rows.find(function (r) { return r.id === id; });
      if (row) { await openEditor(row); if (message) els.f.message.textContent = message; } else closeEditor();
    }

    async function save_(ev) {
      ev.preventDefault();
      els.f.error.hidden = true;
      var body = payload();
      for (var i = 0; i < body.items.length; i++) {
        var it = body.items[i];
        if (!it.description) return showError('Line ' + (i + 1) + ' needs a description.');
        if (!isFinite(it.qty) || it.qty <= 0) return showError('Line ' + (i + 1) + ' needs a quantity above 0.');
        if (!isFinite(it.unit_price) || it.unit_price < 0) return showError('Line ' + (i + 1) + ' needs a price of 0 or more.');
      }
      if (!body.customer_name) return showError('Choose a customer or type a name.');
      if (isInv && S.editing && S.editing.proforma_id) body.proforma_id = S.editing.proforma_id;
      var btn = ev.submitter || ev.target.querySelector('[type=submit]');
      if (btn) btn.disabled = true;
      var res = await app.sb.rpc(cfg.saveRpc, { p: body });
      if (btn) btn.disabled = false;
      if (res.error) return showError(dbMessage(res.error));
      await loadAll();
      var saved = S.rows.find(function (r) { return r.id === res.data; });
      if (saved) { await openEditor(saved); els.f.message.textContent = 'Saved as ' + saved.number + '.'; } else closeEditor();
    }

    async function setStatus(status) {
      var res = await app.sb.rpc('set_proforma_status', { p_id: S.editing.id, p_status: status });
      if (res.error) return showError(dbMessage(res.error));
      await reopen(S.editing.id);
    }

    async function issue() {
      var res = await app.sb.rpc('issue_invoice', { p_id: S.editing.id });
      if (res.error) return showError(dbMessage(res.error));
      await reopen(S.editing.id, 'Invoice issued.');
    }

    async function voidInvoice() {
      if (!window.confirm('Void ' + S.editing.number + '? It stays in the list as void and can no longer be paid.')) return;
      var res = await app.sb.rpc('void_invoice', { p_id: S.editing.id });
      if (res.error) return showError(dbMessage(res.error));
      await reopen(S.editing.id, 'Invoice voided.');
    }

    async function toInvoice() {
      var res = await app.sb.rpc('convert_proforma_to_invoice', { p_id: S.editing.id });
      if (res.error) return showError(dbMessage(res.error));
      app.go('invoices', res.data);
    }

    async function remove() {
      if (!window.confirm('Delete draft ' + S.editing.number + '? This cannot be undone.')) return;
      var res = await app.sb.rpc(isInv ? 'delete_invoice' : 'delete_proforma', { p_id: S.editing.id });
      if (res.error) return showError(dbMessage(res.error));
      await loadAll();
      closeEditor();
    }

    function closeEditor() {
      S.editing = null;
      els.editor.hidden = true;
      els.editor.replaceChildren();
      els.list.hidden = false;
      renderList();
    }

    // ---------- payments (invoices) ----------
    function paymentsSection() {
      var inv = S.editing;
      var paid = r2(S.payments.reduce(function (a, x) { return a + Number(x.amount); }, 0));
      var balance = r2(Number(inv.total) - paid);
      var kids = [h('h3', { text: 'Payments' })];
      if (!S.payments.length) kids.push(h('p', { class: 'adm-muted', text: 'No payments recorded.' }));
      else kids.push(h('ul', { class: 'adm-boxes adm-pays' }, S.payments.map(function (x) {
        return h('li', null,
          h('span', { class: 'box-info' }, h('b', { text: money(x.amount, inv.currency) }),
            h('span', { class: 'box-addr', text: x.paid_on + '  ' + (METHODS[x.method] || x.method) + (x.reference ? '  ref ' + x.reference : '') + (x.note ? '  ' + x.note : '') })),
          canPay() && inv.status === 'issued' ? h('button', { type: 'button', class: 'adm-link adm-danger', text: 'Delete', onclick: function () { deletePayment(x); } }) : null);
      })));
      if (inv.status === 'issued' && canPay() && balance > 0) {
        var amount = h('input', { type: 'number', min: '0', step: '0.01', value: balance, 'aria-label': 'Payment amount' });
        var date = h('input', { type: 'date', value: today(0), 'aria-label': 'Payment date' });
        var method = h('select', { 'aria-label': 'Payment method' }, Object.keys(METHODS).map(function (k) { return h('option', { value: k, text: METHODS[k] }); }));
        var ref = h('input', { type: 'text', maxlength: '120', 'aria-label': 'Reference', placeholder: 'Reference (optional)' });
        var err = h('p', { class: 'adm-error', role: 'alert', hidden: true });
        var go = h('button', { type: 'button', class: 'btn btn-red btn-sm', text: 'Record payment' });
        go.addEventListener('click', async function () {
          err.hidden = true;
          var a = num(amount.value);
          if (!isFinite(a) || a <= 0) { err.textContent = 'Enter the amount paid.'; err.hidden = false; return; }
          go.disabled = true;
          var res = await app.sb.rpc('record_payment', { p: { invoice_id: inv.id, amount: a, paid_on: date.value || null, method: method.value, reference: ref.value.trim() } });
          go.disabled = false;
          if (res.error) { err.textContent = dbMessage(res.error); err.hidden = false; return; }
          await reopen(inv.id, 'Payment recorded.');
        });
        kids.push(h('div', { class: 'adm-payform' }, field('Amount (' + inv.currency + ')', amount), field('Date', date), field('Method', method), field('Reference', ref), go), err);
      }
      return h('section', { class: 'adm-payments' }, kids);
    }

    async function deletePayment(x) {
      if (!window.confirm('Delete the payment of ' + money(x.amount, S.editing.currency) + '?')) return;
      var res = await app.sb.rpc('delete_payment', { p_id: x.id });
      if (res.error) return showError(dbMessage(res.error));
      await reopen(S.editing.id, 'Payment deleted.');
    }

    // ---------- send by email ----------
    function openSend() {
      var p = S.editing, c = SHARED.settings || {};
      var kind = isInv ? 'invoice' : 'proforma';
      var to = h('input', { type: 'email', maxlength: '254', value: p.customer_email || '', autocomplete: 'off' });
      var subject = h('input', { type: 'text', maxlength: '200', value: (isInv ? 'Invoice ' : 'Proforma ') + p.number + ' from ' + (c.legal_name || 'TOP Supplies & Infrastructures') });
      var message = h('textarea', { rows: '6', maxlength: '5000' });
      var name = p.customer_contact || p.customer_name;
      message.value = 'Hello ' + name + ',\n\nPlease find attached ' + (isInv ? 'invoice ' : 'proforma ') + p.number + '. ' +
        (isInv ? 'Let us know if you have any question about it.' : 'Let us know if you would like to go ahead or change anything.') + '\n\nBest regards,\n' + (c.legal_name || 'TOP Supplies & Infrastructures');
      var from = h('select', { 'aria-label': 'Send from' }, [h('option', { value: '', text: 'Default sender' })].concat(SHARED.boxes.map(function (b) { return h('option', { value: b.id, text: b.name + ' <' + b.address + '>' }); })));
      if (SHARED.boxes.length) from.value = SHARED.boxes[0].id;
      var err = h('p', { class: 'adm-error', role: 'alert', hidden: true });
      var send = h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Send email' });
      var form = h('form', { class: 'adm-dialog-form', novalidate: true },
        h('h2', { text: 'Email ' + p.number }),
        h('p', { class: 'adm-muted', text: 'The PDF is attached automatically.' }),
        field('From', from), field('To', to), field('Subject', subject), field('Message', message), err,
        h('div', { class: 'adm-reply-foot' }, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Cancel', onclick: function () { els.sendDialog.close(); } }), send));
      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        err.hidden = true;
        if (!to.value.trim() || !subject.value.trim() || !message.value.trim()) { err.textContent = 'Fill in the address, the subject and the message.'; err.hidden = false; return; }
        send.disabled = true; send.textContent = 'Sending...';
        var res = await app.sb.functions.invoke('send-document', { body: { type: kind, id: p.id, to: to.value.trim(), subject: subject.value.trim(), message: message.value.trim(), mailbox_id: from.value || undefined } });
        send.disabled = false; send.textContent = 'Send email';
        if (res.error) { err.textContent = await app.errorText(res.error); err.hidden = false; return; }
        els.sendDialog.close();
        await reopen(p.id, (res.data && res.data.warning) || 'Sent to ' + to.value.trim() + '.');
      });
      els.sendDialog.replaceChildren(form);
      els.sendDialog.showModal();
    }

    // ---------- print / PDF ----------
    function printDoc() {
      var p = S.editing;
      var host = $('print-doc');
      var cur = p.currency;
      var items = S.lines;
      var t = totals(items.map(function (l) { return { qty: l.qty, unit_price: l.unit_price }; }), p.discount, p.tax_percent, p.shipping);
      var c = SHARED.settings || {};
      function line(label, val, cls) { return h('tr', { class: cls || '' }, h('td', { text: label }), h('td', { text: val })); }
      var tbl = h('table', { class: 'pd-lines' },
        h('thead', null, h('tr', null, ['#', 'Description', 'Unit', 'Qty', 'Unit price', 'Amount'].map(function (x, i) { return h('th', { text: x, class: i > 2 ? 'r' : '' }); }))),
        h('tbody', null, items.map(function (l, i) {
          return h('tr', null, h('td', { text: String(i + 1) }), h('td', { text: l.description }), h('td', { text: l.unit }),
            h('td', { class: 'r', text: String(Number(l.qty)) }), h('td', { class: 'r', text: money(l.unit_price, cur) }), h('td', { class: 'r', text: money(r2(l.qty * l.unit_price), cur) }));
        })));
      var sum = [line('Subtotal', money(t.subtotal, cur))];
      if (Number(p.discount) > 0) sum.push(line('Discount', '-' + money(p.discount, cur)));
      if (Number(p.tax_percent) > 0) sum.push(line('Tax ' + Number(p.tax_percent) + '%', money(t.tax, cur)));
      if (Number(p.shipping) > 0) sum.push(line('Shipping', money(p.shipping, cur)));
      sum.push(line('Total ' + cur, money(t.total, cur), 'pd-grand'));
      var paid = 0;
      if (isInv && S.payments.length) {
        paid = r2(S.payments.reduce(function (a, x) { return a + Number(x.amount); }, 0));
        sum.push(line('Paid', '-' + money(paid, cur)), line('Balance due', money(r2(t.total - paid), cur), 'pd-grand'));
      }
      var second = isInv ? (p.due_date ? 'Due: ' + p.due_date : null) : (p.valid_until ? 'Valid until: ' + p.valid_until : null);
      var parts = [
        h('div', { class: 'pd-top' },
          h('div', null, h('img', { src: 'assets/img/logo.png', alt: c.legal_name || 'TOP Supplies', class: 'pd-logo' }),
            h('p', { class: 'pd-co' }, h('b', { text: c.legal_name || '' }), h('br'), c.address || '', h('br'), [c.email, c.phone].filter(Boolean).join('  |  '), c.tax_id ? h('br') : null, c.tax_id ? 'Tax ID: ' + c.tax_id : null)),
          h('div', { class: 'pd-meta' }, h('h1', { text: isInv ? 'Invoice' : 'Proforma' }),
            h('p', null, h('b', { text: p.number }), h('br'), 'Date: ' + p.issue_date, second ? h('br') : null, second,
              isInv && p.status === 'void' ? h('br') : null, isInv && p.status === 'void' ? h('b', { text: 'VOID' }) : null))),
        h('div', { class: 'pd-bill' }, h('p', { class: 'pd-label', text: 'Prepared for' }),
          h('p', null, h('b', { text: p.customer_name }), p.customer_contact ? h('br') : null, p.customer_contact || null,
            p.customer_address ? h('br') : null, p.customer_address || null, p.customer_email ? h('br') : null, p.customer_email || null)),
        tbl,
        h('table', { class: 'pd-sum' }, h('tbody', null, sum)),
        isInv && S.payments.length ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Payments received' }),
          h('p', { text: S.payments.map(function (x) { return x.paid_on + '  ' + (METHODS[x.method] || x.method) + '  ' + money(x.amount, cur) + (x.reference ? '  ref ' + x.reference : ''); }).join('\n') })) : null,
        p.notes ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Notes' }), h('p', { text: p.notes })) : null,
        c.payment_info ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Payment information' }), h('p', { text: c.payment_info })) : null,
        p.terms ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Terms' }), h('p', { text: p.terms })) : null];
      host.replaceChildren.apply(host, parts.filter(Boolean));
      var old = document.title;
      document.title = p.number;
      window.print();
      document.title = old;
    }

    app.sections[cfg.key] = {
      open: function () {
        if (!els.list) buildList();
        if (els.editor && !els.editor.hidden) closeEditor();
        renderList();
        return loadAll();
      },
      openById: async function (id) {
        if (!els.list) buildList();
        await loadAll();
        var row = S.rows.find(function (r) { return r.id === id; });
        if (row) await openEditor(row);
      }
    };
  }

  makeSection({
    key: 'proformas', noun: 'proforma', plural: 'proformas', table: 'proformas', itemsTable: 'proforma_items', fk: 'proforma_id',
    embed: 'proforma_items(qty, unit_price)', saveRpc: 'save_proforma', dateField: 'valid_until', dateLabel: 'Valid until',
    status: { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' }
  });
  makeSection({
    key: 'invoices', noun: 'invoice', plural: 'invoices', table: 'invoices', itemsTable: 'invoice_items', fk: 'invoice_id',
    embed: 'invoice_items(qty, unit_price), payments(amount, paid_on)', saveRpc: 'save_invoice', dateField: 'due_date', dateLabel: 'Due date',
    status: { draft: 'Draft', issued: 'Issued', partial: 'Partially paid', paid: 'Paid', overdue: 'Overdue', void: 'Void' }
  });
})();
