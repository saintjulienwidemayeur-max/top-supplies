// Admin: proformas. List, editor, status, duplicate, print / save as PDF.
// Saving goes through the database function save_proforma (numbering and checks happen there).
(function () {
  'use strict';
  var app = window.AdminApp;
  if (!app) return;
  var h = app.h;
  var $ = function (id) { return document.getElementById(id); };
  var root = $('view-proformas');
  var STATUS = { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' };

  var S = { rows: [], customers: [], products: [], settings: null, q: '', status: 'all', loaded: false, editing: null, lines: [], locked: false };
  var els = {};

  function canWrite() { return app.role === 'owner' || app.role === 'sales'; }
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

  function totals(items, discount, taxPct, shipping) {
    var sub = 0;
    items.forEach(function (i) { sub = r2(sub + r2(Number(i.qty) * Number(i.unit_price))); });
    var net = r2(sub - (Number(discount) || 0));
    var tax = r2(net * (Number(taxPct) || 0) / 100);
    return { subtotal: sub, net: net, tax: tax, total: r2(net + tax + (Number(shipping) || 0)) };
  }
  function rowTotal(p) { return totals(p.proforma_items || [], p.discount, p.tax_percent, p.shipping).total; }

  // ---------- list ----------
  function buildList() {
    els.search = h('input', { type: 'search', placeholder: 'Search number or customer', 'aria-label': 'Search proformas' });
    els.search.addEventListener('input', function () { S.q = els.search.value; renderList(); });
    els.statusFilter = h('select', { 'aria-label': 'Status' },
      [h('option', { value: 'all', text: 'All statuses' })].concat(Object.keys(STATUS).map(function (k) { return h('option', { value: k, text: STATUS[k] }); })));
    els.statusFilter.addEventListener('change', function () { S.status = els.statusFilter.value; renderList(); });
    els.add = h('button', { type: 'button', class: 'btn btn-red btn-sm', text: 'New proforma', onclick: function () { openEditor(null); } });
    els.company = h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Company details', onclick: openCompany });
    els.count = h('span', { class: 'adm-muted' });
    els.status = h('p', { class: 'adm-muted adm-data-status', role: 'status' });
    els.body = h('tbody');
    els.empty = h('p', { class: 'adm-empty', hidden: true });
    var head = ['Number', 'Customer', 'Date', 'Status', 'Total'].map(function (t) { return h('th', { scope: 'col', text: t }); }).concat([h('th', { scope: 'col' })]);
    els.list = h('div', { class: 'adm-pf-list' },
      h('div', { class: 'adm-data-tools' }, els.search, els.statusFilter, els.count, els.company, els.add),
      els.status,
      h('div', { class: 'adm-data-wrap' }, h('table', { class: 'adm-table' }, h('thead', null, h('tr', null, head)), els.body), els.empty));
    els.editor = h('div', { class: 'adm-pf-editor', hidden: true });
    els.companyDialog = h('dialog', { class: 'adm-dialog', 'aria-label': 'Company details' });
    root.replaceChildren(els.list, els.editor, els.companyDialog);
  }

  function renderList() {
    var q = S.q.trim().toLowerCase();
    var rows = S.rows.filter(function (p) {
      return (S.status === 'all' || p.status === S.status) && (!q || (p.number + ' ' + p.customer_name).toLowerCase().indexOf(q) !== -1);
    });
    els.body.replaceChildren.apply(els.body, rows.map(function (p) {
      return h('tr', null,
        h('td', { 'data-label': 'Number' }, h('b', { text: p.number })),
        h('td', { 'data-label': 'Customer', text: p.customer_name }),
        h('td', { 'data-label': 'Date', text: p.issue_date }),
        h('td', { 'data-label': 'Status' }, h('span', { class: 'badge adm-st-' + p.status, text: STATUS[p.status] })),
        h('td', { 'data-label': 'Total', text: money(rowTotal(p), p.currency) }),
        h('td', { class: 'adm-actions' }, h('button', { type: 'button', class: 'adm-link', text: canWrite() ? 'Open' : 'View', onclick: function () { openEditor(p); } })));
    }));
    els.empty.hidden = rows.length > 0;
    els.empty.textContent = S.loaded ? (S.q || S.status !== 'all' ? 'Nothing matches.' : 'No proformas yet.' + (canWrite() ? ' Use "New proforma" to create one.' : '')) : '';
    els.count.textContent = S.loaded ? rows.length + (rows.length === 1 ? ' proforma' : ' proformas') : '';
    els.add.hidden = !canWrite();
    els.company.hidden = app.role !== 'owner';
  }

  async function loadAll() {
    els.status.textContent = S.loaded ? '' : 'Loading...';
    var sb = app.sb;
    var res = await Promise.all([
      sb.from('proformas').select('*, proforma_items(qty, unit_price)').order('issue_date', { ascending: false }).order('number', { ascending: false }).limit(1000),
      sb.from('customers').select('id,name,contact_name,email,address,city,country').order('name').limit(2000),
      sb.from('products').select('id,sku,name,unit,price_usd,price_htg,active').order('name').limit(2000),
      sb.from('company_settings').select('*').eq('id', 1).maybeSingle()
    ]);
    var failed = res.find(function (r) { return r.error; });
    if (failed) {
      if (app.sessionExpired(failed.error)) return app.signOut();
      els.status.textContent = 'Could not load: ' + failed.error.message;
      return;
    }
    els.status.textContent = '';
    S.rows = res[0].data || []; S.customers = res[1].data || []; S.products = res[2].data || []; S.settings = res[3].data || {};
    S.loaded = true;
    renderList();
  }

  // ---------- editor ----------
  function field(label, input, cls) { return h('label', { class: 'field' + (cls ? ' ' + cls : '') }, label, input); }

  async function openEditor(p) {
    var items = [];
    if (p) {
      var res = await app.sb.from('proforma_items').select('*').eq('proforma_id', p.id).order('position');
      if (res.error) { els.status.textContent = 'Could not open: ' + res.error.message; return; }
      items = res.data || [];
    }
    S.editing = p;
    S.locked = !canWrite() || (p && p.status === 'accepted');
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
    S.editing = null; S.locked = false;
    renderEditor(copy, null, true);
  }

  function blankLine() { return { product_id: null, description: '', unit: 'pcs', qty: 1, unit_price: 0 }; }

  function renderEditor(p, message, isCopy) {
    var isNew = !S.editing;
    var days = (S.settings && S.settings.validity_days) || 30;
    var v = p || {};
    var locked = S.locked;
    var f = els.f = {};
    f.customer = h('select', { disabled: locked }, [h('option', { value: '', text: 'Type a name below' })].concat(
      S.customers.map(function (c) { return h('option', { value: c.id, text: c.name }); })));
    f.customer.value = v.customer_id || '';
    f.name = h('input', { type: 'text', maxlength: '120', value: v.customer_name || '', disabled: locked, required: true });
    f.contact = h('input', { type: 'text', maxlength: '120', value: v.customer_contact || '', disabled: locked });
    f.email = h('input', { type: 'email', maxlength: '254', value: v.customer_email || '', disabled: locked });
    f.address = h('textarea', { rows: '2', maxlength: '400', disabled: locked });
    f.address.value = v.customer_address || '';
    f.currency = h('select', { disabled: locked }, [h('option', { value: 'USD', text: 'USD, US dollar' }), h('option', { value: 'HTG', text: 'HTG, goud' })]);
    f.currency.value = v.currency || 'USD';
    f.issue = h('input', { type: 'date', value: v.issue_date || today(0), disabled: locked });
    f.valid = h('input', { type: 'date', value: v.valid_until || (isNew ? today(days) : ''), disabled: locked });
    f.discount = h('input', { type: 'number', min: '0', step: '0.01', value: Number(v.discount) || 0, disabled: locked });
    f.tax = h('input', { type: 'number', min: '0', max: '100', step: '0.01', value: Number(v.tax_percent) || 0, disabled: locked });
    f.shipping = h('input', { type: 'number', min: '0', step: '0.01', value: Number(v.shipping) || 0, disabled: locked });
    f.notes = h('textarea', { rows: '3', maxlength: '2000', disabled: locked });
    f.notes.value = v.notes || '';
    f.terms = h('textarea', { rows: '4', maxlength: '2000', disabled: locked });
    f.terms.value = isNew && !isCopy ? ((S.settings && S.settings.default_terms) || '') : (v.terms || '');
    f.linesBox = h('div', { class: 'adm-lines' });
    f.totals = h('dl', { class: 'adm-totals' });
    f.error = h('p', { class: 'adm-error', role: 'alert', hidden: true });
    f.message = h('p', { class: 'adm-muted', role: 'status', text: message || '' });

    f.customer.addEventListener('change', function () {
      var c = S.customers.find(function (x) { return x.id === f.customer.value; });
      if (!c) return;
      f.name.value = c.name; f.contact.value = c.contact_name || ''; f.email.value = c.email || '';
      f.address.value = [c.address, c.city, c.country].filter(Boolean).join(', ');
    });
    f.currency.addEventListener('change', function () {
      var key = f.currency.value === 'HTG' ? 'price_htg' : 'price_usd';
      S.lines.forEach(function (l) {
        var prod = l.product_id && S.products.find(function (x) { return x.id === l.product_id; });
        if (prod) l.unit_price = prod[key] === null || prod[key] === undefined ? 0 : Number(prod[key]);
      });
      renderLines();
    });
    [f.discount, f.tax, f.shipping].forEach(function (i) { i.addEventListener('input', renderTotals); });

    var bar = [];
    var back = h('button', { type: 'button', class: 'adm-link adm-back-inline', text: '← All proformas', onclick: closeEditor });
    var title = h('h2', { text: S.editing ? S.editing.number : (isCopy ? 'New proforma (copy)' : 'New proforma') });
    if (S.editing) {
      bar.push(h('span', { class: 'badge adm-st-' + S.editing.status, text: STATUS[S.editing.status] }));
      if (canWrite()) {
        var st = h('select', { 'aria-label': 'Change status' }, Object.keys(STATUS).map(function (k) { return h('option', { value: k, text: 'Mark as ' + STATUS[k].toLowerCase() }); }));
        st.value = S.editing.status;
        st.addEventListener('change', function () { setStatus(st.value); });
        bar.push(st);
      }
      bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Print / PDF', onclick: printDoc }));
      if (canWrite()) bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Duplicate', onclick: function () { duplicate(S.editing); } }));
      if (canWrite() && S.editing.status === 'draft') bar.push(h('button', { type: 'button', class: 'btn btn-dark btn-sm adm-danger', text: 'Delete', onclick: remove }));
    }
    var lockNote = S.editing && S.editing.status === 'accepted' && canWrite()
      ? h('p', { class: 'adm-muted', text: 'This proforma is accepted, so it is locked. Use Duplicate to make a changed copy.' }) : (!canWrite() ? h('p', { class: 'adm-muted', text: 'You can read proformas but not change them.' }) : null);

    var save = h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Save proforma', hidden: locked });
    var form = h('form', { class: 'adm-pf-form', novalidate: true },
      h('div', { class: 'adm-pf-head' }, back, title, h('div', { class: 'adm-pf-actions' }, bar)),
      lockNote,
      h('section', null, h('h3', { text: 'Customer' }),
        h('div', { class: 'adm-dialog-grid' },
          field('Saved customer', f.customer), field('Name *', f.name), field('Contact', f.contact), field('Email', f.email), field('Address', f.address, 'adm-field-full'))),
      h('section', null, h('h3', { text: 'Details' }),
        h('div', { class: 'adm-dialog-grid adm-grid3' }, field('Currency', f.currency), field('Issue date', f.issue), field('Valid until', f.valid))),
      h('section', null, h('h3', { text: 'Lines' }), f.linesBox,
        locked ? null : h('div', { class: 'adm-pf-addrow' }, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Add line', onclick: function () { S.lines.push(blankLine()); renderLines(); } }))),
      h('section', { class: 'adm-pf-sum' },
        h('div', { class: 'adm-dialog-grid adm-grid3' }, field('Discount', f.discount), field('Tax %', f.tax), field('Shipping', f.shipping)), f.totals),
      h('section', null, h('div', { class: 'adm-dialog-grid' }, field('Notes (shown on the document)', f.notes, 'adm-field-full'), field('Terms', f.terms, 'adm-field-full'))),
      f.error,
      h('div', { class: 'adm-reply-foot' }, f.message, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Close', onclick: closeEditor }), save));
    form.addEventListener('submit', save_);
    els.editor.replaceChildren(form);
    els.list.hidden = true;
    els.editor.hidden = false;
    renderLines();
    title.setAttribute('tabindex', '-1');
    title.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function renderLines() {
    var locked = S.locked;
    var cur = els.f.currency.value;
    var key = cur === 'HTG' ? 'price_htg' : 'price_usd';
    var head = h('div', { class: 'adm-line adm-line-head', 'aria-hidden': 'true' },
      h('span', { text: 'Product' }), h('span', { text: 'Description' }), h('span', { text: 'Unit' }), h('span', { text: 'Qty' }), h('span', { text: 'Price' }), h('span', { text: 'Amount' }), h('span'));
    var rows = S.lines.map(function (l, idx) {
      var prod = h('select', { 'aria-label': 'Product', disabled: locked },
        [h('option', { value: '', text: 'Custom line' })].concat(S.products.filter(function (x) { return x.active || x.id === l.product_id; })
          .map(function (x) { return h('option', { value: x.id, text: (x.sku ? x.sku + ' ' : '') + x.name }); })));
      prod.value = l.product_id || '';
      prod.addEventListener('change', function () {
        var x = S.products.find(function (q) { return q.id === prod.value; });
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
        amount.textContent = money(r2((Number(l.qty) || 0) * (Number(l.unit_price) || 0)), els.f.currency.value);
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
    var t = currentTotals(), cur = els.f.currency.value;
    function row(k, v, strong) { return [h('dt', { text: k }), h('dd', { class: strong ? 'is-total' : '', text: money(v, cur) })]; }
    var kids = [].concat(row('Subtotal', t.subtotal));
    if (num(els.f.discount.value) > 0) kids = kids.concat(row('Discount', -num(els.f.discount.value)));
    if (num(els.f.tax.value) > 0) kids = kids.concat(row('Tax ' + num(els.f.tax.value) + '%', t.tax));
    if (num(els.f.shipping.value) > 0) kids = kids.concat(row('Shipping', num(els.f.shipping.value)));
    kids = kids.concat(row('Total', t.total, true));
    els.f.totals.replaceChildren.apply(els.f.totals, kids);
  }

  function payload() {
    var f = els.f;
    return {
      id: S.editing ? S.editing.id : undefined,
      customer_id: f.customer.value || null,
      customer_name: f.name.value.trim(), customer_contact: f.contact.value.trim(), customer_email: f.email.value.trim(), customer_address: f.address.value.trim(),
      currency: f.currency.value, issue_date: f.issue.value || null, valid_until: f.valid.value || null,
      discount: num(f.discount.value) || 0, tax_percent: num(f.tax.value) || 0, shipping: num(f.shipping.value) || 0,
      notes: f.notes.value.trim(), terms: f.terms.value.trim(),
      items: S.lines.map(function (l) { return { product_id: l.product_id || null, description: String(l.description).trim(), unit: String(l.unit).trim() || 'pcs', qty: Number(l.qty), unit_price: Number(l.unit_price) }; })
    };
  }

  function dbMessage(error) {
    var m = (error && error.message) || 'Something went wrong';
    return m.replace(/^.*?ERROR:\s*/, '');
  }

  async function save_(ev) {
    ev.preventDefault();
    var f = els.f;
    f.error.hidden = true;
    var body = payload();
    for (var i = 0; i < body.items.length; i++) {
      var it = body.items[i];
      if (!it.description) return fail('Line ' + (i + 1) + ' needs a description.');
      if (!isFinite(it.qty) || it.qty <= 0) return fail('Line ' + (i + 1) + ' needs a quantity above 0.');
      if (!isFinite(it.unit_price) || it.unit_price < 0) return fail('Line ' + (i + 1) + ' needs a price of 0 or more.');
    }
    if (!body.customer_name) return fail('Choose a customer or type a name.');
    var btn = ev.submitter || ev.target.querySelector('[type=submit]');
    if (btn) btn.disabled = true;
    var res = await app.sb.rpc('save_proforma', { p: body });
    if (btn) btn.disabled = false;
    if (res.error) return fail(dbMessage(res.error));
    await loadAll();
    var saved = S.rows.find(function (r) { return r.id === res.data; });
    if (saved) { S.editing = saved; S.locked = !canWrite() || saved.status === 'accepted'; renderEditor(saved, 'Saved as ' + saved.number + '.'); }
    else closeEditor();
    function fail(msg) { f.error.textContent = msg; f.error.hidden = false; f.error.scrollIntoView({ block: 'nearest' }); }
  }

  async function setStatus(status) {
    var res = await app.sb.rpc('set_proforma_status', { p_id: S.editing.id, p_status: status });
    if (res.error) { els.f.error.textContent = dbMessage(res.error); els.f.error.hidden = false; return; }
    await loadAll();
    var p = S.rows.find(function (r) { return r.id === S.editing.id; });
    if (p) await openEditor(p);
  }

  async function remove() {
    if (!window.confirm('Delete draft ' + S.editing.number + '? This cannot be undone.')) return;
    var res = await app.sb.rpc('delete_proforma', { p_id: S.editing.id });
    if (res.error) { els.f.error.textContent = dbMessage(res.error); els.f.error.hidden = false; return; }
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

  // ---------- print / PDF ----------
  function printDoc() {
    var p = S.editing;
    var host = $('print-doc');
    var cur = p.currency;
    var items = S.lines;
    var t = totals(items.map(function (l) { return { qty: l.qty, unit_price: l.unit_price }; }), p.discount, p.tax_percent, p.shipping);
    var c = S.settings || {};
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
    var parts = [
      h('div', { class: 'pd-top' },
        h('div', null, h('img', { src: 'assets/img/logo.png', alt: c.legal_name || 'TOP Supplies', class: 'pd-logo' }),
          h('p', { class: 'pd-co' }, h('b', { text: c.legal_name || '' }), h('br'), c.address || '', h('br'), [c.email, c.phone].filter(Boolean).join('  |  '), c.tax_id ? h('br') : null, c.tax_id ? 'Tax ID: ' + c.tax_id : null)),
        h('div', { class: 'pd-meta' }, h('h1', { text: 'Proforma' }),
          h('p', null, h('b', { text: p.number }), h('br'), 'Date: ' + p.issue_date, p.valid_until ? h('br') : null, p.valid_until ? 'Valid until: ' + p.valid_until : null))),
      h('div', { class: 'pd-bill' }, h('p', { class: 'pd-label', text: 'Prepared for' }),
        h('p', null, h('b', { text: p.customer_name }), p.customer_contact ? h('br') : null, p.customer_contact || null,
          p.customer_address ? h('br') : null, p.customer_address || null, p.customer_email ? h('br') : null, p.customer_email || null)),
      tbl,
      h('table', { class: 'pd-sum' }, h('tbody', null, sum)),
      p.notes ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Notes' }), h('p', { text: p.notes })) : null,
      c.payment_info ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Payment information' }), h('p', { text: c.payment_info })) : null,
      p.terms ? h('div', { class: 'pd-text' }, h('p', { class: 'pd-label', text: 'Terms' }), h('p', { text: p.terms })) : null];
    host.replaceChildren.apply(host, parts.filter(Boolean));
    var old = document.title;
    document.title = p.number;
    window.print();
    document.title = old;
  }

  // ---------- company details (owner) ----------
  var COMPANY = [
    ['legal_name', 'Legal name', 160, true], ['address', 'Address', 300, true], ['email', 'Email', 254], ['phone', 'Phone', 40],
    ['website', 'Website', 120], ['tax_id', 'Tax ID', 60], ['payment_info', 'Payment information (bank, wire, etc.)', 1000, true, 'textarea'],
    ['default_terms', 'Default terms on new proformas', 2000, true, 'textarea']
  ];
  function openCompany() {
    var c = S.settings || {}, inputs = {};
    var kids = COMPANY.map(function (d) {
      var input = d[4] === 'textarea' ? h('textarea', { rows: '3', maxlength: d[2] }) : h('input', { type: 'text', maxlength: d[2] });
      input.value = c[d[0]] || '';
      inputs[d[0]] = input;
      return field(d[1], input, d[3] ? 'adm-field-full' : '');
    });
    var days = h('input', { type: 'number', min: '1', max: '365', value: c.validity_days || 30 });
    kids.push(field('Proforma valid for (days)', days));
    var err = h('p', { class: 'adm-error', role: 'alert', hidden: true });
    var form = h('form', { class: 'adm-dialog-form', novalidate: true }, h('h2', { text: 'Company details' }),
      h('div', { class: 'adm-dialog-grid' }, kids), err,
      h('div', { class: 'adm-reply-foot' }, h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Cancel', onclick: function () { els.companyDialog.close(); } }), h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Save' })));
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var patch = {};
      COMPANY.forEach(function (d) { patch[d[0]] = inputs[d[0]].value.trim(); });
      patch.validity_days = Math.round(num(days.value));
      if (!(patch.validity_days >= 1 && patch.validity_days <= 365)) { err.textContent = 'Validity must be 1 to 365 days.'; err.hidden = false; return; }
      var res = await app.sb.from('company_settings').update(patch).eq('id', 1);
      if (res.error) { err.textContent = 'Could not save: ' + res.error.message; err.hidden = false; return; }
      els.companyDialog.close();
      await loadAll();
    });
    els.companyDialog.replaceChildren(form);
    els.companyDialog.showModal();
  }

  app.sections.proformas = {
    open: function () {
      if (!els.list) buildList();
      renderList();
      loadAll();
    }
  };
})();
