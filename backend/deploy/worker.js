// ============================================
// The Utah View — Secure API Worker
// Server-side auth, D1 database, R2 images, audit logging
// ============================================

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_CLIENT_ID = '562818410025-d6n1627aucueem1npk03mg5n7gs8i5t7.apps.googleusercontent.com';

// ── JWT Verification ──

// Decoded as UTF-8, so accented names come through intact.
function jwtPart(s) {
  const bytes = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

// Google's and Apple's public keys, kept in memory for an hour. An unknown key
// id fetches again (keys rotate), at most once a minute.
const keyCache = {};
async function signingKey(url, kid) {
  const c = keyCache[url], age = c ? Date.now() - c.at : Infinity;
  const hit = c && c.keys.find(k => k.kid === kid);
  if (hit && age < 3600000) return hit;
  if (!hit && age < 60000) return null;
  const keys = (await (await fetch(url)).json()).keys;
  keyCache[url] = { at: Date.now(), keys };
  return keys.find(k => k.kid === kid) || null;
}

async function verifyGoogleToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid token format');

  const header = jwtPart(parts[0]);
  const payload = jwtPart(parts[1]);

  // Check expiry
  if (payload.exp && payload.exp < Date.now() / 1000) {
    throw new Error('Token expired');
  }

  // Check audience
  if (payload.aud !== GOOGLE_CLIENT_ID) {
    throw new Error('Invalid audience');
  }

  // Google must vouch for the address: accounts and roles are matched by it.
  if (!payload.email || String(payload.email_verified) !== 'true') {
    throw new Error('Email not verified');
  }

  // Check issuer
  if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') {
    throw new Error('Invalid issuer');
  }

  // Verify signature against Google's public keys
  const key = await signingKey(GOOGLE_CERTS_URL, header.kid);
  if (!key) throw new Error('Unknown signing key');

  const cryptoKey = await crypto.subtle.importKey(
    'jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );

  const signatureBytes = Uint8Array.from(atob(parts[2].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const dataBytes = new TextEncoder().encode(parts[0] + '.' + parts[1]);

  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signatureBytes, dataBytes);
  if (!valid) throw new Error('Invalid signature');

  return { sub: String(payload.sub || ''), email: payload.email.toLowerCase(), name: payload.name || '', picture: payload.picture || '' };
}

// ── Sign in with Apple ──
// The app sends Apple's identity token (a JWT signed with Apple's keys) and a
// one-time authorization code. The code is exchanged for a refresh token so it
// can be revoked when the reader deletes their account. That exchange needs
// the secrets APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY (a Sign in
// with Apple .p8 key); without them sign-in still works but nothing is revoked.

const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_CLIENT_ID = 'com.theutahview.ios';

function b64urlDecode(s) {
  return atob(s.replace(/-/g, '+').replace(/_/g, '/'));
}

async function verifyAppleToken(token) {
  const parts = (token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid token format');
  const header = jwtPart(parts[0]);
  const payload = jwtPart(parts[1]);
  if (!payload.exp || payload.exp < Date.now() / 1000) throw new Error('Token expired');
  if (payload.aud !== APPLE_CLIENT_ID) throw new Error('Invalid audience');
  if (payload.iss !== APPLE_ISSUER) throw new Error('Invalid issuer');
  if (!payload.sub) throw new Error('Missing subject');

  const key = await signingKey(APPLE_KEYS_URL, header.kid);
  if (!key) throw new Error('Unknown signing key');
  const cryptoKey = await crypto.subtle.importKey(
    'jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );
  const sig = Uint8Array.from(b64urlDecode(parts[2]), c => c.charCodeAt(0));
  const data = new TextEncoder().encode(parts[0] + '.' + parts[1]);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sig, data)) {
    throw new Error('Invalid signature');
  }
  return { sub: payload.sub, email: String(payload.email_verified) === 'false' ? '' : (payload.email || '').toLowerCase() };
}

function appleConfigured(env) {
  return !!(env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY);
}

// ES256 client secret for Apple's token/revoke endpoints.
async function appleClientSecret(env) {
  const b64 = env.APPLE_PRIVATE_KEY.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: env.APPLE_KEY_ID }));
  const body = b64url(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: now, exp: now + 300, aud: APPLE_ISSUER, sub: APPLE_CLIENT_ID }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + body));
  return head + '.' + body + '.' + b64url(sig);
}

async function appleRefreshToken(env, code) {
  if (!code || !appleConfigured(env)) return null;
  try {
    const res = await fetch(APPLE_ISSUER + '/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: APPLE_CLIENT_ID, client_secret: await appleClientSecret(env),
        code, grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) return null;
    return (await res.json()).refresh_token || null;
  } catch (e) { return null; }
}

async function appleRevoke(env, refreshToken) {
  if (!refreshToken || !appleConfigured(env)) return;
  try {
    await fetch(APPLE_ISSUER + '/auth/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: APPLE_CLIENT_ID, client_secret: await appleClientSecret(env),
        token: refreshToken, token_type_hint: 'refresh_token',
      }),
    });
  } catch (e) { /* best effort; the account is deleted either way */ }
}

async function authenticate(request, env) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) return null;

  // Google ID token only (expires after 1 hour). The old shared admin API key
  // login (Bearer ADMIN_API_KEY + X-User-Email) was removed on 2026-10-22
  // after the key leaked; the editor never used it.
  if (authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.slice(7);
      const user = await verifyGoogleToken(token);
      const row = await env.DB.prepare('SELECT role, google_sub FROM users WHERE email = ?').bind(user.email).first();
      user.role = row ? row.role : null;
      // The first sign-in ties the role to that Google account's permanent id,
      // so the address changing hands later doesn't pass the role on. Granting
      // access again in the Access panel clears it.
      if (row && user.sub) {
        if (!row.google_sub) await env.DB.prepare('UPDATE users SET google_sub = ? WHERE email = ? AND google_sub IS NULL').bind(user.sub, user.email).run();
        else if (row.google_sub !== user.sub) user.role = null;
      }
      return user;
    } catch (e) { return null; }
  }
  return null;
}

function requireAuth(user) {
  if (!user) {
    return new Response(JSON.stringify({ error: 'Authentication required' }), {
      status: 401, headers: corsHeaders()
    });
  }
  return null;
}

function requireRole(user, roles) {
  if (!user || !roles.includes(user.role)) {
    return new Response(JSON.stringify({ error: 'Insufficient permissions' }), {
      status: 403, headers: corsHeaders()
    });
  }
  return null;
}

function corsHeaders() {
  return {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

// ── Reader accounts + saved-story sync (added) ──

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: corsHeaders() });
}
function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
  return { saltHex: bytesToHex(salt), hashHex: bytesToHex(new Uint8Array(bits)) };
}
// 100,000 rounds is the most Cloudflare Workers allow for PBKDF2.
function newToken() { return bytesToHex(crypto.getRandomValues(new Uint8Array(32))); }
async function sha256Hex(text) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

class BadRequest extends Error {}
async function readJson(request) {
  let data;
  try { data = await request.json(); } catch (e) { throw new BadRequest(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequest();
  return data;
}
// A usable address in its stored form, or '' if it isn't one.
function normEmail(x) {
  const e = typeof x === 'string' ? x.toLowerCase().trim() : '';
  return e.length <= 254 && /^[^\s@<>"'(),:;\\[\]|]+@[^\s@<>"'(),:;\\[\]|]+\.[^\s@<>"'(),:;\\[\]|.]+$/.test(e) ? e : '';
}

// ── Limits ──
// Counts one use of `key` and says whether it is over `max` for the window.
// Keys are hashed, and old rows are removed by the daily cleanup.
async function limited(env, key, max, seconds) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare(
      'INSERT INTO rate_limits (key, count, reset_at) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET count = CASE WHEN reset_at <= ?3 THEN 1 ELSE count + 1 END, reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END RETURNING count'
    ).bind(await sha256Hex(key), now + seconds, now).first();
    return row.count > max;
  } catch (e) { console.error('Rate limit check failed:', e); return false; }
}
async function clearLimit(env, key) {
  await env.DB.prepare('DELETE FROM rate_limits WHERE key = ?').bind(await sha256Hex(key)).run();
}
// One home or phone usually holds a whole IPv6 /64, so those count as one.
function netOf(ip) { return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip; }
function tooMany(what) { return json({ error: `Too many ${what} from this connection. Please try again later.` }, 429); }

// ── Reader sessions ──
// 30 days, renewed while in use. Only a hash of the token is stored; sessions
// from before that change are converted the next time they are used.
const SESSION_MS = 30 * 24 * 3600 * 1000;
const hashedToken = async (token) => 'h:' + (await sha256Hex(token));
async function createSession(env, accountId) {
  const token = newToken();
  await env.DB.prepare('INSERT INTO sessions (token, account_id, expires_at) VALUES (?, ?, ?)')
    .bind(await hashedToken(token), accountId, new Date(Date.now() + SESSION_MS).toISOString()).run();
  return token;
}
async function findSession(env, token) {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hashed = await hashedToken(token);
  const row = await env.DB.prepare(
    'SELECT s.token AS stored, s.expires_at, a.id, a.email, a.name, a.email_verified FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token IN (?, ?) AND s.expires_at > ?'
  ).bind(hashed, token, new Date().toISOString()).first();
  if (!row) return null;
  if (row.stored !== hashed || Date.parse(row.expires_at) - Date.now() < SESSION_MS / 2) {
    await env.DB.prepare('UPDATE sessions SET token = ?, expires_at = ? WHERE token = ?')
      .bind(hashed, new Date(Date.now() + SESSION_MS).toISOString(), row.stored).run();
  }
  return row;
}

// Who a reader request acts for. `list` is the key their saved stories are
// kept under: the email once it is confirmed, else a key of the account's own,
// so an unconfirmed account never touches data belonging to that address.
const ownList = (accountId) => 'acct:' + accountId;
async function resolveSavedIdentity(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);
  const a = await findSession(env, token);
  if (a) {
    const email = a.email.toLowerCase(), verified = !!a.email_verified;
    return { email, name: a.name || '', accountId: a.id, verified, list: verified ? email : ownList(a.id) };
  }
  try { const u = await verifyGoogleToken(token); return { email: u.email, name: u.name || '', verified: true, list: u.email }; } catch (e) {}
  return null;
}

