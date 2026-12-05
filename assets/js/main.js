// TOP Supplies & Infrastructures LLC - site scripts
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

  // Services slider (scroll-snap track + arrows + tabs + autoplay)
  var slider = document.querySelector('[data-svc-slider]');
  if (slider) {
    var track = slider.querySelector('.svc-track');
    var slides = Array.prototype.slice.call(track.querySelectorAll('.svc-slide'));
    var tabs = Array.prototype.slice.call(slider.querySelectorAll('[data-svc-go]'));
    var toggle = slider.querySelector('[data-svc-toggle]');
    var prevBtn = document.querySelector('[data-svc-prev]');
    var nextBtn = document.querySelector('[data-svc-next]');
    var counter = document.querySelector('[data-svc-current]');
    var active = -1;

    // Autoplay: the red line on the active tab is the timer (CSS animation "svc-fill").
    // When it ends we go to the next slide. CSS pauses it on hover, keyboard focus, pop-up open or when off-screen.
    var attr = slider.getAttribute('data-autoplay');
    var delay = parseInt(attr, 10) || 8000;
    var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    slider.style.setProperty('--svc-delay', delay + 'ms');

    var offsetOf = function (i) { return slides[i].offsetLeft - slides[0].offsetLeft; };
    var indexNow = function () {
      var step = slides.length > 1 ? offsetOf(1) : track.clientWidth;
      return Math.max(0, Math.min(slides.length - 1, Math.round(track.scrollLeft / step)));
    };
    var paint = function (i) {
      if (i === active) return;
      active = i;
      tabs.forEach(function (t, n) {
        if (n === i) t.setAttribute('aria-current', 'true'); else t.removeAttribute('aria-current');
      });
      if (counter) counter.textContent = '0' + (i + 1);
    };
    var jump = function (i, fade) { // no scroll animation
      track.style.scrollBehavior = 'auto';
      track.scrollLeft = offsetOf(i);
      track.style.scrollBehavior = '';
      if (fade) { // quick fade so the loop back to slide 1 is not a long sweep
        track.classList.remove('is-wrapping');
        void track.offsetWidth;
        track.classList.add('is-wrapping');
      }
      paint(i);
    };
    var go = function (i) {
      var n = slides.length;
      if (i < 0 || i >= n) { jump((i + n) % n, true); return; } // loop
      track.scrollTo({ left: offsetOf(i), behavior: 'smooth' });
    };
    var setPaused = function (flag) {
      slider.classList.toggle('is-paused', flag);
      if (toggle) toggle.setAttribute('aria-label', flag ? 'Play slideshow' : 'Pause slideshow');
    };

    tabs.forEach(function (t, n) { t.addEventListener('click', function () { go(n); }); });
    if (prevBtn) prevBtn.addEventListener('click', function () { go(active - 1); });
    if (nextBtn) nextBtn.addEventListener('click', function () { go(active + 1); });
    if (toggle) toggle.addEventListener('click', function () { setPaused(!slider.classList.contains('is-paused')); });
    slider.addEventListener('animationend', function (e) {
      if (e.animationName === 'svc-fill') go(active + 1);
    });

    var ticking = false;
    track.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { ticking = false; paint(indexNow()); });
    }, { passive: true });
    window.addEventListener('resize', function () { jump(Math.max(active, 0)); });

    // Links like index.html#logistics open the matching slide
    var fromHash = function () {
      var id = location.hash.slice(1);
      slides.forEach(function (s, n) { if (s.id === id) jump(n); });
    };
    window.addEventListener('hashchange', fromHash);
    fromHash();
    paint(indexNow());

    setPaused(reduceMotion || attr === 'off'); // visitors who prefer less motion start paused
    if ('IntersectionObserver' in window) { // only run while the slider is on screen
      new IntersectionObserver(function (entries) {
        slider.classList.toggle('is-offscreen', !entries[0].isIntersecting);
      }, { threshold: 0.3 }).observe(slider);
    } else {
      slider.classList.remove('is-offscreen');
    }
  }

  // Service pop-ups ("Learn more")
  Array.prototype.forEach.call(document.querySelectorAll('[data-svc-open]'), function (btn) {
    var dlg = document.getElementById(btn.getAttribute('data-svc-open'));
    if (!dlg) return;
    var pressedOnBackdrop = false;
    btn.addEventListener('click', function () {
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      document.documentElement.classList.add('modal-open');
    });
    // close when clicking the dark backdrop (not when a text selection ends there)
    dlg.addEventListener('pointerdown', function (e) { pressedOnBackdrop = e.target === dlg; });
    dlg.addEventListener('click', function (e) { if (e.target === dlg && pressedOnBackdrop) dlg.close(); });
    dlg.addEventListener('close', function () { document.documentElement.classList.remove('modal-open'); });
  });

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
      quote.parts.value = params.get('part') + ' x ' + (params.get('qty') || '1');
    }
    var file = quote.querySelector('input[type=file]');
    var fileLabel = document.getElementById('file-label');
    if (file && fileLabel) file.addEventListener('change', function () {
      if (file.files.length) fileLabel.textContent = file.files[0].name;
    });
  }
})();
