// Cloudflare Pages Function: /sitemap.xml, built from the live stories and pages
// so search engines find every story without anyone keeping a list.
const SITE = 'https://theutahview.com';
const API = 'https://api.theutahview.com';
const SECTIONS = ['The Americas', 'Europe', 'Asia-Pacific', 'Middle East', 'Africa', 'The Utah Lens'];

export async function onRequest() {
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const day = (x) => (/^\d{4}-\d{2}-\d{2}/.test(String(x || '')) ? String(x).slice(0, 10) : '');
  const get = async (path) => { const r = await fetch(API + path); if (!r.ok) throw new Error(path + ' ' + r.status); return r.json(); };
  let stories, pages;
  try {
    [stories, pages] = await Promise.all([get('/api/stories').then((d) => d.stories || []), get('/api/pages').then((d) => d.pages || [])]);
  } catch (e) {
    // An error, not an empty list: crawlers keep what they had and try later.
    return new Response('Sitemap is unavailable right now', { status: 503, headers: { 'retry-after': '3600' } });
  }
  const urls = [
    { loc: SITE + '/' },
    { loc: SITE + '/?view=archive' },
    ...SECTIONS.map((s) => ({ loc: SITE + '/?cat=' + encodeURIComponent(s) })),
    ...stories.map((s) => ({ loc: SITE + '/article.html?id=' + encodeURIComponent(s.id), mod: day(s.updated_at) || day(s.date) })),
    ...pages.map((p) => ({ loc: SITE + '/page.html?p=' + encodeURIComponent(p.slug), mod: day(p.updated_at) })),
    { loc: SITE + '/privacy.html' },
  ];
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => '<url><loc>' + esc(u.loc) + '</loc>' + (u.mod ? '<lastmod>' + u.mod + '</lastmod>' : '') + '</url>').join('\n') + '\n</urlset>\n';
  return new Response(xml, { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
}
