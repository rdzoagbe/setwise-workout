// Browser regression suite for Setwise. Dev-only: the shipped app still has zero
// runtime dependencies. Playwright is a devDependency (see package.json).
//
//   npm test                         # builds guides, serves :8777, runs this suite
//
// or manually (service workers need http(s), not file://):
//
//   node tools/build-guides.mjs
//   python3 -m http.server 8777
//   node tools/verify-browser.mjs
//
// With SETWISE_STUB_CATALOG=1 (what `npm test` and CI set), requests to
// raw.githubusercontent.com are fulfilled through Node fetch instead of the
// browser fetching the RepDB catalog live, so runs are deterministic and do
// not depend on the browser being able to reach that host. Page-level routes
// registered by individual checks below still take precedence.
//
// Covers the things that are unrecoverable if they break: saved training data
// surviving a bad payload, and the generated exercise guides actually loading.
import pwpkg from 'playwright';
import { readFileSync } from 'node:fs';
const { chromium } = pwpkg;

const BASE = 'http://localhost:8777';
const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

// A fresh browser context is a genuine first run, so the app opens with onboarding.
// Checks that are about the app itself dismiss it through the real "Skip for now"
// button rather than a test-only flag.
async function skipOnboarding(page) {
  const skip = await page.$('[data-ob="skip"]');
  if (skip) { await skip.click(); await page.waitForTimeout(100); }
}

const browser = await chromium.launch();

// Deterministic catalog: fulfil raw.githubusercontent.com requests through
// Node fetch (cached per URL for the run) instead of the browser fetching the
// RepDB catalog live. Same upstream data the app would get; nothing is
// committed. Checks that register their own page.route for the catalog
// (held, aborted or synthetic responses) still override this.
if (process.env.SETWISE_STUB_CATALOG === '1') {
  const cache = new Map();
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const ctx = await origNewContext(...args);
    await ctx.route('**raw.githubusercontent.com/**', async (route) => {
      const url = route.request().url();
      try {
        if (!cache.has(url)) {
          const res = await fetch(url);
          cache.set(url, {
            status: res.status,
            type: res.headers.get('content-type') || 'application/octet-stream',
            body: Buffer.from(await res.arrayBuffer()),
          });
        }
        const c = cache.get(url);
        await route.fulfill({
          status: c.status,
          contentType: c.type,
          body: c.body,
          headers: { 'access-control-allow-origin': '*' },
        });
      } catch {
        await route.abort();
      }
    });
    return ctx;
  };
}

// ---------- 1. App boots clean, no console errors ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  ok('app boots with no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  const guides = await page.evaluate(() => {
    const B = window.SetwiseBundledGuides;
    if (!B) return null;
    const vals = Object.values(B.images);
    return {
      records: Object.keys(B.records).length,
      images: vals.length,
      anyBase64: vals.some(v => String(v).startsWith('data:')),
      sample: vals[0],
    };
  });
  ok('51 guide records loaded', guides && guides.records === 51, guides ? `got ${guides.records}` : 'no global');
  ok('100 guide images mapped', guides && guides.images === 100, guides ? `got ${guides.images}` : '');
  ok('images are URLs, not base64', guides && !guides.anyBase64, guides ? guides.sample : '');
  await ctx.close();
}

// ---------- 2. Guide image actually renders from a real file ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const imgRequests = [];
  page.on('response', r => { if (r.url().includes('/assets/guides/')) imgRequests.push([r.url().split('/').pop(), r.status()]); });
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.evaluate(() => { const a = document.querySelector('[data-view="exercises"]'); if (a) a.click(); });
  await page.waitForTimeout(900);
  // open the first exercise to force a guide render
  const opened = await page.evaluate(() => {
    const el = document.querySelector('[data-action="exercise-info"]');
    if (el) { el.click(); return true; } return false;
  });
  await page.waitForTimeout(1200);
  const imgs = await page.evaluate(() =>
    [...document.querySelectorAll('img.motion-frame, img.repdb-position-image')].map(i => ({
      src: i.getAttribute('src'), w: i.naturalWidth, h: i.naturalHeight })));
  const loaded = imgs.filter(i => i.naturalWidth !== 0 || i.w > 0);
  ok('guide image element present', imgs.length > 0, `opened=${opened} imgs=${imgs.length}`);
  ok('guide image decoded from assets/guides/', loaded.length > 0 && loaded.every(i => i.src.includes('assets/guides/')) && loaded.every(i => i.w === 512),
     imgs.length ? `${loaded.length}/${imgs.length} decoded, src=${imgs[0].src}` : 'none');
  ok('guide image HTTP 200', imgRequests.length > 0 && imgRequests.every(([, s]) => s === 200),
     imgRequests.slice(0, 2).map(([n, s]) => `${n}:${s}`).join(' '));
  await ctx.close();
}

// ---------- 3. THE CRITICAL ONE: corrupt data is preserved, not wiped ----------
for (const [label, payload] of [
  ['unparseable JSON', '{this is not json'],
  ['future schema version', JSON.stringify({ version: 99, workouts: [{ id: 'w1', name: 'Precious Session' }] })],
]) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await skipOnboarding(page);
  await page.evaluate(p => localStorage.setItem('setwise-personal-v1', p), payload);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const state = await page.evaluate(() => ({
    bak: localStorage.getItem('setwise-personal-v1-recovered'),
    toast: document.querySelector('#toast-root') ? document.querySelector('#toast-root').textContent.trim() : '',
  }));
  ok(`[${label}] old data preserved in -recovered`, state.bak === payload,
     state.bak ? 'preserved (' + state.bak.length + ' chars)' : 'DATA LOST');
  ok(`[${label}] user is warned`, /could not read/i.test(state.toast), state.toast.slice(0, 80));
  await ctx.close();
}

// ---------- 4. Valid v1 data still loads untouched ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await skipOnboarding(page);
  const v1 = JSON.stringify({
    version: 1,
    routines: [], measurements: [], customExercises: [], activeWorkout: null,
    workouts: [{ id: 'w1', name: 'Leg Day', date: '2026-11-01', exercises: [] }],
    preferences: { unit: 'lb', restSeconds: 90, userName: 'Roland' },
  });
  await page.evaluate(p => localStorage.setItem('setwise-personal-v1', p), v1);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const st = await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    return { workouts: d.workouts.length, name: d.workouts[0] && d.workouts[0].name,
             unit: d.preferences.unit, user: d.preferences.userName,
             bak: localStorage.getItem('setwise-personal-v1-recovered') };
  });
  ok('valid v1 data survives untouched', st.workouts === 1 && st.name === 'Leg Day' && st.unit === 'lb' && st.user === 'Roland',
     JSON.stringify(st));
  ok('no spurious backup for valid data', st.bak === null, String(st.bak).slice(0, 40));
  await ctx.close();
}

// ---------- 5. Demo isolation ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await skipOnboarding(page);
  await page.evaluate(() => localStorage.setItem('setwise-personal-v1',
    JSON.stringify({ version: 1, workouts: [{ id: 'real', name: 'REAL DATA' }], routines: [], measurements: [], customExercises: [], preferences: {} })));
  await page.goto(BASE + '/app.html?demo=1', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.waitForTimeout(600);
  const st = await page.evaluate(() => ({
    real: JSON.parse(localStorage.getItem('setwise-personal-v1')).workouts.length,
    realName: JSON.parse(localStorage.getItem('setwise-personal-v1')).workouts[0].name,
    demoExists: localStorage.getItem('setwise-demo-v1') !== null,
  }));
  ok('demo mode does not touch real data', st.real === 1 && st.realName === 'REAL DATA', JSON.stringify(st));
  // A fresh demo load correctly writes nothing: read() returns defaults() without
  // persisting until something changes. Assert the real key is the one untouched.
  ok('demo mode never writes the real key', st.realName === 'REAL DATA', `real key intact=${st.realName}`);
  await ctx.close();
}

// ---------- 6. phone-preview loads the live app ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/phone-preview.html', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  const st = await page.evaluate(() => {
    const f = document.getElementById('phone-app-frame');
    return { src: f && f.getAttribute('src'), hasSrcdoc: !!(f && f.getAttribute('srcdoc')) };
  });
  const frame = page.frames().find(f => f.url().includes('demo=1'));
  const inner = frame ? await frame.evaluate(() => ({
    hasApp: !!document.querySelector('#app-content, main'),
    key: !!localStorage.getItem('setwise-demo-v1'),
  })) : null;
  ok('preview uses src, not a 3.8MB srcdoc snapshot', st.src === './app.html?demo=1' && !st.hasSrcdoc, JSON.stringify(st));
  ok('preview renders the real app in demo mode', inner && inner.hasApp, JSON.stringify(inner));
  await ctx.close();
}

// ---------- 7. Regression: static holds (Plank, Farmer Carry) now show an image ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const res = await page.evaluate(() => {
    const B = window.SetwiseBundledGuides;
    return ['plank', 'farmer carry'].map(k => {
      const f = (B.records[k] && B.records[k].images && B.records[k].images.flat) || {};
      const start = f.start || f.main, peak = f.peak || f.main;
      return { k, hasMainOnly: !f.start && !!f.main, resolves: !!(B.images[start] && B.images[peak]) };
    });
  });
  ok('static holds resolve an image via main fallback',
     res.every(r => r.hasMainOnly && r.resolves), JSON.stringify(res));
  await ctx.close();
}

// ---------- 8. Typography is self-hosted, with no third-party requests ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const woff = [], thirdParty = [];
  page.on('response', r => {
    const u = r.url();
    if (u.endsWith('.woff2')) woff.push([u.split('/').pop(), r.status(), new URL(u).origin]);
    if (!u.startsWith(BASE) && !u.startsWith('data:')) thirdParty.push(u);
  });
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.waitForTimeout(600);
  // document.fonts.check() is NOT usable here: it returns true when no @font-face
  // matches at all, which is exactly the failure it should catch (it passed for weeks
  // while no @font-face rule existed). fonts.load() resolves to the faces it actually
  // loaded, so an empty array means the family is not defined.
  const fonts = await page.evaluate(async () => {
    const got = async (spec) => (await document.fonts.load(spec)).some((f) => f.status === 'loaded');
    return { manrope: await got('700 20px Manrope'),
             sans: await got('400 14px "DM Sans"'),
             mono: await got('500 10px "DM Mono"') };
  });
  // Fonts may be served from the service worker cache rather than the network, and
  // unicode-range means a weight whose glyphs are unused is never fetched. So assert
  // the files are reachable and same-origin, not that a request happened.
  const reachable = [];
  for (const f of ['dm-sans-var', 'manrope-var', 'dm-mono-400', 'dm-mono-500']) {
    const r = await page.request.get(`${BASE}/assets/fonts/${f}.woff2`);
    reachable.push([f, r.status()]);
  }
  ok('all four webfont files are served from this origin', reachable.every(([, s]) => s === 200),
     reachable.map(([n, s]) => `${n}:${s}`).join(' '));
  ok('no webfont is fetched from another origin', woff.every(([, , o]) => o === BASE),
     woff.length ? woff.map(([n, , o]) => `${n}@${o}`).join(' ') : 'none requested (served from cache)');
  ok('Manrope, DM Sans and DM Mono are all available', fonts.manrope && fonts.sans && fonts.mono, JSON.stringify(fonts));
  // The app fetches the RepDB catalog from raw.githubusercontent.com at startup.
  // That is documented in the README, but it does expose the user's IP to GitHub,
  // so it must stay the ONLY off-origin request. Anything else is a regression.
  const KNOWN_OFF_ORIGIN = 'raw.githubusercontent.com';
  const unexpected = thirdParty.filter(u => !u.includes(KNOWN_OFF_ORIGIN));
  ok('the RepDB catalog is the only off-origin request', unexpected.length === 0,
     unexpected.slice(0, 3).join(' ') || `only ${KNOWN_OFF_ORIGIN}`);
  await ctx.close();
}

// ---------- 9. Theme: dark by default, light persists, no flash ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const def = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('dark is the default theme', def === 'dark', `got ${def}`);

  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('[data-theme-pref="light"]').click());
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({
    attr: document.documentElement.getAttribute('data-theme'),
    stored: JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences.theme,
    bg: getComputedStyle(document.body).backgroundColor,
  }));
  ok('switching to light applies and is saved', after.attr === 'light' && after.stored === 'light', JSON.stringify(after));

  await page.reload({ waitUntil: 'networkidle' });
  // The inline head script must set the attribute before first paint, so the
  // value is already correct without waiting for app.js to boot.
  const onLoad = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('light theme survives a reload with no dark flash', onLoad === 'light', `got ${onLoad}`);
  await ctx.close();
}

// ---------- 10. Every colour resolves; no unresolved custom properties ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const res = await page.evaluate(() => {
    const css = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).join('');
    const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(m => m[1]));
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map(m => m[1]));
    const undef = [...used].filter(u => !defined.has(u));
    let unresolved = 0;
    for (const el of document.querySelectorAll('*')) {
      const c = getComputedStyle(el);
      for (const prop of ['color', 'background-color', 'border-top-color'])
        if (c[prop] && !c[prop].startsWith('rgb')) unresolved++;
    }
    return { undef, unresolved, tokens: defined.size };
  });
  ok('every var() referenced in CSS is defined', res.undef.length === 0, res.undef.slice(0, 5).join(' '));
  ok('no element has an unresolved colour', res.unresolved === 0, `${res.unresolved} unresolved`);
  await ctx.close();
}

// ---------- 11. WCAG AA contrast across every view, in both themes ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const VIEWS = ['overview', 'train', 'routines', 'exercises', 'progress', 'body', 'tools', 'settings'];
  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
    const fails = [];
    for (const v of VIEWS) {
      await page.evaluate(x => { const el = document.querySelector(`[data-view="${x}"]`); if (el) el.click(); }, v);
      await page.waitForTimeout(250);
      fails.push(...await page.evaluate((view) => {
        const lum = c => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map(Number)
          .map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
          return .2126 * r + .7152 * g + .0722 * b; };
        const bgOf = el => { let e = el; while (e) { const c = getComputedStyle(e).backgroundColor;
          if (c && c !== 'rgba(0, 0, 0, 0)' && !/,\s*0\)$/.test(c)) return c; e = e.parentElement; } return 'rgb(255,255,255)'; };
        const out = [];
        for (const el of document.querySelectorAll('h1,h2,h3,h4,p,span,small,strong,button,a,label,li,td,th')) {
          const t = (el.textContent || '').trim();
          if (!t || el.children.length) continue;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || !el.offsetParent) continue;
          if (!cs.color.startsWith('rgb')) continue;
          const L1 = lum(cs.color), L2 = lum(bgOf(el));
          const ratio = (Math.max(L1, L2) + .05) / (Math.min(L1, L2) + .05);
          const size = parseFloat(cs.fontSize), weight = parseInt(cs.fontWeight) || 400;
          const need = (size >= 24 || (size >= 18.66 && weight >= 700)) ? 3 : 4.5;
          if (ratio < need) out.push(`${view}: "${t.slice(0, 24)}" ${ratio.toFixed(2)}<${need}`);
        }
        return out;
      }, v));
    }
    ok(`${theme} theme passes WCAG AA on all 8 views`, fails.length === 0,
       fails.length ? `${fails.length} failures, e.g. ${fails.slice(0, 2).join(' | ')}` : 'all text passes');
  }
  await ctx.close();
}

// ---------- 11b. Sidebar icons are filled from the inline map, and legible ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  const offOrigin = [];
  page.on('request', r => { if (!r.url().startsWith(BASE) && !r.url().startsWith('data:')) offOrigin.push(r.url()); });
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });   // index.html is the landing page since Stage B
  await skipOnboarding(page);
  const icons = await page.evaluate(() => {
    const nav = [...document.querySelectorAll('.nav-icon')];
    const all = [...document.querySelectorAll('[data-icon]')];
    return {
      nav: nav.length,
      navEmpty: nav.filter(el => !el.querySelector(':scope > svg')).map(el => el.dataset.icon),
      all: all.length,
      allEmpty: all.filter(el => !el.querySelector(':scope > svg')).map(el => el.dataset.icon),
    };
  });
  ok('every .nav-icon contains an <svg>', icons.nav >= 8 && icons.navEmpty.length === 0,
     icons.navEmpty.length ? `empty: ${icons.navEmpty.join(', ')}` : `${icons.nav} nav icons`);
  ok('every [data-icon] placeholder is filled', icons.allEmpty.length === 0,
     icons.allEmpty.length ? `empty: ${icons.allEmpty.join(', ')}` : `${icons.all} icons`);
  ok('icons add no off-origin request', !offOrigin.some(u => /\.svg|icon/i.test(u)), offOrigin.filter(u => /\.svg|icon/i.test(u)).join(' '));
  // WCAG 1.4.11: meaningful graphics need 3:1 against their background.
  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
    const fails = await page.evaluate(() => {
      const lum = c => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map(Number)
        .map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
        return .2126 * r + .7152 * g + .0722 * b; };
      const bgOf = el => { let e = el; while (e) { const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && !/,\s*0\)$/.test(c)) return c; e = e.parentElement; } return 'rgb(255,255,255)'; };
      const out = [];
      for (const el of document.querySelectorAll('.nav-icon svg')) {
        if (!el.closest('.nav-icon').offsetParent) continue;
        const L1 = lum(getComputedStyle(el).stroke.startsWith('rgb') ? getComputedStyle(el).stroke : getComputedStyle(el).color), L2 = lum(bgOf(el));
        const ratio = (Math.max(L1, L2) + .05) / (Math.min(L1, L2) + .05);
        if (ratio < 3) out.push(`${el.closest('.nav-icon').dataset.icon} ${ratio.toFixed(2)}<3`);
      }
      return out;
    });
    ok(`${theme} theme: nav icons meet 3:1 non-text contrast`, fails.length === 0, fails.join(' | ') || 'all pass');
  }
  await ctx.close();
}

// ---------- 12. Movement stage: one presentation for every state ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.waitForTimeout(1500);

  const probe = async (id) => {
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForTimeout(200);
    await page.evaluate((i) => document.querySelector(`[data-action="exercise-info"][data-id="${i}"]`).click(), id);
    await page.waitForTimeout(600);
    return page.evaluate(() => {
      const scene = document.querySelector('[data-movement-scene]');
      const stage = scene.querySelector('.movement-stage').getBoundingClientRect();
      const root = document.querySelector('[data-guide-root]');
      const badge = root.querySelector('.demo-badge');
      return {
        kind: scene.dataset.mediaKind, w: Math.round(stage.width), h: Math.round(stage.height),
        hasVideo: !!scene.querySelector('video'), hasImg: !!scene.querySelector('img'),
        controls: !!scene.querySelector('video[controls]'),
        badge: badge.hidden ? '' : badge.textContent,
        disclaimer: root.querySelector('.demo-disclaimer').textContent,
      };
    });
  };

  const video = await probe('pec-deck');
  const loop = await probe('barbell-bench-press');
  const hold = await probe('plank');
  const empty = await probe('cable-wood-chop');

  // The four states used to be 198 / 224 / 200 / 198px tall.
  const sizes = [video, loop, hold, empty].map((r) => r.w + 'x' + r.h);
  ok('video, pose loop, hold and empty states share one stage size',
     new Set(sizes).size === 1 && video.w === video.h, sizes.join(' | '));
  ok('the kinds under test are the ones intended',
     video.kind === 'video' && loop.kind === 'illustration' && hold.kind === 'illustration' && empty.kind === 'empty',
     [video, loop, hold, empty].map((r) => r.kind).join(' '));
  ok('no video uses the native browser controls', !video.controls);
  ok('badges are VIDEO / ILLUSTRATION / none and match the media shown',
     video.badge === 'VIDEO' && video.hasVideo && loop.badge === 'ILLUSTRATION' && loop.hasImg
       && hold.badge === 'ILLUSTRATION' && hold.hasImg && empty.badge === '' && !empty.hasVideo && !empty.hasImg,
     [video, loop, hold, empty].map((r) => r.badge || '(none)').join(' | '));
  ok('an empty state does not claim to show a position guide',
     !/position|illustrat|demonstration/i.test(empty.disclaimer), empty.disclaimer);

  // The two pose frames must crossfade, not animate in step. A later `animation`
  // shorthand once reset the peak frame to the start animation, so both faded
  // together and the stage went blank; sizes and badges all still looked right.
  await probe('barbell-bench-press');
  const fade = await page.evaluate(() => {
    const at = (ms) => {
      document.getAnimations().forEach((a) => { a.pause(); a.currentTime = ms; });
      const op = (sel) => Number(getComputedStyle(document.querySelector(sel)).opacity);
      return { start: op('.motion-frame-start'), peak: op('.motion-frame-peak'),
               startLabel: op('.motion-state-start'), peakLabel: op('.motion-state-peak') };
    };
    const names = ['.motion-frame-start', '.motion-frame-peak', '.motion-state-start', '.motion-state-peak']
      .map((s) => getComputedStyle(document.querySelector(s)).animationName);
    return { names, t0: at(0), t1400: at(1400) };
  });
  ok('start and peak frames use different animations',
     fade.names[0] !== fade.names[1] && fade.names[2] !== fade.names[3], fade.names.join(' / '));
  ok('start frame is shown at the start of the cycle and peak is not',
     fade.t0.start === 1 && fade.t0.peak === 0 && fade.t0.startLabel === 1 && fade.t0.peakLabel === 0, JSON.stringify(fade.t0));
  ok('peak frame replaces the start frame later in the cycle',
     fade.t1400.start === 0 && fade.t1400.peak === 1 && fade.t1400.startLabel === 0 && fade.t1400.peakLabel === 1,
     JSON.stringify(fade.t1400));
  await ctx.close();
}

// ---------- 13. Video control: one Play/Pause, honours reduced motion ----------
{
  const open = async (page) => {
    await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
    await skipOnboarding(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForTimeout(200);
    await page.evaluate(() => document.querySelector('[data-action="exercise-info"][data-id="pec-deck"]').click());
    await page.waitForTimeout(900);
  };
  const state = (page) => page.evaluate(() => {
    const v = document.querySelector('video.vital-animation');
    const b = document.querySelector('[data-movement-scene] [data-motion-toggle]');
    return { paused: v.paused, userPaused: v.dataset.userPaused || null, autoplay: v.hasAttribute('autoplay'),
             pressed: b.getAttribute('aria-pressed'), label: b.textContent, sceneClass: document.querySelector('[data-movement-scene]').classList.contains('is-paused') };
  });

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await open(page);
  await page.click('[data-movement-scene] [data-motion-toggle]');
  await page.waitForTimeout(250);
  const paused = await state(page);
  ok('pressing Pause stops the video and updates the control',
     paused.paused && paused.userPaused === 'true' && paused.pressed === 'true' && paused.label === 'Play' && paused.sceneClass, JSON.stringify(paused));
  await page.click('[data-movement-scene] [data-motion-toggle]');
  await page.waitForTimeout(500);
  const resumed = await state(page);
  ok('pressing Play resumes it and clears the user-paused flag',
     !resumed.paused && resumed.userPaused === null && resumed.pressed === 'false' && resumed.label === 'Pause', JSON.stringify(resumed));
  await ctx.close();

  // Stills already honoured prefers-reduced-motion; the video did not.
  const rctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const rpage = await rctx.newPage();
  await open(rpage);
  const reduced = await state(rpage);
  ok('with reduced motion the video starts paused, not autoplaying',
     reduced.paused && !reduced.autoplay && reduced.userPaused === 'true' && reduced.label === 'Play' && reduced.sceneClass, JSON.stringify(reduced));
  await rctx.close();

  // A browser that refuses autoplay outright (e.g. iOS Low Power Mode) must still leave
  // an honest, one-tap Play button. Codex review on PR #2 found the control said "Pause"
  // over a stopped video and needed two taps. Playback is allowed here ONLY from a tap
  // on the control: Playwright's evaluate() carries a user gesture, so plain "user
  // activation" would wrongly let autoplay through and hide the bug.
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addInitScript(() => {
    let allowed = false;
    document.addEventListener('pointerdown', (e) => {
      allowed = !!(e.target.closest && e.target.closest('[data-motion-toggle]'));
    }, true);
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!allowed) return Promise.reject(new DOMException('Autoplay blocked (simulated)', 'NotAllowedError'));
      return original.call(this);
    };
    document.addEventListener('play', (e) => { if (!allowed) e.target.pause(); }, true);
  });
  const bpage = await bctx.newPage();
  await open(bpage);
  const blocked = await state(bpage);
  ok('when autoplay is blocked the control offers Play, not Pause',
     blocked.paused && blocked.label === 'Play' && blocked.pressed === 'true', JSON.stringify(blocked));
  await bpage.click('[data-movement-scene] [data-motion-toggle]');
  await bpage.waitForTimeout(600);
  const started = await state(bpage);
  ok('one tap on Play starts a video whose autoplay was blocked',
     !started.paused && started.label === 'Pause' && started.pressed === 'false', JSON.stringify(started));
  await bctx.close();
}

// ---------- 14. Female mode tells the truth about what is on screen ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const femaleRequests = [];
  page.on('request', (r) => { if (r.url().includes('vital-female')) femaleRequests.push(r.url()); });
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.waitForTimeout(1200);
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('[data-demo-model="female"]').click());
  await page.waitForTimeout(300);

  const read = async (id) => {
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForTimeout(200);
    await page.evaluate((i) => document.querySelector(`[data-action="exercise-info"][data-id="${i}"]`).click(), id);
    await page.waitForTimeout(600);
    return page.evaluate(() => {
      const scene = document.querySelector('[data-movement-scene]');
      const root = document.querySelector('[data-guide-root]');
      const badge = root.querySelector('.demo-badge');
      return { kind: scene.dataset.mediaKind, key: scene.dataset.mediaKey, badge: badge.hidden ? '' : badge.textContent,
               disclaimer: root.querySelector('.demo-disclaimer').textContent };
    });
  };

  // Pec Deck has only a MALE clip. It used to say "...The available position guide is
  // shown below" while that male video was playing.
  const maleOnly = await read('pec-deck');
  ok('male-only clip in female mode says the male one is shown',
     maleOnly.kind === 'video' && /male one is shown/i.test(maleOnly.disclaimer) && !/position guide|illustrated/i.test(maleOnly.disclaimer),
     maleOnly.disclaimer);
  // The three female sample clips were removed (licence unconfirmed). Hack Squat had
  // one; it must now fall back and say so, and never claim a female demonstration.
  const hasFemale = await read('hack-squat');
  ok('a movement whose female sample was removed falls back truthfully',
     !hasFemale.key.includes('female') && !/^Female demonstration/.test(hasFemale.disclaimer) && /No female demonstration/.test(hasFemale.disclaimer),
     hasFemale.key + ' / ' + hasFemale.disclaimer.slice(0, 60));
  const stills = await read('barbell-bench-press');
  ok('a stills-only movement says the illustrated guide is shown',
     stills.kind === 'illustration' && /illustrated guide is shown/i.test(stills.disclaimer), stills.disclaimer);
  ok('the badge describes the media, never "NO FEMALE CLIP"',
     [maleOnly, hasFemale, stills].every((r) => /^(VIDEO|ILLUSTRATION)$/.test(r.badge)),
     [maleOnly, hasFemale, stills].map((r) => r.badge).join(' | '));
  ok('female mode never requests a removed female clip', femaleRequests.length === 0, femaleRequests.join(' ') || 'none');
  await ctx.close();
}

// ---------- 15. No layout shift when the catalog loads, and failures update the chrome ----------
{
  // Hold the RepDB catalog request open so a guide renders in its loading state, then
  // release it. Stub the body so the check does not depend on the network.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.route('**/RepDB/exercise-dataset/main/exercises.json', async (route) => {
    await new Promise((r) => setTimeout(r, 4000));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ exercises: [] }) });
  });
  await page.goto(BASE + '/app.html', { waitUntil: 'domcontentloaded' });
  await skipOnboarding(page);
  await page.waitForTimeout(700);
  await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
  await page.waitForTimeout(200);
  await page.evaluate(() => document.querySelector('[data-action="exercise-info"][data-id="cable-wood-chop"]').click());
  await page.waitForTimeout(300);
  const rect = () => page.evaluate(() => {
    const scene = document.querySelector('[data-movement-scene]');
    const r = scene.querySelector('.movement-stage').getBoundingClientRect();
    const steps = document.querySelector('.form-steps').getBoundingClientRect();
    return { kind: scene.dataset.mediaKind, h: Math.round(r.height), stepsTop: Math.round(steps.top) };
  });
  const before = await rect();
  await page.waitForFunction(() => document.querySelector('[data-movement-scene]')?.dataset.mediaKind === 'empty', null, { timeout: 9000 });
  const after = await rect();
  ok('the guide hydrates from "loading" to "empty" with nothing below it moving',
     before.kind === 'loading' && after.kind === 'empty' && before.h === after.h && before.stepsTop === after.stepsTop,
     JSON.stringify({ before, after }));
  await ctx.close();

  // A clip that fails to load falls back to stills, and the badge and wording follow it.
  const fctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const fpage = await fctx.newPage();
  await fpage.route('**/assets/vital-free/0051.mp4', (route) => route.abort());
  await fpage.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(fpage);
  await fpage.waitForTimeout(1200);
  await fpage.evaluate(() => document.querySelector('[data-view="exercises"]').click());
  await fpage.waitForTimeout(200);
  await fpage.evaluate(() => document.querySelector('[data-action="exercise-info"][data-id="pec-deck"]').click());
  await fpage.waitForTimeout(1200);
  const failed = await fpage.evaluate(() => {
    const scene = document.querySelector('[data-movement-scene]');
    const root = document.querySelector('[data-guide-root]');
    const badge = root.querySelector('.demo-badge');
    return { kind: scene.dataset.mediaKind, hasVideo: !!scene.querySelector('video'), badge: badge.hidden ? '' : badge.textContent,
             disclaimer: root.querySelector('.demo-disclaimer').textContent };
  });
  ok('a clip that fails to load stops claiming to be a video',
     failed.kind !== 'video' && !failed.hasVideo && failed.badge !== 'VIDEO' && !/(Male|Female) demonstration/.test(failed.disclaimer),
     JSON.stringify(failed));
  await fctx.close();
}

// ---------- 16. Landing page ----------
// WCAG AA check reused below for the landing page and each onboarding step.
const contrastFailures = (page) => page.evaluate(() => {
  const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map(Number)
    .map((v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
    return .2126 * r + .7152 * g + .0722 * b; };
  // Composite every background from the root down on a 1x1 canvas, so translucent
  // layers (e.g. a color-mix() tint, which Chrome reports as `color(srgb ... / 0.12)`)
  // are measured as the colour actually on screen rather than misparsed.
  const px = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = getComputedStyle(e).backgroundColor;
      if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') layers.push(c);
    }
    px.fillStyle = '#ffffff'; px.fillRect(0, 0, 1, 1);
    for (let i = layers.length - 1; i >= 0; i--) { px.fillStyle = layers[i]; px.fillRect(0, 0, 1, 1); }
    const [r, g, b] = px.getImageData(0, 0, 1, 1).data;
    return `rgb(${r}, ${g}, ${b})`;
  };
  const out = [];
  for (const el of document.querySelectorAll('h1,h2,h3,h4,p,span,small,strong,button,a,label,li,summary,em')) {
    const t = (el.textContent || '').trim();
    if (!t || el.children.length) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || !el.getClientRects().length) continue;
    if (el.closest('[inert]')) continue;                  // hidden behind a modal overlay
    if (!cs.color.startsWith('rgb')) continue;
    const L1 = lum(cs.color), L2 = lum(bgOf(el));
    const ratio = (Math.max(L1, L2) + .05) / (Math.min(L1, L2) + .05);
    const size = parseFloat(cs.fontSize), weight = parseInt(cs.fontWeight) || 400;
    const need = (size >= 24 || (size >= 18.66 && weight >= 700)) ? 3 : 4.5;
    if (ratio < need) out.push(`"${t.slice(0, 24)}" ${ratio.toFixed(2)}<${need}`);
  }
  return out;
});

{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const offOrigin = [];
  page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('data:')) offOrigin.push(r.url()); });
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  const landing = await page.evaluate(() => ({
    isLanding: document.body.classList.contains('landing'),
    ctas: [...document.querySelectorAll('a[data-start-now]')].map((a) => a.getAttribute('href')),
    scripts: [...document.scripts].filter((s) => s.src).map((s) => s.src),
  }));
  ok('a new visitor at / sees the landing page', landing.isLanding && page.url() === BASE + '/', page.url());
  ok('the landing page makes zero off-origin requests', offOrigin.length === 0, offOrigin.slice(0, 3).join(' ') || 'none');
  ok('the landing page loads only its own same-origin script', landing.scripts.length === 1 && landing.scripts[0] === BASE + '/landing.js', landing.scripts.join(' '));
  ok('every primary call to action opens profile setup in the app', landing.ctas.length >= 2 && landing.ctas.every((h) => h === './app.html?setup=1'), landing.ctas.join(' '));
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await page.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
    await page.waitForTimeout(350);   // let the .18s colour transitions finish
    const fails = await contrastFailures(page);
    ok(`landing page passes WCAG AA in the ${theme} theme`, fails.length === 0, fails.slice(0, 3).join(' | ') || 'all text passes');
  }
  await ctx.close();
}

// ---------- 17. Landing page shows in a browser; only the installed app skips it ----------
{
  const seedData = async (ctx) => {
    const seed = await ctx.newPage();
    await seed.goto(BASE + '/?landing=1', { waitUntil: 'networkidle' });
    await seed.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({
      version: 1, preferences: {}, routines: [], workouts: [], measurements: [], customExercises: [] })));
    await seed.close();
  };
  // A fresh page each time: a hash-only change on an open page is same-document
  // navigation, which never re-runs the forwarding script and would fake a result.
  const visit = async (ctx, path) => {
    const p = await ctx.newPage();
    await p.goto(BASE + path, { waitUntil: 'networkidle' });
    const url = p.url().replace(BASE, '');
    await p.close();
    return url;
  };
  const browserCtx = await browser.newContext();
  await seedData(browserCtx);
  const inBrowser = await visit(browserCtx, '/');
  ok('a returning user in a browser still sees the landing page at /', inBrowser === '/', inBrowser);
  await browserCtx.close();
  // The installed app reports display-mode: standalone; emulate that.
  const appCtx = await browser.newContext();
  await appCtx.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q) => /display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q);
  });
  await seedData(appCtx);
  const root = await visit(appCtx, '/');
  const hash = await visit(appCtx, '/#progress');
  const bypass = await visit(appCtx, '/?landing=1');
  ok('the installed app (old start URL) goes straight into the app', root === '/app.html', root);
  ok('the forward keeps the #view from the URL', hash === '/app.html#progress', hash);
  ok('?landing=1 shows the landing page even in the installed app', bypass === '/?landing=1', bypass);
  await appCtx.close();
}

