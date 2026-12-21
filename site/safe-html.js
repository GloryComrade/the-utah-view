// Cleans story and page text before it is shown or saved: normal formatting,
// links, images and tables stay; scripts, embeds, forms and event handlers go.
// Shared by article.html, page.html and editor.html. The API cleans on save
// too; this covers text saved before that and copies kept in a browser.
(function () {
  var KEEP = ' p br hr h1 h2 h3 h4 h5 h6 strong b em i u s del ins mark small sub sup a ul ol li dl dt dd blockquote q cite figure figcaption img picture source table caption thead tbody tfoot tr th td colgroup col div span section aside abbr time code pre ';
  var DROP = ' script style iframe object embed applet form input button textarea select option link meta base title head svg math template noscript noembed noframes xmp plaintext frame frameset audio video canvas marquee ';
  var ATTR = ' alt title class id width height colspan rowspan scope start reversed value datetime cite lang dir loading srcset sizes media type role aria-label aria-hidden ';
  // Browsers ignore spaces and control characters inside a scheme, so do we.
  function okUrl(u, img) {
    var x = String(u || '').replace(/[\u0000-\u0020\u007f-\u00a0]+/g, '').toLowerCase(), m = x.match(/^([^/?#:]*):/);
    return !m || /^https?$/.test(m[1]) || (!img && /^(mailto|tel)$/.test(m[1])) || (img && /^data:image\/(png|jpe?g|gif|webp)[;,]/.test(x));
  }
  function okStyle(v) { return !/url|expression|position|behavior|binding|import|\\|\/\*|z-index/i.test(v); }
  function copy(from, to, doc) {
    [].forEach.call(from.childNodes, function (n) {
      if (n.nodeType === 3) { to.appendChild(doc.createTextNode(n.nodeValue)); return; }
      if (n.nodeType !== 1) return;
      var t = n.tagName.toLowerCase(), key = ' ' + t + ' ';
      if (DROP.indexOf(key) >= 0) return;
      if (KEEP.indexOf(key) < 0) { copy(n, to, doc); return; }
      var e = doc.createElement(t);
      [].forEach.call(n.attributes, function (a) {
        var k = a.name.toLowerCase();
        if (k === 'href' ? t === 'a' && okUrl(a.value) : k === 'src' ? t === 'img' && okUrl(a.value, true) : k === 'style' ? okStyle(a.value) : k === 'target' ? a.value === '_blank' : ATTR.indexOf(' ' + k + ' ') >= 0) e.setAttribute(k, a.value);
      });
      if (e.getAttribute('target') === '_blank') e.setAttribute('rel', 'noopener');
      to.appendChild(e); copy(n, e, doc);
    });
  }
  // Parsed in a separate document, so nothing in the text loads or runs.
  window.utvParse = function (html) { return new DOMParser().parseFromString('<!doctype html><body>' + String(html == null ? '' : html), 'text/html').body; };
  window.utvSafeHtml = function (html) {
    var src = window.utvParse(html), doc = document.implementation.createHTMLDocument(''), out = doc.createElement('div');
    copy(src, out, doc);
    return out.innerHTML;
  };
  window.utvEsc = function (t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); };
  // Google's sign-in token is UTF-8; atob() alone garbles names like José.
  window.utvJwt = function (t) {
    var b = atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(decodeURIComponent(b.replace(/[^]/g, function (c) { return '%' + ('0' + c.charCodeAt(0).toString(16)).slice(-2); })));
  };
})();
