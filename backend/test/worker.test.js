// Runs the real Worker against a local database. Google, Apple, Resend and
// Firebase are stand-ins (see outside()).
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Miniflare } from 'miniflare';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const GOOGLE = '562818410025-d6n1627aucueem1npk03mg5n7gs8i5t7.apps.googleusercontent.com';
const OWNER = 'theutahview@gmail.com';

let mail, mailStatus, pushStatus, pushes, mf, db;
async function outside(req) {
  if (/oauth2\/v3\/certs|auth\/keys/.test(req.url)) return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] });
  if (req.url.includes('resend.com')) {
    const j = await req.json(), list = Array.isArray(j) ? j : [j];
    const [status, body] = mailStatus(list);
    if (status === 200) mail.push(...list);
    return new Response(JSON.stringify(body || {}), { status });
  }
  if (req.url.includes('oauth2.googleapis')) return Response.json({ access_token: 't' });
  if (req.url.includes('fcm.')) { pushes++; return new Response('{}', { status: pushStatus }); }
  throw new Error('unexpected request to ' + req.url);
}
const statements = (sql) => sql.replace(/--.*$/gm, '').split(';').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
const run = async (sql) => { for (const s of statements(sql)) await db.prepare(s).run(); };
const migrations = fs.readdirSync(new URL('migrations/', root)).sort();

beforeEach(async () => {
  mail = []; pushes = 0; pushStatus = 200; mailStatus = () => [200];
  if (mf) await mf.dispose();
  mf = new Miniflare({
    modules: true, script: read('deploy/worker.js'), compatibilityDate: '2024-01-01',
    d1Databases: ['DB'], kvNamespaces: ['UTV_DATA'], r2Buckets: ['UTV_IMAGES'], outboundService: outside,
    bindings: { RESEND_API_KEY: 'x', FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'x', project_id: 'p', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }) },
  });
  db = await mf.getD1Database('DB');
  await run(read('test/base-schema.sql'));
  for (const m of migrations.filter((x) => x < '0008')) await run(read('migrations/' + m));
  await run(`INSERT INTO users (email, role) VALUES ('${OWNER}', 'admin'), ('ed@x.test', 'editor'), ('adm@x.test', 'admin')`);
});
after(() => mf.dispose());

