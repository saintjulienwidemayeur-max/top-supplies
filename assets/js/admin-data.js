// Admin: customers and products. Plain list + dialog form on top of Supabase tables (see supabase/migrations).
// Row access is enforced by the database: every admin can read, owner and sales can change, accounting is read only.
(function () {
  'use strict';
  var app = window.AdminApp;
  if (!app) return;
  var h = app.h;
  var $ = function (id) { return document.getElementById(id); };

  function photoUrl(path) { return path ? app.sb.storage.from('product-images').getPublicUrl(path).data.publicUrl : ''; }

  // Shrinks a photo to at most 900 px and re-encodes it as JPEG, so uploads stay small (a few tens of KB).
  function resizeImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, 900 / Math.max(img.width, img.height));
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale)); c.height = Math.max(1, Math.round(img.height * scale));
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(function (b) { b ? resolve(b) : reject(new Error('encode')); }, 'image/jpeg', 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('read')); };
      img.src = url;
    });
  }

  function canWrite() { return app.role === 'owner' || app.role === 'sales'; }

  function money(v, cur) {
    if (v === null || v === undefined || v === '') return '';
    var n = Number(v);
    if (!isFinite(n)) return '';
    return (cur === 'HTG' ? 'G ' : '$') + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /**
   * cfg: { key, table, noun, plural, order, fields:[{name,label,type,required,max,placeholder,full,options,def}],
   *        columns:[{label, cell(row) -> string}], searchOf(row) -> string, filters?:[{label, test(row)}], blank() -> object }
   */
  function makeSection(cfg) {
    var root = $('view-' + cfg.key);
    var state = { rows: [], q: '', filter: 0, loaded: false, editing: null };
    var els = {};

    function build() {
      els.search = h('input', { type: 'search', placeholder: 'Search ' + cfg.plural, 'aria-label': 'Search ' + cfg.plural });
      els.search.addEventListener('input', function () { state.q = els.search.value; render(); });
      els.filter = null;
      if (cfg.filters) {
        els.filter = h('select', { 'aria-label': 'Filter' }, cfg.filters.map(function (f, i) { return h('option', { value: i, text: f.label }); }));
        els.filter.addEventListener('change', function () { state.filter = Number(els.filter.value); render(); });
      }
      els.add = h('button', { type: 'button', class: 'btn btn-red btn-sm', text: 'New ' + cfg.noun, onclick: function () { openForm(null); } });
      els.count = h('span', { class: 'adm-muted' });
      els.status = h('p', { class: 'adm-muted adm-data-status', role: 'status' });
      els.body = h('tbody');
      els.empty = h('p', { class: 'adm-empty', hidden: true });
      var head = h('tr', null, cfg.columns.map(function (c) { return h('th', { scope: 'col', text: c.label }); }).concat([h('th', { scope: 'col' }, h('span', { class: 'sr-only', text: 'Actions' }))]));
      els.dialog = buildDialog();
      root.replaceChildren(
        h('div', { class: 'adm-data-tools' }, els.search, els.filter, els.count, els.add),
        els.status,
        h('div', { class: 'adm-data-wrap' }, h('table', { class: 'adm-table' }, h('thead', null, head), els.body), els.empty),
        els.dialog);
    }

    function buildDialog() {
      els.form = h('form', { class: 'adm-dialog-form', novalidate: true });
      els.formTitle = h('h2', { tabindex: '-1' });
      els.formError = h('p', { class: 'adm-error', role: 'alert', hidden: true });
      els.inputs = {};
      var fieldEls = cfg.fields.map(function (f) {
        var input;
        if (f.type === 'image') {
          els.img = { file: null, removed: false };
          els.img.preview = h('img', { class: 'adm-photo', alt: '', hidden: true });
          els.img.input = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', 'aria-label': 'Photo file' });
          els.img.remove = h('button', { type: 'button', class: 'adm-link adm-danger', text: 'Remove photo', hidden: true });
          els.img.input.addEventListener('change', function () {
            var file = els.img.input.files && els.img.input.files[0];
            if (!file) return;
            if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { els.formError.textContent = 'Choose a JPG, PNG or WebP photo.'; els.formError.hidden = false; els.img.input.value = ''; return; }
            els.formError.hidden = true;
            els.img.file = file; els.img.removed = false;
            els.img.preview.src = URL.createObjectURL(file); els.img.preview.hidden = false; els.img.remove.hidden = false;
          });
          els.img.remove.addEventListener('click', function () {
            els.img.file = null; els.img.removed = true; els.img.input.value = '';
            els.img.preview.hidden = true; els.img.preview.removeAttribute('src'); els.img.remove.hidden = true;
          });
          els.inputs[f.name] = els.img.input;
          return h('div', { class: 'field adm-field-full' }, f.label, h('div', { class: 'adm-photo-row' }, els.img.preview, h('div', { class: 'adm-photo-tools' }, els.img.input, els.img.remove)));
        }
        if (f.type === 'textarea') input = h('textarea', { rows: '3', maxlength: f.max });
        else if (f.type === 'checkbox') input = h('input', { type: 'checkbox' });
        else input = h('input', { type: f.type || 'text', maxlength: f.max, placeholder: f.placeholder, step: f.type === 'number' ? '0.01' : null, min: f.type === 'number' ? '0' : null, inputmode: f.type === 'number' ? 'decimal' : null, autocomplete: 'off' });
        input.name = f.name;
        els.inputs[f.name] = input;
        if (f.type === 'checkbox') return h('label', { class: 'adm-check adm-field-full' }, input, ' ' + f.label);
        return h('label', { class: 'field' + (f.full ? ' adm-field-full' : '') }, f.label + (f.required ? ' *' : ''), input);
      });
      els.save = h('button', { type: 'submit', class: 'btn btn-red btn-sm', text: 'Save' });
      var cancel = h('button', { type: 'button', class: 'btn btn-dark btn-sm', text: 'Cancel', onclick: function () { els.dialogEl.close(); } });
      els.form.append(els.formTitle, h('div', { class: 'adm-dialog-grid' }, fieldEls), els.formError, h('div', { class: 'adm-reply-foot' }, cancel, els.save));
      els.form.addEventListener('submit', save);
      els.dialogEl = h('dialog', { class: 'adm-dialog', 'aria-labelledby': 'dlg-' + cfg.key }, els.form);
      els.formTitle.id = 'dlg-' + cfg.key;
      return els.dialogEl;
    }

    function visible() {
      var q = state.q.trim().toLowerCase();
      var test = cfg.filters ? cfg.filters[state.filter].test : null;
      return state.rows.filter(function (r) { return (!test || test(r)) && (!q || cfg.searchOf(r).toLowerCase().indexOf(q) !== -1); });
    }

    function render() {
      var rows = visible();
      els.body.replaceChildren.apply(els.body, rows.map(function (r) {
        var actions = canWrite()
          ? [h('button', { type: 'button', class: 'adm-link', text: 'Edit', onclick: function () { openForm(r); } }),
             h('button', { type: 'button', class: 'adm-link adm-danger', text: 'Delete', onclick: function () { remove(r); } })]
          : [h('button', { type: 'button', class: 'adm-link', text: 'View', onclick: function () { openForm(r); } })];
        return h('tr', null,
          cfg.columns.map(function (c) { return h('td', { 'data-label': c.label }, c.render ? c.render(r) : c.cell(r)); }),
          h('td', { class: 'adm-actions' }, actions));
      }));
      els.empty.hidden = rows.length > 0;
      els.empty.textContent = state.loaded ? (state.q || state.filter ? 'Nothing matches.' : 'No ' + cfg.plural + ' yet.' + (canWrite() ? ' Use "New ' + cfg.noun + '" to add one.' : '')) : '';
      els.count.textContent = state.loaded ? rows.length + (rows.length === 1 ? ' ' + cfg.noun : ' ' + cfg.plural) : '';
      els.add.hidden = !canWrite();
    }

    async function load() {
      els.status.textContent = state.loaded ? '' : 'Loading...';
      var res = await app.sb.from(cfg.table).select('*').order(cfg.order, { ascending: true }).limit(2000);
      if (res.error) {
        if (app.sessionExpired(res.error)) return app.signOut();
        els.status.textContent = 'Could not load: ' + res.error.message;
        return;
      }
      els.status.textContent = '';
      state.rows = res.data || [];
      state.loaded = true;
      render();
    }

    function openForm(row) {
      state.editing = row;
      var writable = canWrite();
      els.formTitle.textContent = row ? (writable ? 'Edit ' : '') + cfg.noun : 'New ' + cfg.noun;
      els.formError.hidden = true;
      cfg.fields.forEach(function (f) {
        var input = els.inputs[f.name];
        var v = row ? row[f.name] : (f.def !== undefined ? f.def : '');
        if (f.type === 'image') {
          els.img.file = null; els.img.removed = false; els.img.input.value = '';
          var url = v ? photoUrl(v) : '';
          els.img.preview.hidden = !url; if (url) els.img.preview.src = url; else els.img.preview.removeAttribute('src');
          els.img.remove.hidden = !url || !writable;
          input.disabled = !writable;
          return;
        }
        if (f.type === 'checkbox') input.checked = !!v;
        else input.value = v === null || v === undefined ? '' : v;
        input.disabled = !writable;
      });
      els.save.hidden = !writable;
      if (!els.dialogEl.open) els.dialogEl.showModal();
      els.formTitle.focus({ preventScroll: true });
    }

    function collect() {
      var out = {};
      for (var i = 0; i < cfg.fields.length; i++) {
        var f = cfg.fields[i], input = els.inputs[f.name], v;
        if (f.type === 'checkbox') { out[f.name] = input.checked; continue; }
        if (f.type === 'image') { out[f.name] = els.img.removed ? '' : (state.editing ? state.editing[f.name] || '' : ''); continue; }
        v = input.value.trim();
        if (f.required && !v) return { error: f.label + ' is required.' };
        if (f.type === 'number') {
          if (v === '') { out[f.name] = null; continue; }
          var n = Number(v.replace(',', '.'));
          if (!isFinite(n) || n < 0) return { error: f.label + ' must be a number, 0 or more.' };
          out[f.name] = Math.round(n * 100) / 100;
        } else if (f.type === 'email' && v && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v)) {
          return { error: 'Enter a valid email address.' };
        } else {
          out[f.name] = v === '' && f.def !== undefined ? f.def : v;
        }
      }
      return { values: out };
    }

    async function save(ev) {
      ev.preventDefault();
      var got = collect();
      if (got.error) { els.formError.textContent = got.error; els.formError.hidden = false; return; }
      els.save.disabled = true;
      var oldPath = state.editing && els.img ? state.editing.image_path || '' : '';
      if (els.img && els.img.file) {
        els.formError.hidden = true;
        var blob;
        try { blob = await resizeImage(els.img.file); } catch (e) { els.save.disabled = false; els.formError.textContent = 'This photo could not be read. Try another one.'; els.formError.hidden = false; return; }
        var path = (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now())) + '.jpg';
        var up = await app.sb.storage.from('product-images').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
        if (up.error) { els.save.disabled = false; els.formError.textContent = 'Could not upload the photo: ' + up.error.message; els.formError.hidden = false; return; }
        got.values.image_path = path;
      }
      var q = app.sb.from(cfg.table);
      var res = state.editing ? await q.update(got.values).eq('id', state.editing.id) : await q.insert(got.values);
      els.save.disabled = false;
      if (res.error) {
        els.formError.textContent = res.error.code === '23505' ? 'That ' + (cfg.uniqueLabel || 'value') + ' is already used.' : 'Could not save: ' + res.error.message;
        els.formError.hidden = false;
        return;
      }
      if (els.img && oldPath && got.values.image_path !== oldPath) app.sb.storage.from('product-images').remove([oldPath]);
      els.dialogEl.close();
      await load();
    }

    async function remove(row) {
      if (!window.confirm('Delete ' + cfg.noun + ' "' + row.name + '"? This cannot be undone.')) return;
      var res = await app.sb.from(cfg.table).delete().eq('id', row.id);
      if (res.error) { els.status.textContent = 'Could not delete: ' + res.error.message; return; }
      if (row.image_path) app.sb.storage.from('product-images').remove([row.image_path]);
      await load();
    }

    app.sections[cfg.key] = {
      open: function () {
        if (!els.body) build();
        render();
        load();
      }
    };
  }

  makeSection({
    key: 'customers', table: 'customers', noun: 'customer', plural: 'customers', order: 'name',
    fields: [
      { name: 'name', label: 'Company or name', required: true, max: 120, full: true },
      { name: 'contact_name', label: 'Contact person', max: 120 },
      { name: 'email', label: 'Email', type: 'email', max: 254 },
      { name: 'phone', label: 'Phone', max: 40 },
      { name: 'tax_id', label: 'Tax ID', max: 60 },
      { name: 'address', label: 'Address', max: 300, full: true },
      { name: 'city', label: 'City', max: 80 },
      { name: 'country', label: 'Country', max: 80 },
      { name: 'notes', label: 'Notes', type: 'textarea', max: 2000, full: true }
    ],
    columns: [
      { label: 'Customer', render: function (r) { return h('span', null, h('b', { text: r.name }), r.contact_name ? h('span', { class: 'adm-sub', text: r.contact_name }) : null); }, cell: function (r) { return r.name; } },
      { label: 'Email', cell: function (r) { return r.email; } },
      { label: 'Phone', cell: function (r) { return r.phone; } },
      { label: 'Location', cell: function (r) { return [r.city, r.country].filter(Boolean).join(', '); } }
    ],
    searchOf: function (r) { return [r.name, r.contact_name, r.email, r.phone, r.city, r.country, r.tax_id].join(' '); }
  });

  makeSection({
    key: 'products', table: 'products', noun: 'product', plural: 'products', order: 'name', uniqueLabel: 'SKU',
    fields: [
      { name: 'name', label: 'Product name', required: true, max: 160, full: true },
      { name: 'image_path', label: 'Photo', type: 'image' },
      { name: 'sku', label: 'SKU / part number', max: 60 },
      { name: 'unit', label: 'Unit', max: 20, def: 'pcs', placeholder: 'pcs' },
      { name: 'price_usd', label: 'Price USD', type: 'number' },
      { name: 'price_htg', label: 'Price HTG (goud)', type: 'number' },
      { name: 'description', label: 'Description', type: 'textarea', max: 1000, full: true },
      { name: 'active', label: 'Active (can be put on a proforma)', type: 'checkbox', def: true }
    ],
    columns: [
      { label: 'Product', render: function (r) { return h('span', { class: 'adm-prod' }, r.image_path ? h('img', { class: 'adm-thumb', src: photoUrl(r.image_path), alt: '', loading: 'lazy' }) : h('span', { class: 'adm-thumb adm-thumb-none', 'aria-hidden': 'true' }), h('span', null, h('b', { text: r.name }), r.sku ? h('span', { class: 'adm-sub', text: r.sku }) : null)); }, cell: function (r) { return r.name; } },
      { label: 'Unit', cell: function (r) { return r.unit; } },
      { label: 'USD', cell: function (r) { return money(r.price_usd, 'USD'); } },
      { label: 'HTG', cell: function (r) { return money(r.price_htg, 'HTG'); } },
      { label: 'Status', cell: function (r) { return r.active ? 'Active' : 'Inactive'; } }
    ],
    filters: [
      { label: 'All products', test: function () { return true; } },
      { label: 'Active only', test: function (r) { return r.active; } },
      { label: 'Inactive only', test: function (r) { return !r.active; } }
    ],
    searchOf: function (r) { return [r.name, r.sku, r.description].join(' '); }
  });
})();
