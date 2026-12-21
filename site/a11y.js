// Keyboard help shared by the public pages: Tab stays inside an open dialog,
// and the account menu opens and closes from the keyboard.
(function () {
  function openDialog() {
    return [].filter.call(document.querySelectorAll('[role="dialog"][aria-modal="true"]'), function (d) { return d.getClientRects().length; }).pop();
  }
  document.addEventListener('keydown', function (e) {
    var menu = document.getElementById('uDrop'), btn = document.getElementById('userBtn');
    if (e.key === 'Escape' && menu && menu.classList.contains('open')) { window.utvMenu(false); btn.focus(); }
    if (e.key !== 'Tab') return;
    var d = openDialog(); if (!d) return;
    var f = [].filter.call(d.querySelectorAll('a[href],button,input,select,textarea,iframe,[tabindex="0"]'), function (x) { return !x.disabled && x.tabIndex >= 0 && x.getClientRects().length; });
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1], at = document.activeElement;
    if (!d.contains(at)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  });
  window.utvMenu = function (open) {
    var m = document.getElementById('uDrop'), b = document.getElementById('userBtn'); if (!m || !b) return;
    if (open === undefined) open = !m.classList.contains('open');
    m.classList.toggle('open', open); b.setAttribute('aria-expanded', String(open));
  };
  document.addEventListener('click', function (e) { if (!e.target.closest('.user-pill')) window.utvMenu(false); });
  // Leaving the menu with Tab closes it.
  document.addEventListener('focusin', function (e) { if (!e.target.closest('.user-pill')) window.utvMenu(false); });
})();
