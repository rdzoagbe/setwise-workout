#!/usr/bin/env node
// Phone simulation for the share-ready tester flow (dev-only).
// Desktop Chromium at 390px, French locale: landing -> setup -> first
// workout -> backup education, plus offline reopen and the installed-app
// (standalone) forward. It cannot test real Safari, home-screen install,
// camera or screen lock — docs/phone-testing.md is the real-phone gate.
//
//   node tools/phone-sim.mjs [screenshot-dir]
//
// Serves the repo root itself on :8778. Screenshots default to /tmp.
import pwpkg from 'playwright';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8778;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.argv[2] || '/tmp/setwise-phone-sim';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.mp4': 'video/mp4', '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml', '.txt': 'text/plain' };

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, BASE);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const filePath = normalize(join(ROOT, pathname));
    if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
    const body = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(PORT, r));
await mkdir(SHOTS, { recursive: true });

const results = [];
const ok = (name, pass, detail = '') => { results.push({ name, pass }); console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };
const { chromium } = pwpkg;
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR', isMobile: true, hasTouch: true });
  await ctx.route('**raw.githubusercontent.com/**', (r) => r.abort());
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  ok('FR landing at 390px, no sideways scroll',
     await page.evaluate(() => document.documentElement.lang === 'fr' && document.documentElement.scrollWidth <= innerWidth));
  ok('no returning banner for a fresh visitor', await page.evaluate(() => document.querySelector('[data-returning]').hidden),
     await page.evaluate(() => Object.keys(localStorage).join(',')));
  await page.screenshot({ path: join(SHOTS, '01-landing-fr.png') });
  await page.evaluate(() => document.querySelector('#confidentialite').scrollIntoView());
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, '02-privacy-fr.png') });
  await page.evaluate(() => document.querySelector('#installer').scrollIntoView());
  await page.click('[data-install-tab="iphone"]');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, '03-install-iphone-fr.png') });
  ok('iPhone install steps shown', await page.evaluate(() => !document.querySelector('[data-install-panel="iphone"]').hidden));

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('.lp-hero [data-start-now]');
  await page.waitForLoadState('networkidle');
  ok('setup opens in French', await page.evaluate(() => document.querySelector('#ob-title')?.textContent) === 'Bienvenue sur Setwise');
  await page.screenshot({ path: join(SHOTS, '04-setup-welcome-fr.png') });
  for (let i = 0; i < 6; i++) await page.click('.ob-foot .button-primary');
  await page.waitForTimeout(300);
  ok('plan preview in French at 390px',
     await page.evaluate(() => document.querySelector('#ob-title')?.textContent === 'Voici votre programme' && document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(SHOTS, '05-plan-preview-fr.png') });
  await page.click('[data-ob="finish"]');
  await page.waitForTimeout(400);
  ok('install offer after setup', await page.locator('[data-action="install-later"]').count() === 1);
  await page.screenshot({ path: join(SHOTS, '06-install-offer-fr.png') });
  await page.click('[data-action="install-later"]');

  // First workout from the generated plan, coach mark, finish, backup offer.
  await page.evaluate(() => document.querySelector('[data-view="overview"]').click());
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('.hero-card [data-action="start-routine"]')?.click());
  await page.waitForTimeout(600);
  ok('coach mark on first workout', await page.locator('[data-action="coach-dismiss"]').count() === 1);
  await page.screenshot({ path: join(SHOTS, '07-first-workout-fr.png') });
  await page.click('[data-action="coach-dismiss"]');
  await page.evaluate(() => {
    const reps = document.querySelector('[data-set-field="reps"]');
    if (reps) { reps.value = '8'; reps.dispatchEvent(new Event('input', { bubbles: true })); reps.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await page.click('[data-action="finish-workout"]');
  await page.waitForTimeout(300);
  await page.click('[data-action="confirm-finish"]');
  await page.waitForTimeout(600);
  const summary = await page.evaluate(() => document.querySelector('.modal-body')?.innerText || '');
  ok('first-save backup education shown', /Protégez-la/.test(summary), summary.replace(/\s+/g, ' ').slice(0, 100));
  await page.screenshot({ path: join(SHOTS, '08-first-save-fr.png') });
  await page.click('[data-action="close-modal"]');

  // Offline reopen through the service worker.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: 'networkidle' });
  await ctx.setOffline(true);
  const off = await ctx.newPage();
  await off.goto(BASE + '/app.html', { waitUntil: 'domcontentloaded' });
  await off.waitForTimeout(800);
  ok('app reopens offline with history', await off.evaluate(() => (document.querySelector('#app-content')?.textContent || '').length > 50));
  await off.screenshot({ path: join(SHOTS, '09-offline-fr.png') });
  await ctx.setOffline(false);

  // Installed app (standalone) launching the old start URL goes to the app.
  const appCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR' });
  await appCtx.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q) => /display-mode:\s*standalone/.test(q)
      ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q);
  });
  const appPage = await appCtx.newPage();
  await appPage.goto(BASE + '/?landing=1', { waitUntil: 'networkidle' });
  await appPage.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 2, preferences: { lang: 'fr' }, routines: [], workouts: [], measurements: [], customExercises: [], nutrition: [], activeWorkout: null })));
  await appPage.goto(BASE + '/', { waitUntil: 'networkidle' });
  ok('installed app forwards straight into the app', appPage.url() === BASE + '/app.html', appPage.url());
  await appCtx.close();

  ok('no page errors during the phone flow', errors.length === 0, errors.join(' | '));
  await ctx.close();
} finally {
  await browser.close();
  server.close();
}
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed · screenshots in ${SHOTS}`);
if (failed.length) process.exit(1);
