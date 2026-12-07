/* Join gate for the games.
 *
 * The server decides (it asks Telegram whether the person is in the channels you set on the admin page).
 * This file is the screen people see:
 *   - first time: "Join to play" with a button for every channel they still need to join
 *   - after they LEFT a channel: the same screen with "You left our channel", shown at once
 * While the games are open it checks again every 30 seconds and whenever the app comes back to the screen.
 * While the join screen is showing it checks every 5 seconds and opens the games by itself as soon as they join.
 *
 * Every game page loads this file and calls  JoinGate.show(...)  when the server answers JOIN_REQUIRED.
 */
(function () {
  'use strict';
  var API = 'https://gmae-production-90b6f4b7.up.railway.app'; // same backend as the other pages
  var tg = window.Telegram && window.Telegram.WebApp;
  var BOT = new URLSearchParams(location.search).get('b');
  var box = null, busy = false, ticks = 0, watching = false;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function flag(v) { try { if (v === undefined) return localStorage.getItem('jg:' + BOT) === '1'; if (v) localStorage.setItem('jg:' + BOT, '1'); } catch (e) { return false; } }
  function openLink(url) { if (tg && tg.openTelegramLink && /^https:\/\/t\.me\//i.test(url)) tg.openTelegramLink(url); else window.open(url, '_blank'); }

  var css = document.createElement('style');
  css.textContent =
    '#jg-overlay{position:fixed;inset:0;z-index:2147483000;background:#0A2A1F;color:#fff;display:flex;align-items:center;justify-content:center;padding:22px;overflow:auto;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
    '#jg-overlay .jg-box{width:100%;max-width:380px;text-align:center}' +
    '#jg-overlay .jg-ico{font-size:46px;line-height:1;margin-bottom:10px}' +
    '#jg-overlay h2{font-size:26px;line-height:1.15;margin-bottom:10px;font-weight:800}' +
    '#jg-overlay p{opacity:.82;margin-bottom:18px;line-height:1.5;font-size:15px}' +
    '#jg-overlay a.jg-ch{display:block;margin:0 0 10px;padding:14px;border-radius:14px;background:#FFCE2E;color:#3A2C00;font-weight:800;text-decoration:none}' +
    '#jg-overlay button{width:100%;margin-top:6px;padding:14px;border:0;border-radius:14px;background:#fff;color:#0A2A1F;font:800 15px/1 inherit;cursor:pointer}' +
    '#jg-overlay button[disabled]{opacity:.6}' +
    '#jg-overlay .jg-msg{margin-top:12px;font-size:13.5px;opacity:.9;min-height:18px}';
  document.head.appendChild(css);

  /* Opening cover: the very first thing the player sees is "checking". The app stays hidden until Telegram says whether they are in the channel. */
  var cover = null, coverTimer = 0;
  var spin = document.createElement('style');
  spin.textContent = '@keyframes jgs{to{transform:rotate(360deg)}}';
  document.head.appendChild(spin);
  function showCover() {
    if (cover || !BOT || !tg || !tg.initData) return;
    cover = document.createElement('div');
    cover.id = 'jg-cover';
    cover.style.cssText = 'position:fixed;inset:0;z-index:2147483001;background:#0A2A1F;display:flex;align-items:center;justify-content:center;color:#fff;text-align:center;font:600 15px/1.5 system-ui,-apple-system,sans-serif';
    cover.innerHTML = '<div><div style="width:34px;height:34px;margin:0 auto 14px;border:4px solid rgba(255,255,255,.25);border-top-color:#FFCE2E;border-radius:50%;animation:jgs .8s linear infinite"></div>Checking channel<br>ቻናል በመፈተሽ ላይ…</div>';
    (document.body || document.documentElement).appendChild(cover);
    coverTimer = setTimeout(hideCover, 8000);           // never trap anybody if the check is slow: the server still blocks the games
  }
  function hideCover() { clearTimeout(coverTimer); if (cover) { cover.remove(); cover = null; } }
  showCover();

  function show(channels, missing) {
    if (box) return;
    var left = flag();                                  // they were inside before: they LEFT
    var list = Array.isArray(channels) ? channels : [];
    if (Array.isArray(missing) && missing.length) {
      var only = list.filter(function (c) { return missing.indexOf(c.label) !== -1; });
      if (only.length) list = only;
    }
    box = document.createElement('div');
    box.id = 'jg-overlay'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    box.innerHTML = '<div class="jg-box"><div class="jg-ico">' + (left ? '&#9888;&#65039;' : '&#128274;') + '</div>' +
      '<h2>' + (left ? 'You left our channel<br>ቻናላችንን ለቀዋል' : 'Join to play<br>ለመጫወት ይቀላቀሉ') + '</h2>' +
      '<p>' + (left
        ? 'Please join again to keep playing. The games open as soon as you are back.<br>ጨዋታውን ለመቀጠል እባክዎ እንደገና ይቀላቀሉ።'
        : 'Join our channel, then come back. The games open as soon as you have joined.<br>ቻናላችንን ይቀላቀሉ፣ ከዚያ ይመለሱ።') + '</p>' +
      list.map(function (c) { return '<a class="jg-ch" href="' + esc(c.url) + '" data-u="' + esc(c.url) + '">' + esc(c.label) + '</a>'; }).join('') +
      '<button id="jg-check">I joined · ተቀላቅያለሁ</button><div class="jg-msg" id="jg-msg" aria-live="polite"></div></div>';
    document.body.appendChild(box);
    box.onclick = function (e) { var a = e.target.closest('[data-u]'); if (a) { e.preventDefault(); openLink(a.getAttribute('data-u')); } };
    document.getElementById('jg-check').onclick = function () { check(true); };
    ticks = 0;
  }

  function check(manual) {
    if (busy || !BOT || !tg || !tg.initData) return Promise.resolve();
    busy = true;
    var btn = document.getElementById('jg-check'), msg = document.getElementById('jg-msg');
    if (manual && btn) btn.disabled = true;
    return fetch(API + '/api/mini/' + encodeURIComponent(BOT) + '/gate', { headers: { Authorization: 'tma ' + tg.initData } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (r) {
        if (!r) { hideCover(); return; }
        if (!r.required) { watching = false; hideCover(); return; }   // no gate set: stop asking
        if (r.ok) {
          flag(true);
          if (box) location.reload();                    // they joined: open the games
          hideCover();
        } else {
          show(r.channels, r.missing);
          hideCover();
          if (manual && msg) msg.textContent = 'You have not joined yet: ' + (r.missing || []).join(', ') + ' · ገና አልተቀላቀሉም';
        }
      })
      .catch(function () { hideCover(); if (manual && msg) msg.textContent = 'Could not check. Try again.'; })
      .then(function () { busy = false; if (btn) btn.disabled = false; });
  }

  function watch() {
    if (watching || !BOT || !tg || !tg.initData) return;
    watching = true;
    check(false);
    setInterval(function () {
      if (!watching) return;
      ticks++;
      if (box || ticks % 6 === 0) check(false);          // every 5 s while the join screen shows, else every 30 s
    }, 5000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden && watching) check(false); });
    window.addEventListener('focus', function () { if (watching) check(false); });
  }

  window.JoinGate = { show: show, check: check, watch: watch };
  watch();                                              // check straight away, before the app shows anything
})();