// Marks an account's address as proven and moves its saved stories to it.
async function claimEmail(env, acct) {
  const email = acct.email.toLowerCase(), own = ownList(acct.id);
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO saved_stories (email, story_id, saved_at) SELECT ?, story_id, saved_at FROM saved_stories WHERE email = ?').bind(email, own),
    env.DB.prepare('DELETE FROM saved_stories WHERE email = ?').bind(own),
    env.DB.prepare('UPDATE accounts SET email_verified = 1 WHERE id = ?').bind(acct.id),
    env.DB.prepare('DELETE FROM account_tokens WHERE account_id = ?').bind(acct.id),
  ]);
}

// Single-use links for confirming an address or resetting a password.
async function accountToken(env, accountId, kind, hours, newsletter) {
  const token = newToken();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM account_tokens WHERE account_id = ? AND kind = ?').bind(accountId, kind),
    env.DB.prepare('INSERT INTO account_tokens (token_hash, account_id, kind, newsletter, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(await sha256Hex(token), accountId, kind, newsletter ? 1 : 0, new Date(Date.now() + hours * 3600000).toISOString()),
  ]);
  return token;
}
// Uses the token up and returns its account, or null.
async function takeAccountToken(env, token, kind) {
  if (typeof token !== 'string') return null;
  const row = await env.DB.prepare('DELETE FROM account_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ? RETURNING account_id, newsletter')
    .bind(await sha256Hex(token), kind, new Date().toISOString()).first();
  if (!row) return null;
  const acct = await env.DB.prepare('SELECT id, email, name, email_verified FROM accounts WHERE id = ?').bind(row.account_id).first();
  return acct ? { ...acct, newsletter: !!row.newsletter } : null;
}

async function removeAccount(env, accountId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM saved_stories WHERE email = ?').bind(ownList(accountId)),
    env.DB.prepare('DELETE FROM sessions WHERE account_id = ?').bind(accountId),
    env.DB.prepare('DELETE FROM account_tokens WHERE account_id = ?').bind(accountId),
    env.DB.prepare("UPDATE audit_log SET user_email = 'deleted-account', ip_address = '' WHERE resource_type = 'account' AND resource_id = ?").bind(accountId),
    env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(accountId),
  ]);
}

// ── Email ──
async function sendEmail(env, message) {
  if (!env.RESEND_API_KEY) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.FROM_EMAIL || 'The Utah View <newsletter@theutahview.com>', ...message }),
    });
    if (!res.ok) console.error('Email refused:', res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (e) { console.error('Email failed:', e); return false; }
}
// A short message with one button, in the newsletter's look.
function noticeHtml(text, button, link, small) {
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f5f5f5;font-family:Georgia,serif">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:4px;max-width:600px">
<tr><td style="background:#C4352A;padding:20px 32px;text-align:center"><p style="font-family:Helvetica,sans-serif;font-size:20px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:#fff;margin:0">THE UTAH VIEW</p></td></tr>
<tr><td style="padding:28px 32px">
<p style="font-size:16px;line-height:1.6;color:#333;margin:0 0 16px">${text}</p>
<a href="${link}" style="display:inline-block;padding:12px 28px;background:#C4352A;color:#fff;font-family:Helvetica,sans-serif;font-size:14px;font-weight:700;text-decoration:none;border-radius:4px">${button}</a>
<p style="font-size:14px;line-height:1.6;color:#777;margin:20px 0 0">${small}</p>
</td></tr></table></td></tr></table></body></html>`;
}
const siteOf = (env) => env.SITE_URL || 'https://theutahview.com';

async function sendVerify(env, acct, newsletter) {
  if (await limited(env, 'verify:' + acct.email, 3, 86400)) return;
  const token = await accountToken(env, acct.id, 'verify', 72, newsletter);
  await sendEmail(env, {
    to: [acct.email], subject: 'Confirm your email for The Utah View',
    html: noticeHtml('An account on The Utah View app was created with this address. If that was you, confirm it to link your saved stories to this email.' + (newsletter ? ' It also starts the free monthly newsletter.' : ''),
      'Review and confirm', `${siteOf(env)}/confirm.html#account=${token}`,
      'If you didn’t create it, open the link and choose “This wasn’t me” to remove it. The link works for 3 days.'),
  });
}
async function sendReset(env, email) {
  const acct = await env.DB.prepare('SELECT id, email FROM accounts WHERE email = ?').bind(email).first();
  if (!acct || await limited(env, 'reset:' + email, 3, 3600)) return;
  const token = await accountToken(env, acct.id, 'reset', 1, false);
  await sendEmail(env, {
    to: [acct.email], subject: 'Reset your password for The Utah View',
    html: noticeHtml('Someone asked to reset the password for this address. Choose a new one here:', 'Choose a new password', `${siteOf(env)}/reset.html#t=${token}`,
      'The link works once, for one hour. If this wasn’t you, ignore this email and your password stays the same.'),
  });
}

// Newsletter confirmation links are signed, so nothing is stored for an
// address until its owner confirms.
async function subscribeToken(env, email, exp) {
  const sig = await crypto.subtle.sign('HMAC', await unsubKey(env, ':subscribe'), new TextEncoder().encode(email + '\n' + exp));
  return b64url(sig);
}
async function sendSubscribeConfirm(env, email) {
  const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const link = `${siteOf(env)}/confirm.html#subscribe=${encodeURIComponent(email)}&x=${exp}&t=${await subscribeToken(env, email, exp)}`;
  return sendEmail(env, {
    to: [email], subject: 'Confirm your subscription to The Utah View',
    html: noticeHtml('Confirm that you’d like The Utah View’s free monthly briefing at this address.', 'Confirm subscription', link,
      'If you didn’t ask for this, ignore this email and you won’t hear from us again.'),
  });
}

// ── Cleaning story and page HTML ──
// The result is rebuilt from scratch: only the tags and attributes listed here
// are ever written out, and any other "<" becomes text. Removed tags keep their
// text, except the ones whose content is code.
const HTML_TAGS = new Set('p br hr h1 h2 h3 h4 h5 h6 strong b em i u s sub sup small mark blockquote q cite ul ol li a img figure figcaption table thead tbody tfoot tr td th caption pre code div span'.split(' '));
const HTML_VOID = new Set(['br', 'hr', 'img']);
const HTML_DROP = new Set('script style iframe object svg math template noscript noembed noframes textarea title select xmp plaintext audio video'.split(' '));
const HTML_ATTRS = { a: ['href'], img: ['src', 'alt', 'width', 'height'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], ol: ['start'] };
const STYLE_OK = /^(text-align|font-style|font-weight|text-decoration|vertical-align)$/;
const CLOSE_AT_END = new Set('strong b em i u s sub sup small mark a q cite blockquote figure figcaption div span pre code ul ol table'.split(' '));