const b64 = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
function jwt(claims) {
  const head = b64({ alg: 'RS256', kid: 'k' }) + '.' + b64({ exp: Date.now() / 1000 + 3600, ...claims });
  return head + '.' + crypto.sign('sha256', Buffer.from(head), privateKey).toString('base64url');
}
const google = (email, extra) => jwt({ iss: 'https://accounts.google.com', aud: GOOGLE, sub: 'g-' + email, email, email_verified: true, name: 'Zoë', ...extra });
const apple = (email, sub = 'a-' + email) => jwt({ iss: 'https://appleid.apple.com', aud: 'com.theutahview.ios', sub, email });
async function call(method, path, body, token, ip = '1.1.1.1') {
  const r = await mf.dispatchFetch('https://api.theutahview.com' + path, {
    method, headers: { 'CF-Connecting-IP': ip, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text(); let data;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: r.status, headers: r.headers, ...(typeof data === 'object' ? data : { text }) };
}
// Email goes out in the background, so wait for it.
async function lastMail(to, n = 1) {
  for (let i = 0; i < 60; i++) {
    const m = mail.filter((x) => x.to[0] === to);
    if (m.length >= n) return m[m.length - 1];
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`expected ${n} email(s) to ${to}, have ${mail.filter((x) => x.to[0] === to).length}`);
}
const settle = () => new Promise((r) => setTimeout(r, 200));
const link = (m) => new URLSearchParams(/(?:confirm|reset)\.html#([^"]+)"/.exec(m.html)[1]);
const one = (sql, ...b) => db.prepare(sql).bind(...b).first();
const isSubscribed = async (e) => !!await one('SELECT 1 AS x FROM subscribers WHERE email = ?', e);
const A = 'reader@x.test', PW = 'password1';
const signup = (email = A, extra) => call('POST', '/api/account/signup', { email, password: PW, name: 'R', newsletter: true, ...extra });

test('only verified Google accounts with a role reach the editor', async () => {
  assert.equal((await call('GET', '/api/me', null, google(OWNER))).role, 'admin');
  assert.equal((await call('GET', '/api/me', null, google(OWNER))).name, 'Zoë');
  assert.equal((await call('GET', '/api/me', null, google(OWNER, { email_verified: false }))).status, 401);
  assert.equal((await call('GET', '/api/me', null, google(OWNER, { sub: 'someone-else' }))).role, null);
  assert.equal((await call('GET', '/api/admin/users', null, google('ed@x.test'))).status, 403);
  assert.equal((await call('GET', '/api/admin/stories')).status, 403);
});

test('an unconfirmed account works, but only with its own data', async () => {
  const g = google(A);
  await call('PUT', '/api/me/saved', { ids: ['private'] }, g);
  await call('POST', '/api/me/newsletter', null, g);
  const s = await signup();
  assert.equal(s.status, 200); assert.equal(s.verified, false); assert.equal(s.newsletter, 'pending');
  assert.deepEqual((await call('GET', '/api/me/saved', null, s.token)).ids, []);
  assert.deepEqual((await call('PUT', '/api/me/saved', { ids: ['mine', 'mine'] }, s.token)).ids, ['mine']);
  assert.deepEqual((await call('GET', '/api/me/saved', null, g)).ids, ['private']);
  assert.equal((await call('POST', '/api/account/delete', {}, s.token)).status, 200);
  assert.equal((await call('GET', '/api/me/saved', null, s.token)).status, 401);
  assert.deepEqual((await call('GET', '/api/me/saved', null, g)).ids, ['private']);
  assert.ok(await isSubscribed(A));
});

test('confirming merges the lists and joins the newsletter, once', async () => {
  await call('PUT', '/api/me/saved', { ids: ['old'] }, google(A));
  const s = await signup();
  await call('PUT', '/api/me/saved', { ids: ['new'] }, s.token);
  const token = link(await lastMail(A)).get('account');
  assert.equal(await isSubscribed(A), false);
  assert.equal((await call('POST', '/api/account/verify', { token })).status, 200);
  const saved = await call('GET', '/api/me/saved', null, s.token);
  assert.deepEqual(saved.ids.sort(), ['new', 'old']); assert.equal(saved.verified, true);
  assert.ok(await isSubscribed(A));
  assert.equal((await call('POST', '/api/account/verify', { token })).status, 403);
});

test('"This wasn’t me" removes the account and nothing else', async () => {
  await call('PUT', '/api/me/saved', { ids: ['old'] }, google(A));
  const s = await signup();
  await call('POST', '/api/account/verify', { token: link(await lastMail(A)).get('account'), deny: true });
  assert.equal((await call('GET', '/api/me/saved', null, s.token)).status, 401);
  assert.deepEqual((await call('GET', '/api/me/saved', null, google(A))).ids, ['old']);
});

test('Apple sign-in takes over an unconfirmed account for its address', async () => {
  const s = await signup();
  const a = await call('POST', '/api/account/apple', { identityToken: apple(A), name: '' });
  assert.equal(a.status, 200); assert.equal(a.verified, true);
  assert.equal((await call('GET', '/api/me/saved', null, s.token)).status, 401);
  assert.equal((await call('POST', '/api/account/login', { email: A, password: PW })).status, 401);
  assert.equal((await call('GET', '/api/me/saved', null, a.token)).status, 200);
});

test('password reset: neutral answer, one use, signs out everywhere', async () => {
  const s = await signup(); await lastMail(A);
  const f = await call('POST', '/api/account/forgot', { email: A });
  const nobody = await call('POST', '/api/account/forgot', { email: 'nobody@x.test' });
  assert.equal(f.status, 200); assert.equal(f.message, nobody.message);
  const token = link(await lastMail(A, 2)).get('t');
  assert.equal((await call('POST', '/api/account/reset', { token, password: 'short' })).status, 400);
  assert.equal((await call('POST', '/api/account/reset', { token, password: 'new password' })).status, 200);
  assert.equal((await call('POST', '/api/account/reset', { token, password: 'new password' })).status, 403);
  assert.equal((await call('GET', '/api/me/saved', null, s.token)).status, 401);
  assert.equal((await call('POST', '/api/account/login', { email: A, password: PW })).status, 401);
  const l = await call('POST', '/api/account/login', { email: A, password: 'new password' });
  assert.equal(l.status, 200); assert.equal(l.verified, true);
  await settle(); assert.equal(mail.filter((m) => m.to[0] === 'nobody@x.test').length, 0);
});

test('sessions renew with use, older ones are converted, expired ones end', async () => {
  const s = await signup(), id = (await one('SELECT id FROM accounts')).id;
  assert.equal(await one('SELECT 1 AS x FROM sessions WHERE token = ?', s.token), null);
  const old = 'ab'.repeat(32), days = (n) => new Date(Date.now() + n * 864e5).toISOString();
  await db.prepare('INSERT INTO sessions (token, account_id, expires_at) VALUES (?, ?, ?)').bind(old, id, days(5)).run();
  assert.equal((await call('GET', '/api/me/saved', null, old)).status, 200);
  const rows = (await db.prepare('SELECT token, expires_at FROM sessions').all()).results;
  assert.ok(rows.every((r) => r.token.startsWith('h:') && r.expires_at > days(29)));
  assert.equal((await call('GET', '/api/me/saved', null, rows[0].token)).status, 401);
  assert.equal((await call('GET', '/api/me/saved', null, old)).status, 200);
  await db.prepare('UPDATE sessions SET expires_at = ?').bind(days(-1)).run();
  for (const p of [['GET', '/api/me/saved'], ['POST', '/api/me/newsletter'], ['POST', '/api/account/delete']]) assert.equal((await call(p[0], p[1], p[0] === 'POST' ? {} : null, old)).status, 401);
  const t = (await call('POST', '/api/account/login', { email: A, password: PW })).token;
  await call('POST', '/api/account/logout', {}, t);
  assert.equal((await call('GET', '/api/me/saved', null, t)).status, 401);
});

test('existing accounts keep their stories through the update', async () => {
  await run(`INSERT INTO accounts (id, email, provider) VALUES ('p1', '${A}', 'password'), ('a1', 'b@x.test', 'apple');
    INSERT INTO saved_stories (email, story_id) VALUES ('${A}', 's1'), ('b@x.test', 's2');
    INSERT INTO sessions (token, account_id, expires_at) VALUES ('${'c'.repeat(64)}', 'p1', '2999-01-01'), ('${'d'.repeat(64)}', 'a1', '2999-01-01');
    INSERT INTO stories (id, title, status) VALUES ('out', 'Out', 'published')`);
  await run(read('migrations/0008_accounts_backfill.sql'));
  assert.deepEqual((await call('GET', '/api/me/saved', null, 'c'.repeat(64))).ids, ['s1']);
  assert.deepEqual((await call('GET', '/api/me/saved', null, 'd'.repeat(64))).ids, ['s2']);
  await call('PUT', '/api/admin/stories/out', { title: 'Edited' }, google('ed@x.test'));
  await settle(); assert.equal(pushes, 0);
});

test('subscribing needs the emailed link', async () => {
  const r = await call('POST', '/api/subscribe', { email: ' New@X.test ' });
  assert.equal(r.confirm, true); assert.equal(await isSubscribed('new@x.test'), false);
  const q = link(await lastMail('new@x.test')), body = { email: q.get('subscribe'), exp: q.get('x'), token: q.get('t') };
  assert.equal((await call('POST', '/api/subscribe/confirm', { ...body, email: 'other@x.test' })).status, 403);
  assert.equal((await call('POST', '/api/subscribe/confirm', { ...body, exp: +body.exp + 1 })).status, 403);
  assert.equal((await call('POST', '/api/subscribe/confirm', body)).status, 200);
  assert.ok(await isSubscribed('new@x.test'));
  assert.equal((await call('POST', '/api/subscribe', { email: 'new@x.test' })).message, 'Already subscribed');
  for (const email of ['@', 'a@b', 'a@b, c d', 'a b@c.test', 5, null]) assert.equal((await call('POST', '/api/subscribe', { email })).status, 400);
  mailStatus = () => [500];
  assert.equal((await call('POST', '/api/subscribe', { email: 'z@x.test' })).status, 502);
});

test('unsubscribe links work, including ones already sent', async () => {
  await db.prepare('INSERT INTO subscribers (email) VALUES (?)').bind(A).run();
  assert.equal((await call('POST', '/api/unsubscribe', { email: A })).confirm, true);
  const m = await lastMail(A), url = new URL(/<([^>]+)>/.exec(m.headers['List-Unsubscribe'])[1]);
  const key = await (await mf.getKVNamespace('UTV_DATA')).get('unsub_key');
  assert.equal(url.searchParams.get('t'), crypto.createHmac('sha256', key).update(A).digest('base64url'));
  assert.equal((await call('POST', '/api/unsubscribe', { email: A, token: 'x' })).status, 403);
  assert.equal((await call('POST', url.pathname + url.search)).status, 200);
  assert.equal(await isSubscribed(A), false);
});

test('limits on sign-ups, logins and reports', async () => {
  let codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call('POST', '/api/subscribe', { email: `n${i}@x.test` })).status);
  assert.deepEqual(codes, [...Array(10).fill(200), 429, 429]);
  assert.equal((await call('POST', '/api/subscribe', { email: 'q@x.test' }, null, '2.2.2.2')).status, 200);
  await signup(); codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call('POST', '/api/account/login', { email: A, password: 'wrong' + i })).status);
  assert.deepEqual(codes, [...Array(10).fill(401), 429, 429]);
  assert.equal((await call('POST', '/api/account/login', { email: A, password: PW }, null, '2.2.2.2')).status, 200);
  codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call('POST', '/api/reports', { message: 'something is wrong' }, null, `2001:db8:1:2::${i}`)).status);
  assert.deepEqual(codes, [...Array(5).fill(200), 429]);
});