// ---------- 17b. "Start now" on the landing page leads to profile setup ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  const ctas = await page.evaluate(() => [...document.querySelectorAll('[data-start-now]')].map((a) => a.textContent.trim() + ' -> ' + a.getAttribute('href')));
  ok('the landing page has French start buttons that open profile setup',
     ctas.length >= 2 && ctas.every((c) => /^Commencer/.test(c) && /app\.html\?setup=1$/.test(c)), ctas.join(' | '));
  await page.click('.lp-hero [data-start-now]');
  await page.waitForLoadState('networkidle');
  const first = await page.evaluate(() => ({ ob: !!document.querySelector('.onboarding'), url: location.pathname + location.search }));
  ok('a new visitor pressing Start now gets the setup', first.ob && first.url.endsWith('/app.html'), JSON.stringify(first));
  // Same button for someone who already has data: setup opens, routines are kept.
  await page.click('.ob-skip');
  await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('setwise-personal-v1')); d.routines = [{ id: 'mine', name: 'Mine', focus: 'x', notes: '', exercises: [] }]; localStorage.setItem('setwise-personal-v1', JSON.stringify(d)); });
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  ok('a returning visitor in a browser lands on the landing page', page.url() === BASE + '/', page.url());
  await page.click('.lp-hero [data-start-now]');
  await page.waitForLoadState('networkidle');
  ok('a returning visitor pressing Start now also gets the setup', await page.locator('.onboarding').count() > 0);
  for (let i = 0; i < 7; i++) await page.click('.ob-foot .button-primary');
  await page.waitForTimeout(300);
  await page.click('[data-action="install-later"]');
  const names = await page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).routines.map((r) => r.name));
  ok('their existing routines are kept when the plan is created', names[0] === 'Mine' && names.length > 1, names.join(' | '));
  await page.reload({ waitUntil: 'networkidle' });
  ok('reloading afterwards does not reopen setup', await page.locator('.onboarding').count() === 0);
  await ctx.close();
}

// ---------- 18. First-run onboarding ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  const first = await page.evaluate(() => ({
    shown: !!document.querySelector('.onboarding[role="dialog"]'),
    appInert: document.querySelector('.app-shell').inert,
  }));
  ok('a genuine first run of the app shows onboarding', first.shown, JSON.stringify(first));
  ok('the app behind onboarding is inert (no tabbing into it)', first.appInert === true);

  // Every step must be readable in both themes.
  const stepFails = [];
  for (let step = 0; step < 7; step++) {
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);   // let the .18s colour transitions finish
      (await contrastFailures(page)).forEach((f) => stepFails.push(`step ${step + 1} ${theme}: ${f}`));
    }
    if (step === 0) { await page.click('[data-ob-set="unit"][data-value="lb"]'); }
    if (step === 1) await page.click('[data-ob-set="goal"][data-value="strength"]');
    if (step === 2) await page.click('[data-ob-set="experience"][data-value="advanced"]');
    if (step === 3) await page.click('[data-ob-set="equipment"][data-value="gym"]');
    if (step === 4) await page.click('[data-ob-set="days"][data-value="4"]');
    if (step === 5) {   // About you, in imperial (lb chosen on step 1)
      await page.fill('#ob-name', 'Alex');
      await page.click('[data-ob-set="sex"][data-value="male"]');
      await page.fill('#ob-age', '34'); await page.fill('#ob-ft', '5'); await page.fill('#ob-in', '11'); await page.fill('#ob-weight', '180');
    }
    if (step === 6) {
      const preview = await page.evaluate(() => document.querySelector('.ob-preview')?.textContent || '');
      ok('the plan preview shows the generated days before confirming', /Strength/.test(preview) && /Barbell/.test(preview), preview.slice(0, 120));
    }
    await page.click(step < 6 ? '[data-ob="next"]' : '[data-ob="finish"]');
    await page.waitForTimeout(120);
  }
  ok('every onboarding step passes WCAG AA in both themes', stepFails.length === 0, stepFails.slice(0, 3).join(' | ') || 'all text passes');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

  const done = await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    return {
      prefs: d.preferences, overlay: !!document.querySelector('.onboarding'),
      inert: document.querySelector('.app-shell').inert,
      routines: d.routines.map((r) => ({ name: r.name, sets: r.exercises.map((x) => x.sets) })),
      sidebar: document.querySelector('#profile-name').textContent,
      measurements: d.measurements,
    };
  });
  const p = done.prefs;
  ok('finishing onboarding stores every answer',
     p.userName === 'Alex' && p.unit === 'lb' && p.experience === 'advanced' && p.goal === 'strength'
       && p.equipment === 'gym' && p.weeklyTarget === 4 && !!p.onboardedAt && !p.onboardingSkipped,
     JSON.stringify({ userName: p.userName, unit: p.unit, experience: p.experience, goal: p.goal, equipment: p.equipment, weeklyTarget: p.weeklyTarget }));
  ok('it replaces the sample routines with a plan matching the answers',
     done.routines.length === 4 && done.routines.every((r) => r.name.startsWith('Strength ·')),
     done.routines.map((r) => r.name).join(', '));
  // Advanced + strength: 5 sets on main lifts, 3 on accessories.
  const setCounts = [...new Set(done.routines.flatMap((r) => r.sets))].sort();
  ok('Advanced strength plans use 5 sets on main lifts and 3 on accessories', JSON.stringify(setCounts) === '[3,5]', JSON.stringify(setCounts));
  ok('the overlay closes and the app becomes usable again', !done.overlay && done.inert === false);
  ok('finishing setup offers installation once, with a Later that is remembered',
     await page.locator('[data-action="install-later"]').count() === 1);
  await page.click('[data-action="install-later"]');
  ok('Later is stored so the install offer does not nag',
     await page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences.installPromptSeen === true));
  // 5 ft 11 in = 71 in = 180.3 cm; 180 lb = 81.65 kg.
  ok('About you is stored in metric: sex, age, height (cm)', p.sex === 'male' && p.age === 34 && p.heightCm === 180.3,
     JSON.stringify({ sex: p.sex, age: p.age, heightCm: p.heightCm }));
  ok('body weight becomes one Body metrics entry, in kg, dated today',
     done.measurements.length === 1 && Math.abs(done.measurements[0].weight - 81.65) < 0.01 && /^\d{4}-\d{2}-\d{2}$/.test(done.measurements[0].date),
     JSON.stringify(done.measurements));
  ok('the profile name appears in the app', done.sidebar === 'Alex', done.sidebar);
  await page.reload({ waitUntil: 'networkidle' });
  ok('onboarding does not come back after a reload', !(await page.$('.onboarding')));
  await ctx.close();
}

{
  // Skip keeps the sample routines and never shows onboarding again.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await page.click('[data-ob="skip"]');
  await page.waitForTimeout(150);
  const skipped = await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    return { onboardedAt: !!d.preferences.onboardedAt, skipped: d.preferences.onboardingSkipped, routines: d.routines.length };
  });
  ok('Skip saves the profile and keeps the sample routines',
     skipped.onboardedAt && skipped.skipped === true && skipped.routines === 3, JSON.stringify(skipped));
  await page.reload({ waitUntil: 'networkidle' });
  ok('a skipped onboarding does not reappear', !(await page.$('.onboarding')));
  await ctx.close();
}

{
  // The guard that matters most: people who already use Setwise have data but no
  // onboardedAt (it did not exist before). They must never be pushed through setup.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/?landing=1');
  await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({
    version: 1, preferences: { unit: 'kg' }, routines: [], measurements: [], customExercises: [],
    workouts: [{ id: 'w1', name: 'Old session', date: '2026-10-01', exercises: [] }] })));
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  const existing = await page.evaluate(() => ({
    overlay: !!document.querySelector('.onboarding'),
    workouts: JSON.parse(localStorage.getItem('setwise-personal-v1')).workouts.length,
  }));
  ok('an existing user without onboardedAt never sees onboarding', !existing.overlay && existing.workouts === 1, JSON.stringify(existing));
  await ctx.close();
}

// ---------- 19. Install, offline and the experience tiers ----------
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const manifest = await (await page.request.get(BASE + '/manifest.webmanifest')).json();
  ok('the manifest launches the app and keeps the installed identity',
     manifest.start_url === './app.html' && manifest.id === './', JSON.stringify({ start_url: manifest.start_url, id: manifest.id }));

  // Offline: once the service worker is installed, the app still opens, and so does an
  // older install that launches "./" (landing page forwards from cache).
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: 'networkidle' });      // let the worker control the page
  await page.waitForTimeout(400);
  await ctx.setOffline(true);
  const offlineApp = await ctx.newPage();
  await offlineApp.goto(BASE + '/app.html', { waitUntil: 'domcontentloaded' });
  await offlineApp.waitForTimeout(800);
  const appOk = await offlineApp.evaluate(() => (document.querySelector('#app-content') || {}).textContent?.length > 50);
  // An old install launches "./" in standalone display mode; emulate that for this page.
  const oldStart = await ctx.newPage();
  await oldStart.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q) => /display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : real(q);
  });
  await oldStart.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await oldStart.waitForTimeout(800);
  ok('offline, the installed app still opens', appOk === true);
  ok('offline, an old "./" launch still reaches the app', oldStart.url().endsWith('/app.html'), oldStart.url().replace(BASE, ''));
  await ctx.setOffline(false);
  await ctx.close();
}

{
  // The modal generator offers all three tiers, and Advanced adds a set on main lifts.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const build = async (experience) => {
    await page.evaluate(() => {
      const d = JSON.parse(localStorage.getItem('setwise-personal-v1')); d.routines = [];
      localStorage.setItem('setwise-personal-v1', JSON.stringify(d));
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset.action = 'build-program'; document.body.appendChild(b); b.click(); });
    await page.waitForTimeout(120);
    const opts = await page.evaluate(() => [...document.querySelectorAll('#program-form select[name="experience"] option')].map((o) => o.value + ':' + o.textContent));
    await page.evaluate((exp) => {
      const f = document.querySelector('#program-form');
      f.goal.value = 'muscle'; f.days.value = '3'; f.experience.value = exp; f.equipment.value = 'gym';
      document.querySelector('[data-action="save-program"]').click();
    }, experience);
    await page.waitForTimeout(120);
    const sets = await page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).routines.flatMap((r) => r.exercises.map((x) => x.sets)));
    return { opts, sets: [...new Set(sets)].sort() };
  };
  const beginner = await build('new'), intermediate = await build('regular'), advanced = await build('advanced');
  ok('the plan builder offers Beginner, Intermediate and Advanced',
     JSON.stringify(advanced.opts) === JSON.stringify(['new:Beginner', 'regular:Intermediate', 'advanced:Advanced']), advanced.opts.join(' '));
  ok('Beginner and Intermediate plans are unchanged by the refactor',
     JSON.stringify(beginner.sets) === '[2,3]' && JSON.stringify(intermediate.sets) === '[3]',
     `beginner ${JSON.stringify(beginner.sets)} · intermediate ${JSON.stringify(intermediate.sets)}`);
  ok('Advanced adds one set on main lifts', JSON.stringify(advanced.sets) === '[3,4]', JSON.stringify(advanced.sets));
  await ctx.close();
}

// ---------- 20. Mobile: every section is reachable ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await skipOnboarding(page);
  const dock = await page.evaluate(() => [...document.querySelectorAll('#mobile-dock .dock-link span')].map((s) => s.textContent));
  ok('the mobile dock is Home / Train / Plans / Progress / More',
     JSON.stringify(dock) === JSON.stringify(['Home', 'Train', 'Plans', 'Progress', 'More']), dock.join(' | '));
  const reached = [];
  for (const [view, heading] of [['exercises', 'Exercises'], ['body', 'Body metrics'], ['tools', 'Calculators'], ['settings', 'Settings & backup']]) {
    await page.click('#mobile-dock [data-action="dock-more"]');
    await page.click(`.more-sheet [data-view="${view}"]`);
    await page.waitForTimeout(150);
    const st = await page.evaluate(() => ({ h: document.querySelector('#page-heading').textContent, open: !!document.querySelector('.more-sheet') }));
    if (st.h === heading && !st.open) reached.push(view);
  }
  ok('More reaches Exercises, Body metrics, Calculators and Settings, and closes after',
     reached.length === 4, reached.join(', '));
  await ctx.close();
}

// ---------- 21. In-gym essentials: rest timer, rest-done signal, wake lock, summary, hint ----------
{
  const T0 = Date.parse('2026-11-23T10:00:00Z');
  const benchSets = (w, reps) => reps.map((r) => ({ weight: w, reps: r, seconds: 0, rpe: null, type: 'working' }));
  const profile = ({ history = [80, [6, 6, 6]], active = [85, 5], unit = 'kg', ex = 'barbell-bench-press', histSets = 3 } = {}) => JSON.stringify({
    version: 1, routines: [], measurements: [], customExercises: [],
    preferences: { unit, theme: 'dark', restSeconds: 90, onboardedAt: '2026-11-01', trainView: 'list' },
    workouts: history ? [{ id: 'past', name: 'Past', date: '2026-11-20', startedAt: '2026-11-20T10:00:00Z', duration: 40,
      exercises: [{ exerciseId: ex, targetSets: histSets, targetReps: 6, rest: 90, sets: benchSets(history[0], history[1]) }] }] : [],
    activeWorkout: { id: 'now', name: 'Today', date: '2026-11-23', startedAt: new Date(T0 - 30 * 60000).toISOString(), notes: '',
      exercises: [{ exerciseId: ex, targetSets: 1, targetReps: 6, rest: 90,
        sets: [{ weight: active[0], reps: active[1], seconds: 0, rpe: '', done: false, type: 'working' }] }] },
  });
  // Stubs record what the app asks the browser for, so the checks see real calls.
  const stubs = () => {
    window.__vib = []; window.__wl = [];
    navigator.vibrate = (p) => { window.__vib.push(p); return true; };
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: () => {
      window.__wl.push('request');
      const l = { released: false, addEventListener() {}, release() { this.released = true; window.__wl.push('release'); return Promise.resolve(); } };
      return Promise.resolve(l);
    } } });
  };
  const open = async (payload) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(stubs);
    const page = await ctx.newPage();
    await page.clock.install({ time: T0 });
    await page.goto(BASE + '/app.html');
    await page.evaluate((p) => localStorage.setItem('setwise-personal-v1', p), payload);
    await page.reload();   // a hash-only goto would stay in the same document and not re-read storage
    await page.clock.runFor(500);
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.clock.runFor(300);
    return { ctx, page };
  };
  const restText = (page) => page.evaluate(() => document.querySelector('#rest-clock').textContent);
  // What the clock SHOULD read: seconds from now to the stored deadline, as mm:ss.
  const expectedRest = (page) => page.evaluate(() => {
    const end = JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.restEndsAt;
    const n = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    return { n, text: String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0') };
  });

  {
    const { ctx, page } = await open(profile());
    ok('wake lock is requested while a workout is active', (await page.evaluate(() => window.__wl)).includes('request'),
       JSON.stringify(await page.evaluate(() => window.__wl)));
    await page.click('[data-action="toggle-set"]');            // ticking a set starts the 90s rest
    await page.clock.runFor(300);
    const started = await restText(page);
    // Jump the wall clock 60s WITHOUT running timers: what a locked phone does.
    await page.clock.setSystemTime(T0 + 60000 + 400);
    await page.clock.runFor(300);
    const after = await restText(page), want = await expectedRest(page);
    // The old decrementing timer would still read ~01:29 here, having missed the 60s.
    // The core assertion is display == deadline-derived text; the seconds window
    // is deliberately wide because a slow machine can drift a few seconds between
    // starting the rest and jumping the clock (nominal remaining is ~30s).
    ok('rest timer follows the clock after timers were suspended for 60s',
       started === '01:30' && after === want.text && want.n >= 25 && want.n <= 35, `${started} -> ${after} (expected ${want.text})`);
    await page.reload();
    await page.clock.runFor(500);
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.clock.runFor(300);
    const reloaded = await restText(page), want2 = await expectedRest(page);
    ok('a reload mid-rest keeps the remaining time', reloaded === want2.text && want2.n >= 25 && want2.n <= 35, `${reloaded} (expected ${want2.text})`);
    await page.clock.runFor(32000);
    const done = await page.evaluate(() => ({ vib: window.__vib, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|') }));
    ok('rest end vibrates once and shows the toast', done.vib.length === 1 && /Rest timer complete/.test(done.toast), JSON.stringify(done));
    await page.click('[data-action="finish-workout"]');
    await page.click('[data-action="confirm-finish"]');
    await page.clock.runFor(500);
    const sum = await page.evaluate(() => {
      const m = document.querySelector('#modal-root .modal');
      return { title: m?.querySelector('h2')?.textContent, prs: [...(m?.querySelectorAll('.summary-prs li') || [])].map((l) => l.textContent), wl: window.__wl };
    });
    ok('finishing shows a summary with the new heaviest-weight record', sum.title === 'Workout complete' && sum.prs.length === 1 &&
       /Barbell Bench Press/.test(sum.prs[0]) && /Heaviest weight: 85 kg \(was 80 kg\)/.test(sum.prs[0]), JSON.stringify(sum.prs));
    ok('wake lock is released when the workout ends', sum.wl.includes('release'), JSON.stringify(sum.wl));
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.clock.runFor(400);
      await new Promise((r) => setTimeout(r, 900)); // CSS colour transitions run on real time, not the fake clock
      const f = await contrastFailures(page);
      ok(`workout summary passes WCAG AA in the ${theme} theme`, f.length === 0, f.slice(0, 4).join(' | ') || 'all text passes');
    }
    await ctx.close();
  }
  {
    const { ctx, page } = await open(profile({ active: [75, 5] }));
    await page.click('[data-action="toggle-set"]');
    await page.click('[data-action="finish-workout"]');
    await page.click('[data-action="confirm-finish"]');
    await page.clock.runFor(500);
    const sum = await page.evaluate(() => ({ prs: document.querySelectorAll('.summary-prs li').length, note: document.querySelector('.summary-note')?.textContent || '' }));
    ok('a lighter session reports no record', sum.prs === 0 && /No new records/.test(sum.note), JSON.stringify(sum));
    await ctx.close();
  }
  {
    // More assistance is easier, so it must never be reported as a heavier record.
    const { ctx, page } = await open(profile({ ex: 'assisted-pull-up', history: [40, [6, 6, 6]], active: [50, 6] }));
    await page.click('[data-action="toggle-set"]');
    await page.click('[data-action="finish-workout"]');
    await page.click('[data-action="confirm-finish"]');
    await page.clock.runFor(500);
    const n = await page.evaluate(() => document.querySelectorAll('.summary-prs li').length);
    ok('more assistance is never reported as a personal record', n === 0, `${n} records`);
    await ctx.close();
  }
  {
    const hint = async (opts) => {
      const { ctx, page } = await open(profile(opts));
      const h = await page.evaluate(() => document.querySelector('.next-hint')?.textContent || '');
      await ctx.close();
      return h;
    };
    const kg = await hint({}), lb = await hint({ unit: 'lb' }), missed = await hint({ history: [80, [6, 6, 5]] }), none = await hint({ history: null });
    ok('progression hint suggests +2.5 kg after every target was hit', /try 82\.5 kg$/.test(kg), kg);
    ok('progression hint uses +5 lb in imperial', /try 180 lb$/.test(lb), lb);
    ok('no hint when a target was missed, or with no history', missed === '' && none === '', JSON.stringify({ missed, none }));
    // Codex review on #5: an unfinished session (1 of 3 planned sets) is not "all targets hit".
    const partial = await hint({ history: [80, [6]] });
    ok('no hint when fewer sets were logged than planned', partial === '', partial);
    // Codex review on #5: on an assisted movement, progress means LESS assistance.
    const assisted = await hint({ ex: 'assisted-pull-up', history: [40, [6, 6, 6]] });
    ok('assisted movements suggest less assistance, not more load', /try 37\.5 kg of assistance$/.test(assisted), assisted);
  }
}

// ---------- 22. Phone polish (390px): casing, plurals, titles, no squeezed buttons ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({
    version: 1, measurements: [], customExercises: [], workouts: [],
    preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' },
    routines: [{ id: 'r1', name: 'Muscle building · Full Body A', focus: 'Full body', notes: '',
      exercises: [{ exerciseId: 'barbell-bench-press', sets: 3, reps: 6, rest: 90 }] }],
  })));
  await page.reload({ waitUntil: 'networkidle' });
  const home = await page.evaluate(() => ({
    hero: document.querySelector('.hero-card h2')?.textContent || '',
    top: document.querySelector('.top-actions [data-action="start-empty"]')?.textContent.trim() }));
  ok('home hero keeps the routine name\'s casing', home.hero === 'Ready for Muscle building · Full Body A?', home.hero);
  ok('top button says Start workout when idle', home.top === 'Start workout', home.top);
  // Count rendered text lines per button: a wrapped label has text rects at 2+ heights.
  // (Height alone missed it: three lines of 10px text still fit a 40px button.)
  const squeezed = async () => page.evaluate(() => [...document.querySelectorAll('.page-intro .button')].filter((btn) => {
    const tops = new Set();
    const walk = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.textContent.trim()) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      for (const rect of r.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return tops.size > 1;
  }).map((b) => b.textContent.trim()));
  const wrapped = [];
  for (const v of ['overview', 'routines']) {
    await page.evaluate((x) => document.querySelector(`[data-view="${x}"]`).click(), v);
    await page.waitForTimeout(150);
    wrapped.push(...await squeezed());
  }
  await page.evaluate(() => document.querySelector('[data-action="start-routine"]').click());
  await page.waitForTimeout(300);
  wrapped.push(...await squeezed());
  ok('page action buttons stay on one line at 390px', wrapped.length === 0, wrapped.join(' | ') || 'none wrapped');
  const train = await page.evaluate(() => ({
    title: document.querySelector('.page-intro h1').textContent,
    banner: document.querySelector('.active-banner small').textContent,
    top: document.querySelector('.top-actions [data-action="start-empty"]').textContent.trim() }));
  ok('the active workout page is titled with the workout name', train.title === 'Muscle building · Full Body A', train.title);
  ok('one movement is "1 movement", not "1 movements"', /^1 movement · /.test(train.banner), train.banner);
  ok('top button says Resume workout during a workout', train.top === 'Resume workout', train.top);
  await ctx.close();
}

// ---------- 23. Existing users can reach setup and the plan proposal ----------
{
  const existing = (prefs = {}) => JSON.stringify({ version: 1, measurements: [], customExercises: [], workouts: [],
    preferences: { unit: 'kg', ...prefs },
    routines: [{ id: 'mine', name: 'My own routine', focus: 'Mine', notes: '', exercises: [{ exerciseId: 'barbell-bench-press', sets: 3, reps: 8, rest: 90 }] }] });
  const openWith = async (payload) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html');
    await page.evaluate((p) => localStorage.setItem('setwise-personal-v1', p), payload);
    await page.reload({ waitUntil: 'networkidle' });
    return { ctx, page };
  };
  const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  {
    const { ctx, page } = await openWith(existing());
    const st = await page.evaluate(() => ({ card: !!document.querySelector('.setup-card'), overlay: !!document.querySelector('.onboarding') }));
    ok('an existing user without setup sees the "Get a plan built for you" card (and no forced overlay)', st.card && !st.overlay, JSON.stringify(st));
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /plan built|quick questions|Build my plan|Not now|NEW/.test(x));
      ok(`setup card passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    await page.click('.setup-card [data-action="setup-plan"]');
    ok('"Build my plan" opens setup', await page.locator('.onboarding').count() > 0);
    await page.click('.ob-foot .button-primary');                       // welcome
    await page.click('.ob-foot .button-primary');                       // goal (default)
    await page.click('[data-ob-set="experience"][data-value="advanced"]');
    await page.click('.ob-foot .button-primary');
    await page.click('.ob-foot .button-primary');                       // equipment (default)
    await page.click('[data-ob-set="days"][data-value="2"]');
    await page.click('.ob-foot .button-primary');                       // days
    await page.click('.ob-foot .button-primary');                       // about you (blank)
    await page.click('.ob-foot .button-primary');                       // preview: create profile
    await page.waitForTimeout(300);
    await page.click('[data-action="install-later"]');
    const d = await stored(page);
    const names = d.routines.map((r) => r.name);
    ok('finishing keeps the user\'s own routines and adds the new plan',
       names[0] === 'My own routine' && names.length === 3 && d.preferences.experience === 'advanced' && !!d.preferences.onboardedAt, names.join(' | '));
    const toast = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|'));
    ok('the toast says existing routines are kept', /2 routines added\. Your existing routines are kept\./.test(toast), toast);
    await page.evaluate(() => document.querySelector('[data-view="overview"]').click());
    ok('the card is gone once setup is done', await page.locator('.setup-card').count() === 0);
    await ctx.close();
  }
  {
    const { ctx, page } = await openWith(existing());
    await page.click('.setup-card [data-action="setup-dismiss"]');
    await page.reload({ waitUntil: 'networkidle' });
    ok('"Not now" hides the card for good', await page.locator('.setup-card').count() === 0);
    await ctx.close();
  }
  {
    const { ctx, page } = await openWith(existing({ onboardedAt: 'x', trainView: 'list', experience: 'advanced', goal: 'strength', equipment: 'home', weeklyTarget: 4 }));
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.click('[data-action="setup-plan"]');
    const pre = [];
    for (let i = 0; i < 7; i++) {
      pre.push(await page.evaluate(() => document.querySelector('.ob-choice[aria-checked="true"]')?.dataset.value || ''));
      if (i < 6) await page.click('.ob-foot .button-primary');
    }
    ok('Settings → Redo setup opens setup with the saved answers selected',
       JSON.stringify(pre) === JSON.stringify(['', 'strength', 'advanced', 'home', '4', '', '']), JSON.stringify(pre));
    await page.click('.ob-skip');
    const d = await stored(page);
    ok('skipping a redo changes nothing', d.routines.length === 1 && d.preferences.goal === 'strength', `${d.routines.length} routines`);
    const home = await page.evaluate(() => document.querySelector('a[href="./?landing=1"]')?.textContent.trim());
    ok('Settings links to the Setwise home page', home === 'Open home page', home);
    await ctx.close();
  }
}

// ---------- 24. About you: optional body details, validation, profile, × body weight ----------
{
  const fresh = async (w = 390) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
    return { ctx, page };
  };
  const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  {
    // Everything blank: nothing about the body is saved.
    const { ctx, page } = await fresh();
    for (let i = 0; i < 7; i++) await page.click('.ob-foot .button-primary');
    await page.waitForTimeout(300);
    const d = await stored(page);
    ok('leaving About you blank saves no body details',
       d.preferences.sex === undefined && d.preferences.age === undefined && d.preferences.heightCm === undefined && d.measurements.length === 0,
       JSON.stringify({ sex: d.preferences.sex, age: d.preferences.age, h: d.preferences.heightCm, m: d.measurements.length }));
    await ctx.close();
  }
  {
    // Out-of-range values are refused with a message, and the step does not advance.
    const { ctx, page } = await fresh();
    for (let i = 0; i < 5; i++) await page.click('.ob-foot .button-primary');
    const over = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    ok('the About you step fits a 390px phone (no sideways scroll)', !over);
    await page.fill('#ob-age', '7'); await page.fill('#ob-cm', '30'); await page.fill('#ob-weight', '900');
    await page.click('.ob-foot .button-primary');
    const st = await page.evaluate(() => ({ title: document.querySelector('#ob-title').textContent, err: document.querySelector('.ob-error')?.textContent || '' }));
    ok('impossible age, height and weight are refused with a clear message',
       st.title === 'A little about you (optional)' && /Age must be/.test(st.err) && /Height must be between 100 and 250 cm/.test(st.err) && /Body weight must be between 25 and 300 kg/.test(st.err), st.err);
    // Metric entry, then switching to lb converts what was typed.
    await page.fill('#ob-age', '41'); await page.fill('#ob-cm', '175'); await page.fill('#ob-weight', '80');
    for (let i = 0; i < 5; i++) await page.click('[data-ob="back"]');
    await page.click('[data-ob-set="unit"][data-value="lb"]');
    for (let i = 0; i < 5; i++) await page.click('.ob-foot .button-primary');
    const conv = await page.evaluate(() => ({ ft: document.querySelector('#ob-ft').value, inch: document.querySelector('#ob-in').value, w: document.querySelector('#ob-weight').value, age: document.querySelector('#ob-age').value }));
    ok('switching units converts what was already typed (175 cm, 80 kg -> 5 ft 9 in, 176.4 lb)',
       conv.ft === '5' && conv.inch === '9' && conv.w === '176.4' && conv.age === '41', JSON.stringify(conv));
    await ctx.close();
  }
  {
    // Settings -> Your profile: edit, validate, persist; Body metrics shows height.
    const { ctx, page } = await fresh(1280);
    await page.click('.ob-skip');
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.waitForTimeout(200);
    await page.fill('#pf-name', 'Roro'); await page.selectOption('#pf-sex', 'female'); await page.fill('#pf-age', '29'); await page.fill('#pf-cm', '168');
    await page.click('[data-action="save-profile"]');
    await page.reload({ waitUntil: 'networkidle' });
    const p = (await stored(page)).preferences;
    ok('Settings -> Your profile saves name, sex, age and height', p.userName === 'Roro' && p.sex === 'female' && p.age === 29 && p.heightCm === 168,
       JSON.stringify({ n: p.userName, s: p.sex, a: p.age, h: p.heightCm }));
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.waitForTimeout(200);
    await page.fill('#pf-cm', '20');
    await page.click('[data-action="save-profile"]');
    const bad = await page.evaluate(() => ({ toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|'), h: JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences.heightCm }));
    ok('an impossible height in Settings is refused and nothing changes', /Height must be between/.test(bad.toast) && bad.h === 168, JSON.stringify(bad));
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /profile|Name|Sex|Age|Height|Body weight|Save profile|years|cm/.test(x));
      ok(`Your profile passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    await page.evaluate(() => document.querySelector('[data-view="body"]').click());
    await page.waitForTimeout(200);
    const bodyView = await page.evaluate(() => ({ intro: document.querySelector('.page-intro p').textContent, bmi: /\bBMI\b/i.test(document.querySelector('#app-content').textContent) }));
    ok('Body metrics shows the height (and no BMI)', /Height: 168 cm\./.test(bodyView.intro) && !bodyView.bmi, bodyView.intro);
    await ctx.close();
  }
  {
    // Redo setup pre-fills About you from the profile and the latest weigh-in.
    const { ctx, page } = await fresh(1280);
    await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], workouts: [], customExercises: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list', sex: 'female', age: 29, heightCm: 168 },
      measurements: [{ id: 'm', date: '2026-01-01', weight: 61.5, waist: 0, hip: 0, chest: 0, notes: '' }] })));
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.click('[data-action="setup-plan"]');
    for (let i = 0; i < 5; i++) await page.click('.ob-foot .button-primary');
    const pre = await page.evaluate(() => ({ sex: document.querySelector('[data-ob-set="sex"][aria-checked="true"]')?.dataset.value, age: document.querySelector('#ob-age').value, cm: document.querySelector('#ob-cm').value, w: document.querySelector('#ob-weight').value }));
    ok('Redo setup pre-fills About you', pre.sex === 'female' && pre.age === '29' && pre.cm === '168' && pre.w === '61.5', JSON.stringify(pre));
    await ctx.close();
  }
  {
    // × body weight: shown in the finish summary and records when a weigh-in exists.
    const seed = (withWeight) => JSON.stringify({ version: 1, routines: [], customExercises: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' },
      measurements: withWeight ? [{ id: 'm', date: '2026-01-01', weight: 80, waist: 0, hip: 0, chest: 0, notes: '' }] : [],
      workouts: [{ id: 'p', name: 'Past', date: '2026-01-02', startedAt: '2026-01-02T10:00:00Z', duration: 40,
        exercises: [{ exerciseId: 'barbell-bench-press', targetSets: 1, targetReps: 5, sets: [{ weight: 80, reps: 5, seconds: 0, rpe: null, type: 'working' }] }] }],
      activeWorkout: { id: 'n', name: 'Today', date: '2026-02-01', startedAt: '2026-02-01T10:00:00Z', notes: '',
        exercises: [{ exerciseId: 'barbell-bench-press', targetSets: 1, targetReps: 5, rest: 90, sets: [{ weight: 88, reps: 5, seconds: 0, rpe: '', done: true, type: 'working' }] }] } });
    const finish = async (withWeight) => {
      const { ctx, page } = await fresh(1280);
      await page.evaluate((x) => localStorage.setItem('setwise-personal-v1', x), seed(withWeight));
      await page.reload({ waitUntil: 'networkidle' });
      await page.evaluate(() => document.querySelector('[data-view="train"]').click());
      await page.click('[data-action="finish-workout"]'); await page.click('[data-action="confirm-finish"]');
      await page.waitForTimeout(400);
      const pr = await page.evaluate(() => document.querySelector('.summary-prs li')?.textContent || '');
      await page.click('[data-action="close-modal"]');
      const rec = await page.evaluate(() => [...document.querySelectorAll('.pr-item small')].map((x) => x.textContent).join('|'));
      await ctx.close();
      return { pr, rec };
    };
    const yes = await finish(true), no = await finish(false);
    ok('the summary shows the record as × body weight when a weigh-in exists', /88 kg.*1\.1× body weight/.test(yes.pr), yes.pr);
    ok('Personal records show × body weight, labelled as e1RM', /e1RM [\d.]+× body weight/.test(yes.rec), yes.rec);
    ok('without a weigh-in, no × body weight is shown', !/body weight/.test(no.pr) && !/body weight/.test(no.rec), no.pr + ' / ' + no.rec);
  }
}