function safeUrl(value, image) {
  const plain = value.replace(/&#x([0-9a-f]+);?/gi, (m, h) => String.fromCodePoint(Math.min(parseInt(h, 16) || 0, 0x10ffff)))
    .replace(/&#(\d+);?/g, (m, d) => String.fromCodePoint(Math.min(+d || 0, 0x10ffff)))
    .replace(/&colon;?/gi, ':').replace(/&(tab|newline);?/gi, '').replace(/&amp;?/gi, '&')
    .replace(/[\u0000-\u0020\u007f-\u00a0\u200b-\u200f\u2028-\u202f\ufeff]/g, '');
  if (/^[^/?#]*&[a-z]+;/i.test(plain)) return false;
  const scheme = /^([^/?#:]*):/.exec(plain);
  if (!scheme) return true;
  if (image && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(plain)) return true;
  return (image ? ['http', 'https'] : ['http', 'https', 'mailto', 'tel']).includes(scheme[1].toLowerCase());
}
function cleanHtml(input) {
  const src = String(input == null ? '' : input).replace(/\u0000/g, '');
  const open = /<([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/iy, close = /<\/([a-z][^\s/>]*)[^>]*>/iy;
  let out = '', i = 0;
  const stack = [];
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { out += src.slice(i); break; }
    out += src.slice(i, lt); i = lt;
    if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i + 4); i = e < 0 ? src.length : e + 3; continue; }
    if (/^<[!?]/.test(src.substr(i, 2))) { const e = src.indexOf('>', i); i = e < 0 ? src.length : e + 1; continue; }
    close.lastIndex = open.lastIndex = i;
    let m = close.exec(src);
    if (m) {
      const tag = m[1].toLowerCase(), at = stack.lastIndexOf(tag);
      i = close.lastIndex;
      if (at >= 0) { stack.splice(at, 1); out += `</${tag}>`; }
      continue;
    }
    m = open.exec(src);
    if (!m) { out += '&lt;'; i++; continue; }
    i = open.lastIndex;
    const tag = m[1].toLowerCase();
    if (HTML_DROP.has(tag)) {
      const end = new RegExp('</' + tag + '[^>]*>', 'ig'); end.lastIndex = i;
      i = end.exec(src) ? end.lastIndex : src.length;
      continue;
    }
    if (!HTML_TAGS.has(tag)) continue;
    let attrs = '', bad = false;
    const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let a;
    while ((a = re.exec(m[2]))) {
      const name = a[1].toLowerCase(); let value = a[2] ?? a[3] ?? a[4] ?? '';
      if (name === 'style') {
        value = value.split(';').map((d) => d.split(':').map((x) => x.trim())).filter((d) => d.length === 2 && STYLE_OK.test(d[0].toLowerCase()) && /^[\w\s%.-]+$/.test(d[1])).map((d) => d[0].toLowerCase() + ':' + d[1]).join(';');
        if (!value) continue;
      } else if (!(HTML_ATTRS[tag] || []).includes(name) || attrs.includes(` ${name}="`)) continue;
      else if (name === 'href' && !safeUrl(value, false)) continue;
      else if (name === 'src' && !safeUrl(value, true)) { bad = true; break; }
      attrs += ` ${name}="${value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`;
    }
    if (bad || (tag === 'img' && !attrs.includes(' src="'))) continue;
    out += `<${tag}${attrs}>`;
    if (!HTML_VOID.has(tag)) stack.push(tag);
  }
  return out + stack.reverse().filter((t) => CLOSE_AT_END.has(t)).map((t) => `</${t}>`).join('');
}
// Headlines, summaries and other one-line fields: plain text plus simple
// emphasis. A "<" that could start any other tag is separated from its word.
function cleanLine(input) {
  return String(input == null ? '' : input).replace(/<(\/?(?:em|i|b|strong)>)?/gi, (m, tag, at, all) => (tag ? m : /[a-z/!?]/i.test(all[at + 1] || '') ? '< ' : '<'));
}
const LINE_FIELDS = ['title', 'author', 'region', 'summary', 'read_time', 'date', 'image_url', 'image_caption', 'image_credit'];
function cleanStory(data) {
  const out = { ...data };
  for (const f of LINE_FIELDS) if (out[f] != null) out[f] = cleanLine(out[f]);
  if (out.body != null) out.body = cleanHtml(out.body);
  return out;
}

// ── Push notifications (FCM HTTP v1) ──

function b64url(input) {
  const bin = typeof input === 'string' ? input : String.fromCharCode(...new Uint8Array(input));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function importServiceAccountKey(pem) {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}
async function getGoogleAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const unsigned = header + '.' + claim;
  const key = await importServiceAccountKey(sa.private_key);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const jwt = unsigned + '.' + b64url(sig);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + encodeURIComponent(jwt),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('token exchange failed: ' + JSON.stringify(j));
  return j.access_token;
}
// One alert per story, and at most one every 6 hours, so publishing a whole
// issue doesn't send a dozen. A story counts as announced only once Firebase
// accepts the alert (or another story's alert covers it); otherwise the next
// save of the story tries again.
async function maybeNotifyNewStory(env, storyId, data) {
  if (!env.FCM_SERVICE_ACCOUNT) return;                 // not configured yet
  let claimed = false;
  try {
    const claim = await env.DB.prepare('INSERT OR IGNORE INTO fcm_sent (story_id) VALUES (?)').bind(storyId).run();
    if (!claim.meta.changes) return;                    // already announced
    claimed = true;
    if (await limited(env, 'push:new-stories', 1, 6 * 3600)) return;
    const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
    const token = await getGoogleAccessToken(sa);
    const body = (data && data.title) ? String(data.title).replace(/<[^>]*>/g, '') : 'A new story was just published.';
    const res = await fetch('https://fcm.googleapis.com/v1/projects/' + sa.project_id + '/messages:send', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          topic: 'new-stories',
          notification: { title: 'The Utah View', body },
          data: { storyId: String(storyId) },
        },
      }),
    });
    if (!res.ok) throw new Error('FCM ' + res.status + ': ' + (await res.text()).slice(0, 300));
  } catch (e) {
    console.error('FCM notify failed:', e);
    if (claimed) {
      await env.DB.prepare('DELETE FROM fcm_sent WHERE story_id = ?').bind(storyId).run();
      await clearLimit(env, 'push:new-stories');
    }
  }
}

// Auto-post a newly published story to Instagram (Graph API), once per story.
// Dormant until BOTH secrets are set: IG_ACCESS_TOKEN (long-lived token) and
// IG_USER_ID (the Instagram Business/Creator account id). Instagram requires a
// public JPEG image URL, so we use the story's first body image, else the
// optional IG_FALLBACK_IMAGE; if neither exists we skip (can't post text-only).
async function maybePostInstagram(env, storyId, data) {
  try {
    if (!env.IG_ACCESS_TOKEN || !env.IG_USER_ID) return;   // not configured yet
    const seen = await env.DB.prepare('SELECT story_id FROM ig_posted WHERE story_id = ?').bind(storyId).first();
    if (seen) return;                                      // already posted

    let image = '';
    if (data && data.image_url) image = String(data.image_url);   // the story's lead image
    const body = (data && data.body) ? String(data.body) : '';
    if (!image) { const m = body.match(/<img[^>]+src=["']([^"']+)["']/i); if (m) image = m[1]; }
    if (!image && env.IG_FALLBACK_IMAGE) image = env.IG_FALLBACK_IMAGE;
    if (!image) { console.log('IG: no image for story ' + storyId + ' — skipped'); return; }
    if (image.startsWith('/')) image = (env.R2_PUBLIC_URL || '') + image;

    const title = (data && data.title) ? String(data.title) : 'New story';
    const summary = (data && data.summary) ? String(data.summary).trim() : '';
    const caption = [
      title,
      summary,
      'Read the full story at theutahview.com (link in bio).',
      '#TheUtahView #Utah #WorldNews #Politics #Journalism',
    ].filter(Boolean).join('\n\n');

    const base = 'https://graph.facebook.com/v21.0/' + env.IG_USER_ID;
    const create = await fetch(base + '/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ image_url: image, caption, access_token: env.IG_ACCESS_TOKEN }),
    });
    const created = await create.json();
    if (!create.ok || !created.id) { console.error('IG create failed: ' + JSON.stringify(created)); return; }

    const publish = await fetch(base + '/media_publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ creation_id: created.id, access_token: env.IG_ACCESS_TOKEN }),
    });
    const published = await publish.json();
    if (!publish.ok || !published.id) { console.error('IG publish failed: ' + JSON.stringify(published)); return; }

    await env.DB.prepare('INSERT OR IGNORE INTO ig_posted (story_id, ig_media_id) VALUES (?, ?)').bind(storyId, String(published.id)).run();
    console.log('IG posted story ' + storyId + ' -> ' + published.id);
  } catch (e) { console.error('IG post failed:', e); }
}


// ── Audit Logging ──

