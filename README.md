# Setwise

Setwise is a free personal strength-training app: plan routines, log sets as you lift, review workout history, and track strength and body metrics. It is a static web app, so GitHub Pages can host it without a server or paid service.

## Live app

https://rdzoagbe.github.io/setwise-workout/

The root URL is a landing page (`index.html`), French first with an FR/EN toggle that is remembered and carried into the app; the app itself is `app.html`. Its **Commencer — créer mon profil** button opens profile setup (`app.html?setup=1`) for new and returning visitors alike, and **restaurer une sauvegarde** (`app.html?restore=1`) restores a backup before any profile exists. Privacy and data come before the install instructions (Android/iPhone tabs), then how it works, features, FAQ, the tester section and known limitations. Legal pages live at `privacy.html`, `terms.html` and `contact.html`. In a browser the landing page always shows (with an "open the app" banner when this device already has data); only the installed app, which may still launch the old start URL, goes straight into the app. Add `?landing=1` to show it there too (Settings → About Setwise → Open home page links there).

The first time someone opens the app with no saved data, setup runs in 7 steps: language and units; goal (Strength / Muscle / General fitness / Gentle return); experience (Beginner / Intermediate / Advanced); equipment (full gym, dumbbells at home, or bodyweight only); training days; optional details about you (name, sex, age, height and body weight, each with a note on why it is asked); then a preview of the generated plan to confirm before anything is saved. Every step can be skipped, keeping the pre-selected defaults, and Back never loses answers. After setup (or after the first saved workout if setup was skipped) Setwise offers home-screen installation once, with platform steps and a remembered "Later"; the first workout shows a one-time coach mark, and the first saved session offers a one-tap backup export. Body weight becomes the first Body metrics entry and lets records show lifts as × body weight. All of it can be edited later in Settings → Your profile, and none of it leaves the device. The profile is stored only in the browser, like everything else. Anyone with existing data is never forced through it; instead, Home shows a "Get a plan built for you" card (until dismissed), and Settings → Your plan → Redo setup reopens it at any time. For someone with data, the new plan is added alongside their existing routines rather than replacing them.

## Run it

**First, build the exercise guides once:**

```bash
node tools/build-guides.mjs
```

This fetches the RepDB guide records and images into `bundled-guides.js` and `assets/guides/`. Both are generated and deliberately **not** committed — RepDB's free-tier licence is in-app use only and forbids republishing the dataset as a dataset repository, so the data ships in the deployed app rather than in this repository. The GitHub Pages workflow runs the same command before publishing. Without it the app still runs; exercises just fall back to online illustrations.

Then serve the folder over HTTP — service workers and PWA installation need `http(s)` or `localhost`, not `file://`:

```bash
python3 -m http.server 8777
```

Open `phone-preview.html` to see the live app inside an approximate Galaxy-sized phone frame; the frame is illustrative, not an official Samsung hardware measurement. The preview loads the real app (`app.html?demo=1`) rather than a snapshot, so it can never drift from the app, and `?demo=1` keeps it on a separate storage key so previewing never touches your real training history. For phone installation, host the folder at an HTTPS address such as GitHub Pages, then open that link in Chrome or Samsung Internet and choose **Install app** or **Add to Home screen**. iPhone and iPad users can use Safari Share → **Add to Home Screen**. A downloaded `file://` copy is only a preview: browsers require HTTPS (or localhost) for service workers and PWA installation.

## Install on a phone

The manifest includes app icons and standalone display settings. After the first HTTPS visit, the service worker caches Setwise's app shell and bundled assets so the logger can reopen offline. Workout records stay local to that browser/device; export a backup before moving to another phone. Bundled guides for 51 of the 52 built-in exercises work offline once `tools/build-guides.mjs` has run. Additional RepDB catalog illustrations need an internet connection.

## Publish with GitHub Pages

1. Create a GitHub repository and add the contents of this folder at the repository root.
2. In **Settings → Pages**, choose **GitHub Actions** as the build and deployment source.
3. Push to the `main` branch. The included workflow deploys the app to GitHub Pages.

The app needs no API key, database, or account, and ships with zero runtime dependencies. The only build step is `node tools/build-guides.mjs`, which the workflow runs to fetch the exercise guides into the deployed artifact; it needs Node and no npm packages. The workflow also stamps the commit SHA into `sw.js` (`__SETWISE_BUILD__`), so every deploy gets a fresh service-worker cache automatically — there is no manual cache version to bump. Unstamped local copies use a `setwise-shell-dev` cache.

## Tester release

Version 1.2 is the share-ready tester release (see `CHANGELOG.md`). The tester kit in `docs/tester-kit/` holds the FR/EN WhatsApp invites, the 7-day test script, known limitations and a manual cohort template — there is no analytics in the app. Tester feedback goes through the existing WhatsApp thread with the person who invited each tester — no form, no phone number in the app or this public repository, and no training data attached; testers quote the app version shown in Settings. No public contact address, custom domain or donation link is claimed; a public contact route will come later.

