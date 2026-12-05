// TOP Supplies & Infrastructures LLC — site scripts
(function () {
  // Mobile menu
  var btn = document.querySelector('.menu-btn');
  var nav = document.getElementById('nav');
  if (btn && nav) {
    btn.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  // Footer year
  document.querySelectorAll('[data-year]').forEach(function (el) { el.textContent = new Date().getFullYear(); });

  var params = new URLSearchParams(location.search);

  // Products filter
  var list = document.querySelector('.products');
  if (list) {
    var items = Array.prototype.slice.call(list.querySelectorAll('.prod'));
    var buttons = Array.prototype.slice.call(document.querySelectorAll('.cat-btn'));
    var title = document.getElementById('cat-title');
    var count = document.getElementById('cat-count');
    var empty = document.getElementById('empty');
    var search = document.getElementById('q');
    var current = 'all';

    buttons.forEach(function (b) {
      var c = b.dataset.cat;
      var n = c === 'all' ? items.length : items.filter(function (i) { return i.dataset.cat === c; }).length;
      b.querySelector('span:last-child').textContent = n;
      b.addEventListener('click', function () { apply(c); });
    });

    function apply(cat) {
      current = cat;
      var q = (search && search.value || '').trim().toLowerCase();
      var shown = 0;
      items.forEach(function (i) {
        var ok = (cat === 'all' || i.dataset.cat === cat) && (!q || i.textContent.toLowerCase().indexOf(q) > -1);
        i.hidden = !ok; if (ok) shown++;
      });
      buttons.forEach(function (b) {
        var on = b.dataset.cat === cat;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (on && title) title.textContent = b.querySelector('span').textContent;
      });
      if (count) count.textContent = shown + ' product line' + (shown === 1 ? '' : 's') + ' · prices on request';
      if (empty) empty.hidden = shown !== 0;
    }

    var sf = document.getElementById('search-form');
    if (sf) sf.addEventListener('submit', function (e) { e.preventDefault(); apply(current); });
    if (search) search.addEventListener('input', function () { apply(current); });

    var startCat = params.get('cat');
    if (params.get('q') && search) search.value = params.get('q');
    apply(buttons.some(function (b) { return b.dataset.cat === startCat; }) ? startCat : 'all');
  }

  // Quick part finder → contact page with prefilled values
  var finder = document.getElementById('finder');
  if (finder) {
    finder.addEventListener('submit', function (e) {
      e.preventDefault();
      var d = new FormData(finder);
      var p = new URLSearchParams();
      ['brand', 'part', 'qty'].forEach(function (k) { if (d.get(k)) p.set(k, d.get(k)); });
      location.href = 'contact.html?' + p.toString() + '#quote';
    });
  }

  // Prefill quote form
  var quote = document.getElementById('quote-form');
  if (quote) {
    var brandMap = { Perkins: 'Perkins spare parts', Deutz: 'Deutz spare parts', Stulz: 'Stulz cooling filters', Batteries: 'Batteries' };
    var cat = params.get('cat') || brandMap[params.get('brand')];
    if (cat && quote.category) {
      Array.prototype.forEach.call(quote.category.options, function (o) { if (o.value === cat) quote.category.value = cat; });
    }
    if (params.get('part') && quote.parts) {
      quote.parts.value = params.get('part') + ' — ' + (params.get('qty') || '1');
    }
    var file = quote.querySelector('input[type=file]');
    var fileLabel = document.getElementById('file-label');
    if (file && fileLabel) file.addEventListener('change', function () {
      if (file.files.length) fileLabel.textContent = file.files[0].name;
    });
  }
})();
