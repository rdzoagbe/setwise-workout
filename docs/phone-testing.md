# Testing Setwise on real phones

The automated suite (`tools/verify-browser.mjs`) runs desktop Chromium at phone sizes. It cannot test Safari on iOS, installing to the home screen, the camera, the screen-lock behaviour, or how a real thumb finds the buttons. Use this list on at least one iPhone (Safari) and one Android phone (Chrome). It takes about 20 minutes per phone.

Note the phone model, OS version and browser at the top of your notes. For each step, write **OK** or describe what went wrong, and take a screenshot.

## 1. Install and offline
1. Open https://rdzoagbe.github.io/setwise-workout/ and add it to the home screen. On iPhone: Share, then Add to Home Screen. On Android: menu, then Install app.
2. Check that the home-screen icon is clear, not blurred or cropped.
3. Open it from the home screen. It should open without the browser's address bar.
4. Turn on airplane mode, close the app completely, then reopen it. Home, Train and Progress should still work.

## 2. A full workout
1. Start a routine from Home, and log every set with the − and + buttons and **Complete set**.
2. During a rest, lock the phone for 30 seconds and unlock it. The countdown should still be correct.
3. Switch to another app and back in the middle of a set. Nothing you entered should be lost.
4. Finish the workout. Check the summary, then check that Home offers the next day of the plan.

## 3. Backup and restore
1. In Settings, check what **Storage protection** says.
2. **Export JSON**. Find the file in Files (iPhone) or Downloads (Android).
3. Open Setwise in a different browser on the same phone. **Import a backup**, choose the file, and check that the preview's counts and dates are right before you confirm.

## 4. Photos (Body page)
1. Add a photo with the camera, then reload the app and check that the photo is still there.

## 5. Readability
1. Make the phone's text size one step larger and repeat section 2. Note anything that is cut off or overlaps.
2. Try the app in bright light with the light theme.

# A short usability session (about 15 minutes, 3 to 5 people)

Ask people who lift but haven't seen Setwise. Before you start, tell them it's the app being tested, not them, and that nothing they enter leaves their phone. Ask them to think aloud. Don't help unless they're stuck for more than a minute, and write down where they hesitate.

Tasks (read them out one at a time):
1. "Set the app up for how you train."
2. "Start today's workout and log your first two sets."
3. "You did one rep fewer than planned on the last set. Fix it."
4. "Skip the rest of this exercise and finish the workout."
5. "Find how much you lifted this week compared with last week."
6. "Make sure you won't lose your training history if you change phones."

Afterwards, ask two questions: "What was the most confusing moment?" and "What would make you keep using it?"

Do not record faces or voices without written consent, and keep the notes anonymous (for example, "Person 2, intermediate lifter").

## 6. Share-ready tester flow (in French)

Do this in French, as a tester would receive it:

1. Open the shared link. The landing page is in French; privacy/data comes
   before the install steps. Toggle EN, reload: English is remembered. Toggle
   back to FR.
2. Install from the Android or iPhone tab steps. Launch from the home screen.
3. **Commencer — créer mon profil**: language/units, goal, experience,
   equipment, days, optional about-you (skip it), then check the plan preview
   matches your answers before confirming. Back should keep your answers.
4. Accept or dismiss the install offer ("Plus tard" must not nag on reopen).
5. Log a first workout: the one-time coach card explains Complete set and the
   rest timer. Finish: the summary offers **Exporter ma sauvegarde** — export
   and find the file.
6. On a second browser/phone, open the link and choose **restaurer une
   sauvegarde** before creating a profile. The preview's counts (including
   progress photos) must match, and cancelling must leave setup untouched.
7. Settings shows the version, the WhatsApp feedback route, and links to
   Confidentialité / Conditions / Contact. No donation or contact address is
   claimed.