## Licence

Setwise is proprietary software, all rights reserved — see [`LICENSE`](LICENSE). Third-party exercise guide content, demonstrations and fonts remain under their own licences (see `THIRD_PARTY_NOTICES.md` and the credits on the home page).

## Tests

The browser regression suite (`tools/verify-browser.mjs`, 623 checks) runs in CI on every pull request. To run it locally from a fresh clone:

```bash
npm install                      # once: Playwright, a devDependency only
npx playwright install chromium  # once: matching browser build
npm test
```

`npm test` builds the exercise guides, serves the folder on `http://localhost:8777`, runs the suite, and tears the server down. During the run the RepDB catalog is fulfilled through Node instead of the browser fetching `raw.githubusercontent.com` live (`SETWISE_STUB_CATALOG=1`), so results do not depend on that host being reachable from the browser; no dataset content is committed. The shipped app itself still has zero runtime dependencies — `package.json` exists only for this dev tooling.

## Privacy and backups

Workout history, routines, preferences, and body measurements are stored in this browser's local storage. Your training log is not uploaded to GitHub or sent to a server. When online, the app requests exercise records and images from RepDB; the RepDB library is loaded into memory and is not re-published as a bundled dataset. Those requests do not include your workout history. Each browser/device has its own data. Use **Settings & backup → Export backup** regularly to save a JSON copy, and import that file on another device to restore it. Before a restore replaces anything, Setwise shows what the backup holds (dates, workouts, routines, custom exercises, measurements, progress photos), says what this browser holds now and which of its workouts are not in the backup, and lists any records it cannot read, which are left out; files over 64 MB or not in Setwise's format are refused. Home reminds you to export once you have 3 workouts and no backup, or 14 days after your last backup if you have trained since (whatever the number of workouts) (you can snooze it for a week). After your first saved workout Setwise asks the browser to keep its data (`navigator.storage.persist()`); the browser decides, and **Settings → Storage protection** shows the result. Unprotected site data can be cleared when the device runs low on space, and Safari can delete it after 7 days of browsing without opening the site, so keep a backup either way. **Export workouts (CSV)** saves one row per logged set (date, workout, exercise, muscle, set type, weight in your unit, reps, seconds, RPE) for spreadsheets; it is generated in the browser and cannot be imported back. **Progress photos** (Body page) are stored only in this browser's IndexedDB. Each photo is redrawn and saved as a new JPEG of at most 1080 px, which drops camera metadata such as GPS location. Photos are never uploaded; they are included in the JSON backup (not the CSV) and written back when a backup is restored — a backup made before photos were included leaves the current photos untouched. They are deleted by **Clear all local data** or by clearing the site's data. Use **Save** on a photo to keep your own copy.

Anyone can see the source code in a public repository. Your personal training data is not part of the repository unless you manually add an exported backup.

## What is included