// ---------- 25. Review fixes for About you / Your profile ----------
{
  const open = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html');
    await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], workouts: [], customExercises: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list', sex: 'male', demoModel: 'male', age: 30, heightCm: 168 }, measurements: [] })));
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.waitForTimeout(200);
    return { ctx, page };
  };
  const prefs = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences);
  {
    // An entry the number field cannot read must not erase the saved height.
    const { ctx, page } = await open();
    await page.focus('#pf-cm'); await page.keyboard.press('Control+A'); await page.keyboard.type('16e');
    const bad = await page.evaluate(() => document.querySelector('#pf-cm').validity.badInput);
    await page.click('[data-action="save-profile"]');
    const p = await prefs(page);
    const toast = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|'));
    ok('an unreadable number in Your profile is refused and the saved height is kept',
       bad && p.heightCm === 168 && /could not be read/.test(toast), JSON.stringify({ bad, h: p.heightCm, toast }));
    await ctx.close();
  }
  {
    // Sex in Settings drives the demo character, as in setup; unsaved edits survive a re-render.
    const { ctx, page } = await open();
    await page.selectOption('#pf-sex', 'female');
    await page.fill('#pf-age', '41');
    await page.click('[data-theme-pref="light"]');          // any other setting re-renders the page
    await page.waitForTimeout(200);
    const kept = await page.evaluate(() => ({ age: document.querySelector('#pf-age').value, sex: document.querySelector('#pf-sex').value }));
    ok('unsaved profile edits survive another setting being changed', kept.age === '41' && kept.sex === 'female', JSON.stringify(kept));
    await page.click('[data-action="save-profile"]');
    const p = await prefs(page);
    ok('choosing a sex in Settings updates the demo character like setup does', p.sex === 'female' && p.demoModel === 'female' && p.age === 41,
       JSON.stringify({ sex: p.sex, demo: p.demoModel, age: p.age }));
    await ctx.close();
  }
  {
    // Unit switching in setup: no drift on a round trip, and an invalid value is not silently dropped.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
    for (let i = 0; i < 5; i++) await page.click('.ob-foot .button-primary');
    await page.fill('#ob-cm', '175'); await page.fill('#ob-weight', '900');
    for (const u of ['lb', 'kg']) { for (let i = 0; i < 5; i++) await page.click('[data-ob="back"]'); await page.click(`[data-ob-set="unit"][data-value="${u}"]`); for (let i = 0; i < 5; i++) await page.click('.ob-foot .button-primary'); }
    const st = await page.evaluate(() => ({ cm: document.querySelector('#ob-cm').value, w: document.querySelector('#ob-weight').value }));
    ok('kg -> lb -> kg keeps 175 cm exactly (no rounding drift)', st.cm === '175', JSON.stringify(st));
    await page.click('.ob-foot .button-primary');
    const err = await page.evaluate(() => ({ title: document.querySelector('#ob-title').textContent, err: document.querySelector('.ob-error')?.textContent || '' }));
    ok('an invalid weight survives a unit switch and is still reported', err.title === 'A little about you (optional)' && /Body weight must be/.test(err.err), JSON.stringify(err));
    await ctx.close();
  }
}

// ---------- 26. Exercise history ----------
{
  const S = (w, r, t = 'working', sec = 0) => ({ weight: w, reps: r, seconds: sec, rpe: null, type: t });
  const W = (i, d, exId, sets) => ({ id: 'w' + i, name: 'S' + i, date: d, startedAt: d + 'T10:00:00Z', duration: 40, exercises: [{ exerciseId: exId, targetSets: 3, targetReps: 6, sets }] });
  const workouts = [
    W(1, '2026-10-01', 'barbell-bench-press', [S(40, 8, 'warmup'), S(70, 6), S(70, 6)]),
    W(2, '2026-10-08', 'barbell-bench-press', [S(75, 6), S(75, 5)]),
    W(3, '2026-10-15', 'barbell-bench-press', [S(82.5, 5), S(80, 8)]),
    W(4, '2026-10-02', 'plank', [S(0, 0, 'working', 45), S(0, 0, 'working', 60)]),
    W(5, '2026-10-03', 'assisted-pull-up', [S(40, 8), S(35, 6)]),
    W(6, '2026-10-04', 'push-up', [S(0, 15), S(0, 22)]),
  ];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await page.evaluate((w) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, workouts: w })), workouts);
  await page.reload({ waitUntil: 'networkidle' });
  const openEx = async (id) => {
    await page.evaluate(() => { const c = document.querySelector('[data-action="close-modal"]'); if (c) c.click(); });
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForTimeout(150);
    await page.evaluate((i) => document.querySelector(`[data-action="exercise-info"][data-id="${i}"]`).click(), id);
    await page.waitForTimeout(300);
    return page.evaluate(() => {
      const h = document.querySelector('.ex-history');
      return { sub: h.querySelector('.ex-history-sub')?.textContent || '', points: h.querySelectorAll('.chart-point').length,
               records: Object.fromEntries([...h.querySelectorAll('.ex-record')].map((r) => [r.querySelector('small').textContent, r.querySelector('strong').textContent])),
               dates: [...h.querySelectorAll('.ex-history-date')].map((d) => d.textContent),
               firstSets: [...(h.querySelector('.ex-history-sets')?.children || [])].map((x) => x.textContent),
               lastSets: [...([...h.querySelectorAll('.ex-history-sets')].at(-1)?.children || [])].map((x) => x.textContent),
               empty: h.querySelector('.data-empty')?.textContent || '' };
    });
  };
  const bench = await openEx('barbell-bench-press');
  ok('history charts best estimated 1RM per session (one point per session)', /Best estimated 1RM per session · 3 sessions/.test(bench.sub) && bench.points === 3, `${bench.sub} / ${bench.points} points`);
  ok('records: heaviest 82.5 × 5, best e1RM 101.3, best set volume 640 (80 × 8), most reps 8 × 80',
     bench.records['Heaviest weight'] === '82.5 kg × 5' && bench.records['Best estimated 1RM'] === '101.3 kg'
       && bench.records['Best set volume'] === '640 kg (80 × 8)' && bench.records['Most reps in a set'] === '8 × 80 kg', JSON.stringify(bench.records));
  ok('sessions list newest first, with every set and warm-ups marked W', /October 15/.test(bench.dates[0]) && /October 1$/.test(bench.dates.at(-1))
       && JSON.stringify(bench.firstSets) === '["82.5 × 5","80 × 8"]' && bench.lastSets[0] === 'W 40 × 8', JSON.stringify({ d: bench.dates, f: bench.firstSets, l: bench.lastSets }));
  ok('warm-ups do not count towards records', !Object.values(bench.records).some((v) => /\b40 kg/.test(v)), JSON.stringify(bench.records));
  const plank = await openEx('plank');
  ok('holds track seconds (longest hold 60 s)', /Longest hold per session/.test(plank.sub) && plank.records['Longest hold'] === '60 s' && plank.firstSets.join() === '45 s,60 s', JSON.stringify(plank));
  const assisted = await openEx('assisted-pull-up');
  ok('assisted movements track the least assistance, with no 1RM', /Least assistance \(lower is better\) per session/.test(assisted.sub) && assisted.records['Least assistance'] === '35 kg × 6' && !assisted.records['Best estimated 1RM'], JSON.stringify(assisted.records));
  const push = await openEx('push-up');
  ok('bodyweight movements track reps (most reps 22)', /Most reps in a set per session/.test(push.sub) && push.records['Most reps in a set'] === '22', JSON.stringify(push));
  const none = await openEx('barbell-row');
  ok('a movement never logged says so instead of an empty chart', /will appear here once you log one/.test(none.empty), none.empty);
  // Personal records on Progress open the history; keyboard works too.
  await page.evaluate(() => { const c = document.querySelector('[data-action="close-modal"]'); if (c) c.click(); });
  await page.evaluate(() => document.querySelector('[data-view="progress"]').click());
  await page.waitForTimeout(200);
  await page.focus('.pr-item[data-action="exercise-info"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  ok('a personal record on Progress opens that movement\'s history (keyboard too)', await page.locator('#modal-root .ex-history').count() === 1);
  ok('the history fits a 390px phone (no sideways scroll)', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await page.waitForTimeout(350);
    const f = (await contrastFailures(page)).filter((x) => /History|Sessions|session|Heaviest|estimated|volume|Most reps|× |kg|October/.test(x));
    ok(`exercise history passes WCAG AA in the ${theme} theme`, f.length === 0, f.slice(0, 3).join(' | ') || 'all text passes');
  }
  await ctx.close();
}

// ---------- 27. Exercise history: review fixes ----------
{
  const S = (w, r, t = 'working', sec = 0) => ({ weight: w, reps: r, seconds: sec, rpe: null, type: t });
  const W = (i, d, exId, sets) => ({ id: 'x' + i, name: 'S' + i, date: d, startedAt: d + 'T10:00:00Z', duration: 40, exercises: [{ exerciseId: exId, targetSets: 3, targetReps: 6, sets }] });
  const workouts = [
    // Bench: one warm-up-only day (must not count or plot as 0); weights stored as strings (old import).
    W(1, '2026-09-01', 'barbell-bench-press', [S('9', '5'), S('10', '5')]),
    W(2, '2026-09-08', 'barbell-bench-press', [S(40, 8, 'warmup')]),
    W(3, '2026-09-15', 'barbell-bench-press', [S(12, 5)]),
    // Pull-up: weighted, then bodyweight, then weighted. The bodyweight day must not plot as 0 kg.
    W(4, '2026-09-02', 'pull-up', [S(10, 5)]), W(5, '2026-09-09', 'pull-up', [S(0, 12)]), W(6, '2026-09-16', 'pull-up', [S(10, 6)]),
    // Assisted: 40, 35, then unassisted (0) -> best is "None".
    W(7, '2026-09-03', 'assisted-pull-up', [S(40, 8)]), W(8, '2026-09-10', 'assisted-pull-up', [S(35, 6)]), W(9, '2026-09-17', 'assisted-pull-up', [S(0, 3)]),
    W(10, '2026-09-04', 'plank', [S(0, 0, 'working', 60)]),
  ];
  // 8 bench sessions for the label-spacing check use another movement.
  for (let i = 0; i < 8; i++) workouts.push(W(20 + i, `2026-10-${String(1 + i * 3).padStart(2, '0')}`, 'barbell-row', [S(60 + i, 6)]));
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await page.evaluate((w) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, workouts: w })), workouts);
  await page.reload({ waitUntil: 'networkidle' });
  const openEx = async (id) => {
    await page.evaluate(() => { const c = document.querySelector('#modal-root [data-action="close-modal"]'); if (c) c.click(); });
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForTimeout(150);
    await page.evaluate((i) => document.querySelector(`[data-action="exercise-info"][data-id="${i}"]`).click(), id);
    await page.waitForTimeout(300);
    return page.evaluate(() => {
      const h = document.querySelector('.ex-history');
      return { sub: h.querySelector('.ex-history-sub')?.textContent || '',
               vals: [...h.querySelectorAll('.chart-point title')].map((t) => t.textContent),
               labels: [...h.querySelectorAll('.chart-svg > text')].map((t) => t.textContent).filter((t) => t && !/kg|s$|reps/.test(t)),
               records: Object.fromEntries([...h.querySelectorAll('.ex-record')].map((r) => [r.querySelector('small').textContent, r.querySelector('strong').textContent])),
               last: document.querySelector('#modal-root .tool-result strong')?.textContent || '' };
    });
  };
  const bench = await openEx('barbell-bench-press');
  ok('a warm-up-only day is not counted as a session or plotted', /· 2 sessions/.test(bench.sub) && bench.vals.length === 2 && !bench.vals.some((v) => /^0/.test(v)), JSON.stringify({ sub: bench.sub, vals: bench.vals }));
  ok('weights stored as text (old backups) are ranked as numbers', bench.records['Heaviest weight'] === '12 kg × 5', JSON.stringify(bench.records));
  const pull = await openEx('pull-up');
  ok('a bodyweight day does not plot as 0 kg on a weighted trend', bench && pull.vals.length === 2 && !pull.vals.some((v) => /^0/.test(v)), JSON.stringify(pull.vals));
  const asst = await openEx('assisted-pull-up');
  ok('an unassisted set is the best "Least assistance", and the chart says lower is better',
     asst.records['Least assistance'] === 'None × 3' && /lower is better/.test(asst.sub), JSON.stringify({ r: asst.records, sub: asst.sub }));
  ok('assisted "Most reps" says the weight is assistance', /8 reps \(40 kg assist\)/.test(asst.records['Most reps in a set'] || ''), asst.records['Most reps in a set']);
  const plank = await openEx('plank');
  ok('last logged performance for a hold shows seconds, not "0 kg × 0"', /60 s hold/.test(plank.last) && !/0 kg/.test(plank.last), plank.last);
  const row = await openEx('barbell-row');
  ok('with 8 sessions, date labels alternate and always include the last (no adjacent pair)',
     row.labels.filter(Boolean).length === 4 && row.labels.at(-1) !== '', JSON.stringify(row.labels));
  // Keyboard: opening from a record moves focus into the dialog.
  await page.evaluate(() => { const c = document.querySelector('#modal-root [data-action="close-modal"]'); if (c) c.click(); });
  await page.evaluate(() => document.querySelector('[data-view="progress"]').click());
  await page.waitForTimeout(200);
  await page.focus('.pr-item[data-action="exercise-info"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  ok('opening a record from the keyboard moves focus into the dialog', await page.evaluate(() => !!document.activeElement.closest('#modal-root')));
  await ctx.close();
}

// ---------- 28. Reorder exercises and supersets ----------
{
  const ex = (id) => ({ exerciseId: id, targetSets: 1, targetReps: 10, rest: 60, sets: [{ weight: 20, reps: 10, seconds: 0, rpe: '', done: false, type: 'working' }] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.clock.install({ time: Date.parse('2026-12-10T10:00:00Z') });
  await page.goto(BASE + '/app.html');
  await page.evaluate((a) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
    preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, activeWorkout: { id: 'a', name: 'Arms', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: a } })),
    [ex('barbell-bench-press'), ex('dumbbell-biceps-curl'), ex('cable-triceps-pushdown')]);
  await page.reload();
  await page.clock.runFor(500);
  await page.evaluate(() => document.querySelector('[data-view="train"]').click());
  await page.clock.runFor(300);
  const order = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.exercises.map((e) => e.exerciseId.split('-')[1] + (e.superset ? '*' : '')));
  const labels = () => page.evaluate(() => [...document.querySelectorAll('.superset-tag')].map((t) => t.textContent));
  await page.click('[data-action="move-ex"][data-dir="up"][data-ex="cable-triceps-pushdown"]');
  ok('Move up reorders the workout', JSON.stringify(await order()) === '["bench","biceps","triceps"]'.replace('"biceps","triceps"', '"triceps","biceps"'), JSON.stringify(await order()));
  ok('the first exercise cannot move up and the last cannot move down',
     await page.evaluate(() => document.querySelector('[data-action="move-ex"][data-dir="up"][data-ex="barbell-bench-press"]').disabled && document.querySelector('[data-action="move-ex"][data-dir="down"][data-ex="dumbbell-biceps-curl"]').disabled));
  await page.reload(); await page.clock.runFor(500);
  await page.evaluate(() => document.querySelector('[data-view="train"]').click()); await page.clock.runFor(300);
  ok('the new order survives a reload', JSON.stringify(await order()) === '["bench","triceps","biceps"]', JSON.stringify(await order()));
  // Superset triceps + biceps.
  await page.click('[data-action="superset-next"][data-ex="cable-triceps-pushdown"]');
  ok('Superset with next links the pair and labels them A1 / A2', JSON.stringify(await order()) === '["bench","triceps*","biceps*"]'
     && JSON.stringify(await labels()) === '["Superset A1 · go straight to the next","Superset A2 · rest after this"]', JSON.stringify({ o: await order(), l: await labels() }));
  const restRunning = () => page.evaluate(() => document.querySelector('#rest-clock').classList.contains('active'));
  await page.click('[data-action="toggle-set"][data-ex="cable-triceps-pushdown"]'); await page.clock.runFor(1500);
  const afterFirst = await restRunning();
  await page.click('[data-action="toggle-set"][data-ex="dumbbell-biceps-curl"]'); await page.clock.runFor(1500);
  const afterLast = await restRunning();
  ok('in a superset, rest starts only after the last exercise of the group', afterFirst === false && afterLast === true, JSON.stringify({ afterFirst, afterLast }));
  // Moving an exercise out of its group unlinks it (and the lone partner).
  await page.click('[data-action="move-ex"][data-dir="up"][data-ex="cable-triceps-pushdown"]');
  ok('moving an exercise out of its superset breaks the link', JSON.stringify(await order()) === '["triceps","bench","biceps"]', JSON.stringify(await order()));
  // Link again, save as routine, start it: order and superset come back.
  await page.click('[data-action="superset-next"][data-ex="barbell-bench-press"]');
  await page.click('[data-action="superset-unlink"][data-ex="dumbbell-biceps-curl"]');
  ok('Unlink superset removes the pairing', JSON.stringify(await order()) === '["triceps","bench","biceps"]', JSON.stringify(await order()));
  await page.click('[data-action="superset-next"][data-ex="barbell-bench-press"]');
  await page.click('[data-action="save-workout-routine"]');
  await page.fill('#routine-form [name="name"]', 'Arms SS');
  await page.click('[data-action="save-routine"]');
  await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('setwise-personal-v1')); d.activeWorkout = null; localStorage.setItem('setwise-personal-v1', JSON.stringify(d)); });
  await page.reload(); await page.clock.runFor(500);
  const routineId = await page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).routines.find((r) => r.name === 'Arms SS').id);
  await page.evaluate((rid) => { document.querySelector('[data-view="routines"]').click(); }, routineId);
  await page.clock.runFor(200);
  await page.evaluate((rid) => document.querySelector(`[data-action="start-routine"][data-id="${rid}"]`).click(), routineId);
  await page.clock.runFor(300);
  ok('save as routine, then start it: the order and superset come back', JSON.stringify(await order()) === '["triceps","bench*","biceps*"]', JSON.stringify(await order()));
  ok('reorder and superset buttons have descriptive labels', await page.evaluate(() =>
     !!document.querySelector('[aria-label="Move Barbell Bench Press up"]') && !!document.querySelector('[aria-label="Remove Barbell Bench Press from its superset"]')));
  ok('the workout with a superset fits a 390px phone', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await page.clock.runFor(400);
    const f = (await contrastFailures(page)).filter((x) => /Superset|Unlink|↑|↓/.test(x));
    ok(`superset labels and buttons pass WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
  }
  await ctx.close();
}

// ---------- 29. Reorder/superset target the card clicked when an exercise repeats ----------
{
  const ex = (id, w) => ({ exerciseId: id, targetSets: 1, targetReps: 10, rest: 60, sets: [{ weight: w, reps: 10, seconds: 0, rpe: '', done: false, type: 'working' }] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html');
  await page.evaluate((a) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
    preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, activeWorkout: { id: 'a', name: 'Dup', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: a } })),
    [ex('barbell-bench-press', 60), ex('dumbbell-biceps-curl', 12), ex('barbell-bench-press', 80)]);
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => document.querySelector('[data-view="train"]').click());
  await page.waitForTimeout(200);
  const order = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.exercises.map((e) => e.exerciseId.split('-')[1] + e.sets[0].weight + (e.superset ? '*' : '')));
  await page.click('[data-action="move-ex"][data-dir="up"][data-idx="2"]');
  ok('with the same exercise twice, Move up moves the card that was clicked', JSON.stringify(await order()) === '["bench60","bench80","biceps12"]', JSON.stringify(await order()));
  await page.click('[data-action="superset-next"][data-idx="1"]');
  ok('with the same exercise twice, Superset with next links the card that was clicked', JSON.stringify(await order()) === '["bench60","bench80*","biceps12*"]', JSON.stringify(await order()));
  await ctx.close();
}

// ---------- 30. Repeated exercises: set actions hit the card used; plate loader ----------
{
  const S = (w, t = 'working') => ({ weight: w, reps: 0, seconds: 0, rpe: '', done: false, type: t });
  const ex = (id, sets) => ({ exerciseId: id, targetSets: sets.length, targetReps: 6, rest: 90, sets });
  const open = async (exercises, prefs = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html');
    await page.evaluate(([a, pr]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list', ...pr }, activeWorkout: { id: 'a', name: 'W', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: a } })), [exercises, prefs]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.waitForTimeout(200);
    return { ctx, page };
  };
  const aw = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.exercises);
  {
    const { ctx, page } = await open([ex('barbell-bench-press', [S(60)]), ex('dumbbell-biceps-curl', [S(12)]), ex('barbell-bench-press', [S(80)])]);
    await page.click('[data-action="toggle-set"][data-idx="2"]');
    let a = await aw(page);
    ok('ticking a set on the second copy of an exercise ticks that copy', a[2].sets[0].done === true && a[0].sets[0].done === false, JSON.stringify(a.map((x) => x.sets[0].done)));
    await page.fill('[data-set-field="weight"][data-idx="2"][data-set="0"]', '85');
    a = await aw(page);
    ok('typing a load on the second copy changes that copy', a[2].sets[0].weight === 85 && a[0].sets[0].weight === 60, JSON.stringify(a.map((x) => x.sets[0].weight)));
    await page.click('[data-action="add-set"][data-idx="2"]');
    a = await aw(page);
    ok('adding a set to the second copy adds it there', a[2].sets.length === 2 && a[0].sets.length === 1, JSON.stringify(a.map((x) => x.sets.length)));
    await page.click('[data-action="remove-workout-exercise"][data-idx="2"]');
    a = await aw(page);
    ok('removing the second copy keeps the first', a.length === 2 && a[0].exerciseId === 'barbell-bench-press' && a[0].sets[0].weight === 60, JSON.stringify(a.map((x) => x.exerciseId)));
    await ctx.close();
  }
  {
    const { ctx, page } = await open([ex('barbell-bench-press', [S(40, 'warmup'), S(82.5), S(81)]), ex('dumbbell-biceps-curl', [S(12)])]);
    const line = () => page.evaluate(() => ({ text: document.querySelector('#plates-0 small').textContent, plates: [...document.querySelectorAll('#plates-0 .plate')].map((p) => p.textContent), short: document.querySelector('#plates-0 .plate-short')?.textContent || '' }));
    let l = await line();
    ok('a barbell exercise shows the plates for the next set (82.5 kg = 20 kg bar + 25, 5, 1.25 per side)',
       /Set 1 · 82\.5 kg = 20 kg bar/.test(l.text) && JSON.stringify(l.plates) === '["25","5","1.25"]', JSON.stringify(l));
    ok('non-barbell exercises have no plate line', !(await page.$('#plates-1')));
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /^"\d+:\d\d"/.test(x));
      ok(`the workout and rest clocks pass WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'clocks pass');
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.focus('[data-set-field="weight"][data-idx="0"][data-set="0"]');
    l = await line();
    ok('focusing a set shows that set\'s plates (warm-up 40 kg: 10 per side)', /Warm-up · 40 kg/.test(l.text) && JSON.stringify(l.plates) === '["10"]', JSON.stringify(l));
    await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '81');
    l = await line();
    ok('a load that cannot be made exactly names the nearest loads below and above (81 kg: 80 or 82.5)', /Nearest: 80 kg \(1 kg under\) or 82\.5 kg \(1\.5 kg over\)/.test(l.short), JSON.stringify(l));
    await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '82');
    l = await line();
    ok('82 kg is shown as 0.5 kg under 82.5 kg, not just "closest 80 kg"', /Nearest: 80 kg \(2 kg under\) or 82\.5 kg \(0\.5 kg over\)/.test(l.short), JSON.stringify(l));
    const t0 = Date.now();
    await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '1e20');
    l = await line();
    ok('an absurd load (1e20) does not freeze the app', /too heavy to show plates/.test(l.text) && Date.now() - t0 < 5000, JSON.stringify(l));
    await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '300');
    l = await line();
    ok('a heavy real load still works (300 kg: 140 per side)', JSON.stringify(l.plates) === '["25","25","25","25","25","15"]', JSON.stringify(l));
    await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '15');
    l = await line();
    ok('a load below the bar says so', /less than the 20 kg bar/.test(l.text), l.text);
    for (const theme of ['dark', 'light']) {
      await page.fill('[data-set-field="weight"][data-idx="0"][data-set="2"]', '82.5');
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /bar|per side|Set 1|Warm-up|Closest|^"?(25|5|1\.25)/.test(x));
      ok(`the plate line passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    await ctx.close();
  }
  {
    // Imperial, and the bar weight from Settings (used by the calculator too).
    const { ctx, page } = await open([ex('barbell-bench-press', [S(225 / 2.2046226218)])], { unit: 'lb' });
    let l = await page.evaluate(() => [...document.querySelectorAll('#plates-0 .plate')].map((p) => p.textContent));
    ok('in lb, 225 = 45 lb bar + 45 + 45 per side', JSON.stringify(l) === '["45","45"]', JSON.stringify(l));
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(200);
    await page.selectOption('[data-pref-bar]', '35');
    await page.evaluate(() => document.querySelector('[data-view="train"]').click()); await page.waitForTimeout(200);
    const t = await page.evaluate(() => document.querySelector('#plates-0 small').textContent);
    ok('the bar weight set in Settings is used (35 lb bar)', /= 35 lb bar/.test(t), t);
    await page.evaluate(() => document.querySelector('[data-view="tools"]').click()); await page.waitForTimeout(200);
    ok('the plate calculator starts from that bar weight', (await page.inputValue('#bar-weight')) === '35');
    await page.fill('#plate-target', '1e20'); await page.waitForTimeout(150);
    ok('the plate calculator refuses an absurd target instead of freezing', /Too heavy/.test(await page.textContent('#plate-output')));
    ok('the workout fits a 390px phone with the plate line', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
    await ctx.close();
  }
}

// ---------- 31. Weekly muscle volume ----------
{
  const day = (n) => { const x = new Date(); x.setDate(x.getDate() - n); return x.toISOString().slice(0, 10); };
  const today = (new Date().getDay() + 6) % 7; // days since Monday
  const W = (ago, ex) => ({ id: 'w' + ago + ex[0][0], name: 'S', date: day(ago), startedAt: day(ago) + 'T09:00:00Z', duration: 50,
    exercises: ex.map(([id, sets]) => ({ exerciseId: id, sets: sets.map((t) => ({ weight: 60, reps: t === 'z' ? 0 : 8, seconds: 0, type: t === 'w' ? 'warmup' : 'working' })) })) });
  const seed = (workouts, extra = {}) => ({ version: 1, routines: [], customExercises: [], measurements: [], preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, workouts, ...extra });
  const open = async (data) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(BASE + '/app.html');
    await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="progress"]').click());
    await page.waitForTimeout(250);
    return { ctx, page, errs };
  };
  const rows = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#volume-panel .vol-row')].map((r) => [r.dataset.id, parseInt(r.querySelector('.vol-n').textContent, 10)])));
  const data = seed([
    W(0, [['barbell-bench-press', ['w', 'x', 'x', 'x']], ['dumbbell-biceps-curl', ['x', 'x', 'z']], ['barbell-back-squat', ['x', 'x', 'x', 'x']], ['my-hip-thrust', ['x', 'x']]]),
    W(today + 2, [['barbell-bench-press', ['x', 'x']], ['barbell-row', ['x', 'x', 'x']]]),
    W(today + 9, [['barbell-bench-press', ['x']]]),
  ], { customExercises: [{ id: 'my-hip-thrust', name: 'My Hip Thrust', muscle: 'Glutes', equipment: 'Barbell', kind: 'Compound', instructions: '', custom: true }] });
  {
    const { ctx, page, errs } = await open(data);
    let r = await rows(page);
    ok('muscle volume counts completed working sets this week (warm-ups and empty sets excluded)', r.Chest === 3 && r.Biceps === 2 && r.Quads === 4, JSON.stringify(r));
    ok('a custom exercise counts under its own muscle group', r.Glutes === 2, JSON.stringify(r));
    ok('last week\'s sets are not counted in "This week"; untrained groups show 0 sets', r.Back === 0 && r.Hamstrings === 0, JSON.stringify(r));
    const map = await page.evaluate(() => [...new Set([...document.querySelectorAll('#volume-panel svg .bm-on')].map((x) => x.dataset.muscle))].sort());
    ok('the body map shades only the trained muscle groups', JSON.stringify(map) === '["Biceps","Chest","Glutes","Quads"]', JSON.stringify(map));
    await page.click('#volume-panel [data-action="vol-week"][data-id="1"]');
    r = await rows(page);
    ok('"Last week" shows last week\'s sets', r.Chest === 2 && r.Back === 3 && r.Quads === 0, JSON.stringify(r));
    ok('the week buttons say which week is shown', (await page.getAttribute('#volume-panel [data-action="vol-week"][data-id="1"]', 'aria-pressed')) === 'true');
    await page.click('#volume-panel [data-action="vol-week"][data-id="0"]');
    await page.click('#volume-panel [data-action="vol-muscle"][data-id="Chest"]');
    const trend = await page.textContent('#volume-panel .vol-trend');
    ok('selecting a muscle shows its 4-week trend, oldest first (Chest: 0 → 1 → 2 → 3)', /Chest · last 4 weeks, oldest first: 0 → 1 → 2 → 3 sets/.test(trend), trend);
    ok('the selected muscle is marked for screen readers', (await page.getAttribute('#volume-panel [data-id="Chest"]', 'aria-pressed')) === 'true');
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /Muscle volume|sets|Front|Back|This week|Last week|warm-ups|oldest first/.test(x));
      ok(`the muscle volume card passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    ok('the muscle volume card fits a 390px phone', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
    ok('the progress page has no errors with muscle volume', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
  {
    const { ctx, page, errs } = await open(seed([]));
    const t = await page.textContent('#volume-panel');
    ok('with no workouts the card asks you to log one', /Log a workout to see your weekly volume/.test(t) && errs.length === 0, t.slice(0, 120));
    await ctx.close();
  }
  {
    // A RepDB catalog exercise: it loads after the page renders, so the card must refresh.
    const { ctx, page } = await open(seed([]));
    await page.evaluate(() => document.querySelector('[data-view="exercises"]').click());
    await page.waitForFunction(() => document.querySelector('.howto-button[data-id^="repdb-"]'), null, { timeout: 15000 });
    const cat = await page.evaluate(() => { const b = [...document.querySelectorAll('.howto-button[data-id^="repdb-"]')].find((x) => x.closest('.exercise-card').querySelector('.muscle-chip').textContent !== 'Other'); return { id: b.dataset.id, muscle: b.closest('.exercise-card').querySelector('.muscle-chip').textContent }; });
    await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), seed([W(0, [[cat.id, ['x', 'x', 'x', 'x', 'x']]])]));
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="progress"]').click());
    await page.waitForTimeout(1500);
    const r = await rows(page);
    ok('a catalog exercise counts under its catalog muscle group once the catalog loads', r[cat.muscle] === 5 && !r.Other, JSON.stringify({ cat, r }));
    await ctx.close();
  }
  {
    // Finish summary lists the muscles worked.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/app.html');
    const S = (t, reps = 8) => ({ weight: 60, reps, seconds: 0, rpe: '', done: true, type: t });
    await page.evaluate((a) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, activeWorkout: { id: 'a', name: 'W', date: new Date().toISOString().slice(0, 10), startedAt: new Date().toISOString(), notes: '', exercises: a } })),
      [{ exerciseId: 'barbell-bench-press', targetSets: 3, targetReps: 8, rest: 90, sets: [S('warmup'), S('working'), S('working'), S('working')] },
       { exerciseId: 'cable-triceps-pushdown', targetSets: 2, targetReps: 12, rest: 60, sets: [S('working'), S('working', 0)] }]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="train"]').click()); await page.waitForTimeout(200);
    await page.click('[data-action="finish-workout"]');
    await page.click('[data-action="confirm-finish"]');
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => document.querySelector('.summary-muscles')?.textContent || '');
    ok('the workout summary lists the muscles worked (Chest 3 · Triceps 1)', /Muscles worked: Chest 3 · Triceps 1$/.test(m), m);
    await ctx.close();
  }
}