async function auditLog(env, userEmail, action, resourceType, resourceId, details, ip) {
  await env.DB.prepare(
    'INSERT INTO audit_log (user_email, action, resource_type, resource_id, details, ip_address) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(userEmail, action, resourceType, resourceId || '', details || '', ip || '').run();
}

// ── Newsletter unsubscribe links ──
// Each email carries a link signed for its recipient (HMAC of the address), so
// only someone holding that email can use it. The key is the UNSUB_SECRET
// Worker secret if set, otherwise a random key made once and kept in KV.
async function unsubKey(env, purpose = '') {
  let raw = env.UNSUB_SECRET;
  if (!raw && env.UTV_DATA) {
    raw = await env.UTV_DATA.get('unsub_key');
    if (!raw) { raw = bytesToHex(crypto.getRandomValues(new Uint8Array(32))); await env.UTV_DATA.put('unsub_key', raw); }
  }
  if (!raw) throw new Error('No unsubscribe key');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(raw + purpose), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function unsubToken(env, email) {
  const sig = await crypto.subtle.sign('HMAC', await unsubKey(env), new TextEncoder().encode(String(email).toLowerCase().trim()));
  return b64url(sig);
}
async function unsubLinks(env, email) {
  const q = 'e=' + encodeURIComponent(email) + '&t=' + (await unsubToken(env, email));
  const site = env.SITE_URL || 'https://theutahview.com';
  const api = env.R2_PUBLIC_URL || 'https://api.theutahview.com';
  return { page: `${site}/unsubscribe.html?${q}`, oneClick: `${api}/api/unsubscribe?${q}` };
}
function unsubHeaders(links) {
  return { 'List-Unsubscribe': `<${links.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}
// Welcome email for a new newsletter subscriber (form or sign-in).
async function sendWelcome(env, clean) {
  const siteUrl = siteOf(env);
  const links = await unsubLinks(env, clean);
  return sendEmail(env, {
    to: [clean],
    subject: 'Welcome to The Utah View',
    headers: unsubHeaders(links),
    html: `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f5f5;font-family:Georgia,serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:4px;max-width:600px">
<tr><td style="background:#C4352A;padding:28px 32px;text-align:center">
<p style="font-family:Helvetica,sans-serif;font-size:24px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:#fff;margin:0">THE UTAH VIEW</p>
<p style="font-family:Helvetica,sans-serif;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:rgba(255,255,255,0.7);margin:6px 0 0">Every Region · Every Month</p>
</td></tr>
<tr><td style="padding:32px">
<h1 style="font-family:Georgia,serif;font-size:24px;color:#121212;margin:0 0 16px">Welcome aboard.</h1>
<p style="font-size:16px;line-height:1.6;color:#333;margin:0 0 16px">You've subscribed to The Utah View — independent analysis of global politics, delivered monthly from Salt Lake City.</p>
<p style="font-size:16px;line-height:1.6;color:#333;margin:0 0 16px">Every issue covers five regions — The Americas, Europe, Asia-Pacific, the Middle East, and Africa — with the depth of a journal and the clarity of a briefing.</p>
<p style="font-size:16px;line-height:1.6;color:#333;margin:0 0 24px">Your first briefing arrives on the 1st of next month.</p>
<a href="${siteUrl}" style="display:inline-block;padding:12px 32px;background:#C4352A;color:#fff;font-family:Helvetica,sans-serif;font-size:14px;font-weight:700;text-decoration:none;border-radius:4px">Read the Current Issue</a>
</td></tr>
<tr><td style="padding:20px 32px;border-top:1px solid #e5e5e5;text-align:center">
<p style="font-family:Helvetica,sans-serif;font-size:12px;color:#999;margin:0">© ${new Date().getFullYear()} The Utah View. Salt Lake City, Utah.</p>
<p style="font-family:Helvetica,sans-serif;font-size:12px;color:#999;margin:8px 0 0"><a href="${links.page}" style="color:#999">Unsubscribe</a></p>
</td></tr>
</table></td></tr></table></body></html>`,
  });
}

function goodPassword(p) { return typeof p === 'string' && p.length >= 8 && p.length <= 200; }
// Checks an email and password, with limits on guessing.
async function passwordLogin(env, email, password, ip) {
  const clean = String(email || '').toLowerCase().trim();
  const no = { deny: json({ error: 'Invalid email or password' }, 401) };
  if (!clean || typeof password !== 'string' || password.length > 1000) return no;
  const here = 'login:' + netOf(ip) + ':' + clean;
  if (await limited(env, 'login-net:' + netOf(ip), 50, 900) || await limited(env, here, 10, 900) || await limited(env, 'login:' + clean, 100, 3600)) {
    return { deny: json({ error: 'Too many attempts. Please wait 15 minutes, or reset your password.' }, 429) };
  }
  const acct = await env.DB.prepare('SELECT id, email, name, password_hash, password_salt, email_verified FROM accounts WHERE email = ?').bind(clean).first();
  // Hash either way, so the time taken doesn't show whether an account exists.
  const { hashHex } = await hashPassword(password, (acct && acct.password_salt) || '00000000000000000000000000000000');
  if (!acct || !acct.password_hash || !timingSafeEqual(hashHex, acct.password_hash)) return no;
  await clearLimit(env, here);
  return { acct };
}

// ── Newsletter signup on reader sign-in ──
// Readers who sign in (email/password, Google or Apple) join the newsletter,
// as the sign-in screens say. It happens once per address: a KV marker
// remembers it, so someone who unsubscribes is never added back by a later
// sign-in. Clients ask for it (newsletter: true, or POST /api/me/newsletter)
// only where they show the notice; the editor's sign-in never does.
// Apple "Hide My Email" addresses are skipped until theutahview.com is
// registered with Apple's private email relay (then set APPLE_RELAY_MAIL=on).
async function autoSubscribe(env, ctx, email, source, ip) {
  try { return await autoSubscribeOnce(env, ctx, email, source, ip); } catch (e) {
    console.error('Newsletter signup on sign-in failed:', e); // never blocks sign-in
    return 'skipped';
  }
}
async function autoSubscribeOnce(env, ctx, email, source, ip) {
  const clean = String(email || '').toLowerCase().trim();
  if (!clean.includes('@') || !env.UTV_DATA) return 'skipped';
  if (clean.endsWith('@privaterelay.appleid.com') && env.APPLE_RELAY_MAIL !== 'on') return 'skipped';
  const mark = 'nl_auto:' + clean;
  if (await env.UTV_DATA.get(mark)) return 'done_before';
  await env.UTV_DATA.put(mark, JSON.stringify({ source, at: new Date().toISOString() }));
  const existing = await env.DB.prepare('SELECT email FROM subscribers WHERE email = ?').bind(clean).first();
  if (existing) return 'already';
  await addSubscriber(env, ctx, clean, 'signin:' + source, ip);
  return 'subscribed';
}
async function addSubscriber(env, ctx, email, details, ip) {
  await env.DB.prepare('INSERT INTO subscribers (email) VALUES (?)').bind(email).run();
  await auditLog(env, email, 'subscribe', 'subscriber', email, details, ip);
  ctx.waitUntil(sendWelcome(env, email));
}
// Newsletter part of an email-account sign-in: joins now if the address is
// confirmed, else when it is.
async function newsletterFor(env, ctx, acct, wanted, source, ip) {
  if (!wanted) return 'skipped';
  return acct.email_verified ? autoSubscribe(env, ctx, acct.email, source, ip) : 'pending';
}

// Emails a signed unsubscribe link to an address that asked to leave without
// one (the apps' Unsubscribe form). Only for addresses on the list, and at most
// once an hour per address, so it can't be used to spam anyone.
async function sendUnsubConfirm(env, email) {
  try {
    if (!env.RESEND_API_KEY) return;
    const sub = await env.DB.prepare('SELECT email FROM subscribers WHERE email = ?').bind(email).first();
    if (!sub) return;
    const throttle = 'unsub_req:' + email;
    if (env.UTV_DATA) {
      if (await env.UTV_DATA.get(throttle)) return;
      await env.UTV_DATA.put(throttle, '1', { expirationTtl: 3600 });
    }
    const links = await unsubLinks(env, email);
    await sendEmail(env, {
      to: [email],
      subject: 'Confirm: unsubscribe from The Utah View',
      headers: unsubHeaders(links),
      html: noticeHtml("Someone asked to stop sending The Utah View's monthly briefing to this address. To confirm, open this link:", 'Unsubscribe', links.page,
        "If this wasn't you, ignore this email and you'll keep getting the briefing."),
    });
  } catch (e) { console.error('Unsubscribe confirm failed:', e); }
}

function imageType(b) {
  const txt = String.fromCharCode(...b);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (txt.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (/^GIF8[79]a/.test(txt)) return 'image/gif';
  if (txt.startsWith('RIFF') && txt.slice(8) === 'WEBP') return 'image/webp';
  return null;
}

// ── Main Router ──

function conflict(row) {
  return json({ error: 'Someone else saved a newer version', updated_at: row ? row.updated_at : null, updated_by: row ? row.updated_by : null }, 409);
}
const OWNER = 'theutahview@gmail.com';

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); } catch (e) {
      if (e instanceof BadRequest) return json({ error: 'The request could not be read' }, 400);
      console.error(request.method, new URL(request.url).pathname, e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  },

  // The newsletter goes out on the 1st; the runs on the 2nd to 7th only finish
  // one that was cut short (for example by a daily sending limit).
  async scheduled(event, env) {
    if (event.cron === '0 9 1 * *') return sendNewsletter(env, true);
    if (event.cron === '0 9 2-7 * *') return sendNewsletter(env, false);
    return cleanup(env);
  },
};

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const ip = request.headers.get('CF-Connecting-IP') || '';

    if (method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    // ── PUBLIC ENDPOINTS ──

    // GET /api/stories — list published stories (public)
    if (path === '/api/stories' && method === 'GET') {
      const region = url.searchParams.get('region');
      let query = 'SELECT id, title, author, region, summary, read_time, date, image_url, image_caption, image_credit FROM stories WHERE status = ?';
      const params = ['published'];
      if (region) { query += ' AND region = ?'; params.push(region); }
      query += ' ORDER BY date DESC';
      const results = await env.DB.prepare(query).bind(...params).all();
      return new Response(JSON.stringify({ stories: results.results }), { headers: corsHeaders() });
    }

    // GET /api/stories/:id — get single story (public if published)
    if (path.startsWith('/api/stories/') && method === 'GET') {
      const id = path.split('/')[3];
      const story = await env.DB.prepare('SELECT * FROM stories WHERE id = ?').bind(id).first();
      if (!story) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
      if (story.status !== 'published') {
        const user = await authenticate(request, env);
        const deny = requireRole(user, ['admin', 'editor']);
        if (deny) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
      }
      delete story.created_by; delete story.updated_by; // staff addresses
      return new Response(JSON.stringify(story), { headers: corsHeaders() });
    }

    // GET /api/config/:key — get site config (public)
    if (path.startsWith('/api/config/') && method === 'GET') {
      const key = path.split('/')[3];
      const row = await env.DB.prepare('SELECT value, updated_at FROM site_config WHERE key = ?').bind(key).first();
      return json({ value: row ? JSON.parse(row.value) : null, updated_at: row ? row.updated_at : null });
    }

    // POST /api/subscribe — { email }. Emails a confirmation link; the address
    // joins once it is opened (POST /api/subscribe/confirm from confirm.html).
    // Answers { message: 'Check your email', confirm: true }.
    if (path === '/api/subscribe' && method === 'POST') {
      const clean = normEmail((await readJson(request)).email);
      if (!clean) return json({ error: 'Invalid email' }, 400);
      if (await limited(env, 'subscribe:' + netOf(ip), 10, 3600)) return tooMany('sign-ups');
      if (await env.DB.prepare('SELECT email FROM subscribers WHERE email = ?').bind(clean).first()) return json({ message: 'Already subscribed' });
      // Past the per-address limit the answer stays the same, without an email.
      if (!await limited(env, 'subscribe-to:' + clean, 3, 86400) && !await sendSubscribeConfirm(env, clean)) {
        return json({ error: 'We couldn’t send the confirmation email just now. Please try again later.' }, 502);
      }
      return json({ message: 'Check your email', confirm: true });
    }

    if (path === '/api/subscribe/confirm' && method === 'POST') {
      const data = await readJson(request);
      const clean = normEmail(data.email), exp = parseInt(data.exp, 10);
      if (!clean || !(exp > Date.now() / 1000) || !timingSafeEqual(String(data.token), await subscribeToken(env, clean, exp))) {
        return json({ error: 'This link has expired or isn’t valid. Please subscribe again.' }, 403);
      }
      if (!await env.DB.prepare('SELECT email FROM subscribers WHERE email = ?').bind(clean).first()) await addSubscriber(env, ctx, clean, null, ip);
      return json({ message: 'Subscribed' });
    }

    // POST /api/unsubscribe
    // Only a signed link removes an address: ?e=&t= from an email (also the
    // mail apps' one-click), or {email, token} from unsubscribe.html. A plain
    // {email} (the apps' form) can't prove the sender owns the address, so it
    // emails that address a signed link instead and answers
    // { message: 'Check your email', confirm: true }.
    if (path === '/api/unsubscribe' && method === 'POST') {
      let email = url.searchParams.get('e'), token = url.searchParams.get('t');
      if (!email) {
        let data = {};
        try { data = await readJson(request); } catch (e) {}
        email = data.email; token = data.token || null;
      }
      if (!email || !String(email).includes('@')) return new Response(JSON.stringify({ error: 'Invalid email' }), { status: 400, headers: corsHeaders() });
      const clean = String(email).toLowerCase().trim();
      if (!token) {
        if (await limited(env, 'unsubscribe:' + netOf(ip), 10, 3600)) return tooMany('requests');
        // Sent in the background so the reply (and its timing) is the same
        // whether or not the address is on the list.
        ctx.waitUntil(sendUnsubConfirm(env, clean));
        return new Response(JSON.stringify({ message: 'Check your email', confirm: true }), { headers: corsHeaders() });
      }
      if (!timingSafeEqual(String(token), await unsubToken(env, clean))) {
        return new Response(JSON.stringify({ error: 'This unsubscribe link is not valid' }), { status: 403, headers: corsHeaders() });
      }
      await env.DB.prepare('DELETE FROM subscribers WHERE email = ?').bind(clean).run();
      await auditLog(env, clean, 'unsubscribe', 'subscriber', clean, null, ip);
      return new Response(JSON.stringify({ message: 'Unsubscribed' }), { headers: corsHeaders() });
    }

    // POST /api/reports — a reader reports an error in a story (public).
    // Body: { story_id, page_url, kind, message, email, website }. "website" is
    // a hidden honeypot field: bots fill it, people don't. At most 5 reports an
    // hour per IP. New reports show in the editor's Reader reports panel, and
    // are emailed to REPORTS_EMAIL (a Worker secret; comma-separated for several).
    if (path === '/api/reports' && method === 'POST') {
      let data = {};
      try { data = await readJson(request); } catch (e) {}
      const message = String(data.message || '').trim();
      if (data.website) return json({ message: 'Thanks' });
      if (message.length < 10) return json({ error: 'Please describe the error (at least a sentence).' }, 400);
      if (await limited(env, 'report:' + netOf(ip), 5, 3600)) return tooMany('reports');
      const kinds = ['error', 'typo', 'broken', 'other'];
      const kind = kinds.includes(data.kind) ? data.kind : 'error';
      const email = String(data.email || '').trim().toLowerCase();
      const row = {
        story_id: String(data.story_id || '').slice(0, 120),
        page_url: String(data.page_url || '').slice(0, 500),
        message: message.slice(0, 4000),
        email: email.includes('@') ? email.slice(0, 200) : '',
      };
      const res = await env.DB.prepare('INSERT INTO reader_reports (story_id, page_url, kind, message, reporter_email) VALUES (?, ?, ?, ?, ?)')
        .bind(row.story_id, row.page_url, kind, row.message, row.email).run();
      const id = res.meta && res.meta.last_row_id;
      await auditLog(env, 'reader', 'report', 'story', row.story_id, JSON.stringify({ report: id, kind }), ip);
      if (env.REPORTS_EMAIL && env.RESEND_API_KEY) {
        const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        ctx.waitUntil(sendEmail(env, {
          to: String(env.REPORTS_EMAIL).split(',').map((x) => x.trim()).filter(Boolean),
          reply_to: normEmail(row.email) || undefined,
          subject: `Reader report (${kind}): ${row.story_id || 'site'}`,
          html: `<p><b>Story:</b> ${esc(row.story_id || '(none)')}<br><b>Page:</b> ${esc(row.page_url)}<br><b>From:</b> ${esc(row.email || 'anonymous')}</p><p style="white-space:pre-wrap">${esc(row.message)}</p><p>Review it in the editor: ${siteOf(env)}/editor.html (Reader reports)</p>`,
        }));
      }
      return json({ message: 'Thanks', id });
    }

    // ── Reader accounts + saved stories (added) ──

    // An email account works straight away, so installed apps keep working, but
    // it is kept apart from everything else stored for that address until the
    // emailed link is confirmed (see resolveSavedIdentity).
    if (path === '/api/account/signup' && method === 'POST') {
      const { email, password, name, newsletter } = await readJson(request);
      const clean = normEmail(email);
      if (!clean || !goodPassword(password)) return json({ error: 'Email and an 8+ character password are required' }, 400);
      if (await limited(env, 'signup:' + netOf(ip), 10, 3600)) return tooMany('sign-ups');
      const existing = await env.DB.prepare('SELECT id FROM accounts WHERE email = ?').bind(clean).first();
      if (existing) return json({ error: 'An account with that email already exists' }, 409);
      const { saltHex, hashHex } = await hashPassword(password);
      const acct = { id: crypto.randomUUID(), email: clean, name: String(name || '').slice(0, 100), email_verified: 0 };
      await env.DB.prepare('INSERT INTO accounts (id, email, password_hash, password_salt, name, provider) VALUES (?, ?, ?, ?, ?, ?)').bind(acct.id, clean, hashHex, saltHex, acct.name, 'password').run();
      await auditLog(env, clean, 'signup', 'account', acct.id, null, ip);
      ctx.waitUntil(sendVerify(env, acct, newsletter === true));
      const nl = await newsletterFor(env, ctx, acct, newsletter === true, 'password', ip);
      return json({ token: await createSession(env, acct.id), email: clean, name: acct.name, newsletter: nl, verified: false });
    }

    if (path === '/api/account/login' && method === 'POST') {
      const { email, password, newsletter } = await readJson(request);
      const res = await passwordLogin(env, email, password, ip);
      if (res.deny) return res.deny;
      const acct = res.acct;
      if (!acct.email_verified && !await limited(env, 'login-verify:' + acct.id, 1, 86400)) ctx.waitUntil(sendVerify(env, acct, newsletter === true));
      const nl = await newsletterFor(env, ctx, acct, newsletter === true, 'password', ip);
      return json({ token: await createSession(env, acct.id), email: acct.email, name: acct.name || '', newsletter: nl, verified: !!acct.email_verified });
    }

    // POST /api/account/verify — { token, deny } from confirm.html. Confirms
    // the address, or removes the account when its owner didn't create it.
    if (path === '/api/account/verify' && method === 'POST') {
      const data = await readJson(request);
      const acct = await takeAccountToken(env, data.token, 'verify');
      if (!acct) return json({ error: 'This link has expired or was already used. Sign in to the app to get a new one.' }, 403);
      if (data.deny === true) {
        await removeAccount(env, acct.id);
        return json({ message: 'Removed' });
      }
      await claimEmail(env, acct);
      if (acct.newsletter) await autoSubscribe(env, ctx, acct.email, 'password', ip);
      return json({ message: 'Confirmed' });
    }

    if (path === '/api/account/verify/resend' && method === 'POST') {
      const id = await resolveSavedIdentity(request, env);
      if (!id) return json({ error: 'Authentication required' }, 401);
      if (id.verified) return json({ message: 'Already confirmed' });
      ctx.waitUntil(sendVerify(env, { id: id.accountId, email: id.email }, false));
      return json({ message: 'Check your email' });
    }

    // POST /api/account/forgot — { email }. Same answer whether or not there
    // is an account. The emailed link opens reset.html.
    if (path === '/api/account/forgot' && method === 'POST') {
      const clean = normEmail((await readJson(request)).email);
      if (!clean) return json({ error: 'Invalid email' }, 400);
      if (await limited(env, 'forgot:' + netOf(ip), 10, 3600)) return tooMany('requests');
      ctx.waitUntil(sendReset(env, clean));
      return json({ message: 'Check your email' });
    }

    // POST /api/account/reset — { token, password } from reset.html. Opening
    // the emailed link also proves the address. Signs out every device.
    if (path === '/api/account/reset' && method === 'POST') {
      const { token, password } = await readJson(request);
      if (!goodPassword(password)) return json({ error: 'Choose a password of at least 8 characters' }, 400);
      const acct = await takeAccountToken(env, token, 'reset');
      if (!acct) return json({ error: 'This link has expired or was already used. Ask for a new one in the app.' }, 403);
      const { saltHex, hashHex } = await hashPassword(password);
      await env.DB.batch([
        env.DB.prepare('UPDATE accounts SET password_hash = ?, password_salt = ? WHERE id = ?').bind(hashHex, saltHex, acct.id),
        env.DB.prepare('DELETE FROM sessions WHERE account_id = ?').bind(acct.id),
      ]);
      await claimEmail(env, acct);
      await clearLimit(env, 'login:' + acct.email);
      await auditLog(env, acct.email, 'reset_password', 'account', acct.id, null, ip);
      return json({ message: 'Password changed' });
    }

    // Sign in with Apple: verify Apple's identity token, then find or create
    // the reader account (matched by Apple's user id, else by email) and
    // return an ordinary session, like /api/account/login.
    if (path === '/api/account/apple' && method === 'POST') {
      const { identityToken, authorizationCode, name, newsletter } = await readJson(request);
      let apple;
      try { apple = await verifyAppleToken(identityToken); } catch (e) {
        return json({ error: 'Sign in with Apple failed' }, 401);
      }
      let acct = await env.DB.prepare('SELECT id, email, name, email_verified FROM accounts WHERE apple_sub = ?').bind(apple.sub).first();
      if (!acct && apple.email) {
        acct = await env.DB.prepare('SELECT id, email, name, email_verified FROM accounts WHERE email = ?').bind(apple.email).first();
      }
      if (!acct && !apple.email) return json({ error: 'Sign in with Apple did not share an email' }, 401);
      const refresh = await appleRefreshToken(env, authorizationCode);
      if (acct) {
        await env.DB.prepare(
          'UPDATE accounts SET apple_sub = ?, apple_refresh_token = COALESCE(?, apple_refresh_token), name = CASE WHEN name = \'\' OR name IS NULL THEN ? ELSE name END WHERE id = ?'
        ).bind(apple.sub, refresh, name || '', acct.id).run();
        acct.name = acct.name || name || '';
        // Apple vouches for this address, so a password that was set without
        // confirming it stops working (it can be reset by email).
        if (!acct.email_verified && acct.email.toLowerCase() === apple.email) {
          await env.DB.batch([
            env.DB.prepare('UPDATE accounts SET password_hash = NULL, password_salt = NULL WHERE id = ?').bind(acct.id),
            env.DB.prepare('DELETE FROM sessions WHERE account_id = ?').bind(acct.id),
          ]);
          await claimEmail(env, acct);
          acct.email_verified = 1;
        }
      } else {
        acct = { id: crypto.randomUUID(), email: apple.email, name: String(name || '').slice(0, 100), email_verified: 1 };
        await env.DB.prepare(
          'INSERT INTO accounts (id, email, name, provider, apple_sub, apple_refresh_token, email_verified) VALUES (?, ?, ?, ?, ?, ?, 1)'
        ).bind(acct.id, acct.email, acct.name, 'apple', apple.sub, refresh).run();
        await auditLog(env, acct.email, 'signup', 'account', acct.id, 'apple', ip);
      }
      const token = await createSession(env, acct.id);
      const nl = await newsletterFor(env, ctx, acct, newsletter === true, 'apple', ip);
      return json({ token, email: acct.email, name: acct.name, newsletter: nl, verified: !!acct.email_verified });
    }

    if (path === '/api/account/logout' && method === 'POST') {
      const authHeader = request.headers.get('Authorization') || '';
      if (authHeader.startsWith('Bearer ')) {
        const s = await findSession(env, authHeader.slice(7));
        if (s) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(await hashedToken(authHeader.slice(7))).run();
      }
      return json({ message: 'Logged out' });
    }

    // Permanently delete a reader account and everything tied to it. With a
    // proven address (Google, Apple or confirmed) that includes the saved
    // stories, newsletter subscription and log entries kept for the address.
    // Auth: Bearer session token or Google ID token (in-app), or
    // { email, password } in the body (web form at /delete-account.html).
    if (path === '/api/account/delete' && method === 'POST') {
      let id = await resolveSavedIdentity(request, env);
      if (!id) {
        let body = {};
        try { body = await readJson(request); } catch (e) {}
        const res = await passwordLogin(env, body.email, body.password, ip);
        if (res.deny) return res.deny;
        id = { email: res.acct.email.toLowerCase(), accountId: res.acct.id, verified: !!res.acct.email_verified };
      }
      const acct = id.accountId
        ? await env.DB.prepare('SELECT id, apple_refresh_token FROM accounts WHERE id = ?').bind(id.accountId).first()
        : await env.DB.prepare('SELECT id, apple_refresh_token FROM accounts WHERE email = ?').bind(id.email).first();
      if (acct && acct.apple_refresh_token) await appleRevoke(env, acct.apple_refresh_token);
      if (acct) await removeAccount(env, acct.id);
      if (id.verified) {
        const e = id.email;
        await env.DB.batch([
          env.DB.prepare('DELETE FROM saved_stories WHERE email = ?').bind(e),
          env.DB.prepare('DELETE FROM subscribers WHERE email = ?').bind(e),
          env.DB.prepare('DELETE FROM newsletter_sends WHERE email = ?').bind(e),
          env.DB.prepare("UPDATE reader_reports SET reporter_email = '' WHERE reporter_email = ?").bind(e),
          env.DB.prepare("UPDATE audit_log SET user_email = CASE WHEN user_email = ?1 THEN 'deleted-account' ELSE user_email END, resource_id = CASE WHEN resource_id = ?1 THEN '' ELSE resource_id END, ip_address = '' WHERE resource_type IN ('subscriber', 'account') AND (user_email = ?1 OR resource_id = ?1)").bind(e),
        ]);
        if (env.UTV_DATA) await env.UTV_DATA.delete('nl_auto:' + e);
      }
      await auditLog(env, 'deleted-account', 'delete_account', 'account', '', null, '');
      return json({ message: 'Account and associated data deleted' });
    }

    // POST /api/me/newsletter — called right after a reader's Google sign-in
    // (website and app), with the Google ID token or a session token. Joins
    // the newsletter once per address; see autoSubscribe().
    if (path === '/api/me/newsletter' && method === 'POST') {
      const id = await resolveSavedIdentity(request, env);
      if (!id) return json({ error: 'Authentication required' }, 401);
      if (id.verified) return json({ newsletter: await autoSubscribe(env, ctx, id.email, id.accountId ? 'account' : 'google', ip) });
      ctx.waitUntil(sendVerify(env, { id: id.accountId, email: id.email }, true));
      return json({ newsletter: 'pending' });
    }

    if (path === '/api/me/saved' && method === 'GET') {
      const id = await resolveSavedIdentity(request, env);
      if (!id) return json({ error: 'Authentication required' }, 401);
      const rows = await env.DB.prepare('SELECT story_id FROM saved_stories WHERE email = ? ORDER BY saved_at DESC').bind(id.list).all();
      return json({ ids: rows.results.map((r) => r.story_id), verified: id.verified });
    }

    if (path === '/api/me/saved' && method === 'PUT') {
      const id = await resolveSavedIdentity(request, env);
      if (!id) return json({ error: 'Authentication required' }, 401);
      const { ids } = await readJson(request);
      if (!Array.isArray(ids)) return json({ error: 'ids array required' }, 400);
      const kept = [...new Set(ids.map(String))].filter((x) => x && x.length <= 120).slice(0, 500);
      const stmts = [env.DB.prepare('DELETE FROM saved_stories WHERE email = ?').bind(id.list)];
      for (const sid of kept) stmts.push(env.DB.prepare('INSERT INTO saved_stories (email, story_id) VALUES (?, ?)').bind(id.list, sid));
      await env.DB.batch(stmts);
      return json({ ids: kept });
    }


    // Serve images from R2
    if (path.startsWith('/images/') && method === 'GET') {
      const key = path.slice(1);
      const object = await env.UTV_IMAGES.get(key);
      if (!object) return new Response('Not found', { status: 404 });
      const h = new Headers();
      h.set('Content-Type', object.httpMetadata?.contentType || 'image/jpeg');
      h.set('Cache-Control', 'public, max-age=31536000');
      h.set('X-Content-Type-Options', 'nosniff');
      h.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox"); // older SVG uploads can't run code
      h.set('Access-Control-Allow-Origin', '*');
      return new Response(object.body, { headers: h });
    }

    // ── AUTHENTICATED ENDPOINTS ──

    const user = await authenticate(request, env);

    // GET /api/me — current user info
    if (path === '/api/me' && method === 'GET') {
      const deny = requireAuth(user);
      if (deny) return deny;
      return new Response(JSON.stringify({ email: user.email, name: user.name, role: user.role }), { headers: corsHeaders() });
    }

    // ── STORIES (editor/admin) ──

    // GET /api/admin/stories — list ALL stories including drafts
    if (path === '/api/admin/stories' && method === 'GET') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const results = await env.DB.prepare('SELECT * FROM stories ORDER BY updated_at DESC').all();
      return new Response(JSON.stringify({ stories: results.results }), { headers: corsHeaders() });
    }

    // POST /api/admin/stories — create story
    if (path === '/api/admin/stories' && method === 'POST') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const data = cleanStory(await readJson(request));
      if (!data.title || !data.author) {
        return new Response(JSON.stringify({ error: 'Title and author required' }), { status: 400, headers: corsHeaders() });
      }
      const id = String(data.id || data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 60) || 'story-' + Date.now());
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return json({ error: 'The story address can only use letters, numbers and dashes' }, 400);
      if (data.status && !['draft', 'published'].includes(data.status)) return json({ error: 'Unknown status' }, 400);
      // Never create over an existing story (the editor picks the next free id
      // on 409). Updates go through PUT /api/admin/stories/:id.
      const taken = () => new Response(JSON.stringify({ error: 'A story with this id already exists', id }), { status: 409, headers: corsHeaders() });
      if (await env.DB.prepare('SELECT id FROM stories WHERE id = ?').bind(id).first()) return taken();
      try {
        await env.DB.prepare(
          'INSERT INTO stories (id, title, author, region, status, summary, body, read_time, date, image_url, image_caption, image_credit, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(id, data.title, data.author, data.region || 'Global', data.status || 'draft', data.summary || '', data.body || '', data.read_time || '', data.date || new Date().toISOString().split('T')[0], data.image_url || '', data.image_caption || '', data.image_credit || '', user.email, user.email).run();
      } catch (e) {
        if (/UNIQUE|constraint/i.test(String(e && e.message))) return taken();
        throw e;
      }
      await auditLog(env, user.email, 'create', 'story', id, JSON.stringify({ title: data.title }), ip);
      if ((data.status || 'draft') === 'published') {
        ctx.waitUntil(maybeNotifyNewStory(env, id, data));
        ctx.waitUntil(maybePostInstagram(env, id, data));
      }
      return new Response(JSON.stringify({ id, message: 'Created' }), { headers: corsHeaders() });
    }

    // PUT /api/admin/stories/:id — update story
    if (path.startsWith('/api/admin/stories/') && method === 'PUT') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const id = path.split('/')[4];
      const sent = await readJson(request);
      const old = await env.DB.prepare('SELECT * FROM stories WHERE id = ?').bind(id).first();
      if (!old) return json({ error: 'That story no longer exists' }, 404);
      // Fields left out keep their value. base_updated_at (optional) is the
      // version the editor started from; a newer one is never overwritten.
      const data = { ...old, ...cleanStory(sent) };
      if (!['draft', 'published'].includes(data.status)) return json({ error: 'Unknown status' }, 400);
      const val = (f) => data[f] ?? '';
      const row = await env.DB.prepare(
        "UPDATE stories SET title=?, author=?, region=?, status=?, summary=?, body=?, read_time=?, date=?, image_url=?, image_caption=?, image_credit=?, updated_at=datetime('now'), updated_by=? WHERE id=? AND (? IS NULL OR updated_at = ?) RETURNING updated_at"
      ).bind(val('title'), val('author'), val('region'), data.status, val('summary'), val('body'), val('read_time'), val('date'), val('image_url'), val('image_caption'), val('image_credit'), user.email, id, sent.base_updated_at ?? null, sent.base_updated_at ?? null).first();
      if (!row) return conflict(await env.DB.prepare('SELECT updated_at, updated_by FROM stories WHERE id = ?').bind(id).first());
      await auditLog(env, user.email, 'update', 'story', id, JSON.stringify({ title: data.title, status: data.status }), ip);
      if (data.status === 'published') {
        ctx.waitUntil(maybeNotifyNewStory(env, id, data));
        ctx.waitUntil(maybePostInstagram(env, id, data));
      }
      return json({ message: 'Updated', updated_at: row.updated_at });
    }

    // DELETE /api/admin/stories/:id — delete story
    if (path.startsWith('/api/admin/stories/') && method === 'DELETE') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const id = path.split('/')[4];
      const story = await env.DB.prepare('SELECT title FROM stories WHERE id = ?').bind(id).first();
      await env.DB.prepare('DELETE FROM stories WHERE id = ?').bind(id).run();
      await auditLog(env, user.email, 'delete', 'story', id, JSON.stringify({ title: story?.title }), ip);
      return new Response(JSON.stringify({ message: 'Deleted' }), { headers: corsHeaders() });
    }

    // ── SITE CONFIG (admin) ──

    // PUT /api/admin/config/:key
    if (path.startsWith('/api/admin/config/') && method === 'PUT') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const key = path.split('/')[4];
      const data = await readJson(request);
      if (data.value === undefined) return json({ error: 'Nothing to save' }, 400);
      if (data.base_updated_at !== undefined) {
        const cur = await env.DB.prepare('SELECT updated_at, updated_by FROM site_config WHERE key = ?').bind(key).first();
        if ((cur ? cur.updated_at : null) !== data.base_updated_at) return conflict(cur);
      }
      const saved = await env.DB.prepare(
        "INSERT OR REPLACE INTO site_config (key, value, updated_at, updated_by) VALUES (?, ?, datetime('now'), ?) RETURNING updated_at"
      ).bind(key, JSON.stringify(data.value), user.email).first();
      await auditLog(env, user.email, 'update', 'config', key, null, ip);
      return json({ message: 'Saved', updated_at: saved.updated_at });
    }

    // ── ACCESS MANAGEMENT (admin) ──

    // GET /api/admin/users
    if (path === '/api/admin/users' && method === 'GET') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const results = await env.DB.prepare('SELECT email, role, name, granted_by, created_at FROM users ORDER BY created_at').all();
      return new Response(JSON.stringify({ users: results.results }), { headers: corsHeaders() });
    }

    // POST /api/admin/users — grant access
    if (path === '/api/admin/users' && method === 'POST') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const data = await readJson(request);
      const email = normEmail(data.email);
      if (!email || !['admin', 'editor'].includes(data.role)) return json({ error: 'A valid email and a role (admin or editor) are required' }, 400);
      if (email === OWNER) return json({ error: 'The owner is always an admin' }, 403);
      await env.DB.prepare(
        'INSERT OR REPLACE INTO users (email, role, name, granted_by) VALUES (?, ?, ?, ?)'
      ).bind(email, data.role, String(data.name || ''), user.email).run();
      await auditLog(env, user.email, 'grant_access', 'user', email, JSON.stringify({ role: data.role }), ip);
      return new Response(JSON.stringify({ message: 'Access granted' }), { headers: corsHeaders() });
    }

    // DELETE /api/admin/users?email=xxx
    if (path === '/api/admin/users' && method === 'DELETE') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const email = (url.searchParams.get('email') || '').toLowerCase().trim();
      if (email === OWNER) {
        return new Response(JSON.stringify({ error: 'Cannot remove owner' }), { status: 403, headers: corsHeaders() });
      }
      await env.DB.prepare('DELETE FROM users WHERE email = ?').bind(email).run();
      await auditLog(env, user.email, 'revoke_access', 'user', email, null, ip);
      return new Response(JSON.stringify({ message: 'Access revoked' }), { headers: corsHeaders() });
    }

    // ── SUBSCRIBERS (admin) ──

    // GET /api/admin/subscribers
    if (path === '/api/admin/subscribers' && method === 'GET') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const results = await env.DB.prepare('SELECT email, subscribed_at FROM subscribers ORDER BY subscribed_at DESC').all();
      return new Response(JSON.stringify({ count: results.results.length, subscribers: results.results }), { headers: corsHeaders() });
    }

    // DELETE /api/admin/subscribers?email=xxx — remove one subscriber (admin)
    if (path === '/api/admin/subscribers' && method === 'DELETE') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const clean = (url.searchParams.get('email') || '').toLowerCase().trim();
      if (!clean) return new Response(JSON.stringify({ error: 'Email required' }), { status: 400, headers: corsHeaders() });
      const res = await env.DB.prepare('DELETE FROM subscribers WHERE email = ?').bind(clean).run();
      await auditLog(env, user.email, 'remove_subscriber', 'subscriber', clean, null, ip);
      return new Response(JSON.stringify({ message: 'Removed', removed: (res.meta && res.meta.changes) || 0 }), { headers: corsHeaders() });
    }

    // ── READER REPORTS (editor/admin) ──

    // GET /api/admin/reports?status=new|resolved|all
    if (path === '/api/admin/reports' && method === 'GET') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const st = url.searchParams.get('status') || 'all';
      const q = st === 'all' ? 'SELECT * FROM reader_reports ORDER BY id DESC LIMIT 500'
        : 'SELECT * FROM reader_reports WHERE status = ? ORDER BY id DESC LIMIT 500';
      const results = st === 'all' ? await env.DB.prepare(q).all() : await env.DB.prepare(q).bind(st).all();
      return json({ reports: results.results });
    }

    // PUT /api/admin/reports/:id — { status: 'new'|'resolved'|'dismissed', note }
    if (path.startsWith('/api/admin/reports/') && method === 'PUT') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const id = parseInt(path.split('/')[4], 10);
      const data = await readJson(request);
      const status = ['new', 'resolved', 'dismissed'].includes(data.status) ? data.status : 'resolved';
      await env.DB.prepare("UPDATE reader_reports SET status = ?, note = ?, resolved_by = ?, resolved_at = CASE WHEN ? = 'new' THEN '' ELSE datetime('now') END WHERE id = ?")
        .bind(status, String(data.note || '').slice(0, 1000), status === 'new' ? '' : user.email, status, id).run();
      await auditLog(env, user.email, 'report_' + status, 'report', String(id), null, ip);
      return json({ message: 'Updated' });
    }

    // ── IMAGE UPLOAD (editor/admin) ──

    if (path === '/api/upload' && method === 'POST') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const formData = await request.formData();
      const file = formData.get('file');
      if (!file) return new Response(JSON.stringify({ error: 'No file' }), { status: 400, headers: corsHeaders() });

      if (typeof file === 'string') return json({ error: 'No file' }, 400);
      if (file.size > 5 * 1024 * 1024) {
        return new Response(JSON.stringify({ error: 'File too large (5MB max)' }), { status: 400, headers: corsHeaders() });
      }

      // Go by what the file contains, not by its name.
      const type = imageType(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
      if (!type) return json({ error: 'Please use a JPEG, PNG, GIF or WebP image' }, 400);
      const ext = type === 'image/jpeg' ? 'jpg' : type.slice(6);
      const key = `images/${Date.now()}-${Math.random().toString(36).substring(2, 8)}.${ext}`;

      await env.UTV_IMAGES.put(key, file.stream(), {
        httpMetadata: { contentType: type },
        customMetadata: { originalName: file.name, uploadedBy: user.email },
      });

      const publicUrl = `${env.R2_PUBLIC_URL || url.origin}/${key}`;
      await auditLog(env, user.email, 'upload', 'image', key, JSON.stringify({ name: file.name, size: file.size }), ip);

      return new Response(JSON.stringify({ url: publicUrl, key }), { headers: corsHeaders() });
    }

    // GET /api/admin/images — list images
    if (path === '/api/admin/images' && method === 'GET') {
      const deny = requireRole(user, ['admin', 'editor']);
      if (deny) return deny;
      const objects = [];
      for (let cursor; ;) {
        const page = await env.UTV_IMAGES.list({ prefix: 'images/', cursor });
        objects.push(...page.objects);
        if (!page.truncated) break;
        cursor = page.cursor;
      }
      const images = objects.map(obj => ({
        key: obj.key,
        size: obj.size,
        uploaded: obj.uploaded,
        url: `${env.R2_PUBLIC_URL || url.origin}/${obj.key}`,
      }));
      return new Response(JSON.stringify({ images }), { headers: corsHeaders() });
    }

    // DELETE /api/admin/images?key=xxx
    if (path === '/api/admin/images' && method === 'DELETE') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const key = url.searchParams.get('key');
      await env.UTV_IMAGES.delete(key);
      await auditLog(env, user.email, 'delete', 'image', key, null, ip);
      return new Response(JSON.stringify({ message: 'Deleted' }), { headers: corsHeaders() });
    }

    // ── PAGES (public read, admin write) ──

    // GET /api/pages — list all pages
    if (path === '/api/pages' && method === 'GET') {
      const results = await env.DB.prepare('SELECT slug, title, subtitle FROM pages ORDER BY title').all();
      return new Response(JSON.stringify({ pages: results.results }), { headers: corsHeaders() });
    }

    // GET /api/pages/:slug
    if (path.startsWith('/api/pages/') && method === 'GET') {
      // Decode, so a slug saved with a space ("About Us") still resolves.
      let slug = path.split('/')[3];
      try { slug = decodeURIComponent(slug); } catch (e) {}
      const page = await env.DB.prepare('SELECT * FROM pages WHERE slug = ?').bind(slug).first();
      if (!page) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
      delete page.updated_by; // staff address
      return new Response(JSON.stringify(page), { headers: corsHeaders() });
    }

    // POST /api/admin/pages — create page
    if (path === '/api/admin/pages' && method === 'POST') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const data = await readJson(request);
      if (!data.title) return json({ error: 'Title required' }, 400);
      const slug = String(data.slug || data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 40));
      if (!slug || /[<>"'\\/?#&%]/.test(slug)) return json({ error: 'The page address can only use letters, numbers and dashes' }, 400);
      const cur = await env.DB.prepare('SELECT updated_at, updated_by FROM pages WHERE slug = ?').bind(slug).first();
      if (data.create === true && cur) return json({ error: 'A page with this address already exists', slug }, 409);
      if (data.base_updated_at !== undefined && (cur ? cur.updated_at : null) !== data.base_updated_at) return conflict(cur);
      const saved = await env.DB.prepare("INSERT OR REPLACE INTO pages (slug, title, subtitle, body, updated_at, updated_by) VALUES (?, ?, ?, ?, datetime('now'), ?) RETURNING updated_at")
        .bind(slug, cleanLine(data.title), cleanLine(data.subtitle), cleanHtml(data.body), user.email).first();
      await auditLog(env, user.email, 'upsert', 'page', slug, JSON.stringify({ title: data.title }), ip);
      return json({ slug, message: 'Saved', updated_at: saved.updated_at });
    }

    // DELETE /api/admin/pages/:slug
    if (path.startsWith('/api/admin/pages/') && method === 'DELETE') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      let slug = path.split('/')[4];
      try { slug = decodeURIComponent(slug); } catch (e) {}
      await env.DB.prepare('DELETE FROM pages WHERE slug = ?').bind(slug).run();
      await auditLog(env, user.email, 'delete', 'page', slug, null, ip);
      return new Response(JSON.stringify({ message: 'Deleted' }), { headers: corsHeaders() });
    }

    // ── AUDIT LOG (admin) ──

    // GET /api/admin/audit — view audit log
    if (path === '/api/admin/audit' && method === 'GET') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 100, 1), 1000);
      const results = await env.DB.prepare('SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?').bind(limit).all();
      return new Response(JSON.stringify({ entries: results.results }), { headers: corsHeaders() });
    }

    // ── BACKUP (admin) ──

    // GET /api/admin/backup — export all data as JSON
    if (path === '/api/admin/backup' && method === 'GET') {
      const deny = requireRole(user, ['admin']);
      if (deny) return deny;
      const stories = await env.DB.prepare('SELECT * FROM stories').all();
      const users = await env.DB.prepare('SELECT * FROM users').all();
      const subscribers = await env.DB.prepare('SELECT * FROM subscribers').all();
      const config = await env.DB.prepare('SELECT * FROM site_config').all();
      const audit = await env.DB.prepare('SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT 1000').all();

      const all = async (q) => (await env.DB.prepare(q).all()).results;
      // Reader accounts without password hashes or Apple tokens.
      const accounts = await all('SELECT id, email, name, provider, email_verified, created_at FROM accounts');

      const backup = {
        exported_at: new Date().toISOString(),
        exported_by: user.email,
        stories: stories.results,
        users: users.results,
        subscribers: subscribers.results,
        config: config.results,
        pages: await all('SELECT * FROM pages'),
        accounts,
        saved_stories: await all('SELECT * FROM saved_stories'),
        reader_reports: await all('SELECT * FROM reader_reports'),
        recent_audit: audit.results,
      };

      await auditLog(env, user.email, 'export_backup', 'system', null, null, ip);

      return new Response(JSON.stringify(backup, null, 2), {
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="utv-backup-${new Date().toISOString().split('T')[0]}.json"`,
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
  }

// ── Scheduled jobs ──

async function cleanup(env) {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM account_tokens WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(Math.floor(Date.now() / 1000)),
    env.DB.prepare("UPDATE audit_log SET ip_address = '' WHERE ip_address <> '' AND timestamp < datetime('now', '-30 days')"),
    env.DB.prepare('DELETE FROM newsletter_sends WHERE month < ?').bind(new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 7)),
  ]);
}

