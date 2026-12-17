// Records every interface string the app shows while the browser test suite runs
// (in English), so the French dictionary can be checked for gaps:
//   node tools/i18n-harvest.mjs   (needs the test server on :8777, as for the tests)
// Writes tools/i18n-seen.json: the raw strings, one per line, unsorted duplicates removed.
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
const seen = new Set();
const INIT = () => {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);
  let buf = [], timer = 0;
  const rec = (t) => { t = String(t || '').trim(); if (t && /[A-Za-z]/.test(t)) { buf.push(t); if (!timer) timer = setTimeout(() => { timer = 0; const b = buf; buf = []; window.__i18nRec && window.__i18nRec(b); }, 0); } };
  const one = (n) => {
    if (n.nodeType === 3) { if (!SKIP.has(n.parentNode && n.parentNode.nodeName) && !(n.parentNode && n.parentNode.closest && n.parentNode.closest('[data-i18n-skip]'))) rec(n.data); return; }
    if (n.nodeType !== 1 || SKIP.has(n.nodeName) || n.closest('[data-i18n-skip]')) return;
    for (const a of ['aria-label', 'placeholder', 'title', 'alt']) if (n.hasAttribute(a)) rec(n.getAttribute(a));
    for (const c of n.childNodes) one(c);
  };
  const start = () => {
    one(document.body); rec(document.title);
    new MutationObserver((l) => l.forEach((m) => { if (m.type === 'childList') m.addedNodes.forEach(one); else if (m.type === 'characterData') one(m.target); else rec(m.target.getAttribute(m.attributeName)); })).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-label', 'placeholder', 'title', 'alt'] });
    const c = window.confirm, a = window.alert; window.confirm = (m) => { rec(m); return c.call(window, m); }; window.alert = (m) => { rec(m); return a.call(window, m); };
  };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
};
const patch = async (ctx) => { await ctx.exposeBinding('__i18nRec', (src, list) => list.forEach((t) => seen.add(t))); await ctx.addInitScript(INIT); return ctx; };
const launch = chromium.launch.bind(chromium);
chromium.launch = async (...args) => {
  const b = await launch(...args);
  const nc = b.newContext.bind(b), np = b.newPage.bind(b);
  b.newContext = async (...a) => patch(await nc(...a));
  b.newPage = async (...a) => { const ctx = await patch(await nc(...a)); return ctx.newPage(); };
  return b;
};
process.on('exit', () => { writeFileSync(new URL('./i18n-seen.json', import.meta.url), JSON.stringify([...seen], null, 0)); console.log('i18n: recorded ' + seen.size + ' strings'); });
await import('./verify-browser.mjs');