// ---------- 32. Swap an exercise during a workout ----------
{
  const S = (w, reps = 0, t = 'working') => ({ weight: w, reps, seconds: 0, rpe: '', done: reps > 0, type: t });
  const ex = (id, sets) => ({ exerciseId: id, targetSets: sets.length, targetReps: 8, rest: 90, sets });
  const open = async (exercises, prefs = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(BASE + '/app.html');
    await page.evaluate(([a, pr]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
      preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list', ...pr }, activeWorkout: { id: 'a', name: 'W', date: '2026-12-14', startedAt: new Date().toISOString(), notes: '', exercises: a } })), [exercises, prefs]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.waitForTimeout(200);
    return { ctx, page, errs };
  };
  const aw = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.exercises);
  const options = (page) => page.evaluate(() => [...document.querySelectorAll('#swap-list [data-action="swap-choice"]')].map((b) => ({ id: b.dataset.id, sub: b.querySelector('small').textContent })));
  {
    const { ctx, page, errs } = await open([ex('barbell-bench-press', [S(60, 8), S(60)]), ex('dumbbell-biceps-curl', [S(12)]), ex('barbell-bench-press', [S(40, 0, 'warmup'), S(80)])]);
    await page.click('[data-action="swap-ex"][data-idx="2"]');
    let o = await options(page);
    ok('Swap lists only other exercises for the same muscle group', o.length > 2 && o.every((x) => /^Chest ·/.test(x.sub)) && !o.some((x) => x.id === 'barbell-bench-press'), JSON.stringify(o.slice(0, 4)));
    ok('in a gym setup, exercises with the same equipment come first', /Barbell$/.test(o[0].sub), JSON.stringify(o.slice(0, 3)));
    const pick = o.find((x) => x.id !== 'barbell-bench-press').id;
    await page.click(`#swap-list [data-id="${pick}"]`);
    const a = await aw(page);
    ok('swapping the second copy changes only that card', a[2].exerciseId === pick && a[0].exerciseId === 'barbell-bench-press' && a[1].exerciseId === 'dumbbell-biceps-curl', JSON.stringify(a.map((x) => x.exerciseId)));
    ok('the swap keeps the planned sets, set types and rest', a[2].sets.length === 2 && a[2].sets[0].type === 'warmup' && a[2].rest === 90 && a[2].targetReps === 8, JSON.stringify(a[2]));
    ok('the swap clears the old exercise\'s logged values', a[2].sets.every((x) => !x.reps && !x.done), JSON.stringify(a[2].sets));
    ok('the first copy keeps its logged set', a[0].sets[0].reps === 8 && a[0].sets[0].done === true);
    await page.click('[data-action="swap-ex"][data-idx="0"]');
    const note = await page.textContent('.swap-note');
    ok('swapping a card with logged sets warns they will be cleared', /1 logged set on this card will be cleared/.test(note), note);
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /Swap|exercises|first|cleared|Chest ·|Barbell|Dumbbell|Machine|Cable/.test(x));
      ok(`the swap picker passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    ok('the swap picker fits a 390px phone', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
    ok('swapping causes no page errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
  {
    const { ctx, page } = await open([ex('barbell-back-squat', [S(100)])], { equipment: 'home' });
    await page.click('[data-action="swap-ex"][data-idx="0"]');
    const o = await options(page);
    const firstNonHome = o.findIndex((x) => !/· (Dumbbell|Bodyweight|Kettlebell|Band)$/.test(x.sub));
    const lastHome = o.map((x) => /· (Dumbbell|Bodyweight|Kettlebell|Band)$/.test(x.sub)).lastIndexOf(true);
    ok('with home equipment, dumbbell and bodyweight options come first', o.length > 1 && lastHome >= 0 && (firstNonHome === -1 || lastHome < firstNonHome), JSON.stringify(o.map((x) => x.sub)));
    ok('the swap picker says home equipment is listed first', /home equipment first/.test(await page.textContent('.swap-note')));
    await ctx.close();
  }
  {
    // Warm-ups start empty; working sets take the last session's working loads in order.
    const { ctx, page, errs } = await open([ex('barbell-bench-press', [S(20, 0, 'warmup'), S(0), S(0), S(0)])]);
    await page.click('[data-action="swap-ex"][data-idx="0"]');
    const to = (await options(page))[0].id;
    await page.evaluate((id) => { const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
      d.workouts = [{ id: 'old', name: 'Old', date: '2026-12-01', startedAt: '2026-12-01T10:00:00Z', exercises: [{ exerciseId: id, sets: [{ weight: 30, reps: 10, type: 'warmup' }, { weight: 50, reps: 8, type: 'working' }, { weight: 60, reps: 8, type: 'working' }, { weight: 70, reps: 6, type: 'working' }] }] }];
      localStorage.setItem('setwise-personal-v1', JSON.stringify(d)); }, to);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.waitForTimeout(200);
    await page.click('[data-action="swap-ex"][data-idx="0"]');
    await page.click(`#swap-list [data-id="${to}"]`);
    const w = (await aw(page))[0].sets.map((x) => x.type + ':' + x.weight).join(',');
    ok('after a swap, warm-ups start empty and working sets get last time\'s working loads in order', w === 'warmup:0,working:50,working:60,working:70', w);
    ok('the warm-up swap causes no page errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
  {
    // A timed hold swapped for a rep exercise gets a rep target, and the reverse.
    const { ctx, page } = await open([{ ...ex('plank', [S(0)]), targetReps: 30 }]);
    await page.click('[data-action="swap-ex"][data-idx="0"]');
    const o = await options(page);
    const reps = o.find((x) => x.id !== 'plank' && !/plank|hold|side/i.test(x.id));
    if (reps) {
      await page.click(`#swap-list [data-id="${reps.id}"]`);
      const kind = await page.evaluate((id) => document.querySelector('.trainer-exercise small')?.textContent || '', reps.id);
      ok('swapping a hold for a rep exercise switches the target to reps', /× 8 reps/.test(kind), kind);
    } else ok('swapping a hold for a rep exercise switches the target to reps', false, JSON.stringify(o));
    await ctx.close();
  }
}

// ---------- 33. Export workouts as CSV ----------
{
  const open = async (data) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(BASE + '/app.html');
    await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], measurements: [], activeWorkout: null, ...d })), data);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
    await page.waitForTimeout(200);
    return { ctx, page, errs };
  };
  const grab = async (page) => {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export-csv"]')]);
    const fs = await import('node:fs');
    return { name: dl.suggestedFilename(), text: fs.readFileSync(await dl.path(), 'utf8') };
  };
  const data = (unit) => ({
    preferences: { unit, onboardedAt: 'x', trainView: 'list' },
    customExercises: [{ id: 'evil', name: '=1+2', muscle: 'Chest', equipment: 'Dumbbell', kind: 'Reps', instructions: '', custom: true }],
    workouts: [
      { id: 'w2', name: 'Later', date: '2026-12-10', startedAt: '2026-12-10T10:00:00Z', exercises: [{ exerciseId: 'evil', sets: [{ weight: 10, reps: 12, seconds: 0, rpe: null, type: 'working' }] }] },
      { id: 'w1', name: 'Push, "heavy" day', date: '2026-12-01', startedAt: '2026-12-01T10:00:00Z', exercises: [{ exerciseId: 'barbell-bench-press', sets: [{ weight: 40, reps: 10, seconds: 0, rpe: null, type: 'warmup' }, { weight: 100, reps: 5, seconds: 0, rpe: 8.5, type: 'working' }] }] },
    ],
  });
  {
    const { ctx, page, errs } = await open(data('kg'));
    const reqs = []; page.on('request', (r) => reqs.push(r.url()));
    const { name, text } = await grab(page);
    const lines = text.replace(/^﻿/, '').split('\r\n').filter(Boolean);
    ok('the CSV starts with a UTF-8 BOM and uses CRLF line endings', text.startsWith('﻿') && text.includes('\r\n') && !/[^\r]\n/.test(text), JSON.stringify(text.slice(0, 40)));
    ok('the CSV is named setwise-workouts-<date>.csv', /^setwise-workouts-\d{4}-\d{2}-\d{2}\.csv$/.test(name), name);
    ok('the CSV header lists the columns with the weight unit', lines[0] === '"Date","Workout","Exercise","Muscle","Set","Set type","Weight (kg)","Reps","Seconds","RPE"', lines[0]);
    ok('the CSV has one row per saved set, oldest workout first', lines.length === 4 && lines[1].startsWith('"2026-12-01"') && lines[3].startsWith('"2026-12-10"'), lines.join(' | '));
    ok('a workout name with a comma and quote marks is quoted per RFC 4180', lines[1].includes(',"Push, ""heavy"" day",'), lines[1]);
    ok('warm-up and working sets are labelled, with set numbers per exercise', /,1,"Warm-up",40,10,0,$/.test(lines[1]) && /,2,"Working",100,5,0,8\.5$/.test(lines[2]), lines[1] + ' | ' + lines[2]);
    ok('a name that starts like a formula is exported as text', lines[3].includes(',"\'=1+2",'), lines[3]);
    ok('exporting the CSV sends no network request', !reqs.some((u) => !u.startsWith('blob:') && !u.startsWith(BASE)), reqs.join(' | ') || 'none');
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(350);
      const f = (await contrastFailures(page)).filter((x) => /CSV|spreadsheets/.test(x));
      ok(`the CSV export row passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
    }
    ok('the settings page with the CSV row fits a 390px phone', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
    ok('the CSV export causes no page errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
  {
    const { ctx, page } = await open(data('lb'));
    const lines = (await grab(page)).text.replace(/^﻿/, '').split('\r\n');
    ok('with lb selected, the CSV converts weights to pounds', lines[0].includes('"Weight (lb)"') && /,"Working",220\.46,5,/.test(lines[2]), lines[2]);
    await ctx.close();
  }
  {
    const { ctx, page } = await open({ preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, customExercises: [], workouts: [] });
    let downloaded = false; page.on('download', () => { downloaded = true; });
    await page.click('[data-action="export-csv"]');
    await page.waitForTimeout(400);
    const toast = await page.evaluate(() => document.body.innerText);
    ok('with no saved workouts, the CSV export explains why and downloads nothing', !downloaded && /No saved workouts to export yet\./.test(toast));
    await ctx.close();
  }
}

// ---------- 34. Progress photos (IndexedDB, on this device, in backups) ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE + '/app.html');
  await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [], activeWorkout: null, preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' } })));
  await page.reload({ waitUntil: 'networkidle' });
  // Test images made in the browser: a large PNG, and a JPEG with an EXIF block carrying a marker.
  const imgs = await page.evaluate(async () => {
    const make = (w, h, type, color) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, w, h); g.fillStyle = '#fff'; g.fillRect(w / 4, h / 4, w / 2, h / 2); return c.toDataURL(type).split(',')[1]; };
    return { png: make(2000, 1500, 'image/png', '#3a6'), jpg: make(600, 900, 'image/jpeg', '#a63') };
  });
  const png = Buffer.from(imgs.png, 'base64');
  const jpg0 = Buffer.from(imgs.jpg, 'base64');
  const tiff = Buffer.concat([
    Buffer.from([0x45, 0x78, 0x69, 0x66, 0, 0]), // "Exif\0\0"
    Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]), // big-endian TIFF header, empty IFD
    Buffer.from('SETWISEGPSMARK', 'latin1'),
  ]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (tiff.length + 2) >> 8, (tiff.length + 2) & 255]), tiff]);
  const jpg = Buffer.concat([jpg0.subarray(0, 2), app1, jpg0.subarray(2)]);
  const stored = () => page.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('setwise-photos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
    r.onsuccess = () => {
      const q = r.result.transaction('photos').objectStore('photos').getAll();
      q.onsuccess = async () => {
        const out = [];
        for (const p of q.result) {
          const t = new TextDecoder('latin1').decode(await p.blob.arrayBuffer());
          out.push({ id: p.id, date: p.date, w: p.w, h: p.h, type: p.blob.type, exif: t.includes('Exif') || t.includes('SETWISEGPSMARK') });
        }
        r.result.close(); res(out);
      };
    };
  }));
  await page.evaluate(() => document.querySelector('[data-view="body"]').click());
  await page.waitForSelector('#photo-panel');
  await page.waitForTimeout(300);
  ok('the Body page shows an empty progress photos panel', /No photos yet/.test(await page.textContent('#photo-grid')));
  ok('the photos panel says photos stay on this device and are in backups', /stay on this device and are included in your backup file/.test(await page.textContent('#photo-panel')));
  const reqs = []; const onReq = (r) => reqs.push(r.url()); page.on('request', onReq);
  await page.fill('#photo-date', '2026-11-01');
  await page.setInputFiles('#photo-file', { name: 'big.png', mimeType: 'image/png', buffer: png });
  await page.click('#photo-form [type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  await page.fill('#photo-date', '2026-12-01');
  await page.setInputFiles('#photo-file', { name: 'gps.jpg', mimeType: 'image/jpeg', buffer: jpg });
  await page.click('#photo-form [type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 2);
  page.off('request', onReq);
  let st = await stored();
  const big = st.find((x) => x.date === '2026-11-01'), gps = st.find((x) => x.date === '2026-12-01');
  ok('the test JPEG really carries the EXIF marker before upload', jpg.includes(Buffer.from('SETWISEGPSMARK', 'latin1')));
  ok('a large photo is scaled down to 1080 px on its long side and saved as JPEG', !!big && big.w === 1080 && big.h === 810 && big.type === 'image/jpeg', JSON.stringify(big));
  ok('a smaller photo keeps its size', !!gps && gps.w === 600 && gps.h === 900, JSON.stringify(gps));
  ok('saved photos carry no EXIF metadata (GPS location is dropped)', st.length === 2 && st.every((x) => !x.exif), JSON.stringify(st));
  ok('adding photos sends nothing off the device', !reqs.some((u) => !u.startsWith('blob:') && !u.startsWith('data:') && !u.startsWith(BASE)), reqs.filter((u) => !u.startsWith(BASE)).join(' | ') || 'none');
  ok('the newest photo is listed first', /Dec/.test(await page.textContent('#photo-grid .photo-card:first-child .photo-date')));
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => document.querySelector('[data-view="body"]').click());
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 2);
  ok('photos are still there after a reload', (await page.$$('#photo-grid img')).length === 2);
  await page.waitForFunction(() => [...document.querySelectorAll('#photo-grid img')].every((i) => i.complete));
  ok('the saved photos display', await page.evaluate(() => [...document.querySelectorAll('#photo-grid img')].every((i) => i.naturalWidth > 0)));
  const ids = st.map((x) => x.id);
  await page.click(`[data-action="photo-compare"][data-id="${gps.id}"]`);
  await page.waitForTimeout(150);
  ok('picking one photo asks for a second', /Pick one more photo/.test(await page.textContent('#photo-compare')));
  await page.click(`[data-action="photo-compare"][data-id="${big.id}"]`);
  await page.waitForFunction(() => document.querySelectorAll('#photo-compare img').length === 2);
  const cmp = await page.evaluate(() => [...document.querySelectorAll('#photo-compare figcaption')].map((x) => x.textContent));
  ok('two photos are compared side by side, older first', cmp.length === 2 && /Nov/.test(cmp[0]) && /Dec/.test(cmp[1]), JSON.stringify(cmp));
  ok('the compare buttons report their state', (await page.getAttribute(`[data-action="photo-compare"][data-id="${big.id}"]`, 'aria-pressed')) === 'true');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#photo-grid .photo-card:first-child a.photo-button')]);
  ok('a photo can be saved as a JPEG file', /^setwise-photo-2026-12-01\.jpg$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await page.waitForTimeout(350);
    const f = (await contrastFailures(page)).filter((x) => /photo|Photo|Compar|Save|Delete|Clear|Nov|Dec|→/.test(x));
    ok(`the photos panel passes WCAG AA in the ${theme} theme`, f.length === 0, f.join(' | ') || 'all text passes');
  }
  ok('the photos panel fits a 390px phone', !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
  await page.click(`[data-action="photo-delete"][data-id="${gps.id}"]`);
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  st = await stored();
  ok('deleting a photo removes only that photo and ends the comparison', st.length === 1 && st[0].id === big.id && (await page.$$('#photo-compare img')).length === 0, JSON.stringify(st.map((x) => x.date)));
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(200);
  ok('Clear all local data says it includes progress photos', /progress photos/.test(await page.textContent('.settings-danger')));
  await page.click('[data-action="reset-data"]');
  await page.waitForTimeout(400);
  st = await stored();
  ok('Clear all local data also deletes progress photos', st.length === 0, JSON.stringify(st));
  ok('progress photos cause no page errors', errs.length === 0, errs.join(' | '));
  ok('progress photo ids are unique', new Set(ids).size === ids.length);
  await ctx.close();
}

// ---------- 35. Progress photos: preview isolation and clearing during a save ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  page.on('dialog', (d) => d.accept());
  const seed = () => page.evaluate(() => localStorage.setItem(location.search.includes('demo=1') ? 'setwise-demo-v1' : 'setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [], activeWorkout: null, preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' } })));
  const count = (db) => page.evaluate((name) => new Promise((res) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' }); r.onsuccess = () => { const q = r.result.transaction('photos').objectStore('photos').count(); q.onsuccess = () => { r.result.close(); res(q.result); }; }; }), db);
  const pngB64 = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 400; c.getContext('2d').fillRect(0, 0, 300, 400); return c.toDataURL('image/png').split(',')[1]; });
  const png = Buffer.from(pngB64, 'base64');
  const toBody = async () => { await page.evaluate(() => document.querySelector('[data-view="body"]').click()); await page.waitForSelector('#photo-grid'); await page.waitForTimeout(300); };
  const add = async () => { await page.setInputFiles('#photo-file', { name: 'p.png', mimeType: 'image/png', buffer: png }); await page.click('#photo-form [type="submit"]'); };

  // A personal photo, then the phone preview (?demo=1) must not see or delete it.
  await page.goto(BASE + '/app.html'); await seed(); await page.reload({ waitUntil: 'networkidle' });
  await toBody(); await add();
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  await page.goto(BASE + '/app.html?demo=1'); await seed(); await page.reload({ waitUntil: 'networkidle' });
  await toBody();
  ok('the phone preview does not show personal progress photos', (await page.$$('#photo-grid img')).length === 0 && /No photos yet/.test(await page.textContent('#photo-grid')));
  await add();
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(200);
  await page.click('[data-action="reset-data"]');
  await page.waitForTimeout(400);
  ok('clearing data in the phone preview keeps personal photos', (await count('setwise-photos')) === 1);
  ok('clearing data in the phone preview deletes only preview photos', (await count('setwise-demo-photos')) === 0);

  // Clearing local data while a photo is still being converted must not save it afterwards.
  await page.goto(BASE + '/app.html'); await seed(); await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => { const real = window.createImageBitmap.bind(window); window.createImageBitmap = (f) => new Promise((r) => setTimeout(() => r(real(f)), 1200)); });
  await toBody(); await add();
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(150);
  await page.click('[data-action="reset-data"]');
  await page.waitForTimeout(2500);
  ok('a photo still being converted is not saved after Clear all local data', (await count('setwise-photos')) === 0);
  ok('photo isolation and clearing cause no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

// ---------- 36. App icons, status-bar colour, screen reader noise, readable text and touch sizes ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [], activeWorkout: null, preferences: { unit: 'kg', onboardedAt: 'x' } })));
  await page.reload({ waitUntil: 'networkidle' });

  // Icons: right size, artwork centred (not a corner crop), maskable artwork inside the 40% safe circle (W3C Web App Manifest), touch icon opaque.
  const icon = (src) => page.evaluate((src) => new Promise((res) => { const im = new Image(); im.onload = () => {
    const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight; const g = c.getContext('2d'); g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data, bg = [d[0], d[1], d[2]];
    let n = 0, sx = 0, sy = 0, maxR = 0, opaque = true;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) { const i = (y * c.width + x) * 4; if (d[i + 3] < 255) opaque = false;
      if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60) { n++; sx += x; sy += y; maxR = Math.max(maxR, Math.hypot(x + 0.5 - c.width / 2, y + 0.5 - c.height / 2)); } }
    res({ w: c.width, h: c.height, cx: sx / n / c.width, cy: sy / n / c.height, rFrac: maxR / c.width, opaque, n }); }; im.onerror = () => res(null); im.src = src; }), src);
  const i192 = await icon('./icon-192.png'), i512 = await icon('./icon-512.png'), mask = await icon('./icon-maskable-512.png'), touch = await icon('./apple-touch-icon.png');
  ok('icon-192 is 192 x 192', i192 && i192.w === 192 && i192.h === 192, JSON.stringify(i192));
  ok('icon-192 shows the whole logo, centred like icon-512', i192 && Math.abs(i192.cx - i512.cx) < 0.03 && Math.abs(i192.cy - i512.cy) < 0.03, `${i192?.cx},${i192?.cy} vs ${i512.cx},${i512.cy}`);
  ok('maskable icon keeps the logo inside the 40% safe circle', mask && mask.w === 512 && mask.rFrac <= 0.4, String(mask?.rFrac));
  ok('apple-touch-icon is a 180 x 180 opaque, centred logo', touch && touch.w === 180 && touch.h === 180 && touch.opaque && Math.abs(touch.cx - 0.5) < 0.05 && Math.abs(touch.cy - 0.5) < 0.05, JSON.stringify(touch));

  // Manifest: dark splash background, matching theme colour, every icon loads at its declared size.
  const man = await page.evaluate(() => fetch('./manifest.webmanifest').then((r) => r.json()));
  ok('manifest background_color is the dark app background', man.background_color === '#262625', man.background_color);
  ok('manifest theme_color matches the dark top bar', man.theme_color === '#0e1310', man.theme_color);
  const sizes = await page.evaluate((icons) => Promise.all(icons.map((ic) => new Promise((res) => { const im = new Image(); im.onload = () => res(ic.sizes === 'any' ? im.naturalWidth > 0 : ic.sizes === im.naturalWidth + 'x' + im.naturalHeight); im.onerror = () => res(false); im.src = ic.src; }))), man.icons);
  ok('every manifest icon loads at its declared size', sizes.length >= 3 && sizes.every(Boolean), JSON.stringify(sizes));

  // One theme-color tag, following the theme on both pages, including the first paint after a reload.
  const metas = () => page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute('content') + (m.media ? '@' + m.media : '')));
  ok('app has exactly one theme-color tag, dark by default', JSON.stringify(await metas()) === '["#0e1310"]', JSON.stringify(await metas()));
  ok('app links the apple-touch-icon', await page.evaluate(() => document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href') === './apple-touch-icon.png'));
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(200);
  await page.click('[data-theme-pref="light"]'); await page.waitForTimeout(150);
  ok('switching to light updates the status-bar colour', JSON.stringify(await metas()) === '["#f4f5f1"]', JSON.stringify(await metas()));
  await page.reload({ waitUntil: 'domcontentloaded' });
  ok('light theme status-bar colour is set before the app script runs', JSON.stringify(await metas()) === '["#f4f5f1"]', JSON.stringify(await metas()));
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(200);
  await page.click('[data-theme-pref="dark"]'); await page.waitForTimeout(150);
  ok('switching back to dark restores the status-bar colour', JSON.stringify(await metas()) === '["#0e1310"]', JSON.stringify(await metas()));
  const landing = await ctx.newPage();
  await landing.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
  const lm = await landing.evaluate(() => ({ metas: [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.content), touch: !!document.querySelector('link[rel="apple-touch-icon"]') }));
  ok('landing page has one theme-color tag and the apple-touch-icon', JSON.stringify(lm.metas) === '["#0e1310"]' && lm.touch, JSON.stringify(lm));
  await landing.close();

  // Screen readers: re-rendering the whole page must not be announced; toasts still are.
  ok('#app-content is not an aria-live region', await page.evaluate(() => !document.getElementById('app-content').hasAttribute('aria-live')));
  ok('toasts are still announced', await page.evaluate(() => !!document.getElementById('toast-root')?.getAttribute('aria-live')));

  // Text >= 12 px, text fields 16 px (no iOS focus zoom), controls >= 44 px, numeric keyboards on number fields, at 390 px.
  const audit = () => page.evaluate(() => {
    const small = [], fields = [], tiny = [], modes = [], clipped = [];
    for (const e of document.querySelectorAll('body *')) {
      const r = e.getBoundingClientRect(); if (!r.width || !r.height) continue; const cs = getComputedStyle(e); if (cs.visibility === 'hidden') continue;
      if ([...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(cs.fontSize) < 12) small.push(e.tagName + '.' + e.className + ' ' + cs.fontSize);
      if (e.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]),select,textarea') && parseFloat(cs.fontSize) < 16) fields.push(e.tagName + '.' + e.className + ' ' + cs.fontSize);
      if (e.matches('input[type=number]') && !/^(decimal|numeric)$/.test(e.getAttribute('inputmode') || '')) modes.push(e.outerHTML.slice(0, 60));
      if (e.matches('button,a[href],select,input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden])')) {
        let w = r.width, h = r.height;
        if (e.matches('.motion-toggle')) { const cx = r.left + w / 2, cy = r.top + h / 2, hit = (x, y) => e.contains(document.elementFromPoint(x, y)); e.scrollIntoView({ block: 'center' }); const r2 = e.getBoundingClientRect(), x0 = r2.left + r2.width / 2, y0 = r2.top + r2.height / 2; if (hit(x0, y0 - 21) && hit(x0, y0 + 21) && hit(x0 - 21, y0) && hit(x0 + 21, y0)) { w = h = 44; } }
        if (e.closest('.footer') && e.matches('a')) { /* inline footer links are checked by height only */ w = Math.max(w, 44); }
        if (r.right > innerWidth + 1 || r.left < -1) clipped.push(e.tagName + '.' + e.className + ' ' + Math.round(r.left) + '-' + Math.round(r.right));
        if (w < 43.5 || h < 43.5) tiny.push(e.tagName + '.' + e.className + ' [' + (e.textContent.trim() || e.getAttribute('aria-label') || '').slice(0, 14) + '] ' + Math.round(w) + 'x' + Math.round(h));
      }
    }
    const u = (a) => [...new Set(a)]; return { small: u(small), fields: u(fields), tiny: u(tiny), modes: u(modes), clipped: u(clipped), overflow: document.documentElement.scrollWidth - innerWidth };
  });
  const problems = { small: [], fields: [], tiny: [], modes: [], overflow: [] };
  const collect = async (label) => { const a = await audit(); for (const k of ['small', 'fields', 'tiny', 'modes']) a[k].forEach((x) => problems[k].push(label + ': ' + x)); if (a.overflow > 0) problems.overflow.push(label + ' ' + a.overflow); a.clipped.forEach((x) => problems.overflow.push(label + ' off-screen: ' + x)); };
  for (const theme of ['dark', 'light']) {
    await page.goto(BASE + '/app.html?demo=1', { waitUntil: 'networkidle' });
    await page.evaluate((t) => { const d = JSON.parse(localStorage.getItem('setwise-demo-v1') || '{}'); d.preferences = Object.assign(d.preferences || {}, { theme: t }); localStorage.setItem('setwise-demo-v1', JSON.stringify(d)); }, theme);
    await page.reload({ waitUntil: 'networkidle' });
    if (await page.$('.ob-skip')) { await collect(theme + ' onboarding'); await page.click('.ob-skip'); await page.waitForTimeout(200); }
    for (const v of ['overview', 'train', 'routines', 'exercises', 'progress', 'body', 'tools', 'settings']) {
      const has = await page.evaluate((v) => { const b = document.querySelector(`[data-view="${v}"]`); if (b) b.click(); return !!b; }, v);
      if (has) { await page.waitForTimeout(250); await collect(theme + ' ' + v); }
    }
    await page.evaluate(() => document.querySelector('[data-view="overview"]').click()); await page.waitForTimeout(250);
    await page.evaluate(() => document.querySelector('[data-action="start-routine"]').click()); await page.waitForTimeout(500);
    await collect(theme + ' workout');
    await page.click('[data-action="train-view"][data-mode="list"]'); await page.waitForTimeout(200);
    await collect(theme + ' workout overview');
    await page.click('[data-action="train-view"][data-mode="focus"]'); await page.waitForTimeout(100);
  }
  ok('no text smaller than 12 px on any screen at 390 px', problems.small.length === 0, problems.small.slice(0, 6).join(' | '));
  ok('text fields use 16 px on phones (no iOS focus zoom)', problems.fields.length === 0, problems.fields.slice(0, 6).join(' | '));
  ok('every button, link and field is at least 44 x 44 px at 390 px', problems.tiny.length === 0, problems.tiny.slice(0, 8).join(' | '));
  ok('number fields open a numeric keyboard', problems.modes.length === 0, problems.modes.slice(0, 4).join(' | '));
  ok('larger text and controls cause no horizontal scroll or off-screen controls', problems.overflow.length === 0, problems.overflow.join(' | '));
  ok('icon, theme and size checks cause no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

// ---------- 37. Focused workout view: one set at a time ----------
{
  const S = (w, t = 'working', reps = 0) => ({ weight: w, reps, seconds: 0, rpe: '', done: false, type: t });
  const ex = (id, sets, extra = {}) => ({ exerciseId: id, targetSets: sets.length, targetReps: 8, rest: 90, sets, ...extra });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const open = async (exercises, prefs = {}) => {
    await page.goto(BASE + '/app.html');
    await page.evaluate(([a, p]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [],
      preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, ...p }, activeWorkout: { id: 'a', name: 'Focus test', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: a } })), [exercises, prefs]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelector('[data-view="train"]').click());
    await page.waitForTimeout(200);
  };
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout);
  const now = () => page.evaluate(() => ({ name: document.getElementById('focus-title')?.textContent, set: document.querySelector('.focus-set-label')?.textContent }));
  const complete = async (weight, reps) => {
    if (weight !== undefined) await page.fill('.focus-input[data-set-field="weight"]', String(weight));
    if (reps !== undefined) await page.fill('.focus-input[data-set-field="reps"], .focus-input[data-set-field="seconds"]', String(reps));
    await page.click('[data-action="focus-complete"]'); await page.waitForTimeout(150);
  };

  // Default view, first set, typed values saved, rest started, next set shown with the load carried over.
  await open([ex('barbell-bench-press', [S(0, 'warmup'), S(0), S(0)]), ex('dumbbell-biceps-curl', [S(10)])]);
  ok('a workout opens in the focused view by default', await page.evaluate(() => !!document.querySelector('.focus-card') && !document.querySelector('.set-table') && document.querySelector('[data-action="train-view"][data-mode="focus"]').getAttribute('aria-pressed') === 'true'));
  ok('the focused view starts with the first set, warm-up first', JSON.stringify(await now()) === '{"name":"Barbell Bench Press","set":"Warm-up 1 of 1"}', JSON.stringify(await now()));
  ok('the reps field starts at the target, so it is visible before you log it', await page.inputValue('.focus-input[data-set-field="reps"]') === '8');
  await complete(40, 10);
  let a = await state();
  ok('Complete set saves the typed load and reps and marks the set done', JSON.stringify((({ loadEdited, doneAt, ...x }) => x)(a.exercises[0].sets[0])) === JSON.stringify({ weight: 40, reps: 10, seconds: 0, rpe: '', done: true, type: 'warmup' }), JSON.stringify(a.exercises[0].sets[0]));
  ok('Complete set starts the rest timer', !!a.restEndsAt && await page.textContent('[data-action="rest-toggle"]') === 'Pause');
  ok('the next set is shown after completing one', JSON.stringify(await now()) === '{"name":"Barbell Bench Press","set":"Set 1 of 2"}', JSON.stringify(await now()));
  ok('a warm-up load is not carried into the first working set', await page.inputValue('.focus-input[data-set-field="weight"]') === '');
  await complete(60, 8);
  ok('the next working set starts with the load just used', await page.inputValue('.focus-input[data-set-field="weight"]') === '60');
  ok('there is exactly one rest clock on the focused view', await page.evaluate(() => document.querySelectorAll('#rest-clock').length === 1));
  await page.fill('.focus-input[data-set-field="reps"]', '');
  await page.click('[data-action="focus-complete"]'); await page.waitForTimeout(150);
  a = await state();
  ok('Complete set with no reps does not mark the set done', a.exercises[0].sets[2].done === false && /Enter the reps/.test(await page.textContent('#toast-root')));
  await complete(62.5, 7);
  ok('after the last set of a movement, the next movement is shown', JSON.stringify(await now()) === '{"name":"Dumbbell Biceps Curl","set":"Set 1 of 1"}', JSON.stringify(await now()));
  ok('the next movement keeps its own planned load', await page.inputValue('.focus-input[data-set-field="weight"]') === '10');
  await complete(undefined, 12);
  ok('when every set is done, the focused view offers Finish session', await page.evaluate(() => /Every set is done/.test(document.querySelector('.focus-card').textContent) && !!document.querySelector('.focus-card [data-action="finish-workout"]')));
  a = await state();
  ok('all logged values are kept in the workout', JSON.stringify(a.exercises.map((e) => e.sets.map((s) => s.weight + 'x' + s.reps + (s.done ? '✓' : '')))) === '[["40x10✓","60x8✓","62.5x7✓"],["10x12✓"]]', JSON.stringify(a.exercises.map((e) => e.sets.map((s) => s.weight + 'x' + s.reps + (s.done ? '✓' : '')))));

  // Superset order: sets alternate inside the superset; rest only after the last exercise of each round.
  await open([ex('barbell-bench-press', [S(60), S(60)], { superset: 'g1' }), ex('barbell-row', [S(50), S(50)], { superset: 'g1' }), ex('dumbbell-biceps-curl', [S(10)])]);
  const seq = [];
  for (let k = 0; k < 5; k++) { const n = await now(); seq.push(n.name.split(' ').slice(-1)[0] + ' ' + n.set.replace(' of ', '/')); const before = (await state()).restEndsAt; await complete(undefined, 8); const after = (await state()).restEndsAt; seq.push(after && after !== before ? 'rest' : '-'); if (k === 4) break; }
  ok('a superset alternates its exercises set by set, then moves on', JSON.stringify(seq) === JSON.stringify(['Press Set 1/2', '-', 'Row Set 1/2', 'rest', 'Press Set 2/2', '-', 'Row Set 2/2', 'rest', 'Curl Set 1/1', 'rest']), JSON.stringify(seq));

  // Codex review fixes: last completed load beats a history pre-fill (but not a typed load);
  // uneven supersets rest after a round that only one exercise has left; rest controls use the time shown.
  await open([ex('barbell-bench-press', [S(60), S(60), S(60)])]);
  await complete(70, 8);
  ok('the load just lifted replaces a load pre-filled from history', await page.inputValue('.focus-input[data-set-field="weight"]') === '70', await page.inputValue('.focus-input[data-set-field="weight"]'));
  await page.click('[data-action="train-view"][data-mode="list"]'); await page.waitForTimeout(150);
  await page.fill('.set-input[data-set-field="weight"][data-set="2"]', '80');
  await page.click('[data-action="train-view"][data-mode="focus"]'); await page.waitForTimeout(150);
  await complete(undefined, 8);
  ok('a load you typed for a later set is kept', await page.inputValue('.focus-input[data-set-field="weight"]') === '80', await page.inputValue('.focus-input[data-set-field="weight"]'));
  await open([ex('barbell-bench-press', [S(60), S(60), S(60)], { superset: 'g2' }), ex('barbell-row', [S(50), S(50)], { superset: 'g2' }), ex('dumbbell-biceps-curl', [S(10)])]);
  const seq2 = [];
  for (let k = 0; k < 6; k++) { const n = await now(); seq2.push(n.name.split(' ').slice(-1)[0] + ' ' + n.set.replace(' of ', '/')); const before = (await state()).restEndsAt; await complete(undefined, 8); const after = (await state()).restEndsAt; seq2.push(after && after !== before ? 'rest' : '-'); }
  ok('an uneven superset rests after a round only one exercise has left', JSON.stringify(seq2) === JSON.stringify(['Press Set 1/3', '-', 'Row Set 1/2', 'rest', 'Press Set 2/3', '-', 'Row Set 2/2', 'rest', 'Press Set 3/3', 'rest', 'Curl Set 1/1', 'rest']), JSON.stringify(seq2));
  await open([ex('barbell-bench-press', [S(60)], { rest: 120 })], { restSeconds: 90 });
  const shown = await page.textContent('#rest-clock');
  await page.click('.focus-rest [data-action="rest-add"][data-seconds="15"]');
  const added = await page.textContent('#rest-clock');
  await page.click('.focus-rest [data-action="rest-toggle"]'); await page.waitForTimeout(100);
  const secs = await page.evaluate(() => Math.round((JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.restEndsAt - Date.now()) / 1000));
  ok('the focused rest timer starts from the time it shows', shown === '02:00' && added === '02:15' && secs >= 132 && secs <= 135, `${shown} ${added} ${secs}s`);

  // Hold exercises log seconds.
  await open([ex('plank', [S(0)], { targetReps: 45 })]);
  ok('a hold shows a time field with its target', await page.evaluate(() => /Time \(sec\)/.test(document.querySelector('.focus-inputs').textContent)) && await page.inputValue('.focus-input[data-set-field="seconds"]') === '45');
  await complete(undefined, 50);
  ok('Complete set on a hold saves the seconds', (await state()).exercises[0].sets[0].seconds === 50);

  // Overview keeps the full list, and the choice is remembered.
  await open([ex('barbell-bench-press', [S(60), S(60)])]);
  await page.click('[data-action="train-view"][data-mode="list"]'); await page.waitForTimeout(150);
  ok('Overview shows the full set table', await page.evaluate(() => !!document.querySelector('.set-table') && !document.querySelector('.focus-card') && document.querySelectorAll('#rest-clock').length === 1));
  await page.reload({ waitUntil: 'networkidle' }); await page.evaluate(() => document.querySelector('[data-view="train"]').click()); await page.waitForTimeout(200);
  ok('the chosen workout view is remembered after a reload', await page.evaluate(() => !!document.querySelector('.set-table')));
  await page.click('[data-action="train-view"][data-mode="focus"]'); await page.waitForTimeout(150);
  ok('switching back to Focus shows one set again', !!(await page.$('.focus-card')));

  // Fit, size and contrast on a phone in both themes.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await open([ex('barbell-bench-press', [S(60), S(60)]), ex('barbell-row', [S(50)])], { theme });
    const r = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.focus-card button, .focus-card input, .train-view-toggle button, .focus-sets summary')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.width < 43.5 || b.height < 43.5) && !e.matches('.motion-toggle'); }).map((e) => e.className || e.tagName) }));
    if (r.ov > 0) fails.push(theme + ' overflow ' + r.ov);
    r.small.forEach((x) => fails.push(theme + ' small ' + x));
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' contrast ' + f));
  }
  ok('the focused view fits 390 px, has 44 px controls and passes WCAG AA contrast in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('the focused view causes no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

// ---------- 38. Faster logging: steppers, copy load, skip, undo, last-time values ----------
{
  const S = (w, t = 'working', reps = 0) => ({ weight: w, reps, seconds: 0, rpe: '', done: false, type: t });
  const ex = (id, sets, extra = {}) => ({ exerciseId: id, targetSets: sets.length, targetReps: 8, rest: 90, sets, ...extra });
  const H = (id, sets, date = '2026-12-01') => ({ id: 'h-' + id + date, name: 'Earlier', date, startedAt: date + 'T09:00:00Z', endedAt: date + 'T10:00:00Z', duration: 60, notes: '', exercises: [{ exerciseId: id, targetSets: sets.length, targetReps: 8, rest: 90, sets }] });
  const W = (w, reps, type = 'working') => ({ weight: w, reps, seconds: 0, rpe: null, type });
  const make = async (locale) => { const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...(locale ? { locale } : {}) }); const page = await ctx.newPage(); return { ctx, page }; };
  let { ctx, page } = await make();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const open = async (exercises, prefs = {}, workouts = [], pg = page) => {
    await pg.goto(BASE + '/app.html');
    await pg.evaluate(([a, p, w]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: w,
      preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, ...p }, activeWorkout: { id: 'a', name: 'Logging test', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: a } })), [exercises, prefs, workouts]);
    await pg.reload({ waitUntil: 'networkidle' });
    await pg.evaluate(() => document.querySelector('[data-view="train"]').click());
    await pg.waitForTimeout(200);
  };
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const now = () => page.evaluate(() => (document.getElementById('focus-title')?.textContent || '') + ' / ' + (document.querySelector('.focus-set-label')?.textContent || ''));
  const click = async (sel) => { await page.click(sel); await page.waitForTimeout(150); };
  const load = () => page.inputValue('#focus-load');

  // − and + move the load by the user's step and save it straight away.
  await open([ex('barbell-bench-press', [S(60), S(60)])]);
  await click('[data-action="focus-step"][data-target="focus-load"][data-step="2.5"]');
  ok('+ adds the default 2.5 kg step to the load', await load() === '62.5' && (await state()).activeWorkout.exercises[0].sets[0].weight === 62.5, await load());
  await click('[data-action="focus-step"][data-target="focus-load"][data-step="-2.5"]');
  await click('[data-action="focus-step"][data-target="focus-load"][data-step="-2.5"]');
  ok('− takes the step off the load', await load() === '57.5' && (await state()).activeWorkout.exercises[0].sets[0].weight === 57.5, await load());
  await click('[data-action="focus-step"][data-target="focus-amount"][data-step="1"]');
  ok('+ on reps adds one rep and saves it', await page.inputValue('#focus-amount') === '9' && (await state()).activeWorkout.exercises[0].sets[0].reps === 9);
  await click('[data-action="focus-complete"]');
  ok('a stepped load counts as typed, so it carries to the next set', await load() === '57.5', await load());
  await open([ex('barbell-bench-press', [S(1)])]);
  for (let k = 0; k < 3; k++) await click('[data-action="focus-step"][data-target="focus-load"][data-step="-2.5"]');
  ok('− never goes below zero', await load() === '0');

  await open([ex('barbell-bench-press', [S(60)])], { stepKg: 1.25 });
  await click('[data-action="focus-step"][data-target="focus-load"][data-step="1.25"]');
  ok('the step follows the Load step setting (1.25 kg)', await load() === '61.25' && (await state()).activeWorkout.exercises[0].sets[0].weight === 61.25, await load());
  await open([ex('barbell-bench-press', [S(100 / 2.20462)])], { unit: 'lb' });
  await click('[data-action="focus-step"][data-target="focus-load"][data-step="5"]');
  const lbKg = (await state()).activeWorkout.exercises[0].sets[0].weight;
  ok('in pounds the default step is 5 lb and the load is stored in kg', await load() === '105' && Math.abs(lbKg - 105 / 2.20462) < 0.01, `${await load()} ${lbKg}`);

  // Copy the load to the remaining sets of the same type.
  await open([ex('barbell-bench-press', [S(20, 'warmup'), S(60), S(60), S(60)])]);
  await click('[data-action="focus-complete"]');
  ok('the copy button counts the remaining working sets', /remaining sets/.test(await page.textContent('.focus-copy')) && /\b2\b/.test(await page.textContent('.focus-copy')), await page.textContent('.focus-copy'));
  await page.fill('#focus-load', '70');
  await click('[data-action="focus-copy-load"]');
  let st = (await state()).activeWorkout.exercises[0].sets;
  ok('Use this load copies it to the later working sets only', st.map((x) => x.weight).join(',') === '20,70,70,70' && st[2].loadEdited && st[3].loadEdited, st.map((x) => x.weight).join(','));
  await click('[data-action="focus-complete"]');
  ok('after copying, the next set opens with the copied load', await load() === '70');
  await click('[data-action="focus-complete"]');
  ok('the copy button is hidden on the last set of a movement', !(await page.$('.focus-copy')));

  // Skip a set: no rest, not saved.
  await open([ex('barbell-bench-press', [S(60), S(60)]), ex('barbell-row', [S(50), S(50)])]);
  await page.fill('#focus-amount', '6');
  await click('[data-action="focus-skip-set"]');
  st = await state();
  ok('Skip set marks it skipped and moves on', st.activeWorkout.exercises[0].sets[0].skipped === true && await now() === 'Barbell Bench Press / Set 2 of 2', await now());
  ok('skipping a set does not start the rest timer', !st.activeWorkout.restEndsAt && await page.textContent('[data-action="rest-toggle"]') === 'Start');
  ok('the set list shows the skipped set as Skipped', await page.evaluate(() => /Skipped/.test(document.querySelector('.focus-sets li').textContent)));
  // Skip the rest of a movement.
  await click('[data-action="focus-skip-ex"]');
  st = await state();
  ok('Skip exercise skips every set left in that movement', st.activeWorkout.exercises[0].sets.every((x) => x.done && x.skipped) && await now() === 'Barbell Row / Set 1 of 2', await now());
  ok('the session summary does not count skipped sets as done', await page.evaluate(() => document.querySelector('.summary-mini strong').textContent) === '0/2');
  await page.fill('#focus-load', '50'); await page.fill('#focus-amount', '8');
  await click('[data-action="focus-complete"]');
  await click('[data-action="focus-skip-set"]');
  ok('when everything is done or skipped, the card says so', !!(await page.$('.focus-card.focus-complete')));
  await click('.focus-card.focus-complete [data-action="finish-workout"]');
  ok('the finish prompt counts only the logged set', /\b1 set will/.test(await page.textContent('#modal-root')), (await page.textContent('#modal-root')).slice(0, 80));
  await click('[data-action="confirm-finish"]');
  st = await state();
  const saved = st.workouts.find((w) => w.id === 'a');
  ok('skipped sets are not saved, even with reps typed in', saved && saved.exercises.length === 1 && saved.exercises[0].exerciseId === 'barbell-row' && saved.exercises[0].sets.length === 1 && saved.exercises[0].sets[0].reps === 8, JSON.stringify(saved?.exercises.map((e) => [e.exerciseId, e.sets.length])));

  // Undo the last set.
  await open([ex('barbell-bench-press', [S(60), S(60)])]);
  ok('there is no Undo before any set is done', !(await page.$('[data-action="focus-undo"]')));
  await page.fill('#focus-amount', '10');
  await click('[data-action="focus-complete"]');
  await click('[data-action="focus-undo"]');
  st = await state();
  ok('Undo brings back the last completed set', st.activeWorkout.exercises[0].sets[0].done === false && await now() === 'Barbell Bench Press / Set 1 of 2', await now());
  ok('Undo keeps what was typed for that set', await page.inputValue('#focus-amount') === '10' && await load() === '60');
  ok('Undo stops the rest timer that set started', !st.activeWorkout.restEndsAt && await page.textContent('[data-action="rest-toggle"]') === 'Start');
  await click('[data-action="focus-skip-set"]');
  await click('[data-action="focus-undo"]');
  st = await state();
  ok('Undo after a skip clears the skip', st.activeWorkout.exercises[0].sets[0].done === false && !st.activeWorkout.exercises[0].sets[0].skipped);
  await click('[data-action="focus-complete"]'); await click('[data-action="focus-complete"]');
  await click('.focus-card.focus-complete [data-action="focus-undo"]');
  ok('Undo also works from the all-done card', await now() === 'Barbell Bench Press / Set 2 of 2', await now());

  // Codex review: Undo follows the order sets were ticked in, not the plan order.
  await open([ex('barbell-bench-press', [S(60, 'working', 8), S(60, 'working', 8), S(60, 'working', 8)])], { trainView: 'list' });
  await page.click('.set-done >> nth=0'); await page.waitForTimeout(120);
  await page.click('.set-done >> nth=2'); await page.waitForTimeout(120);
  await page.click('[data-action="train-view"][data-mode="focus"]'); await page.waitForTimeout(150);
  await click('[data-action="focus-undo"]');
  st = (await state()).activeWorkout.exercises[0].sets;
  ok('Undo reopens the set ticked last (set 3), not the first in the plan', st[0].done === true && st[2].done === false, st.map((x) => x.done).join(','));
  // Undo after Skip exercise brings the whole movement back.
  await open([ex('barbell-bench-press', [S(60), S(60), S(60)]), ex('barbell-row', [S(50)])]);
  await click('[data-action="focus-skip-ex"]');
  await click('[data-action="focus-undo"]');
  st = (await state()).activeWorkout.exercises[0].sets;
  ok('Undo after Skip exercise brings back every set it skipped', st.every((x) => !x.done && !x.skipped) && await now() === 'Barbell Bench Press / Set 1 of 3', await now());
  // Codex review: a skipped superset partner no longer suppresses rest.
  await open([ex('barbell-bench-press', [S(60), S(60), S(60)], { superset: 'A' }), ex('barbell-row', [S(50), S(50), S(50)], { superset: 'A' })]);
  await click('[data-action="focus-complete"]');
  ok('in a superset, completing A goes straight to B with no rest', await now() === 'Barbell Row / Set 1 of 3' && !(await state()).activeWorkout.restEndsAt, await now());
  await click('[data-action="focus-skip-ex"]');
  ok('skipping B in a superset moves on to A\'s next set', await now() === 'Barbell Bench Press / Set 2 of 3', await now());
  await click('[data-action="focus-complete"]');
  ok('with B skipped, completing A starts the rest timer', !!(await state()).activeWorkout.restEndsAt && await page.textContent('[data-action="rest-toggle"]') === 'Pause');

  // Overview: last time beside each set, skipped sets marked.
  const hist = [H('barbell-bench-press', [W(20, 10, 'warmup'), W(60, 8), W(62.5, 6)])];
  await open([ex('barbell-bench-press', [S(20, 'warmup'), S(60), S(60), S(60)])], { trainView: 'list' }, hist);
  const prevs = await page.evaluate(() => [...document.querySelectorAll('.set-table tbody tr')].map((r) => r.querySelector('.set-prev')?.textContent.replace('Last time ', '') || ''));
  ok('Overview shows last time\'s matching working set beside each set', JSON.stringify(prevs) === JSON.stringify(['', '60×8', '62.5×6', '']), JSON.stringify(prevs));
  ok('the last-time value is announced as last time to screen readers', await page.evaluate(() => document.querySelector('.set-prev .sr-only')?.textContent === 'Last time '));
  await open([ex('barbell-bench-press', [{ ...S(60), done: true, skipped: true }, S(60)])], { trainView: 'list' });
  ok('Overview marks a skipped set and labels its button', await page.evaluate(() => { const b = document.querySelector('.set-done'); return b.classList.contains('skipped') && /^Skipped/.test(b.getAttribute('aria-label')) && document.querySelector('tbody tr').classList.contains('skipped'); }));
  await click('.set-done');
  st = await state();
  ok('tapping a skipped set in Overview brings it back', !st.activeWorkout.exercises[0].sets[0].done && !st.activeWorkout.exercises[0].sets[0].skipped);
  ok('every done button in Overview has a label', await page.evaluate(() => [...document.querySelectorAll('.set-done')].every((b) => /set 1|set 2/.test(b.getAttribute('aria-label')))));
  await open([ex('barbell-bench-press', [S(60), S(60), S(60)])], { trainView: 'list', stepKg: 1.25 }, [H('barbell-bench-press', [W(60, 8), W(60, 8), W(60, 8)])]);
  ok('the progression hint uses the Load step setting', /next: try 61\.25 kg/.test(await page.textContent('.next-hint')), await page.textContent('.next-hint'));

  // Bodyweight, assisted and loaded movements say what the load means.
  await open([ex('assisted-pull-up', [S(40)]), ex('pull-up', [S(0)]), ex('barbell-bench-press', [S(60)])], {}, [H('assisted-pull-up', [W(40, 6)])]);
  ok('an assisted movement asks for assistance', /^Assistance \(kg\)/.test(await page.textContent('label[for="focus-load"]')) && /Last time: 40 kg assist × 6 reps/.test(await page.textContent('.focus-last')), await page.textContent('.focus-last'));
  await page.fill('#focus-amount', '8'); await click('[data-action="focus-complete"]');
  ok('assistance is not counted as lifted volume', await page.evaluate(() => document.querySelectorAll('.summary-mini strong')[2].textContent) === '0');
  ok('a bodyweight movement asks for added load and says 0 means bodyweight', /^Added load \(kg\)/.test(await page.textContent('label[for="focus-load"]')) && /0 for bodyweight/.test(await page.textContent('.focus-hint')));
  await page.fill('#focus-amount', '5'); await click('[data-action="focus-complete"]');
  ok('a loaded movement asks for load, with no bodyweight hint', /^Load \(kg\)/.test(await page.textContent('label[for="focus-load"]')) && !(await page.$('.focus-hint')));
  await page.click('[data-action="train-view"][data-mode="list"]'); await page.waitForTimeout(150);
  const heads = await page.evaluate(() => [...document.querySelectorAll('.set-table thead th:nth-child(2)')].map((t) => t.textContent));
  ok('Overview column headings match: assistance, added load, load', JSON.stringify(heads) === JSON.stringify(['ASSISTANCE (kg)', 'ADDED LOAD (kg)', 'LOAD (kg)']), JSON.stringify(heads));

  // Settings: Load step.
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(200);
  ok('Settings offers a kg load step, 2.5 kg by default', await page.inputValue('[data-pref-step]') === '2.5' && (await page.$$eval('[data-pref-step] option', (o) => o.map((x) => x.value).join(','))) === '0.5,1,1.25,2.5,5');
  await page.selectOption('[data-pref-step]', '1.25'); await page.waitForTimeout(150);
  ok('choosing a load step saves it', (await state()).preferences.stepKg === 1.25);

  // Fit, size and contrast on a phone in both themes.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await open([ex('barbell-bench-press', [S(20, 'warmup'), S(102.5), S(102.5)]), ex('pull-up', [S(0)])], { theme }, [H('barbell-bench-press', [W(102.5, 10), W(102.5, 10)])]);
    await click('[data-action="focus-complete"]');
    for (const view of ['focus', 'list']) {
      if (view === 'list') { await page.click('[data-action="train-view"][data-mode="list"]'); await page.waitForTimeout(150); }
      const r = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.focus-card button, .focus-card input, .set-done')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.width < 43.5 || b.height < 43.5) && !e.matches('.motion-toggle, .set-done'); }).map((e) => e.className || e.tagName), clip: [...document.querySelectorAll('.set-prev')].filter((e) => e.scrollWidth > e.clientWidth + 1).length }));
      if (r.ov > 0) fails.push(theme + ' ' + view + ' overflow ' + r.ov);
      if (r.clip) fails.push(theme + ' ' + view + ' clipped last-time ' + r.clip);
      r.small.forEach((x) => fails.push(theme + ' ' + view + ' small ' + x));
      (await contrastFailures(page)).forEach((f) => fails.push(theme + ' ' + view + ' contrast ' + f));
    }
  }
  ok('the logging controls fit 390 px, are 44 px and pass WCAG AA contrast in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('faster logging causes no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();

  // French locale: number fields must hold "62.5", not "62,5", or the browser drops the value.
  ({ ctx, page } = await make('fr-FR'));
  await open([ex('barbell-bench-press', [S(62.5), S(1.25)])], { trainView: 'list' }, [], page);
  const fr = await page.$$eval('.set-input[data-set-field="weight"]', (els) => els.map((e) => e.value));
  ok('in French the Overview load fields keep their value (62.5 and 1.25)', JSON.stringify(fr) === JSON.stringify(['62.5', '1.25']), JSON.stringify(fr));
  await page.click('[data-action="train-view"][data-mode="focus"]'); await page.waitForTimeout(150);
  ok('in French the focused load field keeps its value', await page.inputValue('#focus-load') === '62.5', await page.inputValue('#focus-load'));
  await ctx.close();
}

// ---------- 39. Plan tracking (next routine) and today's targets ----------
{
  const E = (exerciseId, sets = 3, reps = 8) => ({ exerciseId, sets, reps, rest: 90 });
  const R = (id, name, exs, extra = {}) => ({ id, name, focus: 'Full body', notes: '', exercises: exs, ...extra });
  const W = (w, r) => ({ weight: w, reps: r, seconds: 0, rpe: null, type: 'working' });
  const S = (id, routine, date, exs) => ({ id, ...(routine.id ? { routineId: routine.id } : {}), name: routine.name, date, startedAt: date + 'T09:00:00Z', endedAt: date + 'T10:00:00Z', duration: 60, notes: '', exercises: exs });
  const X = (exerciseId, sets, targetReps = 8) => ({ exerciseId, targetSets: sets.length, targetReps, rest: 90, sets });
  const plan = (pid, pre = 'Build muscle') => [1, 2, 3].map((d) => R(pid + d, pre + ' · Full Body ' + 'ABC'[d - 1], [E('barbell-row')], { ...(pid === 'old' ? {} : { planId: pid }), days: 'Day ' + d + ' of 3' }));
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const open = async (routines, workouts = [], prefs = {}) => {
    await page.goto(BASE + '/app.html');
    await page.evaluate(([r, w, p]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: r, customExercises: [], measurements: [], workouts: w, preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, ...p } })), [routines, workouts, prefs]);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(200);
  };
  const db = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const hero = () => page.evaluate(() => document.querySelector('.hero-card h2').textContent);
  const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(200); };
  const startHero = async () => { await page.evaluate(() => document.querySelector('.hero-card [data-action="start-routine"]').click()); await page.waitForTimeout(250); };

  // Which routine is next.
  const p = plan('p1');
  await open(p);
  ok('with no sessions yet, the first routine is next', await hero() === 'Ready for Build muscle · Full Body A?', await hero());
  await open(p, [S('w1', p[0], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('after Day 1, Home offers Day 2 of the plan', await hero() === 'Ready for Build muscle · Full Body B?' && /Next in your plan, after Build muscle · Full Body A on/.test(await page.textContent('.hero-card')), await hero());
  await open(p, [S('w1', p[0], '2026-12-10', [X('barbell-row', [W(50, 6)])]), S('w3', p[2], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('after the last day, the plan wraps back to Day 1', await hero() === 'Ready for Build muscle · Full Body A?', await hero());
  const mixed = [p[0], R('c1', 'My arms day', [E('dumbbell-biceps-curl')]), p[1], p[2]];
  await open(mixed, [S('w1', p[0], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('a routine outside the plan does not interrupt the plan order', await hero() === 'Ready for Build muscle · Full Body B?', await hero());
  const old = plan('old');
  await open(old, [S('w1', { name: old[1].name }, '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('older sessions without a routine link are matched by name, and older plans by their day naming', await hero() === 'Ready for Build muscle · Full Body C?', await hero());
  const loose = [R('a', 'Push', [E('barbell-bench-press')]), R('b', 'Pull', [E('barbell-row')])];
  await open(loose, [S('w1', loose[1], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('routines that are not a plan follow the list order and wrap', await hero() === 'Ready for Push?', await hero());

  // Next shown on Train and Routines.
  await open(p, [S('w1', p[0], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  await go('routines');
  const cards = await page.evaluate(() => [...document.querySelectorAll('.routine-card')].map((c) => c.querySelector('h3').textContent + ' | ' + c.querySelector('.routine-last').textContent));
  ok('Routines marks the next one and shows when each was last done', cards[0] === 'Build muscle · Full Body A | Last done Dec 14' && cards[1] === 'Build muscle · Full Body B | Next upNot done yet' && cards[2] === 'Build muscle · Full Body C | Not done yet', JSON.stringify(cards));
  await go('train');
  ok('Train marks the next routine', await page.evaluate(() => [...document.querySelectorAll('.routine-quick')].filter((q) => q.querySelector('.next-tag')).map((q) => q.querySelector('strong').textContent.replace('Next', '').trim()).join()) === 'Build muscle · Full Body B');

  // Starting and finishing a routine moves the plan on.
  await go('overview');
  await startHero();
  ok('a routine with no targets met starts straight away', !(await page.$('#targets-form')) && (await db()).activeWorkout?.routineId === 'p12');
  await page.fill('#focus-amount', '6'); await page.click('[data-action="focus-complete"]'); await page.waitForTimeout(150);
  await page.click('[data-action="finish-workout"]'); await page.click('[data-action="confirm-finish"]'); await page.waitForTimeout(300);
  let d = await db();
  ok('the saved session keeps its routine link', d.workouts.find((w) => w.routineId === 'p12') !== undefined);
  await page.evaluate(() => document.querySelector('.modal-close')?.click()); await go('overview');
  ok('after finishing Day 2, Home offers Day 3', await hero() === 'Ready for Build muscle · Full Body C?', await hero());
  const saved = d.workouts.find((w) => w.routineId === 'p12');
  await page.evaluate((id) => { const b = document.createElement('button'); b.dataset.action = 'edit-session'; b.dataset.id = id; document.body.appendChild(b); b.click(); }, saved.id); await page.waitForTimeout(200);
  ok('editing a saved session keeps its routine link', (await db()).activeWorkout?.routineId === 'p12');

  // Today's targets.
  const day = R('t1', 'Upper', [E('barbell-bench-press'), E('assisted-pull-up'), E('push-up', 3, 10), E('barbell-row')]);
  const last = S('h1', day, '2026-12-14', [X('barbell-bench-press', [W(60, 8), W(60, 8), W(60, 9)]), X('assisted-pull-up', [W(30, 8), W(30, 8), W(30, 8)]), X('push-up', [W(0, 10), W(0, 12), W(0, 10)], 10), X('barbell-row', [W(50, 8), W(50, 7), W(50, 8)])]);
  await open([day], [last]);
  await startHero();
  const rows = await page.evaluate(() => [...document.querySelectorAll('.target-row')].map((r) => r.querySelector('legend').textContent + ' | ' + [...r.querySelectorAll('.target-option > span:first-of-type')].map((x) => x.textContent).join(' / ')));
  ok('Today\'s targets lists only movements where every target was reached', rows.length === 3 && !rows.some((r) => /Barbell Row/.test(r)), JSON.stringify(rows));
  ok('the bench offers +2.5 kg, keep 60 kg, or edit', rows[0] === 'Barbell Bench Press | Accept 62.5 kg / Keep current 60 kg / Edit', rows[0]);
  ok('assisted pull-ups offer less assistance', rows[1] === 'Assisted Pull-Up | Accept 27.5 kg assistance / Keep current 30 kg assistance / Edit', rows[1]);
  ok('push-ups (no load) offer one more rep', rows[2] === 'Push-Up | Accept 11 reps per set / Keep current 10 reps per set / Edit', rows[2]);
  ok('Accept is chosen by default and the note says these are suggestions', await page.evaluate(() => [...document.querySelectorAll('.target-row')].every((r) => r.querySelector('input[value="accept"]').checked)) && /suggestions from your own log, not advice/.test(await page.textContent('.targets-intro')));
  ok('no workout starts until you choose', !(await db()).activeWorkout);
  await page.click('.modal [data-action="close-modal"]'); await page.waitForTimeout(150);
  ok('Cancel starts nothing', !(await db()).activeWorkout && !(await page.$('#targets-form')));
  await startHero();
  await page.check('.target-row[data-ti="1"] input[value="keep"]');
  await page.fill('.target-row[data-ti="2"] .target-edit', '12');
  ok('typing in Edit selects Edit', await page.isChecked('.target-row[data-ti="2"] input[value="edit"]'));
  await page.click('[data-action="targets-start"]'); await page.waitForTimeout(250);
  let a = (await db()).activeWorkout;
  ok('Accept sets the new load on every working set', a.exercises[0].sets.map((s) => s.weight).join() === '62.5,62.5,62.5', a.exercises[0].sets.map((s) => s.weight).join());
  ok('Keep current leaves last time\'s loads', a.exercises[1].sets.map((s) => s.weight).join() === '30,30,30');
  ok('Edit on a no-load movement sets the reps target', a.exercises[2].targetReps === 12 && a.exercises[2].sets.every((s) => s.weight === 0));
  ok('a movement with no suggestion is untouched', a.exercises[3].sets.map((s) => s.weight).join() === '50,50,50' && a.exercises[3].targetReps === 8);
  ok('the workout opens on the accepted load', await page.inputValue('#focus-load') === '62.5');

  await open([day], [last], { unit: 'lb' });
  await startHero();
  await page.fill('.target-row[data-ti="0"] .target-edit', '140');
  await page.check('.target-row[data-ti="1"] input[value="accept"]');
  await page.click('[data-action="targets-start"]'); await page.waitForTimeout(250);
  a = (await db()).activeWorkout;
  ok('in pounds, an edited load is stored in kg', Math.abs(a.exercises[0].sets[0].weight - 140 / 2.20462) < 0.01, String(a.exercises[0].sets[0].weight));
  await open([day], [last], { stepKg: 1.25 });
  await startHero();
  ok('the suggestion follows the Load step setting', /Accept 61.25 kg/.test(await page.textContent('.target-row[data-ti="0"]')));
  await page.fill('.target-row[data-ti="0"] .target-edit', '');
  await page.click('[data-action="targets-start"]'); await page.waitForTimeout(200);
  ok('an empty Edit is refused with a message', !(await db()).activeWorkout && /Enter a target for Barbell Bench Press/.test(await page.textContent('#toast-root')));
  const lowAssist = S('h2', day, '2026-12-14', [X('assisted-pull-up', [W(2.5, 8), W(2.5, 8), W(2.5, 8)])]);
  await open([R('t2', 'Pull', [E('assisted-pull-up')])], [{ ...lowAssist, routineId: 't2', name: 'Pull' }]);
  await startHero();
  ok('at the smallest assistance, the suggestion is no assistance', /Accept No assistance/.test(await page.textContent('.target-row')));
  await page.click('[data-action="targets-start"]'); await page.waitForTimeout(250);
  ok('accepting no assistance sets the assistance to 0', (await db()).activeWorkout.exercises[0].sets.every((s) => s.weight === 0));

  // Codex review: Keep current on a reps target keeps the number it shows.
  const pu = R('t3', 'Calisthenics', [E('push-up', 3, 10)]);
  await open([pu], [S('h3', pu, '2026-12-14', [X('push-up', [W(0, 11), W(0, 11), W(0, 12)], 11)])]);
  await startHero();
  ok('Keep current shows last session\'s rep target', /Keep current 11 reps per set/.test(await page.textContent('.target-row')));
  await page.check('.target-row input[value="keep"]');
  await page.click('[data-action="targets-start"]'); await page.waitForTimeout(250);
  ok('Keep current starts with that rep target, not the routine\'s original', (await db()).activeWorkout.exercises[0].targetReps === 11, String((await db()).activeWorkout.exercises[0].targetReps));
  // Codex review: a plan id is authoritative, even with one day left.
  const twin = [R('q2', 'Build muscle · Full Body B', [E('barbell-row')], { planId: 'q', days: 'Day 2 of 3' }), ...plan('z')];
  await open(twin, [S('w1', twin[0], '2026-12-14', [X('barbell-row', [W(50, 6)])])]);
  ok('a plan with one day left does not borrow days from another plan with the same name', await hero() === 'Ready for Build muscle · Full Body B?' && await page.evaluate(() => document.querySelector('.hero-card [data-action="start-routine"]').dataset.id) === 'q2');
  // Codex review: a session linked to a deleted routine is not credited to a new routine with the same name.
  const fresh = plan('n1');
  await open(fresh, [{ ...S('w1', fresh[0], '2026-12-14', [X('barbell-row', [W(50, 6)])]), routineId: 'deleted-a' }]);
  await go('routines');
  ok('a session from a deleted routine does not count for a new routine with the same name', (await page.textContent('.routine-card .routine-last')).includes('Not done yet'));
  await go('overview');
  ok('so the new plan still starts at Day 1', await hero() === 'Ready for Build muscle · Full Body A?', await hero());

  // Fit, size and contrast on a phone in both themes.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await open([day], [last], { theme });
    await startHero();
    const r = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.modal button, .modal input, .target-option')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.height < 43.5 || (b.width < 43.5 && e.type !== 'radio')) && !e.matches('[type="radio"]'); }).map((e) => e.className || e.tagName) }));
    if (r.ov > 0) fails.push(theme + ' overflow ' + r.ov);
    r.small.forEach((x) => fails.push(theme + ' small ' + x));
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' targets contrast ' + f));
    await page.click('.modal [data-action="close-modal"]'); await go('routines');
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' routines contrast ' + f));
  }
  ok('next-routine labels and the targets step fit 390 px, have 44 px controls and pass WCAG AA in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('plan tracking causes no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

// ---------- 40. Guide coverage inventory and the weekly review ----------
{
  const builtIns = [...readFileSync(new URL('../app.js', import.meta.url), 'utf8').matchAll(/\['([^']+)','[^']+','[^']+','(?:Compound|Isolation|Hold|Carry)','[^']* [^']*'\]/g)].map((m) => m[1]);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  await page.goto(BASE + '/app.html'); await page.waitForTimeout(200);

  // Guides.
  const ids = await page.evaluate(() => Object.fromEntries(['dumbbell chest fly', 'one-arm dumbbell row', 'assisted pull-up', 'v-up', 'dumbbell step-up'].map((k) => [k, window.SetwiseBundledGuides.records[k]?.id])));
  ok('dumbbell fly, one-arm dumbbell row and assisted pull-up use their own guides, not the machine fly, kettlebell row or plain pull-up', ids['dumbbell chest fly'] === 'db-fly' && ids['one-arm dumbbell row'] === 'single-arm-db-row' && ids['assisted pull-up'] === 'assisted-pull-ups', JSON.stringify(ids));
  ok('V-Up and Dumbbell Step-Up now have offline guides', ids['v-up'] === 'v-ups' && ids['dumbbell step-up'] === 'step-ups', JSON.stringify(ids));
  const uncovered = await page.evaluate((names) => names.filter((n) => !window.SetwiseBundledGuides.records[n.toLowerCase()]), builtIns);
  ok('inventory: every one of the ' + builtIns.length + ' built-in exercises has an offline guide except Cable Wood Chop, which RepDB has no record for', builtIns.length === 52 && JSON.stringify(uncovered) === '["Cable Wood Chop"]', JSON.stringify(uncovered));
  const g = (ex) => page.evaluate((ex) => window.SetwiseGuide.render(ex), ex);
  const fly = await g({ id: 'dumbbell-chest-fly', name: 'Dumbbell Chest Fly', equipment: 'Dumbbell' });
  ok('the dumbbell fly guide describes dumbbells on a bench', /Lie flat on a bench with dumbbells/.test(fly) && !/machine/i.test(fly));
  const chop = await g({ id: 'cable-wood-chop', name: 'Cable Wood Chop', equipment: 'Cable' });
  ok('Cable Wood Chop gets rotation cues, not crunch cues', /Rotate through your upper torso/.test(chop) && !/pulling on your neck/.test(chop));

  // Weekly review. Dates relative to the current Monday-Sunday week.
  const mon = new Date(); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
  const day = (weeksAgo, plus = 0) => { const d = new Date(mon); d.setDate(d.getDate() - 7 * weeksAgo + plus); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const W = (w, r, type = 'working') => ({ weight: w, reps: r, seconds: 0, rpe: null, type });
  const X = (exerciseId, sets) => ({ exerciseId, targetSets: sets.length, targetReps: 8, rest: 90, sets });
  const S = (id, date, exs) => ({ id, name: 'Session ' + id, date, startedAt: date + 'T09:00:00Z', endedAt: date + 'T10:00:00Z', duration: 60, notes: '', exercises: exs });
  const log = [
    S('a', day(2), [X('barbell-bench-press', [W(60, 8)]), X('assisted-pull-up', [W(20, 8)])]),
    S('b', day(1), [X('barbell-bench-press', [W(62.5, 8)]), X('assisted-pull-up', [W(40, 8)])]),
    S('c', day(0), [X('barbell-bench-press', [W(100, 8, 'warmup'), W(60, 5)]), X('assisted-pull-up', [W(10, 8)])]),
    S('d', day(0), [X('barbell-back-squat', [W(100, 5)])]),
  ];
  const open = async (workouts, prefs = {}) => {
    await page.evaluate(([w, p]) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: w, preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, weeklyTarget: 4, ...p } })), [workouts, prefs]);
    await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150);
    await page.evaluate(() => document.querySelector('[data-view="progress"]').click()); await page.waitForTimeout(200);
  };
  const panel = () => page.evaluate(() => { const p = document.querySelector('#review-panel'); return p ? { week: p.querySelector('.review-week-name').textContent, tiles: [...p.querySelectorAll('.review-tile')].map((t) => t.innerText.replace(/\s+/g, ' ').trim()), records: [...p.querySelectorAll('.review-list li')].map((l) => l.innerText.replace(/\s+/g, ' ').trim()), empty: [...p.querySelectorAll('.review-empty')].map((e) => e.textContent), chips: [...p.querySelectorAll('.review-chips li')].map((c) => c.textContent), older: p.querySelector('[data-id="older"]').disabled, newer: p.querySelector('[data-id="newer"]').disabled } : null; });
  const click = async (k) => { await page.click('#review-panel [data-action="review-week"][data-id="' + k + '"]'); await page.waitForTimeout(100); };

  await open(log);
  let r = await panel();
  ok('the weekly review sits on Progress and starts on this week', r && r.week === 'This week so far' && r.newer === true && r.older === false, JSON.stringify(r));
  ok('sessions are counted against the weekly target', r.tiles[0] === 'Sessions 2 / 4 2 sessions to weekly target', r.tiles[0]);
  ok('time trained adds session durations', r.tiles[1] === 'Time trained 120 min ▲ +60 min (+100%) vs week before', r.tiles[1]);
  ok('volume matches the dashboard and excludes assisted movements, with the change from last week', r.tiles[2] === 'Volume 1,600 kg ▲ +1,100 kg (+220%) vs week before', r.tiles[2]);
  ok('working sets leave out warm-ups', r.tiles[3] === 'Working sets 3 sets ▲ +1 set (+50%) vs week before', r.tiles[3]);
  ok('a first-ever log, a lighter set and a heavy warm-up are not called records', r.records.length === 0 && r.empty[0] === 'No new estimated-1RM records this week.', JSON.stringify(r));
  ok('most trained muscles list working sets per muscle', JSON.stringify(r.chips) === JSON.stringify(['Back · 1 set', 'Chest · 1 set', 'Quads · 1 set']), JSON.stringify(r.chips));

  await click('older');
  r = await panel();
  ok('Earlier shows last week, and Later is enabled again', r.week === 'Last week' && r.newer === false, JSON.stringify(r));
  ok('a heavier estimated 1RM than anything before that week is a record, with before and after', JSON.stringify(r.records) === JSON.stringify(['Barbell Bench Press 62.5 kg × 8 · estimated 1RM 76 → 79.2 kg']), JSON.stringify(r.records));
  ok('more assistance on an assisted pull-up is never a record', !r.records.some((x) => /Assisted/.test(x)));
  ok('an equal week shows no change', r.tiles[1].includes('Same as the week before'), r.tiles[1]);
  ok('a past week below target says how many short', r.tiles[0] === 'Sessions 1 / 4 3 sessions short of target', r.tiles[0]);
  ok('keyboard focus stays on the week button', await page.evaluate(() => document.activeElement?.dataset.id === 'older'));
  for (let i = 0; i < 14; i++) if (!(await panel()).older) await click('older');
  r = await panel();
  ok('the review goes back 12 weeks, then Earlier is disabled', r.week === '12 weeks ago' && r.older === true && r.empty.includes('No sessions logged this week.') && r.tiles[2].includes('No sessions the week before'), JSON.stringify(r));
  ok('focus moves to the enabled button when Earlier is disabled', await page.evaluate(() => document.activeElement?.dataset.id === 'newer'));

  await open(log, { weeklyTarget: 2, unit: 'lb' });
  r = await panel();
  ok('meeting the target says so', r.tiles[0] === 'Sessions 2 / 2 Weekly target met', r.tiles[0]);
  ok('volume follows the lb setting', /^Volume 3,527 lb/.test(r.tiles[2]), r.tiles[2]);
  await click('older');
  ok('records follow the lb setting', (await panel()).records[0] === 'Barbell Bench Press 137.79 lb × 8 · estimated 1RM 167.6 → 174.5 lb', (await panel()).records[0]);

  await open([]);
  r = await panel();
  ok('with no log, the review says so plainly', r.tiles[0] === 'Sessions 0 / 4 4 sessions to weekly target' && r.empty.join('|') === 'No sessions logged this week.|No working sets logged this week.', JSON.stringify(r));
  await open([{ id: 'bw1', name: 'BW', date: day(1), startedAt: day(1) + 'T09:00:00Z', endedAt: day(1) + 'T09:20:00Z', duration: 20, notes: '', exercises: [X('push-up', [W(0, 12)])] }, { id: 'bw2', name: 'BW', date: day(0), startedAt: day(0) + 'T09:00:00Z', endedAt: day(0) + 'T09:20:00Z', duration: 20, notes: '', exercises: [X('push-up', [W(0, 15)])] }]);
  ok('bodyweight-only weeks say there was no volume, not that there were no sessions', (await panel()).tiles[2] === 'Volume 0 kg Also none the week before', (await panel()).tiles[2]);
  ok('the review says it is a summary of your own log', /A summary of your own log on this device/.test(await page.textContent('#review-panel')));

  // Codex review: a RepDB library exercise logged this week is relabelled once the catalog arrives.
  {
    const c2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p2 = await c2.newPage();
    let release; const gate = new Promise((r) => { release = r; });
    await p2.route('https://raw.githubusercontent.com/**', async (route) => {
      if (!/exercises\.json$/.test(route.request().url())) return route.abort();
      await gate;
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ exercises: [{ id: 'zercher-test-press', name_en: 'Zercher Test Press', category: 'strength', force_type: 'push', mechanic: 'compound', body_part: 'chest', primary_muscles: ['pectoralis_major'], equipment: 'barbell', instructions_en: ['a'], images: { flat: { start: 'images/flat/x-start.webp', peak: 'images/flat/x-peak.webp' } } }] }) });
    });
    await p2.goto(BASE + '/app.html');
    const lib = [S('r1', day(1), [X('repdb-zercher-test-press', [W(40, 8)])]), S('r2', day(0), [X('repdb-zercher-test-press', [W(50, 8)])])];
    await p2.evaluate((w) => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 1, routines: [], customExercises: [], measurements: [], workouts: w, preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, weeklyTarget: 4 } })), lib);
    await p2.reload(); await p2.waitForTimeout(200);
    await p2.evaluate(() => document.querySelector('[data-view="progress"]').click()); await p2.waitForTimeout(200);
    const before = await p2.textContent('#review-panel .review-list');
    release(); await p2.waitForTimeout(600);
    const after = await p2.evaluate(() => ({ rec: document.querySelector('#review-panel .review-list')?.textContent || '', chips: [...document.querySelectorAll('#review-panel .review-chips li')].map((c) => c.textContent) }));
    ok('the weekly review relabels a RepDB library exercise when the catalog finishes loading', !/Zercher/.test(before) && /Zercher Test Press/.test(after.rec) && after.chips.includes('Chest · 1 set'), JSON.stringify({ before, after }));
    await c2.close();
  }

  const fails = [];
  for (const theme of ['dark', 'light']) {
    await open(log, { theme }); await click('older');
    const m = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('#review-panel button')].filter((b) => { const x = b.getBoundingClientRect(); return x.height < 43.5 || x.width < 43.5; }).length, clip: [...document.querySelectorAll('#review-panel .review-tile, #review-panel .review-item')].filter((e) => e.scrollWidth > e.clientWidth + 1).length }));
    if (m.ov > 0) fails.push(theme + ' overflow ' + m.ov);
    if (m.small) fails.push(theme + ' small buttons ' + m.small);
    if (m.clip) fails.push(theme + ' clipped ' + m.clip);
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' contrast ' + f));
  }
  ok('the weekly review fits 390 px, has 44 px buttons and passes WCAG AA in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('guides and the weekly review cause no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

// ---------- 41. Backup restore preview and validation, backup reminder, storage protection ----------
{
  const E = (exerciseId, sets = 1, reps = 8) => ({ exerciseId, sets, reps, rest: 90 });
  const W = (w, r) => ({ weight: w, reps: r, seconds: 0, rpe: null, type: 'working' });
  const X = (exerciseId, sets) => ({ exerciseId, targetSets: sets.length, targetReps: 8, rest: 90, sets });
  const S = (id, date, exs, end) => ({ id, name: 'Session ' + id, date, startedAt: date + 'T09:00:00Z', endedAt: end || date + 'T10:00:00Z', duration: 60, notes: '', exercises: exs });
  const ago = (days) => { const d = new Date(Date.now() - days * 864e5); return d.toISOString(); };
  const dOnly = (days) => ago(days).slice(0, 10);
  const routine = { id: 'r1', name: 'Upper', focus: 'Upper body', notes: '', exercises: [E('barbell-row')] };
  const base = (over = {}) => ({ version: 1, routines: [routine], customExercises: [], measurements: [], workouts: [], preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90 }, ...over });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  const setDb = async (data) => { await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data); await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150); };
  const db = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(150); };
  const toast = () => page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  const choose = async (payload, name = 'backup.json') => {
    await go('settings');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="import-data"]')]);
    await fc.setFiles({ name, mimeType: 'application/json', buffer: Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)) });
    await page.waitForTimeout(250);
  };
  const exportFile = async (selector) => { const [dl] = await Promise.all([page.waitForEvent('download'), page.click(selector)]); return JSON.parse(readFileSync(await dl.path(), 'utf8')); };
  await page.goto(BASE + '/app.html');

  // A real export restores exactly, with an accurate preview.
  const original = base({ workouts: [S('w1', '2026-11-02', [X('barbell-row', [W(50, 8), W(52.5, 6)])]), S('w2', '2026-12-01', [X('barbell-bench-press', [W(60, 8)])])], measurements: [{ id: 'm1', date: '2026-11-01', weight: 80 }], customExercises: [{ id: 'my-move', name: 'My Move', muscle: 'Back', equipment: 'Cable', kind: 'Compound', instructions: '', custom: true }], preferences: { unit: 'lb', onboardedAt: 'x', restSeconds: 120 } });
  await setDb(original);
  await go('settings');
  const file = await exportFile('[data-action="export-data"]');
  await setDb(base({ workouts: [S('z', '2026-10-01', [X('barbell-row', [W(40, 8)])])] }));
  await choose(file);
  const preview = await page.evaluate(() => ({ title: document.querySelector('.modal-head h2')?.textContent, rows: [...document.querySelectorAll('.import-row')].map((r) => r.innerText.replace(/\s+/g, ' ').trim()), warn: !!document.querySelector('.import-warn'), replace: document.querySelector('.import-replace')?.innerText.replace(/\s+/g, ' ') }));
  ok('importing shows a preview before anything is replaced', preview.title === 'Restore this backup?' && (await db()).workouts[0].id === 'z', JSON.stringify(preview));
  ok('the preview lists what the backup holds, with its date range', preview.rows.some((r) => r.startsWith('Backup made')) && preview.rows.includes('Workouts 2 Nov 2, 2026 – Dec 1, 2026') && preview.rows.includes('Routines 1') && preview.rows.includes('Custom exercises 1') && preview.rows.includes('Body measurements 1') && preview.rows.includes('Progress photos 0'), JSON.stringify(preview.rows));
  ok('a clean backup shows no warning about unreadable records', !preview.warn);
  ok('the preview says what this browser holds now, and that backup photos replace current ones', /This browser now has 1 workout and 1 routine\./.test(preview.replace) && /Progress photos in this backup will replace the photos in this browser\./.test(preview.replace) && !/newer than anything/.test(preview.replace), preview.replace);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  let d = await db();
  ok('confirming restores the backup exactly', JSON.stringify(d.workouts) === JSON.stringify(original.workouts) && JSON.stringify(d.measurements) === JSON.stringify(original.measurements) && JSON.stringify(d.customExercises) === JSON.stringify(original.customExercises) && d.preferences.unit === 'lb' && d.preferences.restSeconds === 120);
  ok('a restored backup counts as backed up at its export time', d.preferences.lastBackupAt === file.exportedAt, d.preferences.lastBackupAt + ' vs ' + file.exportedAt);

  // Newer data in this browser is called out, and can be exported from the preview.
  await setDb(base({ workouts: [S('n1', '2026-12-10', [X('barbell-row', [W(50, 8)])]), S('n2', '2026-12-11', [X('barbell-row', [W(50, 8)])])] }));
  await choose(file);
  const rep = await page.textContent('.import-replace');
  ok('workouts missing from the backup are flagged as lost if you continue', /2 workouts here are not in this backup and will be lost/.test(rep), rep);
  const mine = await exportFile('.import-replace [data-action="export-data"]');
  ok('"Export this browser first" downloads the current data and keeps the preview open', mine.workouts.length === 2 && !!(await page.$('[data-action="confirm-import"]')));
  await page.click('.modal [data-action="close-modal"]'); await page.waitForTimeout(100);
  ok('Cancel leaves the data unchanged', (await db()).workouts.map((w) => w.id).join() === 'n1,n2');

  // Codex review: a later workout on the same day as the backup is still flagged.
  await setDb(base({ workouts: [...original.workouts, S('eve', '2026-12-01', [X('barbell-row', [W(50, 8)])], '2026-12-01T19:00:00Z')] }));
  await choose(file);
  ok('a workout saved later on the backup\'s last day is flagged as lost', /1 workout here is not in this backup and will be lost/.test(await page.textContent('.import-replace')), await page.textContent('.import-replace'));
  await page.click('.modal [data-action="close-modal"]');
  // Codex review: the "asked the browser to keep data" marker belongs to this browser, not the backup.
  await setDb(base());
  await choose({ ...file, preferences: { ...file.preferences, persistAskedAt: '2026-01-01T00:00:00.000Z' } });
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  ok('restoring does not copy the other browser\'s storage-request marker', !('persistAskedAt' in (await db()).preferences), JSON.stringify((await db()).preferences));
  await setDb(base({ preferences: { onboardedAt: 'x', persistAskedAt: '2026-12-15T00:00:00.000Z' } }));
  await choose(file);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  ok('restoring keeps this browser\'s own storage-request marker', (await db()).preferences.persistAskedAt === '2026-12-15T00:00:00.000Z');

  // Damaged records are counted and left out, not silently dropped.
  const damaged = base({ workouts: [S('ok1', '2026-12-01', [X('barbell-row', [W(50, 8)])]), S('bad1', '2026-12-02', [X('barbell-row', [W('abc', 8)])]), { id: 'bad2', date: '2026-12-03' }, S('bad3', 'yesterday', [])], routines: [routine, { id: 'r2', exercises: [] }], measurements: [{ id: 'm', weight: 80 }] });
  await choose(damaged);
  const warn = await page.textContent('.import-warn');
  ok('unreadable records are listed before importing', /3 workouts, 1 routine, 1 body measurement will be left out/.test(warn), warn);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  d = await db();
  ok('only the readable records are restored', d.workouts.map((w) => w.id).join() === 'ok1' && d.routines.length === 1 && d.measurements.length === 0);
  ok('an absurd value (a 5,000 kg set) is treated as unreadable', await (async () => { await choose(base({ workouts: [S('big', '2026-12-01', [X('barbell-row', [W(5000, 1)])])] })); const t = await page.evaluate(() => document.querySelector('.import-warn')?.textContent || ''); await page.click('.modal [data-action="close-modal"]'); return /1 workout will be left out/.test(t); })());

  // Not a backup, broken JSON, too large: refused, nothing changes.
  const before = JSON.stringify(await db());
  await choose({ hello: 'world' });
  ok('a JSON file that is not a Setwise backup is refused', /This file is not a Setwise backup/.test(await toast()) && !(await page.$('[data-action="confirm-import"]')));
  await page.waitForTimeout(3500);
  await choose('{ not json');
  ok('a file that is not JSON is refused with the same plain message', /This file is not a Setwise backup/.test(await toast()));
  await page.waitForTimeout(3500);
  { // Playwright refuses in-memory buffers over 50 MB, so use a real file.
    const fs2 = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
    const big = path.join(os.tmpdir(), 'setwise-too-big-backup.json');
    fs2.writeFileSync(big, Buffer.alloc(65 * 1024 * 1024, 32));
    await go('settings');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="import-data"]')]);
    await fc.setFiles(big);
    await page.waitForTimeout(250);
    fs2.unlinkSync(big);
  }
  ok('a file over 64 MB is refused before it is read', /too large to be a Setwise backup/.test(await toast()));
  await choose(base({ measurements: 'oops' }));
  ok('a backup whose lists are damaged is refused', /damaged and cannot be restored/.test(await toast()));
  ok('refused files change nothing', JSON.stringify(await db()) === before);

  // Hostile content: no prototype pollution, unknown fields and non-plain preferences dropped, names escaped.
  const hostile = '{"version":1,"routines":[],"workouts":[{"id":"x","name":"<img src=x onerror=window.__xss=1>","date":"2026-12-01","exercises":[]}],"evil":{"a":1},"__proto__":{"polluted":"yes"},"preferences":{"__proto__":{"polluted":"yes"},"unit":"kg","theme":{"x":1},"onboardedAt":"x"},"exportedAt":"<b>2026</b>"}';
  await choose(hostile);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  d = await db();
  await go('progress');
  const safe = await page.evaluate(() => ({ polluted: ({}).polluted, xss: window.__xss }));
  ok('a hostile backup cannot pollute object prototypes or run script', safe.polluted === undefined && safe.xss === undefined, JSON.stringify(safe));
  ok('unknown top-level fields and non-plain preference values are dropped', !('evil' in d) && typeof d.preferences.theme === 'string' && !Object.prototype.hasOwnProperty.call(d.preferences, '__proto__'), JSON.stringify(Object.keys(d)) + ' ' + JSON.stringify(d.preferences.theme));
  ok('an invalid export date is ignored', !String(d.preferences.lastBackupAt).includes('<b>'));

  // Backup reminder on Home.
  const three = [S('a', dOnly(30), [X('barbell-row', [W(50, 8)])], ago(30)), S('b', dOnly(20), [X('barbell-row', [W(50, 8)])], ago(20)), S('c', dOnly(5), [X('barbell-row', [W(50, 8)])], ago(5))];
  const card = () => page.evaluate(() => document.querySelector('.backup-card')?.innerText.replace(/\s+/g, ' ') || '');
  await setDb(base({ workouts: three.slice(0, 2) }));
  ok('no reminder with fewer than 3 workouts', await card() === '');
  await setDb(base({ workouts: three }));
  ok('with 3 workouts and no backup, Home asks for one', /You have 3 workouts and no backup yet\./.test(await card()), await card());
  await exportFile('.backup-card [data-action="export-data"]');
  ok('exporting hides the reminder and records the time', await card() === '' && !!(await db()).preferences.lastBackupAt);
  await go('settings');
  ok('Settings shows the last backup date', /Last backup: [A-Z][a-z]{2} \d{1,2}, \d{4}\./.test(await page.textContent('#app-content')));
  await setDb(base({ workouts: three, preferences: { onboardedAt: 'x', lastBackupAt: ago(25) } }));
  ok('25 days after a backup, with newer workouts, Home reminds again', /2 workouts since your last backup on/.test(await card()), await card());
  // Codex review: the 3-workout threshold applies only before the first backup.
  await setDb(base({ workouts: three.slice(1, 3), preferences: { onboardedAt: 'x', lastBackupAt: ago(25) } }));
  ok('after an early backup, the 14-day reminder still comes with fewer than 3 workouts', /2 workouts since your last backup on/.test(await card()), await card());
  await setDb(base({ workouts: three, preferences: { onboardedAt: 'x', lastBackupAt: ago(10) } }));
  ok('10 days after a backup there is no reminder yet', await card() === '');
  await setDb(base({ workouts: three, preferences: { onboardedAt: 'x', lastBackupAt: ago(2) } }));
  ok('a recent backup covering everything means no reminder', await card() === '');
  await setDb(base({ workouts: three }));
  await page.click('[data-action="backup-snooze"]'); await page.waitForTimeout(150);
  await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150);
  ok('"Remind me in a week" hides the reminder, also after a reload', await card() === '' && Date.parse((await db()).preferences.backupSnoozeUntil) > Date.now() + 6.9 * 864e5);
  await setDb(base({ workouts: three, preferences: { onboardedAt: 'x', backupSnoozeUntil: ago(1) } }));
  ok('after the week it comes back', /no backup yet/.test(await card()));
  await setDb(base({ workouts: three, activeWorkout: { id: 'act', name: 'Now', date: dOnly(0), startedAt: ago(0), exercises: [] } }));
  ok('no reminder while a workout is in progress', await card() === '');

  // Storage protection, with the Storage API mocked to each state.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await setDb(base({ workouts: three, preferences: { onboardedAt: 'x', theme } }));
    const m = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.backup-card button')].filter((b) => b.getBoundingClientRect().height < 43.5).length }));
    if (m.ov > 0) fails.push(theme + ' home overflow'); if (m.small) fails.push(theme + ' small reminder buttons');
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' home ' + f));
    await choose(file);
    const mm = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.modal button')].filter((b) => { const r = b.getBoundingClientRect(); return r.height < 43.5 || r.width < 43.5; }).length }));
    if (mm.ov > 0) fails.push(theme + ' preview overflow'); if (mm.small) fails.push(theme + ' small preview buttons ' + mm.small);
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' preview ' + f));
    await page.click('.modal [data-action="close-modal"]');
    await go('settings'); await page.waitForTimeout(100);
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' settings ' + f));
  }
  ok('the reminder, the restore preview and Settings fit 390 px, have 44 px buttons and pass WCAG AA in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('backup and restore cause no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();

  const storagePage = async (mode) => {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await c.addInitScript((mode) => {
      window.__persistCalls = 0;
      const state = { persisted: mode === 'persisted' };
      const api = { persisted: async () => state.persisted, persist: async () => { window.__persistCalls++; if (mode !== 'refuse') state.persisted = true; return state.persisted; }, estimate: async () => ({ usage: 0, quota: 1 }) };
      if (mode === 'unsupported') Object.defineProperty(Navigator.prototype, 'storage', { get: () => undefined, configurable: true });
      else Object.defineProperty(Navigator.prototype, 'storage', { get: () => api, configurable: true });
    }, mode);
    const p = await c.newPage();
    await p.route('https://raw.githubusercontent.com/**', (r) => r.abort());
    await p.goto(BASE + '/app.html');
    return { c, p };
  };
  const status = (p) => p.evaluate(() => ({ text: document.querySelector('#storage-status')?.textContent, btn: !document.querySelector('#storage-persist')?.hidden }));
  const openSettings = async (p) => { await p.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), base()); await p.reload({ waitUntil: 'networkidle' }); await p.evaluate(() => document.querySelector('[data-view="settings"]').click()); await p.waitForTimeout(200); };
  let { c, p } = await storagePage('persisted'); await openSettings(p);
  let st = await status(p);
  ok('Settings says when storage is protected, with no button', /^Protected\./.test(st.text) && !st.btn, JSON.stringify(st));
  await c.close();
  ({ c, p } = await storagePage('best-effort')); await openSettings(p);
  st = await status(p);
  ok('unprotected storage is explained plainly, with Safari\'s 7-day rule, and a button to ask', /^Not protected\./.test(st.text) && /Safari .* 7 days/.test(st.text) && st.btn, JSON.stringify(st));
  await p.click('#storage-persist'); await p.waitForTimeout(200);
  st = await status(p);
  ok('asking updates the status when the browser agrees', /^Protected\./.test(st.text) && !st.btn && /will keep Setwise/.test(await p.textContent('.toast-root')), JSON.stringify(st));
  await c.close();
  ({ c, p } = await storagePage('refuse')); await openSettings(p);
  await p.click('#storage-persist'); await p.waitForTimeout(200);
  ok('a refusal is reported honestly', /did not agree/.test(await p.textContent('.toast-root')) && /^Not protected\./.test((await status(p)).text));
  await c.close();
  ({ c, p } = await storagePage('unsupported')); await openSettings(p);
  ok('without the Storage API, Settings says it cannot tell', /cannot say whether/.test((await status(p)).text));
  await c.close();
  ({ c, p } = await storagePage('best-effort'));
  await p.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), base());
  await p.reload({ waitUntil: 'networkidle' }); await p.waitForTimeout(150);
  const finish = async () => {
    await p.evaluate(() => document.querySelector('.hero-card [data-action="start-routine"]').click()); await p.waitForTimeout(200);
    if (await p.$('#targets-form')) { await p.click('[data-action="targets-start"]'); await p.waitForTimeout(200); }
    await p.fill('#focus-amount', '8'); await p.click('[data-action="focus-complete"]'); await p.waitForTimeout(100);
    await p.click('[data-action="finish-workout"]'); await p.click('[data-action="confirm-finish"]'); await p.waitForTimeout(300);
    await p.evaluate(() => document.querySelector('.modal-close')?.click()); await p.evaluate(() => document.querySelector('[data-view="overview"]').click()); await p.waitForTimeout(150);
  };
  ok('nothing is requested before the first workout is saved', await p.evaluate(() => window.__persistCalls) === 0);
  await finish();
  ok('finishing the first workout asks the browser to keep the data once', await p.evaluate(() => window.__persistCalls) === 1);
  await finish();
  ok('later workouts do not ask again', await p.evaluate(() => window.__persistCalls) === 1);
  await c.close();
}

// ---------- 42. Achievements and the weekly target run ----------
{
  const W = (w, r, type = 'working') => ({ weight: w, reps: r, seconds: 0, rpe: null, type });
  const X = (exerciseId, sets) => ({ exerciseId, targetSets: sets.length, targetReps: 8, rest: 90, sets });
  const S = (id, date, exs) => ({ id, name: 'Session ' + id, date, startedAt: date + 'T09:00:00Z', endedAt: date + 'T10:00:00Z', duration: 60, notes: '', exercises: exs || [X('plank', [{ weight: 0, reps: 0, seconds: 30, rpe: null, type: 'working' }])] });
  const mon = new Date(); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
  const day = (weeksAgo, plus = 0) => { const d = new Date(mon); d.setDate(d.getDate() - 7 * weeksAgo + plus); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const routine = { id: 'r1', name: 'Upper', focus: 'Upper body', notes: '', exercises: [{ exerciseId: 'barbell-row', sets: 1, reps: 8, rest: 90 }] };
  const base = (workouts, prefs = {}) => ({ version: 1, routines: [routine], customExercises: [], measurements: [], workouts, preferences: { unit: 'kg', onboardedAt: 'x', restSeconds: 90, weeklyTarget: 2, lastBackupAt: new Date().toISOString(), ...prefs } });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  // The RepDB catalogue fetch is the one documented outside request (blocked below).
  const outside = []; page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('https://raw.githubusercontent.com/RepDB/')) outside.push(r.url()); });
  await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  await page.goto(BASE + '/app.html');
  const setDb = async (data) => { await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data); await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150); };
  const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(150); };
  const badges = async () => { await go('progress'); return page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#achievements-panel .ach-item')].map((li) => [li.dataset.badge, { earned: li.classList.contains('earned'), text: li.innerText.replace(/\s+/g, ' ').trim() }]))); };
  const fmt = (d) => new Date(d + 'T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const many = (n) => Array.from({ length: n }, (_, i) => S('s' + i, day(0, -i)));

  // Nothing logged.
  await setDb(base([]));
  ok('Home shows no achievements block before the first workout', !(await page.$('#achievements-strip')));
  let b = await badges();
  ok('Progress lists all 10 achievements, none earned, with their rules', Object.keys(b).length === 10 && !Object.values(b).some((x) => x.earned) && /Save your first workout\./.test(b['sessions-1'].text) && /0 of 10 so far\./.test(b['sessions-10'].text) && /0 of 10 earned/.test(await page.textContent('#achievements-panel .panel-subtitle')), JSON.stringify(b['sessions-10']));

  // Workout counts, at the threshold.
  await setDb(base(many(9)));
  b = await badges();
  ok('9 workouts: first workout earned, 10 workouts not yet, with progress shown', b['sessions-1'].earned && !b['sessions-10'].earned && /9 of 10 so far\./.test(b['sessions-10'].text), JSON.stringify(b['sessions-10']));
  ok('an achievement is dated by the workout that reached it', b['sessions-1'].text === 'First workout Earned ' + fmt(day(0, -8)) + ' Earned', b['sessions-1'].text);
  await setDb(base(many(10)));
  b = await badges();
  ok('the 10th workout earns "10 workouts", dated that day', b['sessions-10'].earned && b['sessions-10'].text.includes('Earned ' + fmt(day(0, 0))) && !b['sessions-50'].earned, JSON.stringify(b['sessions-10']));

  // Records: the first log of a movement, a heavier warm-up and an assisted movement do not count.
  await setDb(base([
    S('a', day(3), [X('barbell-bench-press', [W(60, 8)]), X('assisted-pull-up', [W(10, 8)])]),
    S('b', day(2), [X('barbell-bench-press', [W(100, 3, 'warmup'), W(60, 8)]), X('assisted-pull-up', [W(30, 8)]), X('barbell-back-squat', [W(80, 5)])]),
  ]));
  b = await badges();
  ok('first logs, a heavy warm-up and an assisted movement are not records', !b['records-1'].earned, JSON.stringify(b['records-1']));
  await setDb(base([
    S('a', day(3), [X('barbell-bench-press', [W(60, 8)])]),
    S('b', day(2), [X('barbell-bench-press', [W(60, 9)])]),
    S('c', day(1), [X('barbell-bench-press', [W(60, 9), W(62.5, 9)])]),
  ]));
  b = await badges();
  ok('beating a previous estimated 1RM earns "First record" on that day; each workout counts once per movement', b['records-1'].earned && b['records-1'].text.includes(fmt(day(2))) && /2 of 10 so far\./.test(b['records-10'].text), JSON.stringify([b['records-1'], b['records-10']]));

  // Weeks in a row.
  const weeks = (list) => list.map((w, i) => S('w' + i, day(w)));
  await setDb(base(weeks([8, 7, 6, 4, 3, 2])));
  b = await badges();
  ok('two runs of 3 weeks with a gap do not make a 4-week run', !b['weeks-4'].earned && /Best run so far: 3 weeks\./.test(b['weeks-4'].text), b['weeks-4'].text);
  await setDb(base(weeks([8, 7, 6, 4, 3, 2, 1, 1])));
  b = await badges();
  ok('4 weeks in a row earns it, dated by the first workout of the 4th week', b['weeks-4'].earned && b['weeks-4'].text.includes(fmt(day(1))), b['weeks-4'].text);

  // Total volume, in the user's unit.
  await setDb(base([S('v1', day(1), [X('barbell-back-squat', [W(100, 99), W(1, 99)])]), S('v2', day(0), [X('barbell-back-squat', [W(100, 1)])])]));
  b = await badges();
  ok('volume counts weight × reps: 9,999 kg after the first workout, 10,099 kg after the second earns it', b['volume-10000'].earned && b['volume-10000'].text.includes(fmt(day(0))), b['volume-10000'].text);
  await setDb(base([S('v1', day(1), [X('barbell-back-squat', [W(100, 99), W(1, 99)])])], { unit: 'lb' }));
  b = await badges();
  ok('in pounds the goal and progress are converted, not changed', !b['volume-10000'].earned && b['volume-10000'].text.startsWith('22,046 lb lifted') && /22,044 of 22,046 lb so far\./.test(b['volume-10000'].text), b['volume-10000'].text);

  // Home: count, latest, next; weekly target run.
  await setDb(base([S('t1', day(2)), S('t2', day(2, 1)), S('t3', day(1)), S('t4', day(1, 1)), S('t5', day(0))]));
  const home = () => page.evaluate(() => ({ strip: document.querySelector('#achievements-strip')?.innerText.replace(/\s+/g, ' ').trim(), run: document.querySelector('.week-run')?.textContent, target: document.querySelector('.week-target span')?.textContent }));
  let h = await home();
  ok('Home shows how many are earned, the latest and the next one', /^Achievements 1 of 10 earned · Latest: First workout See all/.test(h.strip) && /10 workouts Save 10 workouts\. 5 of 10 so far\./.test(h.strip), h.strip);
  ok('the week card counts past weeks on target; this week, still open, does not break the run', h.run === 'Target reached 2 weeks in a row.' && h.target === '1 session to weekly target', JSON.stringify(h));
  await setDb(base([S('t1', day(2)), S('t2', day(2, 1)), S('t3', day(1)), S('t4', day(1, 1)), S('t5', day(0)), S('t6', day(0, 1))]));
  h = await home();
  ok('reaching the target this week adds it to the run', h.run === 'Target reached 3 weeks in a row.' && h.target === 'Weekly target reached', JSON.stringify(h));
  await setDb(base([S('t1', day(3)), S('t2', day(3, 1)), S('t3', day(1))]));
  h = await home();
  ok('a past week under target ends the run', h.run === 'Reach your target this week to start a run.', JSON.stringify(h));

  // Earning one at the end of a workout, once.
  const finish = async () => {
    await page.evaluate(() => document.querySelector('.hero-card [data-action="start-routine"]').click()); await page.waitForTimeout(200);
    if (await page.$('#targets-form')) { await page.click('[data-action="targets-start"]'); await page.waitForTimeout(200); }
    await page.fill('#focus-amount', '8'); await page.click('[data-action="focus-complete"]'); await page.waitForTimeout(100);
    await page.click('[data-action="finish-workout"]'); await page.click('[data-action="confirm-finish"]'); await page.waitForTimeout(300);
    const won = await page.evaluate(() => [...document.querySelectorAll('.modal .summary-badges li strong')].map((x) => x.textContent));
    await page.evaluate(() => document.querySelector('.modal-close')?.click()); await go('overview');
    return won;
  };
  await setDb(base([]));
  ok('the first workout\'s summary announces "First workout"', JSON.stringify(await finish()) === '["First workout"]');
  ok('the next workout does not announce it again', JSON.stringify(await finish()) === '[]');
  await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150);
  ok('nothing is announced again after a reload', !(await page.$('.modal .summary-badges')));
  await setDb(base(many(9)));
  ok('the 10th workout\'s summary announces "10 workouts"', JSON.stringify(await finish()) === '["10 workouts"]');
  ok('nothing about achievements is saved: they come from the log', await page.evaluate(() => !/achiev|badge/i.test(localStorage.getItem('setwise-personal-v1'))));

  // Layout and contrast.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await setDb(base([S('t1', day(2)), S('t2', day(1)), S('t3', day(0))], { theme }));
    for (const v of ['overview', 'progress']) {
      await go(v);
      const m = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, clip: [...document.querySelectorAll('.ach-item strong')].filter((e) => e.scrollWidth > e.clientWidth + 1).length, small: [...document.querySelectorAll('.ach-panel button')].filter((x) => x.getBoundingClientRect().height < 43.5).length }));
      if (m.ov > 0) fails.push(theme + ' ' + v + ' overflow'); if (m.clip) fails.push(theme + ' ' + v + ' clipped titles ' + m.clip); if (m.small) fails.push(theme + ' ' + v + ' small buttons');
      (await contrastFailures(page)).forEach((f) => fails.push(theme + ' ' + v + ' ' + f));
    }
  }
  ok('achievements fit 390 px with readable titles and pass WCAG AA in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('no page errors, and no requests leave the device besides the documented RepDB catalogue', errs.length === 0 && outside.length === 0, errs.concat(outside).slice(0, 3).join(' | '));
  await ctx.close();
}

// ---------- 43. Nutrition log: manual entries, user-set targets, week view, backup ----------
{
  const t = new Date(); const ds = (n) => { const d = new Date(t); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const base = (nutrition, prefs = {}, extra = {}) => ({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [], ...(nutrition ? { nutrition } : {}), preferences: { unit: 'kg', onboardedAt: 'x', lastBackupAt: new Date().toISOString(), ...prefs }, ...extra });
  const N = (id, date, v) => ({ id, date, label: '', calories: 0, protein: 0, carbs: 0, fat: 0, water: 0, ...v });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  // The RepDB catalogue fetch is the one documented outside request (blocked below).
  const outside = []; page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('https://raw.githubusercontent.com/RepDB/')) outside.push(r.url()); });
  page.on('dialog', (d) => d.accept());
  await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  await page.goto(BASE + '/app.html');
  const setDb = async (data) => { await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data); await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(150); };
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const openNut = async () => { await page.click('[data-action="dock-more"]'); await page.waitForTimeout(150); await page.click('.more-sheet [data-view="nutrition"]'); await page.waitForTimeout(200); };
  const toast = () => page.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
  const tiles = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.nut-tile')].map((x) => [x.dataset.nut, x.innerText.replace(/\s+/g, ' ').trim()])));
  const add = async (v) => { for (const [k, x] of Object.entries(v)) await page.fill('#nut-' + k, String(x)); await page.click('#nutrition-form button[type="submit"]'); await page.waitForTimeout(150); };

  // Older data without a nutrition list still loads.
  await setDb(base(null));
  ok('data saved before this feature loads without errors', (await stored()).nutrition === undefined && errs.length === 0);
  await openNut();
  ok('Nutrition is in the More sheet and the sidebar, and opens its page', await page.textContent('h1') === 'Nutrition' && !!(await page.$('.sidebar [data-view="nutrition"], nav [data-view="nutrition"]')));
  const note = await page.textContent('.nut-note');
  ok('the page says it gives no advice and points to a doctor or registered dietitian', /does not suggest amounts or judge/.test(note) && /doctor or a registered dietitian/.test(note), note);
  let tl = await tiles();
  ok('an empty day shows zero totals, no targets and an empty message', tl.calories === 'Calories 0 kcal No target set' && /Nothing logged for this day yet/.test(await page.textContent('#nut-day-panel')), JSON.stringify(tl));

  // Validation.
  await page.click('#nutrition-form button[type="submit"]'); await page.waitForTimeout(150);
  ok('an entry with no amounts is refused', /Enter at least one amount/.test(await toast()) && ((await stored()).nutrition || []).length === 0);
  await add({ calories: '-5' });
  ok('a negative amount is refused, naming the field', /Calories must be a number from 0 to 20,000 kcal/.test(await toast()) && ((await stored()).nutrition || []).length === 0);
  await add({ calories: '', water: '25000' });
  ok('an unrealistic amount is refused', /Water must be a number from 0 to 20,000 ml/.test(await toast()) && ((await stored()).nutrition || []).length === 0);

  // Adding entries.
  await setDb(base([])); await openNut();
  await add({ label: 'Breakfast', calories: '520', protein: '32.5', water: '300' });
  let d = await stored();
  ok('an entry is saved for today with the numbers typed', d.nutrition.length === 1 && d.nutrition[0].date === ds(0) && d.nutrition[0].label === 'Breakfast' && d.nutrition[0].calories === 520 && d.nutrition[0].protein === 32.5 && d.nutrition[0].carbs === 0 && d.nutrition[0].water === 300, JSON.stringify(d.nutrition));
  ok('after adding, the form is empty and focus is back on Calories', await page.evaluate(() => document.activeElement?.id === 'nut-calories' && document.querySelector('#nut-calories').value === '' && document.querySelector('#nut-label').value === ''));
  await add({ calories: '300', protein: '20' });
  tl = await tiles();
  ok('the day adds its entries up', tl.calories.startsWith('Calories 820 kcal') && tl.protein.startsWith('Protein 52.5 g') && tl.water.startsWith('Water 300 ml'), JSON.stringify(tl));
  const lines = await page.evaluate(() => [...document.querySelectorAll('.nut-entry')].map((x) => x.innerText.replace(/\s+/g, ' ').trim()));
  ok('each entry is listed with its amounts; an unnamed one is called Entry', lines[0] === 'Breakfast 520 kcal · 32.5 g protein · 300 ml water' && lines[1] === 'Entry 300 kcal · 20 g protein', JSON.stringify(lines));

  // Targets.
  await page.fill('#nut-kcalTarget', '2000'); await page.fill('#nut-proteinTarget', '40'); await page.click('#nutrition-targets-form button[type="submit"]'); await page.waitForTimeout(150);
  tl = await tiles();
  ok('targets are the user\'s own numbers, shown as what is left or above, without judgement', tl.calories === 'Calories 820 kcal 1,180 kcal to your 2,000 kcal target' && tl.protein === 'Protein 52.5 g 12.5 g above your 40 g target' && tl.carbs === 'Carbs 0 g No target set', JSON.stringify(tl));
  d = await stored();
  ok('targets are saved as plain preferences', d.preferences.kcalTarget === 2000 && d.preferences.proteinTarget === 40 && !('carbsTarget' in d.preferences));
  await page.fill('#nut-proteinTarget', ''); await page.click('#nutrition-targets-form button[type="submit"]'); await page.waitForTimeout(150);
  ok('clearing a box removes that target', !('proteinTarget' in (await stored()).preferences) && (await tiles()).protein.endsWith('No target set'));
  await page.fill('#nut-fatTarget', '3000'); await page.click('#nutrition-targets-form button[type="submit"]'); await page.waitForTimeout(150);
  ok('a target out of range is refused', /Fat target must be a number from 0 to 2,000 g/.test(await toast()) && !('fatTarget' in (await stored()).preferences));

  // A number the browser cannot read (for example "1e") must be reported, not treated as empty.
  const typeBad = async (sel) => { await page.fill(sel, ''); await page.click(sel); await page.keyboard.type('1e'); };
  await page.fill('#nut-kcalTarget', '2000'); await page.click('#nutrition-targets-form button[type="submit"]'); await page.waitForTimeout(150);
  await typeBad('#nut-kcalTarget'); await page.click('#nutrition-targets-form button[type="submit"]'); await page.waitForTimeout(150);
  ok('an unreadable target is reported and the saved target is kept', /could not be read/.test(await toast()) && (await stored()).preferences.kcalTarget === 2000 && await page.evaluate(() => document.activeElement?.id === 'nut-kcalTarget'));
  const before = (await stored()).nutrition.length;
  await page.fill('#nut-calories', '400'); await typeBad('#nut-protein'); await page.click('#nutrition-form button[type="submit"]'); await page.waitForTimeout(150);
  ok('an entry with an unreadable amount is refused instead of saving a zero', /could not be read/.test(await toast()) && (await stored()).nutrition.length === before && await page.evaluate(() => document.activeElement?.id === 'nut-protein'));
  await page.fill('#nut-calories', ''); await page.fill('#nut-protein', '');

  // Days.
  ok('Next day is disabled on today', await page.evaluate(() => document.querySelector('[data-action="nut-day"][data-id="next"]').disabled));
  await page.click('[data-action="nut-day"][data-id="prev"]'); await page.waitForTimeout(150);
  ok('Previous day moves back and keeps focus', await page.inputValue('#nut-date') === ds(1) && await page.evaluate(() => document.activeElement?.dataset.id === 'prev') && (await tiles()).calories.startsWith('Calories 0 kcal'));
  await add({ calories: '700' });
  ok('an entry added while viewing yesterday is dated yesterday', (await stored()).nutrition.some((x) => x.date === ds(1) && x.calories === 700));
  await page.fill('#nut-date', ds(-3)); await page.dispatchEvent('#nut-date', 'change'); await page.waitForTimeout(150);
  ok('a future date is not used: the page shows today', await page.inputValue('#nut-date') === ds(0));

  // Week view.
  const mon = new Date(); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
  const wd = (weeksAgo, plus) => { const x = new Date(mon); x.setDate(x.getDate() - 7 * weeksAgo + plus); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
  await setDb(base([N('a', wd(1, 0), { calories: 2000, protein: 100 }), N('b', wd(1, 0), { calories: 500 }), N('c', wd(1, 2), { calories: 1500, protein: 80, water: 1000 }), N('d', wd(2, 0), { calories: 999 })]));
  await openNut();
  await page.click('[data-action="nut-week"][data-id="older"]'); await page.waitForTimeout(150);
  const wk = await page.evaluate(() => ({ title: document.querySelector('#nut-week-title').textContent, sub: document.querySelector('#nut-week-panel .panel-subtitle').textContent, sum: [...document.querySelectorAll('.nut-week-sum div')].map((x) => x.innerText.replace(/\s+/g, ' ').trim()), days: [...document.querySelectorAll('.nut-day')].map((x) => x.innerText.replace(/\s+/g, ' ').trim()) }));
  ok('Earlier shows last week with how many days were logged', wk.title === 'Last week' && /2 of 7 days logged$/.test(wk.sub), JSON.stringify(wk));
  ok('the week total adds every entry; the average divides by logged days only', wk.sum[0] === 'Week total 4,000 kcal · 180 g protein · 1,000 ml water' && wk.sum[1] === 'Average per logged day 2,000 kcal · 90 g protein · 500 ml water', JSON.stringify(wk.sum));
  ok('each day of the week is listed, empty ones as Nothing logged', wk.days.length === 7 && /2,500 kcal · 100 g protein$/.test(wk.days[0]) && /Nothing logged$/.test(wk.days[1]), JSON.stringify(wk.days));

  // Delete.
  await page.click('[data-action="nut-week"][data-id="newer"]'); await page.waitForTimeout(100);
  await setDb(base([N('x', ds(0), { label: 'Snack', calories: 150 })])); await openNut();
  await page.click('[data-action="delete-nutrition"]'); await page.waitForTimeout(150);
  ok('an entry can be deleted after confirming', (await stored()).nutrition.length === 0 && /Entry deleted/.test(await toast()));

  // Backup: export, preview, validation, restore.
  await setDb(base([N('k1', ds(0), { label: 'Dinner', calories: 900 }), N('k2', ds(1), { water: 750 })], { kcalTarget: 2100 }));
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(150);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export-data"]')]);
  const file = JSON.parse(readFileSync(await dl.path(), 'utf8'));
  ok('the JSON backup includes nutrition entries and targets', file.nutrition?.length === 2 && file.preferences.kcalTarget === 2100);
  file.nutrition.push({ id: 'bad', date: 'yesterday', calories: 5 }, { id: 'bad2', date: ds(0), calories: -1 });
  await setDb(base([]));
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click()); await page.waitForTimeout(150);
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="import-data"]')]);
  await fc.setFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) }); await page.waitForTimeout(250);
  const pv = await page.evaluate(() => ({ rows: [...document.querySelectorAll('.import-row')].map((r) => r.innerText.replace(/\s+/g, ' ').trim()), warn: document.querySelector('.import-warn')?.textContent || '' }));
  ok('the restore preview counts nutrition entries and leaves out damaged ones', pv.rows.includes('Nutrition entries 2') && /2 nutrition entries will be left out/.test(pv.warn), JSON.stringify(pv));
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(200);
  d = await stored();
  ok('restoring brings back the valid entries and the targets', d.nutrition.length === 2 && d.nutrition.every((x) => x.id.startsWith('k')) && d.preferences.kcalTarget === 2100);
  await page.click('[data-view="settings"]').catch(() => {});

  // Layout and contrast.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await setDb(base([N('k1', ds(0), { label: 'A long meal name that should wrap nicely on a phone', calories: 900, protein: 45.5, carbs: 120, fat: 30, water: 500 })], { theme, kcalTarget: 2000, proteinTarget: 120 }));
    await openNut();
    const m = await page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('#app-content .nut-panel button, #app-content .nut-panel input:not([type=hidden])')].filter((x) => { const r = x.getBoundingClientRect(); return r.width && r.height < 43.5; }).map((x) => x.className || x.id), labels: [...document.querySelectorAll('.nut-panel input:not([type=hidden])')].filter((x) => !document.querySelector('label[for="' + x.id + '"]')).length }));
    if (m.ov > 0) fails.push(theme + ' overflow'); if (m.small.length) fails.push(theme + ' small ' + m.small.slice(0, 3).join(',')); if (m.labels) fails.push(theme + ' unlabelled inputs ' + m.labels);
    (await contrastFailures(page)).forEach((f) => fails.push(theme + ' ' + f));
  }
  ok('the page fits 390 px, every input has a label, controls are 44 px and text passes WCAG AA in both themes', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('no page errors, and no requests leave the device besides the documented RepDB catalogue', errs.length === 0 && outside.length === 0, errs.concat(outside).slice(0, 3).join(' | '));
  await ctx.close();
}

// ---------- 44. French interface: language choice, translation coverage, dates, fit ----------
{
  const W = (w, r, type = 'working') => ({ weight: w, reps: r, seconds: 0, rpe: null, type });
  const t = new Date(); const ds = (n) => { const d = new Date(t); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const workout = { id: 'f1', name: 'Upper', date: ds(1), startedAt: ds(1) + 'T09:00:00Z', endedAt: ds(1) + 'T10:00:00Z', duration: 60, notes: '', exercises: [{ exerciseId: 'barbell-bench-press', targetSets: 3, targetReps: 8, rest: 90, sets: [W(40, 8, 'warmup'), W(1350, 8), W(80, 8)] }, { exerciseId: 'barbell-row', targetSets: 1, targetReps: 8, rest: 90, sets: [W(60, 8)] }] };
  const routine = { id: 'r1', name: 'Upper', focus: 'Upper body', notes: '', exercises: [{ exerciseId: 'barbell-row', sets: 3, reps: 8, rest: 90 }] };
  const base = (prefs = {}) => ({ version: 1, routines: [routine], customExercises: [], measurements: [{ id: 'm1', date: ds(2), weight: 80, waist: 85 }], workouts: [workout], nutrition: [{ id: 'k1', date: ds(0), label: 'Lunch', calories: 1350, protein: 40, carbs: 100, fat: 20, water: 500 }], preferences: { unit: 'kg', onboardedAt: 'x', weeklyTarget: 3, lastBackupAt: new Date().toISOString(), kcalTarget: 2000, ...prefs } });
  const VIEWS = ['overview', 'train', 'routines', 'progress', 'exercises', 'body', 'nutrition', 'tools', 'settings'];
  const open = async (locale) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale });
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message));
    const outside = []; page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('https://raw.githubusercontent.com/RepDB/')) outside.push(r.url()); });
    const dialogs = []; page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
    await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
    await page.goto(BASE + '/app.html');
    const setDb = async (data) => { await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data); await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(200); };
    const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(250); };
    return { ctx, page, errs, outside, dialogs, setDb, go };
  };
  // Every visible text node and labelled attribute that is still an English string with a French entry.
  const untranslated = (page) => page.evaluate(() => {
    const FR = window.SetwiseFR.exact, I = window.SetwiseI18n, out = [];
    const check = (s, where) => { const c = (s || '').trim(); if (!c) return; const k = I.key(c).key; if (Object.prototype.hasOwnProperty.call(FR, k) && FR[k] !== k) out.push(where + ':' + c); };
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType === 3) { const p = n.parentNode; if (!p || ['SCRIPT', 'STYLE', 'TEXTAREA'].includes(p.nodeName) || p.closest('[data-i18n-skip]')) continue; check(n.data, 'text'); }
      else if (!n.closest('[data-i18n-skip]')) for (const a of ['aria-label', 'placeholder', 'title', 'alt']) check(n.getAttribute(a), a);
    }
    return out;
  });

  // The browser language decides when nothing is saved; a saved choice wins.
  let A = await open('fr-FR');
  await A.setDb(base());
  let st = await A.page.evaluate(() => ({ lang: document.documentElement.lang, i: window.SetwiseI18n.lang, h1: document.querySelector('h1')?.textContent, nav: [...document.querySelectorAll('.sidebar [data-view]')].map((b) => b.textContent.trim()).join('|') }));
  ok('a French browser with no saved choice gets the French interface (html lang="fr")', st.lang === 'fr' && st.i === 'fr' && /Vue d'ensemble/.test(st.nav) && /Réglages/.test(st.nav), JSON.stringify(st));
  await A.setDb(base({ lang: 'en' }));
  st = await A.page.evaluate(() => ({ lang: document.documentElement.lang, active: window.SetwiseI18n.active, nav: [...document.querySelectorAll('.sidebar [data-view]')].map((b) => b.textContent.trim()).join('|') }));
  ok('a saved English choice wins over a French browser', st.lang !== 'fr' && st.active === false && /Settings/.test(st.nav) && !/Réglages/.test(st.nav), JSON.stringify(st));
  const enDates = await A.page.evaluate(() => ({ loc: window.SetwiseI18n.locale, home: document.body.innerText }));
  ok('English chosen on a French browser also writes English dates', enDates.loc === 'en' && /(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i.test(enDates.home) && !/(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)/i.test(enDates.home), enDates.loc + ' ' + enDates.home.slice(0, 120));
  await A.ctx.close();

  const B = await open('en-US');
  await B.setDb(base());
  st = await B.page.evaluate(() => ({ lang: document.documentElement.lang, active: window.SetwiseI18n.active, same: window.SetwiseI18n.tr('Settings') }));
  ok('an English browser with no saved choice stays in English, untouched', st.lang !== 'fr' && st.active === false && st.same === 'Settings', JSON.stringify(st));
  // The Settings switch saves the choice and reloads in French, and back.
  await B.go('settings');
  const row = await B.page.evaluate(() => { const b = document.querySelector('[data-lang="fr"]'); const r = b && b.closest('[data-i18n-skip]'); return { has: !!b, skip: !!r, text: r ? r.innerText.replace(/\s+/g, ' ') : '', sel: document.querySelector('[data-lang="en"]')?.classList.contains('selected') }; });
  ok('Settings has a Language · Langue row with English selected, written in both languages', row.has && row.skip && /Language · Langue/.test(row.text) && /Français/.test(row.text) && row.sel, JSON.stringify(row));
  await Promise.all([B.page.waitForNavigation({ waitUntil: 'networkidle' }), B.page.click('[data-lang="fr"]')]); await B.page.waitForTimeout(200);
  // The browser is English here, so French dates and numbers must come from the choice, not the browser.
  const enHome = await B.page.evaluate(() => document.body.innerText);
  await B.go('nutrition');
  const enKcal = await B.page.evaluate(() => document.querySelector('.nut-tile[data-nut="calories"]')?.innerText.replace(/\s+/g, ' '));
  ok('French chosen on an English browser still writes French dates and numbers', /(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)/i.test(enHome) && !/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i.test(enHome) && /1[\u202f\u00a0 ]350 kcal/.test(enKcal || ''), enHome.slice(0, 120) + ' / ' + enKcal);
  await B.go('settings');
  st = await B.page.evaluate(() => ({ lang: document.documentElement.lang, saved: JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences.lang, sel: document.querySelector('[data-lang="fr"]')?.classList.contains('selected'), h1: document.querySelector('h1')?.textContent }));
  ok('choosing Français saves the choice and reloads in French', st.lang === 'fr' && st.saved === 'fr' && st.sel === true && st.h1 === 'Réglages et sauvegarde', JSON.stringify(st));
  await Promise.all([B.page.waitForNavigation({ waitUntil: 'networkidle' }), B.page.click('[data-lang="en"]')]); await B.page.waitForTimeout(200);
  await B.go('settings');
  st = await B.page.evaluate(() => ({ lang: document.documentElement.lang, saved: JSON.parse(localStorage.getItem('setwise-personal-v1')).preferences.lang, h1: document.querySelector('h1')?.textContent }));
  ok('choosing English goes back to English', st.lang !== 'fr' && st.saved === 'en' && st.h1 === 'Settings & backup', JSON.stringify(st));
  ok('switching language keeps the training data', (await B.page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).workouts.length)) === 1);
  await B.ctx.close();

  // Coverage: every view in French, no English string that has a translation is left.
  const C = await open('fr-FR');
  await C.setDb(base({ lang: 'fr' }));
  const left = [];
  for (const v of VIEWS) { await C.go(v); (await untranslated(C.page)).forEach((x) => left.push(v + ' ' + x)); }
  ok('every view is in French: no translatable English text or label is left', left.length === 0, left.slice(0, 6).join(' | '));
  // A live session: list view, focus view, the finish check and the summary.
  const live = [];
  await C.go('routines'); await C.page.click('[data-action="start-routine"][data-id="r1"]'); await C.page.waitForTimeout(300);
  (await untranslated(C.page)).forEach((x) => live.push('targets ' + x));
  const tgt = await C.page.evaluate(() => document.querySelector('#modal-root')?.innerText || '');
  await C.page.click('[data-action="targets-start"]'); await C.page.waitForTimeout(300);
  (await untranslated(C.page)).forEach((x) => live.push('start ' + x));
  await C.page.click('[data-action="train-view"][data-mode="list"]').catch(() => {}); await C.page.waitForTimeout(200);
  (await untranslated(C.page)).forEach((x) => live.push('list ' + x));
  await C.page.click('[data-action="train-view"][data-mode="focus"]'); await C.page.waitForTimeout(200);
  (await untranslated(C.page)).forEach((x) => live.push('focus ' + x));
  const focusText = await C.page.evaluate(() => document.querySelector('#app-content').innerText);
  await C.page.fill('#focus-load', '60'); await C.page.fill('#focus-amount', '8'); await C.page.click('[data-action="focus-complete"]'); await C.page.waitForTimeout(300);
  (await untranslated(C.page)).forEach((x) => live.push('rest ' + x));
  await C.page.click('[data-action="pick-exercise"]'); await C.page.waitForTimeout(200);
  await C.page.fill('#picker-search', 'pectoraux'); await C.page.waitForTimeout(200);
  const picked = await C.page.evaluate(() => ({ ph: document.querySelector('#picker-search').placeholder, names: [...document.querySelectorAll('#picker-list .picker-item strong')].map((x) => x.textContent) }));
  ok('the exercise picker finds exercises by the French muscle name, and its search box is in French', picked.names.includes('Barbell Bench Press') && picked.ph === "Rechercher dans votre bibliothèque d'exercices...", JSON.stringify(picked).slice(0, 200));
  await C.page.click('#modal-root [data-action="close-modal"]').catch(() => {}); await C.page.waitForTimeout(150);
  // What the user types is never translated, even when it matches an interface string.
  const note = await C.page.$('#app-content textarea');
  if (note) { await note.fill('Done'); await note.dispatchEvent('input'); await note.dispatchEvent('change'); }
  await C.go('overview'); await C.go('train');
  const kept = await C.page.evaluate(() => { const t = document.querySelector('#app-content textarea'); return t ? { v: t.value, ph: t.placeholder } : null; });
  ok('a session note the user typed stays as typed, while its placeholder is translated', !!kept && kept.v === 'Done' && kept.ph === "Comment s'est passé l'entraînement aujourd'hui\u00a0?", JSON.stringify(kept));
  await C.page.click('[data-action="finish-workout"]'); await C.page.waitForTimeout(200);
  (await untranslated(C.page)).forEach((x) => live.push('finish ' + x));
  await C.page.click('[data-action="confirm-finish"]'); await C.page.waitForTimeout(400);
  (await untranslated(C.page)).forEach((x) => live.push('summary ' + x));
  const sumText = await C.page.evaluate(() => document.querySelector('#modal-root')?.innerText || '');
  ok('a live session is in French too: list and focus views, the finish check and the summary', live.length === 0 && /Accepter/.test(tgt) && /Garder l'actuel/.test(tgt) && /Série 1 sur 3/i.test(focusText) && /Barbell Row/.test(focusText) && sumText.length > 0, live.slice(0, 6).join(' | ') || focusText.slice(0, 200));
  await C.page.click('#modal-root [data-action="close-modal"]').catch(() => {}); await C.page.waitForTimeout(150);
  // The library search also matches the French muscle and equipment names.
  await C.go('exercises'); await C.page.fill('#exercise-search', 'haltère'); await C.page.waitForTimeout(250);
  const lib = await C.page.evaluate(() => [...document.querySelectorAll('#app-content .exercise-card-main strong')].map((x) => x.textContent));
  ok('the exercise library finds exercises by the French equipment name', lib.includes('Dumbbell Biceps Curl') && !lib.includes('Barbell Bench Press'), lib.slice(0, 5).join(', '));
  await C.page.fill('#exercise-search', ''); await C.page.waitForTimeout(150);
  // Choices from translated menus are saved with their English values (the app relies on them).
  await C.page.click('[data-action="new-exercise"]'); await C.page.waitForTimeout(200);
  await C.page.fill('#exercise-form [name="name"]', 'Mon gainage');
  const opts = await C.page.evaluate(() => ['muscle', 'equipment', 'kind'].map((n) => { const o = [...document.querySelectorAll('#exercise-form [name="' + n + '"] option')]; return o.map((x) => x.value + '=' + x.textContent).join(','); }));
  await C.page.selectOption('#exercise-form [name="muscle"]', 'Core'); await C.page.selectOption('#exercise-form [name="equipment"]', 'Bodyweight'); await C.page.selectOption('#exercise-form [name="kind"]', 'Hold');
  await C.page.click('[data-action="save-exercise"]'); await C.page.waitForTimeout(250);
  const dx = await C.page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const mine = dx.customExercises.find((x) => x.name === 'Mon gainage');
  ok('a custom exercise saved from the French menus keeps English values (kind Hold, muscle Core)', !!mine && mine.kind === 'Hold' && mine.muscle === 'Core' && mine.equipment === 'Bodyweight' && /Hold=Gainage/.test(opts[2]) && /Core=Abdos/.test(opts[0]), JSON.stringify(mine) + ' ' + opts[2]);
  await C.go('routines'); await C.page.click('[data-action="new-routine"]'); await C.page.waitForTimeout(200);
  await C.page.fill('#routine-form [name="name"]', 'Ma routine'); await C.page.selectOption('#routine-form [name="focus"]', 'Lower body');
  await C.page.click('#routine-form [type="submit"], [data-action="save-routine"]'); await C.page.waitForTimeout(250);
  const dy = await C.page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const mr = dy.routines.find((x) => x.name === 'Ma routine');
  ok('a routine saved from the French focus menu keeps the English focus', !!mr && mr.focus === 'Lower body', JSON.stringify(mr || dy.routines.map((x) => x.name)));
  // What the user named or wrote is shown as typed, even when it matches an interface word.
  const named = base({ lang: 'fr' }); named.workouts[0].name = 'Back'; named.workouts[0].notes = 'Done'; named.routines[0].name = 'Push'; named.nutrition[0].label = 'Water'; named.preferences.userName = 'Done';
  await C.setDb(named);
  const homeTxt = await C.page.evaluate(() => document.body.innerText);
  await C.go('routines'); const rTxt = await C.page.evaluate(() => document.querySelector('#app-content').innerText);
  await C.go('progress'); await C.page.click('[data-action="session-detail"]').catch(() => {}); await C.page.waitForTimeout(250);
  const det = await C.page.evaluate(() => ({ title: document.querySelector('#modal-root h2')?.textContent, body: document.querySelector('#modal-root')?.innerText || '' }));
  await C.page.click('#modal-root [data-action="close-modal"]').catch(() => {}); await C.page.waitForTimeout(150);
  await C.go('nutrition'); const nTxt = await C.page.evaluate(() => document.querySelector('#app-content').innerText);
  const prof = await C.page.evaluate(() => document.querySelector('#profile-name')?.textContent);
  ok('names and notes the user typed stay as typed in French (workout "Back", note "Done", routine "Push", entry "Water", name "Done")',
    det.title === 'Back' && /\bDone\b/.test(det.body) && !/Terminé/.test(det.body) && /\bPush\b/.test(rTxt) && /\bWater\b/.test(nTxt) && prof === 'Done' && !/\bDos\b/.test(homeTxt.split('\n').filter((l) => l.trim() === 'Back' || l.trim() === 'Dos').join(' ')),
    JSON.stringify({ det, prof, r: rTxt.slice(0, 80), n: /Water/.test(nTxt) }));
  // Names, dates and numbers.
  await C.go('overview');
  const home = await C.page.evaluate(() => document.body.innerText);
  ok('dates are written in French', /(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)/i.test(home) && !/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i.test(home), home.slice(0, 160));
  const tr = await C.page.evaluate(() => { const T = window.SetwiseI18n.tr; return { muscle: T('Chest: 3 sets'), one: T('Back: 1 set'), skip: T('Barbell Bench Press skipped (1 set).'), next: T('Next in your plan, after Build muscle · Full Body A on Dec 14.'), name: T('Barbell Bench Press'), hist: T('Barbell Bench Press history'), guide: T('Brace your core and squat down until thighs are parallel.'), num: T('Set 2 of 3') }; });
  ok('patterns translate around names, and exercise names and guide text stay in English',
    tr.muscle === 'Pectoraux\u00a0: 3 séries' && tr.one === 'Dos\u00a0: 1 série' && tr.skip === 'Barbell Bench Press sauté (1 série).' && tr.next.startsWith('Prochaine séance de votre programme, après Build muscle · Full Body A le ') &&
    tr.name === 'Barbell Bench Press' && tr.hist === 'Historique\u00a0: Barbell Bench Press' && tr.guide === 'Brace your core and squat down until thighs are parallel.' && tr.num === 'Série 2 sur 3', JSON.stringify(tr));
  await C.go('nutrition');
  const kcal = await C.page.evaluate(() => document.querySelector('.nut-tile[data-nut="calories"]')?.innerText.replace(/\s+/g, ' '));
  ok('numbers use French grouping (1 350 kcal)', /1[\u202f\u00a0 ]350 kcal/.test(kcal || ''), kcal);
  // The app still works in French: add and delete an entry, with French messages and dialogs.
  await C.page.fill('#nut-calories', '200'); await C.page.click('#nutrition-form button[type="submit"]'); await C.page.waitForTimeout(200);
  let toast = await C.page.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
  let d = await C.page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  ok('adding an entry in French works, saves plain numbers and says so in French', d.nutrition.length === 2 && d.nutrition.some((x) => x.calories === 200) && /Entrée ajoutée/.test(toast), toast);
  await C.page.click('[data-action="delete-nutrition"]'); await C.page.waitForTimeout(200);
  ok('confirmation dialogs are in French', C.dialogs.some((m) => /Supprimer cette entrée/.test(m)), C.dialogs.join(' | '));
  // Fit and contrast at 390 px in French, both themes, every view.
  const fails = [];
  for (const theme of ['dark', 'light']) {
    await C.setDb(base({ lang: 'fr', theme }));
    for (const v of VIEWS) {
      await C.go(v);
      const m = await C.page.evaluate(() => ({ ov: document.documentElement.scrollWidth - innerWidth, cut: [...document.querySelectorAll('#app-content button, #app-content .tag, #app-content label, .mobile-nav button, .dock button')].filter((x) => { const r = x.getBoundingClientRect(); return r.width && x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflow !== 'visible'; }).map((x) => x.textContent.trim().slice(0, 20)) }));
      if (m.ov > 0) fails.push(theme + ' ' + v + ' overflow ' + m.ov); if (m.cut.length) fails.push(theme + ' ' + v + ' clipped ' + m.cut.slice(0, 3).join(','));
      (await contrastFailures(C.page)).forEach((f) => fails.push(theme + ' ' + v + ' ' + f));
    }
  }
  ok('French fits 390 px with no clipped buttons and passes WCAG AA contrast in both themes on every view', fails.length === 0, fails.slice(0, 6).join(' | '));
  ok('no page errors in French, and no requests leave the device besides the documented RepDB catalogue', C.errs.length === 0 && C.outside.length === 0, C.errs.concat(C.outside).slice(0, 3).join(' | '));
  await C.ctx.close();
}

// ---------- 45. French coverage: phrases missing from the dictionary, Body page, guides ----------
{
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const W = (w, r, type = 'working') => ({ weight: w, reps: r, seconds: 0, rpe: null, type });
  const wk = (i, n) => ({ id: 'w' + i, routineId: 'r1', name: 'Zzname', date: day(n), startedAt: day(n) + 'T09:00:00Z', endedAt: day(n) + 'T10:00:00Z', duration: 60, notes: '', exercises: [{ exerciseId: 'barbell-bench-press', targetSets: 2, targetReps: 8, rest: 90, sets: [W(40, 8, 'warmup'), W(60 + i, 8), W(60 + i, 8)] }, { exerciseId: 'plank', targetSets: 1, targetReps: 30, rest: 60, sets: [{ weight: 0, reps: 0, seconds: 40, rpe: null, type: 'working' }] }] });
  const data = (lang, more = {}) => ({ version: 1, routines: [{ id: 'r1', name: 'Zzname', focus: 'Upper body', days: 'Day A', notes: '', exercises: [{ exerciseId: 'barbell-bench-press', sets: 2, reps: 8, rest: 90 }, { exerciseId: 'plank', sets: 1, reps: 30, rest: 60 }] }], customExercises: [], measurements: [{ id: 'm1', date: day(2), weight: 80, waist: 85, hip: 95, chest: 100, notes: 'Zzname' }], workouts: [wk(3, 1), wk(2, 9), wk(1, 16)], nutrition: [{ id: 'k1', date: day(0), label: 'Zzname', calories: 1350, protein: 40, carbs: 100, fat: 20, water: 500 }], preferences: { unit: 'kg', onboardedAt: 'x', weeklyTarget: 3, kcalTarget: 1000, waterTarget: 2000, heightCm: 180, userName: 'Zzname', lang, ...more } });
  const open = async (lang, more) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === 'fr' ? 'fr-FR' : 'en-US' });
    const page = await ctx.newPage(); page.on('dialog', (d) => d.accept());
    await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
    await page.goto(BASE + '/app.html');
    await page.evaluate((d) => localStorage.setItem('setwise-personal-v1', JSON.stringify(d)), data(lang, more));
    await page.reload({ waitUntil: 'networkidle' });
    const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(150); };
    return { ctx, page, go };
  };
  // F knows the French dictionary: which of these English strings would stay English?
  const F = await open('fr');
  const gaps = (list) => F.page.evaluate((list) => {
    const { tr, key } = window.SetwiseI18n, FR = window.SetwiseFR.exact, out = [];
    for (const s of new Set(list)) for (const p of String(s).trim().split(' · ')) {
      const c = p.trim(); if (!/[A-Za-z]{2}/.test(key(c.replace(/Zzname/g, '')).key)) continue; // only a date, a number or the user's text
      if (tr(c) === c && !Object.prototype.hasOwnProperty.call(FR, key(c).key)) out.push(c);
    }
    return [...new Set(out)];
  }, list);
  // Names, units and brands that are the same in French, or stay English on purpose.
  const names = new Set(await F.page.evaluate(() => { document.querySelector('[data-view="exercises"]').click(); return [...document.querySelectorAll('.exercise-card-main strong')].map((x) => x.textContent); }));
  const SAME = /^(setwise|kg|lb|cm|kcal|RPE|min|sec|SEP|OCT|NOV|DEC|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|Epley|Safari|Android|Language|Langue|English|Français|v?[\d.]+|[−+]?[\d.,]+ ?(kg|lb|cm|g|ml|kcal|min|s)( × [\d,.]+)?|[\d.,]+ × [\d.,]+ ?(kg|lb)|Superset [A-Z]\d*)$/i;
  const real = (l) => l.filter((s) => !names.has(s) && !SAME.test(s) && !SAME.test(s.replace(/^[▲▼→–—\s]+/, '')));

  // 1. What the app shows, in English, screen by screen.
  const E = await open('en');
  const shown = [];
  const grab = async (where) => {
    const l = await E.page.evaluate(() => {
      const out = [], w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const el = n.nodeType === 3 ? n.parentNode : n;
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA'].includes(el.nodeName) && n.nodeType === 3 || el.closest('[data-i18n-skip], script, style')) continue;
        if (n.nodeType === 3) out.push(n.data); else for (const a of ['aria-label', 'placeholder', 'title', 'alt']) if (n.hasAttribute(a)) out.push(n.getAttribute(a));
      }
      return out;
    });
    real(await gaps(l)).forEach((s) => shown.push(where + ': ' + s));
  };
  const click = async (sel) => { await E.page.evaluate((s) => { const b = document.querySelector(s); if (!b) throw new Error('missing ' + s); b.click(); }, sel); await E.page.waitForTimeout(150); };
  const close = async () => { await E.page.evaluate(() => { const b = document.querySelector('#modal-root [data-action="close-modal"]'); if (b) b.click(); }); await E.page.waitForTimeout(80); };
  for (const v of ['overview', 'train', 'routines', 'progress', 'exercises', 'body', 'nutrition', 'tools', 'settings']) { await E.go(v); await grab(v); }
  await click('[data-action="install-help"]'); await grab('install help'); await close();
  await E.go('exercises'); await click('[data-action="new-exercise"]'); await grab('exercise form');
  await click('[data-action="save-exercise"]'); await grab('exercise form error'); await close();
  await E.go('exercises'); await click('[data-action="exercise-info"][data-id="barbell-bench-press"]'); await grab('exercise history'); await close();
  await click('[data-action="exercise-info"][data-id="plank"]'); await grab('hold history'); await close();
  await E.page.fill('#exercise-search', 'qqqq'); await E.page.waitForTimeout(150); await grab('empty search');
  await E.go('routines'); await click('[data-action="new-routine"]'); await grab('routine form'); await close();
  await E.go('progress'); await click('[data-action="session-detail"]'); await grab('session detail'); await close();
  await E.go('train'); await click('[data-action="start-routine"]'); await grab('targets');
  if (await E.page.$('[data-action="targets-start"]')) await click('[data-action="targets-start"]');
  await click('[data-action="train-view"][data-mode="list"]'); await grab('workout list');
  await click('[data-action="swap-ex"]'); await grab('swap'); await close();
  await click('[data-action="train-view"][data-mode="focus"]'); await grab('workout focus');
  await click('[data-action="finish-workout"]'); await grab('finish without sets'); await close();
  ok('every phrase the app shows has a French translation, on every page and in the main dialogs', shown.length === 0, shown.length + ' missing: ' + shown.slice(0, 12).join(' | '));
  await E.ctx.close();

  // 2. Messages the screens above do not reach (errors, notices, form labels), read from the source.
  const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const guideSrc = readFileSync(new URL('../exercise-guide.js', import.meta.url), 'utf8'), guide = guideSrc.slice(guideSrc.indexOf('function family('));
  const un = (s) => s.replace(/\\(['"])/g, '$1').replace(/&amp;/g, '&');
  const lits = [
    ...[...src.matchAll(/(?:notify|confirm|errors\.push)\('((?:[^'\\]|\\.)+)'[,)]/g)].map((m) => m[1]),
    ...[...src.matchAll(/[?:]'((?:[^'\\]|\\.)+[.!?])'(?=[,:)])/g)].map((m) => m[1]),
    ...[...src.matchAll(/ (?:aria-label|placeholder)="([^"'+<>]+)"/g)].map((m) => m[1]),
    ...[...src.matchAll(/<(?:label|h[1-4]|strong|small|p|button|th|dt|option|legend|em)(?: [^<>'+]*)?>([^<>'+{}]+)<\//g)].map((m) => m[1]),
    // The guide panel's own labels and notes; its form cues, listed first in the file, stay English.
    ...[...guide.matchAll(/"([A-Z][^"<>]*[.!?] ?)"/g)].map((m) => m[1]),
    ...[...guide.matchAll(/>([A-Z][^<>'"]+)<\//g)].map((m) => m[1]),
  ].map(un).filter((s) => !/[<>]/.test(s));
  const unread = real(await gaps(lits));
  ok('every message and label written whole in the source has a French translation', lits.length > 250 && unread.length === 0, lits.length + ' read, missing: ' + unread.slice(0, 12).join(' | '));

  // 3. The French Body page, word for word.
  await F.go('body');
  const body = await F.page.evaluate(() => document.querySelector('#app-content').innerText.replace(/\s+/g, ' '));
  ok('the French Body page has no English left, and one check-in is "1 entrée"', /Relevé le \d/.test(body) && /Poids : 80 kg/.test(body) && /Tour de taille 85 cm · Hanches 95 cm · Poitrine 100 cm · Zzname/.test(body) && /DERNIER TOUR DE HANCHES/i.test(body) && !/1 ?entrées|Logged|Waist|Hips|Chest|Derniers/i.test(body), body.slice(0, 700));
  // 4. A form with two problems shows both in French; guides and cues are never touched.
  const t2 = await F.page.evaluate(() => { const T = window.SetwiseI18n.tr; return { two: T('Age must be a whole number from 13 to 100. Body weight must be between 25 and 300 kg.'), half: T('Set 2 of 3. Lower slowly.'), start: T('Start slowly. Then speed up.'), tail: T('Waist 85 cm · '), head: T(' · Swap') }; });
  ok('several messages in one string are translated together or not at all, and separators are kept', t2.two === "L'âge doit être un nombre entier de 13 à 100. Le poids doit être compris entre 25 et 300 kg." && t2.half === 'Set 2 of 3. Lower slowly.' && t2.start === 'Start slowly. Then speed up.' && t2.tail === 'Tour de taille 85 cm · ' && t2.head === ' · Remplacer', JSON.stringify(t2));
  await F.go('exercises');
  const cues = async (P) => P.page.evaluate(async () => { const out = {}; for (const id of ['pull-up', 'push-up', 'plank']) { const b = document.querySelector('[data-action="exercise-info"][data-id="' + id + '"]'); if (!b) continue; b.click(); await new Promise((r) => setTimeout(r, 200)); const ol = document.querySelector('#modal-root .form-steps'); out[id] = ol ? ol.innerText + '|' + ol.lang : ''; document.querySelector('#modal-root [data-action="close-modal"]').click(); } return out; });
  const frCues = await cues(F);
  const G = await open('en'); await G.go('exercises'); const enCues = await cues(G); await G.ctx.close();
  ok('exercise guide steps are word for word the same in French and English, and marked as English', Object.keys(enCues).length === 3 && JSON.stringify(frCues) === JSON.stringify(enCues) && Object.values(frCues).every((x) => x.length > 20 && x.endsWith('|en')), JSON.stringify(frCues).slice(0, 300));
  // 5. Names the app writes itself follow the language; the day label the plan logic reads stays English.
  await F.go('overview');
  await F.page.evaluate(() => { document.querySelector('.top-actions [data-action="start-empty"]').click(); }); await F.page.waitForTimeout(150);
  const blank = await F.page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout?.name);
  ok('a blank workout started in French is named in French', blank === 'Séance du jour', blank);
  await F.ctx.close();
  // 6. English counts of one.
  const O = await open('en'); await O.go('body');
  const one = await O.page.evaluate(() => document.querySelector('#app-content').innerText.replace(/\s+/g, ' ')); await O.go('train');
  await O.go('routines'); const rt = await O.page.evaluate(() => document.querySelector('#app-content').innerText.replace(/\s+/g, ' '));
  ok('English says "1 entry" and "1 saved routine", not "1 entries"', /1 entry/.test(one) && !/1 ?entries/.test(one) && !/1 saved routines/.test(rt), one.slice(0, 200));
  await O.ctx.close();
}

// ---------- 46. Phase 1 data protection: migration, recovered download, photo backup, debounced saves ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  // Count whole-database writes so debouncing is observable from outside.
  await page.addInitScript(() => {
    window.__dbWrites = 0;
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (k === 'setwise-personal-v1') window.__dbWrites++; return orig.call(this, k, v); };
  });
  await page.goto(BASE + '/app.html');
  const seedRaw = async (raw) => { await page.evaluate((r) => { localStorage.removeItem('setwise-personal-v1-recovered'); localStorage.setItem('setwise-personal-v1', r); }, raw); await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(200); };
  const seed = (data) => seedRaw(JSON.stringify(data));
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')));
  const go = async (v) => { await page.evaluate((v) => document.querySelector('[data-view="' + v + '"]').click(), v); await page.waitForTimeout(200); };
  const toast = () => page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  const photoCount = () => page.evaluate(() => new Promise((res) => { const r = indexedDB.open('setwise-photos', 1); r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' }); r.onsuccess = () => { const q = r.result.transaction('photos').objectStore('photos').count(); q.onsuccess = () => { r.result.close(); res(q.result); }; }; }));
  const choose = async (payload) => {
    await go('settings');
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="import-data"]')]);
    await fc.setFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)) });
    await page.waitForTimeout(300);
  };
  const base = (over = {}) => ({ version: 1, routines: [], customExercises: [], measurements: [], workouts: [], activeWorkout: null, preferences: { unit: 'kg', onboardedAt: 'x', trainView: 'list' }, ...over });
  const workout = { id: 'w1', name: 'Leg Day', date: '2026-11-01', startedAt: '2026-11-01T09:00:00Z', endedAt: '2026-11-01T10:00:00Z', duration: 60, notes: '', exercises: [] };

  // Migration: version 1 data without a nutrition list loads, and the next
  // save writes version 2 with every list present and the log intact.
  await seed(base({ workouts: [workout] }));
  ok('version 1 data loads after migration', /Leg Day/.test(await page.textContent('#app-content')));
  await go('settings');
  await page.click('[data-unit="lb"]'); await page.waitForTimeout(400);
  let d = await stored();
  ok('the next save writes version 2, adds the missing lists and keeps the log', d.version === 2 && Array.isArray(d.nutrition) && d.workouts.length === 1 && d.workouts[0].name === 'Leg Day' && d.preferences.unit === 'lb', JSON.stringify({ v: d.version, nutrition: d.nutrition, unit: d.preferences.unit }));
  ok('migrating valid data preserves nothing aside', await page.evaluate(() => localStorage.getItem('setwise-personal-v1-recovered')) === null);
  // Version 2 data (what the app now writes) loads as itself.
  await seed({ ...base({ workouts: [workout] }), version: 2, nutrition: [{ id: 'n1', date: '2026-11-01', label: '', calories: 100, protein: 0, carbs: 0, fat: 0, water: 0 }] });
  await go('settings'); await page.click('[data-unit="lb"]'); await page.waitForTimeout(400);
  d = await stored();
  ok('version 2 data loads and stays version 2', d.version === 2 && d.nutrition.length === 1 && d.workouts.length === 1);

  // Future-version and unreadable data: preserved, no storage key shown, and
  // Settings offers the preserved copy as a download of the exact bytes.
  for (const [label, payload] of [
    ['future version', JSON.stringify({ version: 99, workouts: [{ id: 'w9', name: 'Precious Session' }] })],
    ['unreadable', '{this is not json'],
  ]) {
    await seedRaw(payload);
    const t = await toast();
    ok(`[${label}] the warning offers a download instead of naming a storage key`, /could not read/i.test(t) && /download it in Settings/.test(t) && !/setwise-personal-v1/.test(t), t.slice(0, 120));
    await go('settings');
    const btn = await page.$('[data-action="download-recovered"]');
    ok(`[${label}] Settings offers "Download recovered data"`, !!btn && /Download recovered data/.test(await btn.textContent()));
    const [dl] = await Promise.all([page.waitForEvent('download'), btn.click()]);
    const body = readFileSync(await dl.path(), 'utf8');
    ok(`[${label}] the download is the preserved data, byte for byte`, body === payload && /^setwise-recovered-data-\d{4}-\d{2}-\d{2}\.json$/.test(dl.suggestedFilename()), dl.suggestedFilename());
    ok(`[${label}] downloading does not delete the preserved copy`, await page.evaluate(() => localStorage.getItem('setwise-personal-v1-recovered')) === payload);
  }

  // Photo backup round-trip: add a photo, export, delete it, restore.
  await seed(base({ workouts: [workout] }));
  const pngB64 = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 400; c.getContext('2d').fillRect(0, 0, 300, 400); return c.toDataURL('image/png').split(',')[1]; });
  await go('body');
  await page.fill('#photo-date', '2026-11-15');
  await page.setInputFiles('#photo-file', { name: 'p.png', mimeType: 'image/png', buffer: Buffer.from(pngB64, 'base64') });
  await page.click('#photo-form [type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  await go('settings');
  const [bdl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export-data"]')]);
  const backup = JSON.parse(readFileSync(await bdl.path(), 'utf8'));
  ok('the backup file includes progress photos as data URLs', backup.version === 2 && Array.isArray(backup.photos) && backup.photos.length === 1 && backup.photos[0].date === '2026-11-15' && /^data:image\/jpeg;base64,/.test(backup.photos[0].data), JSON.stringify(backup.photos?.map((x) => [x.date, x.data.slice(0, 23)])));
  ok('photos are not copied into the stored log itself', !('photos' in (await stored())));
  await go('body');
  await page.click('[data-action="photo-delete"]');
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 0);
  ok('the photo is gone before the restore', (await photoCount()) === 0);
  await choose(backup);
  const rows = await page.evaluate(() => [...document.querySelectorAll('.import-row')].map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  ok('the restore preview counts the photos in the backup', rows.includes('Progress photos 1'), JSON.stringify(rows));
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(500);
  ok('restoring writes the photos back to IndexedDB', (await photoCount()) === 1);
  await go('body');
  await page.waitForFunction(() => document.querySelectorAll('#photo-grid img').length === 1);
  ok('the restored photo displays with its date', /Nov/.test(await page.textContent('#photo-grid .photo-date')));

  // A pre-Phase-1 backup (version 1, no photos field, as the old build
  // exported) restores into the new build and leaves current photos alone.
  const oldBackup = { version: 1, routines: [], customExercises: [], measurements: [], nutrition: [], activeWorkout: null, workouts: [{ ...workout, id: 'old1', name: 'Old Backup Session' }], preferences: { unit: 'kg', onboardedAt: 'x' }, exportedAt: '2026-12-01T10:00:00.000Z' };
  await choose(oldBackup);
  const rep = await page.textContent('.import-replace');
  ok('a pre-Phase-1 backup preview says current photos are not changed', /This backup has no progress photos, so the photos in this browser are not changed\./.test(rep), rep);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(500);
  d = await stored();
  ok('a pre-Phase-1 backup restores and is stored as version 2', d.version === 2 && d.workouts[0].name === 'Old Backup Session' && (await photoCount()) === 1);

  // A damaged photo in a backup is counted and left out, like other records.
  const mixed = { ...backup, photos: [backup.photos[0], { id: 'bad', date: '2026-11-16', data: 'not-a-data-url' }, { id: backup.photos[0].id, date: '2026-11-17', data: backup.photos[0].data }] };
  await choose(mixed);
  const warn = await page.evaluate(() => document.querySelector('.import-warn')?.textContent || '');
  ok('unreadable or duplicate photos are listed before importing', /2 progress photos will be left out/.test(warn), warn);
  await page.click('[data-action="confirm-import"]'); await page.waitForTimeout(500);
  ok('only the readable photo is restored', (await photoCount()) === 1);

  // Debounced saves: typing (which does not re-render) coalesces into one
  // trailing write with the final state, and hiding/closing the page
  // flushes anything pending immediately.
  await seed(base({ activeWorkout: { id: 'a', name: 'W', date: '2026-12-10', startedAt: '2026-12-10T09:30:00Z', notes: '', exercises: [] } }));
  await go('train'); await page.waitForTimeout(300);
  const typeNotes = (values) => page.evaluate((values) => { const n = document.querySelector('#workout-notes'); for (const v of values) { n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); } }, values);
  const storedNotes = () => page.evaluate(() => JSON.parse(localStorage.getItem('setwise-personal-v1')).activeWorkout.notes);
  await page.evaluate(() => { window.__dbWrites = 0; });
  await typeNotes(['a', 'ab', 'abc', 'abcd']);
  const during = { writes: await page.evaluate(() => window.__dbWrites), notes: await storedNotes() };
  ok('rapid typing writes once immediately and coalesces the rest', during.writes === 1 && during.notes === 'a', JSON.stringify(during));
  await page.waitForTimeout(450);
  const after = { writes: await page.evaluate(() => window.__dbWrites), notes: await storedNotes() };
  ok('the coalesced save lands with the final state', after.writes === 2 && after.notes === 'abcd', JSON.stringify(after));
  await typeNotes(['abcde', 'abcdef']);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  ok('pagehide flushes a pending save at once', (await storedNotes()) === 'abcdef', await storedNotes());
  await page.waitForTimeout(300);
  await typeNotes(['x', 'xy']);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  ok('hiding the page flushes a pending save at once', (await storedNotes()) === 'xy', await storedNotes());
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });

  // Early quota warning: a log approaching the localStorage limit warns on
  // save, before a save actually fails.
  await seed(base({ workouts: [{ ...workout, notes: 'x'.repeat(3600000) }] }));
  await go('settings');
  await page.click('[data-unit="lb"]'); await page.waitForTimeout(300);
  ok('a log approaching the storage limit warns early to export a backup', /getting large for this browser\. Export a backup soon\./.test(await toast()), (await toast()).slice(0, 120));
  ok('phase 1 data protection causes no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();

  // French: recovered download, backup copy and photo copy are translated.
  const fctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR', acceptDownloads: true });
  const fpage = await fctx.newPage();
  await fpage.route('https://raw.githubusercontent.com/**', (r) => r.abort());
  await fpage.goto(BASE + '/app.html');
  await fpage.evaluate(() => localStorage.setItem('setwise-personal-v1', JSON.stringify({ version: 99, workouts: [] })));
  await fpage.reload({ waitUntil: 'networkidle' }); await fpage.waitForTimeout(300);
  const ftoast = await fpage.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  ok('the recovery warning is in French and names no storage key', /n'a pas pu lire vos données/.test(ftoast) && /télécharger dans Réglages et sauvegarde/.test(ftoast) && !/setwise-personal/.test(ftoast), ftoast.slice(0, 140));
  await fpage.evaluate(() => document.querySelector('[data-view="settings"]').click()); await fpage.waitForTimeout(300);
  const fsettings = await fpage.evaluate(() => document.querySelector('#app-content').innerText.replace(/\s+/g, ' '));
  ok('Settings offers the recovered download and photo backup in French', /Télécharger les données récupérées/.test(fsettings) && /photos de progression au format JSON/.test(fsettings), fsettings.slice(0, 300));
  await fpage.evaluate(() => document.querySelector('[data-view="body"]').click()); await fpage.waitForTimeout(400);
  const fphoto = await fpage.evaluate(() => document.querySelector('#photo-panel')?.innerText.replace(/\s+/g, ' ') || '');
  ok('the photos panel explains backups in French', /incluses dans votre fichier de sauvegarde/.test(fphoto), fphoto.slice(0, 200));
  await fctx.close();
}


// ---------- Share-ready tester release ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  const land = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      lang: document.documentElement.lang,
      hero: document.querySelector('h1').textContent.trim(),
      cta: document.querySelector('.lp-hero [data-start-now]').textContent.trim(),
      privacyBeforeInstall: text.indexOf('Vos données restent sur votre téléphone') < text.indexOf("Installez-la sur votre écran d'accueil"),
      faq: document.querySelectorAll('.lp-faq details').length,
      limits: document.querySelectorAll('.lp-limits li').length,
      footer: [...document.querySelectorAll('.lp-footer-links a')].map((a) => a.getAttribute('href')),
      canonical: document.querySelector('link[rel="canonical"]')?.href,
      og: document.querySelector('meta[property="og:title"]')?.content,
      twitter: document.querySelector('meta[name="twitter:card"]')?.content,
      ld: JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent),
      feedbackNote: document.querySelector('[data-i18n="feedback-note"]')?.textContent || '',
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  ok('landing is French first with the approved hero and CTA',
     land.lang === 'fr' && land.hero === 'Planifiez, notez et progressez. En privé.' && land.cta === 'Commencer — créer mon profil', JSON.stringify(land).slice(0, 160));
  ok('privacy/data comes before install guidance on the landing page', land.privacyBeforeInstall);
  ok('landing has 6 FAQ entries and the known-limitations list', land.faq === 6 && land.limits === 4, `${land.faq} faq, ${land.limits} limits`);
  ok('landing footer links privacy, terms, contact and changelog',
     JSON.stringify(land.footer) === JSON.stringify(['./privacy.html', './terms.html', './contact.html', './CHANGELOG.md']), land.footer.join(' '));
  ok('landing carries canonical, Open Graph, Twitter and structured data',
     /setwise-workout\/$/.test(land.canonical) && /planifiez/i.test(land.og) && land.twitter === 'summary' && land.ld['@type'] === 'SoftwareApplication' && land.ld.offers.price === '0');
  ok('landing feedback is the WhatsApp-thread route, no number or form invented',
     /conversation WhatsApp/.test(land.feedbackNote) && !/mailto:|wa\.me|api\.whatsapp/.test(await page.content()));
  ok('landing fits a 390px phone (no sideways scroll)', !land.overflow);
  // Install tabs
  await page.click('[data-install-tab="iphone"]');
  const ios = await page.evaluate(() => ({
    iphoneVisible: !document.querySelector('[data-install-panel="iphone"]').hidden,
    androidHidden: document.querySelector('[data-install-panel="android"]').hidden,
    text: document.querySelector('[data-install-panel="iphone"]').innerText,
  }));
  ok('install tabs switch to iPhone Safari steps', ios.iphoneVisible && ios.androidHidden && /Safari/.test(ios.text) && /écran d'accueil/.test(ios.text));
  // EN toggle remembered and carried into the app
  await page.click('[data-lang-btn="en"]');
  const en = await page.evaluate(() => ({ lang: document.documentElement.lang, hero: document.querySelector('h1').textContent.trim(), stored: localStorage.getItem('setwise-lang') }));
  ok('EN toggle switches the landing to English and is remembered', en.lang === 'en' && /Plan, log and progress/.test(en.hero) && en.stored === 'en', JSON.stringify(en));
  await page.reload({ waitUntil: 'networkidle' });
  ok('the language choice survives a reload', await page.evaluate(() => document.documentElement.lang) === 'en');
  await page.click('.lp-hero [data-start-now]');
  await page.waitForLoadState('networkidle');
  const obTitle = await page.evaluate(() => document.querySelector('#ob-title')?.textContent);
  ok('the landing language is carried into app setup', obTitle === 'Welcome to Setwise', obTitle);
  await ctx.close();

  // Legal pages, FR first, WhatsApp-thread contact, no invented address
  const lctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const lpage = await lctx.newPage();
  for (const [path, fr] of [['/privacy.html', 'Confidentialité'], ['/terms.html', "Conditions d'utilisation"], ['/contact.html', 'Contact / avis']]) {
    await lpage.goto(BASE + path, { waitUntil: 'networkidle' });
    const h = await lpage.evaluate(() => ({ h1: document.querySelector('h1').textContent.trim(), lang: document.documentElement.lang }));
    ok(`legal page ${path} is French first`, h.h1 === fr && h.lang === 'fr', JSON.stringify(h));
  }
  const contact = await lpage.evaluate(() => document.body.innerText);
  ok('contact page gives the WhatsApp-thread route and invents no address',
     /conversation WhatsApp/.test(contact) && /Aucune adresse de contact publique/.test(contact) && !/@/.test(contact.replace('Contact / avis', '')), contact.slice(0, 120));
  await lpage.click('[data-lang-btn="en"]');
  ok('legal pages toggle to English', await lpage.evaluate(() => document.querySelector('h1').textContent.trim()) === 'Contact / feedback');
  const sitemap = await (await lpage.request.get(BASE + '/sitemap.xml')).text();
  const robots = await (await lpage.request.get(BASE + '/robots.txt')).text();
  const manifest = await (await lpage.request.get(BASE + '/manifest.webmanifest')).json();
  ok('sitemap, robots and French manifest are published',
     /privacy\.html/.test(sitemap) && /Sitemap:/.test(robots) && manifest.lang === 'fr' && manifest.start_url === './app.html' && manifest.id === './');
  await lctx.close();
}

{
  // Onboarding in French at 390px: order, skip-step, back keeps answers,
  // gentle-return + bodyweight preview, language switch keeps the draft.
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR' });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  const titles = [];
  titles.push(await page.evaluate(() => document.querySelector('#ob-title').textContent));
  await page.click('[data-ob-set="unit"][data-value="lb"]');
  await page.click('[data-ob="next"]');
  titles.push(await page.evaluate(() => document.querySelector('#ob-title').textContent));
  await page.click('[data-ob-set="goal"][data-value="return"]');
  await page.click('[data-ob="next"]');
  await page.click('[data-ob="skip-step"]');                    // experience skipped (default kept)
  await page.click('[data-ob-set="equipment"][data-value="bodyweight"]');
  await page.click('[data-ob="back"]');                          // back to experience
  await page.click('[data-ob="next"]');
  const kept = await page.evaluate(() => document.querySelector('[data-ob-set="equipment"][aria-checked="true"]')?.dataset.value);
  ok('onboarding back keeps earlier answers', kept === 'bodyweight', kept);
  await page.click('[data-ob="next"]');                          // days
  await page.click('[data-ob="skip-step"]');                    // days skipped
  await page.click('[data-ob="skip-step"]');                    // about-you skipped
  const preview = await page.evaluate(() => ({
    title: document.querySelector('#ob-title').textContent,
    text: document.querySelector('.ob-preview')?.innerText || '',
    progress: document.querySelector('.ob-progress').getAttribute('aria-label'),
    overflow: document.documentElement.scrollWidth > innerWidth,
  }));
  ok('French onboarding runs welcome → goal → … → plan preview in 7 steps',
     titles[0] === 'Bienvenue sur Setwise' && /Quel est votre objectif principal/.test(titles[1]) && preview.title === 'Voici votre programme' && /7/.test(preview.progress),
     JSON.stringify({ titles, preview: preview.title, progress: preview.progress }));
  ok('gentle-return bodyweight preview shows bodyweight movements only',
     /Push-Up|Glute Bridge|Plank/.test(preview.text) && !/Barbell|Machine|Cable/.test(preview.text), preview.text.slice(0, 160));
  ok('French onboarding preview fits a 390px phone', !preview.overflow);
  await page.click('[data-ob="finish"]');
  await page.waitForTimeout(300);
  const done = await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    return { goal: d.preferences.goal, equipment: d.preferences.equipment, unit: d.preferences.unit, lang: d.preferences.lang, routines: d.routines.length };
  });
  ok('finishing stores goal, equipment, units and language',
     done.goal === 'return' && done.equipment === 'bodyweight' && done.unit === 'lb' && done.lang === 'fr' && done.routines === 3, JSON.stringify(done));
  ok('install offer appears after French setup', await page.locator('[data-action="install-later"]').count() === 1);
  await page.click('[data-action="install-later"]');
  await ctx.close();

  // Language switch mid-setup reloads and restores answers.
  const sctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const spage = await sctx.newPage();
  await spage.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await spage.click('[data-ob-set="unit"][data-value="lb"]');
  await spage.click('[data-ob-set="lang"][data-value="fr"]');
  await spage.waitForLoadState('networkidle'); await spage.waitForTimeout(300);
  const switched = await spage.evaluate(() => ({
    title: document.querySelector('#ob-title')?.textContent,
    unit: document.querySelector('[data-ob-set="unit"][aria-checked="true"]')?.dataset.value,
    lang: document.querySelector('[data-ob-set="lang"][aria-checked="true"]')?.dataset.value,
  }));
  ok('switching setup language reloads in French and keeps answers',
     switched.title === 'Bienvenue sur Setwise' && switched.unit === 'lb' && switched.lang === 'fr', JSON.stringify(switched));
  await sctx.close();
}

{
  // Restore before setup: preview with photo count, validation, cancel path.
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const backup = JSON.stringify({ version: 2, exportedAt: '2026-12-20T10:00:00Z',
    preferences: { userName: 'Alex', lang: 'fr', onboardedAt: '2026-12-01T10:00:00Z' },
    routines: [{ id: 'r1', name: 'Jour A', focus: 'Full body', exercises: [{ exerciseId: 'push-up', sets: 3, reps: 10, rest: 60 }] }],
    workouts: [{ id: 'w1', name: 'Séance', date: '2026-12-19', startedAt: '2026-12-19T10:00:00Z', duration: 40,
      exercises: [{ exerciseId: 'push-up', sets: [{ weight: 0, reps: 12, seconds: 0, rpe: null, type: 'working' }] }] }],
    measurements: [], customExercises: [], nutrition: [], activeWorkout: null,
    photos: [{ id: 'p1', date: '2026-12-19', w: 1, h: 1, data: png }, { id: 'p2', date: '2026-12-20', w: 1, h: 1, data: png }] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR' });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html?restore=1', { waitUntil: 'networkidle' });
  ok('restore-before-setup opens over setup with an explanation',
     await page.locator('[data-action="import-data"]').count() === 1 && await page.locator('.onboarding').count() === 1);
  // Invalid file: refused, setup untouched.
  let chooser = page.waitForEvent('filechooser');
  await page.click('[data-action="import-data"]');
  await (await chooser).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a backup') });
  await page.waitForTimeout(400);
  const invalid = await page.evaluate(() => ({
    ob: !!document.querySelector('.onboarding'),
    toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('|'),
  }));
  ok('an invalid restore file is refused and setup stays', invalid.ob && /sauvegarde|backup/i.test(invalid.toast), invalid.toast);
  // Valid backup via the onboarding restore button.
  await page.click('[data-ob="restore"]');
  chooser = page.waitForEvent('filechooser');
  await page.click('[data-action="import-data"]');
  await (await chooser).setFiles({ name: 'setwise-backup.json', mimeType: 'application/json', buffer: Buffer.from(backup) });
  await page.waitForTimeout(500);
  const prev = await page.evaluate(() => document.querySelector('.modal-body')?.innerText || '');
  ok('restore preview shows profile, workouts and photo count before replacing',
     /Alex/.test(prev) && /photos/i.test(prev) && /2/.test(prev), prev.replace(/\s+/g, ' ').slice(0, 200));
  await page.click('[data-action="confirm-import"]');
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    return { ob: !!document.querySelector('.onboarding'), workouts: d.workouts.length, name: d.preferences.userName };
  });
  ok('confirming restore imports history and closes setup', !after.ob && after.workouts === 1 && after.name === 'Alex', JSON.stringify(after));
  await ctx.close();
}

{
  // Coach mark, first-save backup education, install offer after first
  // workout, WhatsApp feedback route in Settings, French empty states.
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR' });
  const page = await ctx.newPage();
  await page.goto(BASE + '/app.html', { waitUntil: 'networkidle' });
  await page.click('[data-ob="skip"]');
  await page.waitForTimeout(200);
  const empty = await page.evaluate(() => document.querySelector('#app-content').innerText);
  ok('French empty states tell the next action', /première séance|Premier|Commencer|Démarrer/.test(empty), empty.replace(/\s+/g, ' ').slice(0, 160));
  await page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('setwise-personal-v1'));
    d.activeWorkout = { id: 'a1', name: 'Séance test', date: new Date().toISOString().slice(0, 10), startedAt: new Date().toISOString(), notes: '',
      exercises: [{ exerciseId: 'push-up', targetSets: 1, targetReps: 10, rest: 60, sets: [{ weight: 0, reps: 10, seconds: 0, rpe: '', done: true, type: 'working' }] }] };
    localStorage.setItem('setwise-personal-v1', JSON.stringify(d));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => document.querySelector('[data-view="train"]').click());
  await page.waitForTimeout(300);
  ok('first workout shows the one-time coach mark', await page.locator('[data-action="coach-dismiss"]').count() === 1);
  await page.click('[data-action="coach-dismiss"]');
  await page.click('[data-action="finish-workout"]');
  await page.click('[data-action="confirm-finish"]');
  await page.waitForTimeout(500);
  const summary = await page.evaluate(() => document.querySelector('.modal-body')?.innerText || '');
  ok('first saved session teaches backup export in one tap',
     /Protégez-la/.test(summary) && await page.locator('[data-action="export-data"]').count() >= 1, summary.replace(/\s+/g, ' ').slice(0, 200));
  ok('install is offered after the first workout when setup was skipped',
     await page.locator('[data-action="install-prompt-now"]').count() === 1);
  await page.click('[data-action="install-prompt-now"]');
  await page.waitForTimeout(300);
  await page.click('[data-action="install-later"]');
  await page.evaluate(() => document.querySelector('[data-view="settings"]').click());
  await page.waitForTimeout(300);
  const settings = await page.evaluate(() => document.querySelector('#app-content').innerText);
  ok('Settings shows version, WhatsApp feedback route and no donation claim',
     /v1\.2/.test(settings) && /conversation WhatsApp/.test(settings) && !/donation|don\b/i.test(settings), settings.replace(/\s+/g, ' ').slice(0, 200));
  await ctx.close();
}

await browser.close();

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) { console.log('FAILED:'); failed.forEach(f => console.log('  - ' + f.name + ' :: ' + f.detail)); process.exit(1); }
