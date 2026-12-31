/* Setwise interface language.
   The app is written in English. When French is chosen (Settings → Language, or a
   French browser with no choice saved), this script translates what the app shows:
   every text node and the aria-label, placeholder, title and alt attributes, as they
   are added or changed. Nothing else changes: saved data, backups and CSV files keep
   their English field names, and exercise names and exercise guide text stay in
   English (the RepDB guide text is licensed in English only).

   How a string is matched: numbers and dates are taken out and replaced by {0}, {1}…
   so "3 of 10 so far" and "7 of 10 so far" share one entry, "{0} of {1} so far".
   The values are put back into the French text in whatever order it needs. Dates are
   already written in French because the app formats them with SetwiseI18n.locale.
   Strings that contain a name (a routine, an exercise, a workout) are matched by the
   patterns in i18n-fr.js, where {a} stands for the name and is left as it is. */
(function () {
  'use strict';
  const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'Jan', 'Feb', 'Mar', 'Apr', 'Jun', 'Jul', 'Aug', 'Sep', 'Sept', 'Oct', 'Nov', 'Dec'];
  const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre', 'janv\\.', 'févr\\.', 'avr\\.', 'juil\\.', 'sept\\.', 'oct\\.', 'nov\\.', 'déc\\.'];
  const DAYS_EN = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const DAYS_FR = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche', 'lun\\.', 'mar\\.', 'mer\\.', 'jeu\\.', 'ven\\.', 'sam\\.', 'dim\\.'];
  const longFirst = (a) => a.slice().sort((x, y) => y.length - x.length).join('|');
  const MON = '(?:' + longFirst(MONTHS_EN) + '|' + longFirst(MONTHS_FR) + ')';
  const DAY = '(?:' + longFirst(DAYS_EN) + '|' + longFirst(DAYS_FR) + ')';
  // A date: optional weekday, then "Dec 17", "December 17", "17 déc." or "17 décembre",
  // then an optional year. Also "12/17/2026" and "17/12/2026". Numbers: 1,234.5 (en)
  // or 1 234,5 (fr, with a no-break or narrow no-break space).
  const TOKEN = new RegExp(
    '(?:(?:' + DAY + '),? )?(?:\\d{1,2} ' + MON + '|' + MON + '\\.? \\d{1,2}\\b)(?:,? \\d{4})?' +
    '|\\b\\d{1,2}/\\d{1,2}/\\d{4}\\b' +
    '|\\d+(?:[,.\\u202f\\u00a0]\\d+)*', 'g');

  // "Today, 3 sets" -> { key: "Today, {0} sets", values: ["3"] }
  function key(text) {
    const values = [];
    const k = String(text).replace(TOKEN, (m) => { values.push(m); return '{' + (values.length - 1) + '}'; });
    return { key: k, values };
  }

  const KEY = /[?&]demo=1(&|$)/.test(location.search) ? 'setwise-demo-v1' : 'setwise-personal-v1';
  let saved = '';
  try { const d = JSON.parse(localStorage.getItem(KEY) || '{}'); saved = d && d.preferences && d.preferences.lang || ''; } catch (e) { /* unreadable data: fall through to the landing choice */ }
  // The landing page remembers its FR/EN toggle in "setwise-lang" so the app
  // opens in the language the visitor just read. A saved app preference wins.
  let landing = '';
  try { landing = localStorage.getItem('setwise-lang') || ''; } catch (e) {}
  const browserFr = /^fr\b/i.test(navigator.language || '');
  const lang = saved === 'fr' || saved === 'en' ? saved
    : landing === 'fr' || landing === 'en' ? landing
    : (browserFr ? 'fr' : 'en');
  const FR = window.SetwiseFR || { exact: {}, patterns: [] };
  const active = lang === 'fr' && !!window.SetwiseFR;

  // Patterns: "Ready for {a}?" -> regex on the key, {a}/{b} capture names.
  const patterns = (FR.patterns || []).map(([src, out]) => {
    const names = [];
    const rx = new RegExp('^' + src.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&').replace(/\\\{([a-z])\\\}/g, (m, n) => { names.push(n); return '(.+?)'; }) + '$');
    return { rx, names, out };
  });
  const fill = (out, values) => out.replace(/\{(\d+)\}/g, (m, i) => values[Number(i)] != null ? values[Number(i)] : m);

  // Translate one string; returns it unchanged when there is no entry. Spaces and " · "
  // separators at either end are kept as they are (the next part may be another element).
  function tr(text) {
    if (!active || text == null) return text;
    const s = String(text), lead = s.match(/^[\s·]*/)[0], trail = s.slice(lead.length).match(/[\s·]*$/)[0], core = s.slice(lead.length, s.length - trail.length);
    if (!core || !/[A-Za-z]/.test(core)) return s;
    const { key: k, values } = key(core);
    let out = Object.prototype.hasOwnProperty.call(FR.exact, k) ? FR.exact[k] : null;
    if (out == null) {
      for (const p of patterns) {
        const m = k.match(p.rx);
        if (!m) continue;
        const got = {}; p.names.forEach((n, i) => { got[n] = m[i + 1]; });
        // A name is never several sentences: "Start slowly. Then..." is not "Start {a}".
        if (p.names.some((n) => /[.!?] /.test(got[n]))) continue;
        // {a}/{b} are names (an exercise, a routine) and stay as they are; {m}/{n} are
        // app values such as a muscle group or equipment, translated when known.
        out = p.out.replace(/\{([a-z])\}/g, (x, n) => n === 'm' || n === 'n' ? tr(got[n]) : got[n]);
        break;
      }
    }
    // A list joined with " · " (muscle · equipment · kind, or name · details):
    // translate each part on its own, so names inside stay as they are.
    if (out == null && core.includes(' · ')) { const parts = core.split(' · '), done = parts.map(tr); if (done.some((x, i) => x !== parts[i])) return lead + done.join(' · ') + trail; }
    // Several messages in one string (a form listing two problems): translated only when
    // every sentence is known, so the result is never half English.
    if (out == null) { const parts = core.split(/(?<=[.!?]) +(?=[A-Z0-9])/), done = parts.map((x) => parts.length > 1 ? tr(x) : x); if (parts.length > 1 && done.every((x, i) => x !== parts[i])) return lead + done.join(' ') + trail; }
    return out == null ? s : lead + fill(out, values) + trail;
  }

  const ATTRS = ['aria-label', 'placeholder', 'title', 'alt'];
  // Text inside these is never translated. A textarea's own label attributes are
  // (its placeholder), but never what the user typed in it.
  const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT']);
  const NOATTR = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);
  function doText(n) {
    const t = tr(n.data); if (t === n.data) return;
    // An <option> with no value submits its text: pin the English value first.
    const o = n.parentNode && n.parentNode.closest && n.parentNode.closest('option');
    if (o && !o.hasAttribute('value')) o.setAttribute('value', o.textContent);
    n.data = t;
  }
  const skipped = (n) => { const p = n.nodeType === 1 ? n : n.parentNode; return !p || (p.closest && !!p.closest('[data-i18n-skip]')); };
  function doAttrs(el) { for (const a of ATTRS) { const v = el.getAttribute(a); if (v) { const t = tr(v); if (t !== v) el.setAttribute(a, t); } } }
  function walk(root) {
    if (root.nodeType === 3) { if (!SKIP.has(root.parentNode && root.parentNode.nodeName) && !skipped(root)) doText(root); return; }
    if (root.nodeType !== 1 || NOATTR.has(root.nodeName) || root.closest && root.closest('[data-i18n-skip]')) return;
    doAttrs(root);
    if (root.nodeName === 'TEXTAREA') return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.nodeType === 1 ? (NOATTR.has(n.nodeName) || n.hasAttribute('data-i18n-skip') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) : NodeFilter.FILTER_ACCEPT
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) { if (n.nodeType === 3) { if (!SKIP.has(n.parentNode.nodeName)) doText(n); } else doAttrs(n); }
  }

    // Dates and numbers follow the chosen language. English keeps the browser's own
  // English variant (en-GB, en-US...) and falls back to plain English otherwise.
  const locale = lang === 'fr' ? 'fr-FR' : (/^en\b/i.test(navigator.language || '') ? undefined : 'en');
  window.SetwiseI18n = { lang, locale, active, key, tr };
  if (!active) return;
  document.documentElement.lang = 'fr';
  document.title = tr(document.title);
  const ask = window.confirm.bind(window), say = window.alert.bind(window);
  window.confirm = (m) => ask(tr(m));
  window.alert = (m) => say(tr(m));
  walk(document.body);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'childList') m.addedNodes.forEach(walk);
      else if (m.type === 'characterData') { if (!SKIP.has(m.target.parentNode && m.target.parentNode.nodeName) && !skipped(m.target)) doText(m.target); }
      else if (m.type === 'attributes') { if (skipped(m.target)) continue; const v = m.target.getAttribute(m.attributeName); if (v) { const t = tr(v); if (t !== v) m.target.setAttribute(m.attributeName, t); } }
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
})();