// Text for an email: markup removed, existing entities such as &rsquo; kept.
function emailText(x) {
  return String(x == null ? '' : x).replace(/<[^>]*>/g, '').replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function newsletterContent(env, now) {
  const stories = await env.DB.prepare(
    'SELECT id, title, author, region, summary FROM stories WHERE status = ? ORDER BY date DESC LIMIT 8'
  ).bind('published').all();
  const siteUrl = siteOf(env);
  const monthYear = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const storyRows = stories.results.map((s) => `<tr><td style="padding:20px 0;border-bottom:1px solid #e5e5e5">
        <p style="font-family:Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#C4352A;margin:0 0 6px">${emailText(s.region)}</p>
        <a href="${siteUrl}/article.html?id=${encodeURIComponent(s.id)}" style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:#121212;text-decoration:none;line-height:1.3;display:block;margin-bottom:6px">${emailText(s.title)}</a>
        <p style="font-family:Georgia,serif;font-size:15px;color:#666;line-height:1.5;margin:0 0 6px">${emailText(s.summary)}</p>
        <p style="font-family:Helvetica,sans-serif;font-size:12px;color:#888;margin:0">By ${emailText(s.author)}</p>
      </td></tr>`).join('');
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f5f5">
      <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0"><tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:4px;max-width:600px">
      <tr><td style="background:#C4352A;padding:28px 32px;text-align:center">
      <p style="font-family:Helvetica,sans-serif;font-size:24px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:#fff;margin:0">THE UTAH VIEW</p></td></tr>
      <tr><td style="padding:28px 32px 16px"><p style="font-family:Helvetica,sans-serif;font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#C4352A;margin:0 0 8px">${monthYear} Briefing</p></td></tr>
      <tr><td style="padding:0 32px"><table width="100%">${storyRows}</table></td></tr>
      <tr><td style="padding:28px 32px;text-align:center"><a href="${siteUrl}" style="display:inline-block;padding:12px 32px;background:#C4352A;color:#fff;font-family:Helvetica,sans-serif;font-size:14px;font-weight:700;text-decoration:none;border-radius:4px">Read Full Issue</a></td></tr>
      <tr><td style="padding:20px 32px;border-top:1px solid #e5e5e5;text-align:center"><p style="font-family:Helvetica,sans-serif;font-size:12px;color:#999;margin:0">© ${now.getUTCFullYear()} The Utah View</p><p style="font-family:Helvetica,sans-serif;font-size:12px;color:#999;margin:8px 0 0"><a href="{{UNSUB_URL}}" style="color:#999">Unsubscribe</a></p></td></tr>
      </table></td></tr></table></body></html>`;
  return { subject: `The Utah View — ${monthYear} Briefing`, html };
}

// Sends the month's newsletter once. newsletter_sends has a row per recipient,
// so a run that stops early continues with the people still waiting, and a
// repeated run sends nothing twice.
async function sendNewsletter(env, start) {
  const now = new Date(), month = now.toISOString().slice(0, 7);
  const getRun = () => env.DB.prepare('SELECT * FROM newsletter_runs WHERE month = ?').bind(month).first();
  let run = await getRun();
  if (!run) {
    if (!start || !await env.DB.prepare('SELECT email FROM subscribers LIMIT 1').first()) return;
    const c = await newsletterContent(env, now);
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO newsletter_runs (month, subject, html) VALUES (?, ?, ?)').bind(month, c.subject, c.html),
      env.DB.prepare('INSERT OR IGNORE INTO newsletter_sends (month, email) SELECT ?, email FROM subscribers').bind(month),
    ]);
    run = await getRun();
  }
  if (run.done_at) return;
  const nowS = Math.floor(Date.now() / 1000);
  const lock = await env.DB.prepare('UPDATE newsletter_runs SET locked_until = ? WHERE month = ? AND locked_until < ?').bind(nowS + 1800, month, nowS).run();
  if (!lock.meta.changes) return;

  const mark = (emails, status) => env.DB.prepare(`UPDATE newsletter_sends SET status = ? WHERE month = ? AND email IN (${emails.map(() => '?').join(',')})`).bind(status, month, ...emails).run();
  // 'sent', 'refused' (this message can't be sent) or 'stop' (try again later).
  const post = async (messages, key) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        const res = await fetch('https://api.resend.com/emails/batch', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
          body: JSON.stringify(messages),
        });
        if (res.ok) return 'sent';
        const why = (await res.text()).slice(0, 300);
        console.error('Newsletter batch refused:', res.status, why);
        if (/quota|api key/i.test(why) || res.status === 401 || res.status === 403) return 'stop';
        if (res.status !== 429 && res.status < 500) return 'refused';
      } catch (e) { console.error('Newsletter batch failed:', e); }
    }
    return 'stop';
  };
  const message = async (email) => {
    const links = await unsubLinks(env, email);
    return { from: env.FROM_EMAIL || 'The Utah View <newsletter@theutahview.com>', to: [email], subject: run.subject, headers: unsubHeaders(links), html: run.html.replace('{{UNSUB_URL}}', () => links.page) };
  };

  for (let stopped = false; !stopped;) {
    // Joined with subscribers, so anyone who has left since is skipped.
    const batch = (await env.DB.prepare("SELECT n.email FROM newsletter_sends n JOIN subscribers s ON s.email = n.email WHERE n.month = ? AND n.status = 'pending' ORDER BY n.email LIMIT 50").bind(month).all()).results.map((r) => r.email);
    if (!batch.length) break;
    const result = await post(await Promise.all(batch.map(message)), `nl-${month}-${await sha256Hex(batch.join())}`);
    if (result === 'sent') { await mark(batch, 'sent'); continue; }
    if (result === 'stop') break;
    // One bad address refuses the whole batch, so find it by sending singly.
    for (const email of batch) {
      const one = await post([await message(email)], `nl-${month}-${await sha256Hex(email)}`);
      if (one === 'stop') { stopped = true; break; }
      await mark([email], one === 'sent' ? 'sent' : 'failed');
    }
  }

  const n = await env.DB.prepare("SELECT COUNT(CASE WHEN n.status = 'sent' THEN 1 END) AS sent, COUNT(CASE WHEN n.status = 'failed' THEN 1 END) AS failed, COUNT(CASE WHEN n.status = 'pending' AND s.email IS NOT NULL THEN 1 END) AS waiting FROM newsletter_sends n LEFT JOIN subscribers s ON s.email = n.email WHERE n.month = ?").bind(month).first();
  await env.DB.prepare('UPDATE newsletter_runs SET locked_until = 0, done_at = ? WHERE month = ?').bind(n.waiting ? null : new Date().toISOString(), month).run();
  await auditLog(env, 'system', 'send_newsletter', 'newsletter', month, JSON.stringify({ month: run.subject, recipients: n.sent, failed: n.failed, waiting: n.waiting }), '');
}
