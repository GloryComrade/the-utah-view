// The article page's share tags (functions/article.html.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../../functions/article.html.js';

async function page(query, status, story) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json(story || {}, { status });
  try {
    const ASSETS = { fetch: async () => new Response('<head><title>x</title></head>', { headers: { 'x-frame-options': 'SAMEORIGIN' } }) };
    const r = await onRequest({ request: new Request('https://theutahview.com/article.html' + query), env: { ASSETS } });
    return { r, html: await r.text() };
  } finally { globalThis.fetch = real; }
}

test('share tags describe the story', async () => {
  const { r, html } = await page('?id=a&utm=1', 200, { id: 'a', title: 'Cost: $& "up"', summary: 's', image_url: '/images/a.jpg' });
  assert.equal(r.status, 200); assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.ok(html.includes('<title>Cost: $&amp; &quot;up&quot; | The Utah View</title>'));
  assert.ok(html.includes('og:image" content="https://api.theutahview.com/images/a.jpg"'));
  assert.ok(html.includes('rel="canonical" href="https://theutahview.com/article.html?id=a"'));
  assert.ok((await page('?id=a', 200, { id: 'a', title: 't' })).html.includes('https://theutahview.com/share.png'));
});

test('a missing story answers 404, an API problem does not', async () => {
  assert.equal((await page('?id=a', 404)).r.status, 404);
  assert.equal((await page('?id=a', 500)).r.status, 200);
});
