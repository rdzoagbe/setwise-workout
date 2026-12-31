/* Setwise landing + legal pages.
   French is the default and is written in the HTML itself (so the page is
   complete with no JavaScript and search engines see the French text).
   This script only: remembers the FR/EN choice and carries it into the app
   (localStorage "setwise-lang", read by i18n.js), swaps in the English text
   below when EN is chosen, runs the Android/iPhone install tabs, offers the
   browser's install prompt when it provides one, and shows the returning-user
   banner when this device already has Setwise data. No analytics, no network
   calls of its own. */
(function () {
  'use strict';
  var VERSION = '1.2';
  /* Feedback form: paste the real form URL here when Oheneba chooses one.
     Until then every feedback button is a clearly marked placeholder and
     nothing is sent anywhere. When set, the app version is prefilled as
     ?version=… — never any training data. */
  var FEEDBACK_URL = '';

  var EN = {
    'skip': 'Skip to content',
    'open-app': 'Open the app',
    'hero-eyebrow': 'FREE STRENGTH TRAINING LOG',
    'hero-title': 'Plan, log and progress. Privately.',
    'hero-lead': 'Setwise is a free training log that lives on your phone: your routines, your sets, your progress — no account, no subscription, no tracking.',
    'cta-start': 'Start — create my profile',
    'cta-how': 'See how it works',
    'cta-restore': 'I already use Setwise — restore a backup',
    'trust-free': 'Free, no paywall',
    'trust-account': 'No account',
    'trust-offline': 'Works offline',
    'trust-ads': 'No ads, no tracking',
    'returning-title': 'Setwise is already on this device.',
    'returning-text': 'Your profile and history are here. Open the app to pick up where you left off.',
    'mock-today': 'Today · Day A',
    'mock-sub': 'Exercise 1 of 4 · Push',
    'mock-set': 'Set', 'mock-reps': 'Reps',
    'mock-last': 'Last time:',
    'mock-rest': 'Rest',
    'mock-complete': 'Complete set',
    'mock-progress': 'Weekly volume',
    'privacy-title': 'Your data stays on your phone. Really.',
    'privacy-lead': 'No account to create, no server storing your sessions. That is the whole point of Setwise — and it comes with one responsibility we explain before you start, not after.',
    'privacy-1-t': 'No account, no password',
    'privacy-1': 'Open the link, create a profile on the device, train. Nothing to remember, nothing to hack.',
    'privacy-2-t': 'Everything lives on this device',
    'privacy-2': 'Routines, history and progress photos are stored locally. The app works fully offline, even in the gym basement.',
    'privacy-3-t': 'Clearing browser data clears your history',
    'privacy-3': 'The other side of “no server”: if you clear this site’s browser data, or lose the phone with no backup, the history goes with it.',
    'privacy-4-t': 'A backup in one tap',
    'privacy-4': 'Export a backup file whenever you like, keep it wherever you like, restore it on a new phone. We offer it from your very first session.',
    'privacy-link': 'Read the privacy page',
    'install-title': 'Install it on your home screen',
    'install-lead': 'No App Store, no Play Store: Setwise installs from the browser in under a minute. It then opens like a real app, full-screen and offline.',
    'tab-android': 'Android', 'tab-iphone': 'iPhone / iPad',
    'and-1-t': 'Open the link in Chrome',
    'and-1': 'The link you were sent, in Chrome or Samsung Internet.',
    'and-2-t': 'Tap “Install app”',
    'and-2': 'The browser offers it, or use the ⋮ menu → “Install app”.',
    'and-3-t': 'Launch Setwise from your home screen',
    'and-3': 'The icon sits with your other apps. Create your profile and go.',
    'ios-1-t': 'Open the link in Safari',
    'ios-1': 'On iPhone, installing goes through Safari — not Chrome.',
    'ios-2-t': 'Tap Share, then “Add to Home Screen”',
    'ios-2': 'The Share button at the bottom of Safari, then scroll to “Add to Home Screen”.',
    'ios-3-t': 'Tap “Add”',
    'ios-3': 'Setwise joins your home screen and opens full-screen, offline.',
    'install-button': 'Install Setwise',
    'install-note': 'Installing is optional: everything also works in the browser. It mainly protects your data from an over-zealous browser clean-up. On a computer, use Setwise in the browser, or install it from the browser menu if offered.',
    'how-title': 'How it works',
    'how-1-t': 'Create your profile in 2 minutes',
    'how-1': 'Goal, experience, equipment, training days. A few questions, all skippable, no account.',
    'how-2-t': 'Get a plan that fits',
    'how-2': 'Sessions built around your days and equipment — editable any time, exercise by exercise. You preview the plan before anything is saved.',
    'how-3-t': 'Log, rest, progress',
    'how-3': 'Each set in one tap, a built-in rest timer, and your numbers from last time always in view.',
    'feat-title': 'Built for people who lift',
    'feat-1-t': 'Last time’s numbers, beside the target',
    'feat-1': 'No digging through a notebook: what you did last week is on screen while you log.',
    'feat-2-t': 'Plate calculator',
    'feat-2': '“82.5 kg on the bar” → Setwise tells you exactly which plates go on each side.',
    'feat-3-t': 'Supersets and exercise swaps',
    'feat-3': 'Machine taken? Swap the exercise in two taps, or chain two together as a superset.',
    'feat-4-t': 'Built-in exercise guides',
    'feat-4': 'Technique, muscles worked and demonstrations, without leaving your session. (In English for now.)',
    'feat-5-t': 'Weekly review',
    'feat-5': 'Volume, consistency, records: a clear summary of your week.',
    'feat-6-t': 'Progress and photos',
    'feat-6': 'Per-exercise curves, body weight, progress photos — all staying on your phone.',
    'free-title': 'Everything is free.',
    'free-text': 'No 7-day trial, no “premium” feature, no card asked for. There simply is no paywall.',
    'faq-title': 'Frequently asked questions',
    'faq-1-q': 'Do I need an account?',
    'faq-1-a': 'No. There is no account, password or email address. Your profile is created on your phone and never leaves it.',
    'faq-2-q': 'What does it cost?',
    'faq-2-a': 'Nothing. Setwise is free, with no subscription and no in-app purchases.',
    'faq-3-q': 'What if I lose my data?',
    'faq-3-a': 'Because everything is stored on the device, clearing browser data or losing the phone without a backup erases the history. That is why the app offers a backup export from your first session, then regularly.',
    'faq-4-q': 'I’m changing phones — what do I do?',
    'faq-4-a': 'Export your backup on the old phone, open Setwise on the new one and choose “Restore a backup” before even creating a profile. Your whole history comes with you.',
    'faq-5-q': 'Is the interface in French?',
    'faq-5-a': 'Yes, the app and this page are in French (and English). Exercise names and technique guides are still in English — a known limitation, being translated.',
    'faq-6-q': 'Is this medical advice or a coach?',
    'faq-6-a': 'No. Setwise is a training log: it records and organises, it prescribes nothing. If something hurts or you are unsure, talk to a health professional or a qualified coach.',
    'tester-title': 'Testing Setwise? Thank you.',
    'tester-lead': 'Setwise is being tested with a small group of lifters. One week is enough: install, do two or three sessions, export a backup, and tell us what got in the way.',
    'tester-1': 'install the app, create your profile, log a first session.',
    'tester-2': 'second session; try an exercise swap or a superset.',
    'tester-3': 'look at your review, export a backup, fill in the feedback form (2 minutes).',
    'tester-start': 'Start the test',
    'feedback-button': 'Give my feedback',
    'feedback-placeholder': 'Feedback form coming soon (placeholder) — no training data is ever attached.',
    'limits-title': 'Known limitations, honestly',
    'limit-1': 'Exercise names and technique guides in English for now.',
    'limit-2': 'No sync between phones: one device = one history (the backup is the bridge).',
    'limit-3': 'Some female demonstration clips are still missing.',
    'limit-4': 'If you clear browser data without a backup, the history is lost.',
    'final-title': 'Your next session starts here.',
    'foot-privacy': 'Privacy',
    'foot-terms': 'Terms of use',
    'foot-contact': 'Contact / feedback',
    'foot-version': 'Tester version',
    'foot-changelog': 'What’s new',
    'foot-credits': 'Exercise guides: RepDB. Demonstrations: Vital Animations. Fonts: DM Sans, DM Mono and Manrope (SIL Open Font License). Your training data never leaves your device.',
    'foot-medical': 'Setwise is a training log, not medical advice. Train within your limits. Setwise is an independent project, not affiliated with Lyfta or any other fitness service.',
    /* Legal pages */
    'legal-back': '← Back to the Setwise home page',
    'legal-updated': 'Last updated: 31 December 2026 · Tester version',
    'priv-title': 'Privacy',
    'priv-lead': 'Setwise is designed so that your training data never leaves your device. This page explains exactly what that means, including the few network requests the app does make.',
    'priv-1-t': 'What is stored, and where',
    'priv-1': 'Your profile (name if you give one, and the optional details you choose to enter), routines, workout history, body measurements, progress photos, nutrition entries and preferences are stored in your browser on this device (local storage and IndexedDB for photos). There is no account, no password and no Setwise server holding your data.',
    'priv-2-t': 'What is never sent',
    'priv-2': 'Your training data is never uploaded, sold or shared. Setwise contains no analytics, no advertising and no third-party tracking scripts.',
    'priv-3-t': 'Network requests the app does make',
    'priv-3': 'Like any website, loading Setwise makes requests to the hosting provider (GitHub Pages), which sees standard technical information such as your IP address and browser type, under its own privacy policy. When you are online, the app also downloads exercise illustrations and guide data from the RepDB catalog hosted on GitHub. Those requests contain none of your training data. After the first visit the app works offline; the guides you have viewed keep working offline too.',
    'priv-4-t': 'Backups are yours',
    'priv-4': 'A backup is a file you export and keep wherever you choose (your files, a cloud drive, an email to yourself). Setwise never sees it. Anyone with the file can read it, so keep it somewhere you trust. Restoring a backup replaces the data on that device, after showing you a preview.',
    'priv-5-t': 'Feedback',
    'priv-5': 'The feedback form lives outside the app. Nothing from your training log is attached to it — only the app version is prefilled, so bug reports are actionable. Whatever you type in the form is what you choose to share.',
    'priv-6-t': 'Deleting your data',
    'priv-6': 'Settings → Clear all local data removes Setwise data from this browser. Clearing this site’s data in your browser settings does the same. There is nothing on a server to delete, because nothing was sent there. Backups you exported remain wherever you saved them, under your control.',
    'priv-7-t': 'Children and health data',
    'priv-7': 'Setwise is a training log for adults. Body measurements and photos are optional and stay on your device; only add what you are comfortable storing there.',
    'terms-title': 'Terms of use',
    'terms-lead': 'Setwise is a free, independent training log provided as-is for personal use. Using it means accepting the points below.',
    'terms-1-t': 'Not medical or coaching advice',
    'terms-1': 'Setwise records and organises your training and suggests editable starting templates. It does not diagnose, treat or prescribe. If you have an injury or a health condition, check with a qualified professional before starting, and stop any movement that causes pain. You are responsible for how you train.',
    'terms-2-t': 'Your data, your responsibility',
    'terms-2': 'Because your data lives only on your device, you are responsible for exporting backups. If browser data is cleared or a device is lost without a backup, the history cannot be recovered by us — we never had it.',
    'terms-3-t': 'Free, as-is, tester version',
    'terms-3': 'Setwise is free, with no subscription and no paywall. This tester version may change or contain bugs; features may be added, changed or removed. To the extent permitted by law, Setwise is provided without warranties, and the project is not liable for losses arising from its use, including lost training data.',
    'terms-4-t': 'Acceptable use',
    'terms-4': 'Use Setwise for your own training. Do not use it to harm others or to break the law. Exercise guide content belongs to its respective owners (see credits) and is provided for use inside the app.',
    'terms-5-t': 'Changes',
    'terms-5': 'These terms may be updated as Setwise evolves; the version on this page is the current one, with its date above.',
    'contact-title': 'Contact / feedback',
    'contact-lead': 'Setwise is currently tested with a small group of lifters. Feedback from testers shapes what gets built next.',
    'contact-1-t': 'Giving feedback',
    'contact-1': 'The feedback form is being set up. When it is ready, this page and the app’s Settings will link to it, with the app version prefilled and no training data attached. Until then, if someone invited you to test Setwise, send your feedback to them directly — that is the fastest route.',
    'contact-placeholder': 'Contact route coming soon (placeholder) — no address is published yet.',
    'contact-2-t': 'What helps most',
    'contact-2': 'Your phone and browser, what confused or annoyed you, what you would keep as-is, and a screenshot of any bug. The app version is shown in Settings and at the bottom of the home page.',
    'contact-3-t': 'Support expectations',
    'contact-3': 'Setwise is an independent project, not a company with a support desk. Replies may take a while; data-loss problems usually cannot be fixed remotely because your data never left your device — export backups regularly.'
  };

  function storedLang() {
    try {
      var l = localStorage.getItem('setwise-lang');
      if (l === 'fr' || l === 'en') return l;
      var d = JSON.parse(localStorage.getItem('setwise-personal-v1') || '{}');
      if (d.preferences && (d.preferences.lang === 'fr' || d.preferences.lang === 'en')) return d.preferences.lang;
    } catch (e) { /* unreadable storage: French default */ }
    return 'fr';
  }

  var originals = new Map();
  document.querySelectorAll('[data-i18n]').forEach(function (el) {
    originals.set(el, el.innerHTML);
  });

  function apply(lang) {
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var key = el.getAttribute('data-i18n');
      el.innerHTML = lang === 'en' && EN[key] ? EN[key] : originals.get(el);
    });
    document.querySelectorAll('[data-lang-btn]').forEach(function (b) {
      var on = b.getAttribute('data-lang-btn') === lang;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-pressed', String(on));
    });
    var title = document.querySelector('title[data-title-en]');
    if (title) title.textContent = lang === 'en' ? title.getAttribute('data-title-en') : title.getAttribute('data-title-fr');
    document.querySelectorAll('[data-version]').forEach(function (el) { el.textContent = VERSION; });
    renderFeedback(lang);
  }

  function renderFeedback(lang) {
    document.querySelectorAll('[data-feedback]').forEach(function (el) {
      if (FEEDBACK_URL) {
        el.setAttribute('href', FEEDBACK_URL + (FEEDBACK_URL.indexOf('?') >= 0 ? '&' : '?') + 'version=' + encodeURIComponent(VERSION));
        el.removeAttribute('aria-disabled');
        el.classList.remove('is-placeholder');
      } else {
        el.setAttribute('href', './contact.html');
        el.classList.add('is-placeholder');
        el.title = lang === 'en' ? EN['feedback-placeholder'] : 'Formulaire d’avis bientôt disponible (emplacement réservé) — aucune donnée d’entraînement n’y est jointe.';
      }
    });
    document.querySelectorAll('[data-feedback-note]').forEach(function (el) {
      el.hidden = !!FEEDBACK_URL;
    });
  }

  document.querySelectorAll('[data-lang-btn]').forEach(function (b) {
    b.addEventListener('click', function () {
      var lang = b.getAttribute('data-lang-btn');
      try { localStorage.setItem('setwise-lang', lang); } catch (e) {}
      apply(lang);
    });
  });

  /* Install tabs (Android / iPhone). Default to the visitor's platform. */
  var tabs = document.querySelectorAll('[data-install-tab]');
  function showTab(name) {
    tabs.forEach(function (t) {
      var on = t.getAttribute('data-install-tab') === name;
      t.classList.toggle('selected', on);
      t.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('[data-install-panel]').forEach(function (p) {
      p.hidden = p.getAttribute('data-install-panel') !== name;
    });
  }
  tabs.forEach(function (t) {
    t.addEventListener('click', function () { showTab(t.getAttribute('data-install-tab')); });
  });
  if (tabs.length) showTab(/iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'iphone' : 'android');

  /* Offer the browser's own install prompt when it provides one. */
  var deferred = null;
  var installBtn = document.querySelector('[data-install-button]');
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    if (installBtn) installBtn.hidden = false;
  });
  if (installBtn) installBtn.addEventListener('click', function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () { deferred = null; installBtn.hidden = true; });
  });
  window.addEventListener('appinstalled', function () {
    deferred = null;
    if (installBtn) installBtn.hidden = true;
  });

  /* Returning user on this device: point them straight into the app. */
  try {
    if (localStorage.getItem('setwise-personal-v1') !== null) {
      var banner = document.querySelector('[data-returning]');
      if (banner) banner.hidden = false;
    }
  } catch (e) {}

  /* Theme follows the app preference, as before. */
  try {
    var p = JSON.parse(localStorage.getItem('setwise-personal-v1') || '{}');
    if (p.preferences && p.preferences.theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
      var m = document.getElementById('theme-color-meta');
      if (m) m.setAttribute('content', '#f4f5f1');
    }
  } catch (e) {}

  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    });
  }

  var initialLang = storedLang();
  try { localStorage.setItem('setwise-lang', initialLang); } catch (e) {}
  apply(initialLang);
})();
