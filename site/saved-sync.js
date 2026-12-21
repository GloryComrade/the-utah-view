// Saved stories follow the reader's account, the same way the apps do
// (GET/PUT /api/me/saved with the Google sign-in token). This browser keeps
// its own copy in localStorage, so saving still works offline or once the
// ~1 hour Google token has expired; the next sync merges the two lists.
(function () {
  var API = 'https://api.theutahview.com';
  function local() { try { return JSON.parse(localStorage.getItem('utv_saved')) || []; } catch (e) { return []; } }
  function token() { return localStorage.getItem('utv_token') || ''; }
  function signedIn() { try { return !!JSON.parse(localStorage.getItem('utv_user')) && !!token(); } catch (e) { return false; } }
  function put(ids) {
    return fetch(API + '/api/me/saved', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token() }, body: JSON.stringify({ ids: ids }) }).catch(function () {});
  }
  // utv_saved_base is the list as both sides last agreed on it. Comparing with it
  // tells "removed on another device" apart from "saved here, not sent yet".
  function base() { try { return JSON.parse(localStorage.getItem('utv_saved_base')); } catch (e) { return null; } }
  function agreed(ids) { localStorage.setItem('utv_saved_base', JSON.stringify(ids)); }
  function same(a, b) { return a.length === b.length && a.every(function (x) { return b.indexOf(x) >= 0; }); }
  function send(ids) { return put(ids).then(function (r) { if (r && r.ok) agreed(ids); }); }
  // Bring this browser's list and the account's together, then call done(changed).
  window.utvSyncSaved = function (done) {
    done = done || function () {};
    if (!signedIn()) { done(false); return; }
    fetch(API + '/api/me/saved', { headers: { 'Authorization': 'Bearer ' + token() } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.ids)) { done(false); return; }
        var theirs = d.ids.map(String), mine = local(), was = base() || [];
        var out = mine.filter(function (id) { return theirs.indexOf(id) >= 0 || was.indexOf(id) < 0; });
        theirs.forEach(function (id) { if (out.indexOf(id) < 0 && was.indexOf(id) < 0) out.push(id); });
        var changed = !same(out, mine);
        if (changed) localStorage.setItem('utv_saved', JSON.stringify(out));
        if (same(out, theirs)) agreed(out); else send(out);
        done(changed);
      })
      .catch(function () { done(false); });
  };
  // Send this browser's list after a save or unsave.
  window.utvPushSaved = function () { if (signedIn()) send(local()); };
  // Signing out clears the list, so the next person here doesn't see it. Saves
  // the account doesn't have yet are set aside for when the same person returns.
  window.utvSavedSignOut = function (user) {
    var mine = local(), was = base() || [];
    if (user && user.email && !same(mine, was)) localStorage.setItem('utv_saved_aside', JSON.stringify({ email: user.email, saved: mine, base: was }));
    localStorage.removeItem('utv_saved'); localStorage.removeItem('utv_saved_base');
  };
  window.utvSavedSignIn = function (email, done) {
    var a = null; try { a = JSON.parse(localStorage.getItem('utv_saved_aside')); } catch (e) {}
    if (a && a.email === email) { localStorage.setItem('utv_saved', JSON.stringify(a.saved)); agreed(a.base); }
    localStorage.removeItem('utv_saved_aside');
    window.utvSyncSaved(done);
  };
})();
// Article pages: refresh the Save button if the account's list changed it.
if (typeof window.paintSave === 'function') window.utvSyncSaved(function (changed) { if (changed) window.paintSave(); });
