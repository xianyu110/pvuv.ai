(function () {
  function apply(t) {
    if (t !== 'light' && t !== 'dark' && t !== 'system') t = 'light';
    try { localStorage.setItem('theme', t); } catch (e) {}
    var dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.dataset.theme = t;
    document.querySelectorAll('.th button[data-mode]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-mode') === t ? 'true' : 'false');
    });
  }
  apply(document.documentElement.dataset.theme || 'light');
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.th button[data-mode]');
    if (b) apply(b.getAttribute('data-mode'));
  });
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
      if ((localStorage.getItem('theme') || 'light') === 'system') apply('system');
    });
  } catch (e) {}
  var input = document.querySelector('.q input');
  var box = document.querySelector('.qr');
  if (!input || !box) return;
  var root = document.body.getAttribute('data-root') || './';
  var index = null;
  function load() {
    if (index) return Promise.resolve(index);
    return fetch(root.replace(/\/?$/, '/') + 'assets/search-index.json').then(function (r) { return r.json(); }).then(function (j) { index = j; return j; }).catch(function () { index = []; return index; });
  }
  function render(q) {
    q = (q || '').trim().toLowerCase();
    if (!q) { box.classList.remove('open'); box.innerHTML = ''; return; }
    load().then(function (items) {
      var hits = items.filter(function (it) {
        return (it.t || '').toLowerCase().indexOf(q) >= 0 || (it.z || '').toLowerCase().indexOf(q) >= 0;
      }).slice(0, 12);
      box.innerHTML = hits.length ? hits.map(function (it) {
        return '<a href="' + root.replace(/\/?$/, '/') + it.h + '"><span class="kind">' + (it.k || '') + '</span><span>' + it.t + '</span></a>';
      }).join('') : '<p class="muted">无结果</p>';
      box.classList.add('open');
    });
  }
  input.addEventListener('input', function () { render(input.value); });
  input.addEventListener('focus', function () { if (input.value) render(input.value); });
  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && document.activeElement !== input && !/^(INPUT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '')) {
      e.preventDefault(); input.focus();
    }
    if (e.key === 'Escape') { box.classList.remove('open'); input.blur(); }
  });
  document.addEventListener('click', function (e) { if (!e.target.closest('.q')) box.classList.remove('open'); });
})();