test('deleting an account leaves no trace of the address', async () => {
  const s = await signup();
  await call('POST', '/api/account/verify', { token: link(await lastMail(A)).get('account') });
  await call('POST', '/api/reports', { message: 'something is wrong', email: A });
  await db.prepare("INSERT INTO audit_log (user_email, action, resource_type, resource_id) VALUES ('adm@x.test', 'remove_subscriber', 'subscriber', ?)").bind(A).run();
  assert.equal((await call('POST', '/api/account/delete', {}, s.token)).status, 200);
  await settle();
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'").all()).results;
  for (const t of tables) assert.ok(!JSON.stringify((await db.prepare(`SELECT * FROM ${t.name}`).all()).results).includes(A), t.name);
  assert.equal(await one("SELECT 1 AS x FROM audit_log WHERE ip_address <> '' AND resource_type <> 'story'"), null);
  assert.ok(await one("SELECT 1 AS x FROM audit_log WHERE user_email = 'adm@x.test'"));
  const kv = await (await mf.getKVNamespace('UTV_DATA')).list();
  assert.ok(!JSON.stringify(kv.keys).includes(A));
});

test('the web form deletes with an email and password', async () => {
  await signup();
  assert.equal((await call('POST', '/api/account/delete', { email: A, password: 'nope nope' })).status, 401);
  assert.equal((await call('POST', '/api/account/delete', { email: A, password: PW })).status, 200);
  assert.equal(await one('SELECT 1 AS x FROM accounts'), null);
});