- 52 built-in exercises available offline, 51 of which have bundled illustrated guides, plus a searchable illustrated RepDB strength catalog when online
- Build editable 2-, 3-, or 4-day routine templates by goal, experience, and equipment
- Every exercise preview uses one square frame, one Play/Pause control and one pair of labels (`VIDEO` / `ILLUSTRATION`), so a workout list looks uniform and a guide never jumps as it loads. Video clips autoplay unless you prefer reduced motion, in which case they start paused. The wording under a preview always describes what is actually shown, including when a female demonstration is not available and the male one or an illustration is used instead.
- Active-workout cards play matching Vital Animations MP4 demos with form cues. Settings lets you choose the demo character, but female demonstrations are not included yet: in female mode each movement shows the male clip or the illustrated guide and says which.
- Editable routines and custom exercises, including saving an active workout as a reusable routine
- Edit saved sessions, log timed holds in seconds, and set a weekly session target
- Focused workout view (the default): one set at a time with the movement's demo, "Set N of M", the target, last time's result for that set, large load and reps fields (the load carries over from the set you just did), a Complete set button and the rest timer on the same card. Superset sets alternate (A1, A2, A1 ...). Overview switches to the full list of sets, and the choice is remembered
- Faster logging: − and + buttons move the load by your Load step (Settings; 2.5 kg or 5 lb by default) and reps by one; "Use this load for the remaining sets"; Skip set and Skip exercise (skipped sets are never saved); Undo last set. Overview shows last time's matching set beside each set. Assisted machines ask for assistance (not counted as lifted volume) and bodyweight moves ask for added load.
- Plan tracking: Home, Train and Routines show which routine is next (the one after your last session, within the same plan, wrapping after the last day), and when each routine was last done. Today's targets: when you start a routine, movements where you reached every target rep last time offer Accept (a little more load, less assistance, or one more rep), Keep current, or Edit. Suggestions come only from your own log.
- Reorder exercises during a workout (↑ / ↓) and pair them into supersets (A1, A2 ...): within a superset the rest timer starts only after the last exercise of the group. Saving the workout as a routine keeps the order and the supersets
- Plate loader on barbell exercises: shows the plates per side for the next set (or the set being edited), with the closest loadable weight when the exact load can't be made. Bar weight is set in Settings (kg 20/15/10, lb 45/35/25/15)
- Swap an exercise mid-workout for another one that trains the same muscle group (home-friendly equipment first for home setups, the same equipment first in a gym). Planned sets, reps and rest are kept; logged values on that card are cleared, with a warning
- Optional nutrition log (More → Nutrition): type in your own calories, protein, carbs, fat and water per entry; the day and the Monday–Sunday week are added up, with an average per logged day. Daily targets are your own numbers and optional. There is no food database, no suggested amounts and no judgement of what you eat; the page points to a doctor or registered dietitian for advice. Entries are included in the JSON backup and checked on restore
- English or French interface (**Settings → Language · Langue**). With no choice saved, Setwise follows the browser language. Dates and numbers follow the chosen language. Exercise names and exercise guide text stay in English (the RepDB guide text is licensed in English only), saved data, backups and CSV files keep their English field names, and the landing and legal pages are French first with an English toggle. The French strings are in `i18n-fr.js`; `tools/i18n-harvest.mjs` lists every string the test suite shows, to look for gaps
- Achievements on Progress, with a summary on Home: 10 milestones (workouts saved, records beaten, weeks in a row with training, total volume), each dated by the workout that reached it. They are worked out from your saved log every time, so nothing extra is stored and a restored backup brings them back. New ones are listed in the workout summary. The Home week card also shows how many weeks in a row you reached your weekly target
- Weekly review on Progress: any of the last 12 Monday–Sunday weeks, with sessions against your weekly target, time trained, volume and working sets compared with the week before, new estimated-1RM records (compared with everything logged before that week; assisted movements and warm-ups excluded) and the most trained muscles. A summary of your own log, not advice
- Muscle volume on Progress: completed working sets per muscle group for this week or last week (warm-ups not counted), a simple front/back body map, and a 4-week trend per muscle. The workout summary lists the muscles worked. Counts only, no targets
- A rest timer that keeps correct time when the phone is locked or the page reloads, vibrates when rest ends (Android) and can play a short tone; the screen stays on during a workout where the browser supports it (both are in Settings)
- A workout summary when you finish, with duration, working sets, volume and any new personal records, and a "next: try …" suggestion when you hit every target last time
- Persistent workout logging with warm-up and working sets, reps or hold time, load, RPE, notes, previous-session reference, and rest timer
- Session history, weekly volume, estimated one-rep max trends, and personal records
- Exercise history: open any movement (or tap a personal record) to see a per-session trend chart, its records (heaviest weight, best estimated 1RM, best set volume, most reps; longest hold for holds; least assistance for assisted movements) and every past session's sets
- Body weight and measurement tracking
- One-rep-max and plate-loading calculators
- Metric/imperial display preference
- Local JSON backup and restore, with a preview and checks before restoring, a backup reminder, and a request for persistent storage
- Dark interface by default, with a light theme in Settings. Both pass WCAG AA contrast on every screen
- Phone-friendly sizing: text is at least 12 px, text fields use 16 px so iOS Safari does not zoom in, and every control on a phone is at least 44 × 44 px. Number fields open a numeric keyboard
- Home-screen icons for Android (including a maskable icon with the logo inside the safe zone) and iPhone (`apple-touch-icon.png`). The phone status bar follows the chosen theme
- Self-hosted webfonts, so no request ever leaves this origin and the typography works offline
- Responsive layout and offline app shell; the 16 bundled video demos are local assets, while RepDB illustrations for movements without a local clip require an internet connection

## Exercise visual credits

Sixteen matched clips from the [Vital Animations Free Pack](https://vitalanimations.com/free-pack) are bundled for use in Setwise. The [Vital Animations terms](https://vitalanimations.com/terms) allow hosting or bundling assets within an app and prohibit redistribution as a standalone asset library.

Three female sample clips that were previously bundled have been removed. Their only recorded source was "the archive supplied", and Vital's terms list female clips only in the paid Gym Pro dataset, so their licence could not be confirmed. They can be restored if Vital confirms they are covered.

## RepDB illustration credits

[Exercise data by RepDB (repdb.co)](https://repdb.co) is used in-app under its [free-tier license](https://github.com/RepDB/exercise-dataset/blob/main/LICENSE-DATA.md). The free catalog provides start/peak illustrations rather than motion clips; Setwise crossfades matching pairs to create a simple looping pose preview. Guides for 51 of the 52 built-in exercises are bundled into the deployed app by `tools/build-guides.mjs`; additional catalog illustrations need internet.


Setwise is an independent project inspired by common workout-tracker workflows. It is not affiliated with Lyfta or any other fitness service.