test('stories: cleaned, conflict-safe, and staff addresses stay private', async () => {
  const ed = google('ed@x.test');
  const c = await call('POST', '/api/admin/stories', { title: 'Peace <script>x</script> & trade', author: 'A', status: 'published', body: '<p onclick="x()">Hi <b>there</b></p><script>bad()</script>' }, ed);
  assert.equal(c.status, 200);
  const s = await call('GET', '/api/stories/' + c.id);
  assert.equal(s.body, '<p>Hi <b>there</b></p>'); assert.ok(!/<script/i.test(s.title));
  assert.ok(!('created_by' in s) && !('updated_by' in s)); assert.ok(s.updated_at);
  assert.equal((await call('PUT', '/api/admin/stories/nope', { title: 't' }, ed)).status, 404);
  assert.equal((await call('POST', '/api/admin/stories', { id: 'a"b', title: 't', author: 'a' }, ed)).status, 400);
  await db.prepare("UPDATE stories SET updated_at = '2026-01-01 00:00:00'").run();
  const u = await call('PUT', '/api/admin/stories/' + c.id, { summary: 'New', base_updated_at: '2026-01-01 00:00:00' }, ed);
  assert.equal(u.status, 200);
  const late = await call('PUT', '/api/admin/stories/' + c.id, { summary: 'Late', base_updated_at: '2026-01-01 00:00:00' }, ed);
  assert.equal(late.status, 409); assert.equal(late.updated_at, u.updated_at); assert.equal(late.updated_by, 'ed@x.test');
  const now = await call('GET', '/api/stories/' + c.id);
  assert.equal(now.summary, 'New'); assert.equal(now.author, 'A'); assert.equal(now.status, 'published');
});

test('pages and settings: create, conflicts, updated_at', async () => {
  const ad = google('adm@x.test'), save = (b) => call('POST', '/api/admin/pages', b, ad);
  const p = await save({ title: 'About Us', slug: 'About Us', body: '<p>x</p>', create: true });
  assert.equal(p.status, 200); assert.ok(p.updated_at);
  assert.equal((await save({ title: 'About Us', slug: 'About Us', body: '', create: true })).status, 409);
  assert.equal((await save({ title: 'About Us', slug: 'About Us', body: '<p>y</p>', base_updated_at: 'older' })).status, 409);
  assert.equal((await save({ title: 'About Us', slug: 'About Us', body: '<p>y</p>', base_updated_at: p.updated_at })).status, 200);
  const g = await call('GET', '/api/pages/About%20Us');
  assert.equal(g.body, '<p>y</p>'); assert.ok(g.updated_at); assert.ok(!('updated_by' in g));
  const put = (b) => call('PUT', '/api/admin/config/site', b, ad);
  assert.equal((await put({ value: { a: 1 }, base_updated_at: null })).status, 200);
  assert.equal((await put({ value: { a: 2 }, base_updated_at: null })).status, 409);
  const cfg = await call('GET', '/api/config/site');
  assert.deepEqual(cfg.value, { a: 1 }); assert.ok(cfg.updated_at);
  assert.equal((await put({ value: { a: 3 } })).status, 200);
});

test('the owner keeps admin access and roles are checked', async () => {
  const ad = google('adm@x.test'), grant = (email, role) => call('POST', '/api/admin/users', { email, role }, ad);
  assert.equal((await grant(OWNER, 'editor')).status, 403);
  assert.equal((await grant('n@x.test', 'boss')).status, 400);
  assert.equal((await grant('N@x.test', 'editor')).status, 200);
  assert.equal((await call('DELETE', '/api/admin/users?email=TheUtahView@gmail.com', null, ad)).status, 403);
  assert.equal((await call('GET', '/api/me', null, google(OWNER))).role, 'admin');
  assert.equal((await call('GET', '/api/me', null, google('n@x.test'))).role, 'editor');
  await grant('n@x.test', 'editor'); // granting again accepts a new Google account
  assert.equal((await call('GET', '/api/me', null, google('n@x.test', { sub: 'new' }))).role, 'editor');
});

test('uploads go by content', async () => {
  const send = async (name, type, bytes) => {
    const f = new Uint8Array(Buffer.concat([Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), Buffer.from(bytes), Buffer.from('\r\n--B--\r\n')]));
    const r = await mf.dispatchFetch('https://api.theutahview.com/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + google('ed@x.test'), 'Content-Type': 'multipart/form-data; boundary=B' }, body: f });
    return { status: r.status, ...(await r.json()) };
  };
  assert.equal((await send('a.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>')).status, 400);
  assert.equal((await send('a.png', 'image/png', '<html>')).status, 400);
  for (const [name, bytes, ext] of [['p.html', [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0], 'png'], ['x', [0xff, 0xd8, 0xff, 0xe0, 0, 0], 'jpg'], ['x', 'GIF89a......', 'gif'], ['x', 'RIFF1234WEBPVP8 ', 'webp']]) {
    const r = await send(name, 'image/png', bytes);
    assert.equal(r.status, 200); assert.ok(r.key.endsWith('.' + ext));
    const img = await call('GET', '/' + r.key);
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff'); assert.match(img.headers.get('content-security-policy'), /sandbox/);
  }
});

test('push: one alert per issue, and a refused alert is tried again', async () => {
  const ed = google('ed@x.test'), story = (title) => call('POST', '/api/admin/stories', { title, author: 'A', status: 'published' }, ed);
  pushStatus = 500; await story('One'); await settle();
  assert.equal(pushes, 1); assert.equal(await one('SELECT 1 AS x FROM fcm_sent'), null);
  pushStatus = 200; await call('PUT', '/api/admin/stories/one', { summary: 's' }, ed); await settle();
  assert.equal(pushes, 2);
  await story('Two'); await story('Three'); await call('PUT', '/api/admin/stories/two', { summary: 's' }, ed); await settle();
  assert.equal(pushes, 2);
});

test('backup is complete and has no credentials', async () => {
  await signup(); await call('POST', '/api/admin/pages', { title: 'P', body: '' }, google(OWNER));
  const b = await call('GET', '/api/admin/backup', null, google(OWNER));
  for (const k of ['stories', 'users', 'subscribers', 'config', 'pages', 'accounts', 'saved_stories', 'reader_reports']) assert.ok(Array.isArray(b[k]), k);
  assert.equal(b.pages.length, 1); assert.ok(!/password_hash|password_salt|apple_refresh/.test(JSON.stringify(b)));
});

test('unreadable requests get a readable answer', async () => {
  for (const body of ['{', 'null', '[]', '']) {
    const r = await call('POST', '/api/account/login', body);
    assert.equal(r.status, 400); assert.ok(r.error); assert.equal(r.headers.get('access-control-allow-origin'), '*');
  }
});

const START = '0 9 1 * *', FINISH = '0 9 2-7 * *';
const cron = async (c) => (await mf.getWorker()).scheduled({ cron: c });
const lastLog = async () => JSON.parse((await one("SELECT details FROM audit_log WHERE action = 'send_newsletter' ORDER BY id DESC")).details);
async function subscribers(n) { for (let i = 0; i < n; i++) await db.prepare('INSERT INTO subscribers (email) VALUES (?)').bind(`s${String(i).padStart(3, '0')}@x.test`).run(); }

test('newsletter: everyone once, with their own unsubscribe link', async () => {
  await run("INSERT INTO stories (id, title, author, region, summary, status, date) VALUES ('a', 'Rice & $& <em>trade</em>', 'A', 'Asia', 's', 'published', '2026-12-01')");
  await subscribers(120);
  await cron(FINISH); assert.equal(mail.length, 0); // never starts one
  await cron(START); await cron(START); await cron(FINISH);
  assert.equal(new Set(mail.map((m) => m.to[0])).size, 120); assert.equal(mail.length, 120);
  assert.ok(mail[0].html.includes('Rice &amp; $&amp; trade')); assert.ok(!mail[0].html.includes('{{'));
  assert.ok(mail[7].html.includes('e=' + encodeURIComponent(mail[7].to[0])));
  assert.deepEqual(((x) => [x.recipients, x.failed, x.waiting])(await lastLog()), [120, 0, 0]);
});

test('newsletter: a daily limit is recorded and the rest go out next day', async () => {
  await subscribers(120);
  mailStatus = () => (mail.length >= 100 ? [429, { name: 'daily_quota_exceeded' }] : [200]);
  await cron(START);
  assert.deepEqual(((x) => [x.recipients, x.waiting])(await lastLog()), [100, 20]);
  await db.prepare("DELETE FROM subscribers WHERE email = 's119@x.test'").run(); // leaves before the rest go out
  mailStatus = () => [200]; await cron(FINISH);
  assert.equal(mail.length, 119); assert.equal((await lastLog()).waiting, 0);
});

test('newsletter: one bad address does not hold up the others', async () => {
  await subscribers(4); await db.prepare("INSERT INTO subscribers (email) VALUES ('@')").run();
  mailStatus = (l) => (l.some((m) => m.to[0] === '@') ? [422, { name: 'validation_error' }] : [200]);
  await cron(START);
  assert.equal(mail.length, 4); assert.equal((await lastLog()).failed, 1);
});

test('daily cleanup', async () => {
  await run("INSERT INTO audit_log (action, ip_address, timestamp) VALUES ('x', '9.9.9.9', datetime('now', '-31 days')), ('y', '8.8.8.8', datetime('now'))");
  await run("INSERT INTO sessions (token, account_id, expires_at) VALUES ('t', 'a', '2020-01-01')");
  await cron('30 8 * * *');
  assert.equal(await one('SELECT 1 AS x FROM sessions'), null);
  assert.deepEqual((await db.prepare("SELECT ip_address FROM audit_log WHERE action IN ('x', 'y') ORDER BY action").all()).results.map((r) => r.ip_address), ['', '8.8.8.8']);
});
