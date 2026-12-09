# 7-Eleven Trio Chat — setup and safety notes

This is an isolated companion Firebase service for the 7-Eleven Trio chat. It must be deployed to a **new Firebase project**. It must never be deployed to the existing `bsn-2a-notes` production project.

## What is included

- Separate Trio sign-in endpoint. The room password is stored as a Cloud Functions secret, not in browser JavaScript.
- Short-lived signed download URLs for private attachments.
- Separate Realtime Database and Storage rules. Only callers with the server-issued `trio` custom claim can read the chat.
- 15 MB per-file upload limit.
- App Check enforcement on the callable endpoints.
- Scheduled hourly cleanup of messages and uploaded files older than 30 days.
- Per-IP password-attempt throttling (five failed attempts in a rolling 15-minute window).

The shared password is still a shared credential: anyone who learns it can enter. It does not prove that exactly three named people are using the room. For strict three-person identity, use three individual accounts instead.

## 1. Create a completely separate Firebase project

In Firebase Console, create a new project such as `bsn2a-trio-chat`. Do not select or reuse `bsn-2a-notes`.

In the new project:

1. Register a Web app and copy its Firebase web configuration.
2. Create a Realtime Database in `asia-southeast1`.
3. Create the default Cloud Storage bucket.
4. Enable Firebase Authentication so custom-token sign-in can be used.
5. Register the web app in Firebase App Check using reCAPTCHA Enterprise. Add the stable website hostname(s) allowed to use the app, then copy the reCAPTCHA Enterprise site key.
6. Add the website host(s) to Authentication's authorized domains. Include `jhanz3474-cmyk.github.io` and the stable domain you intend to use for the A16 site. A temporary `trycloudflare.com` URL changes and is not suitable as a permanent authorized domain.

App Check is enforced by both callable endpoints. The temporary Quick Tunnel hostname changes when the tunnel restarts, so it is not a suitable permanent App Check domain. Set up a stable hostname before launching the room.

The new project's Database URL and Storage bucket must match the config copied in step 1.

## 2. Add the new project's web config to the feature branch

In the root `index.html`, locate `TRIO_FIREBASE_CONFIG` and replace every `REPLACE_WITH...` value with values from the new project's Web app settings. Also replace `TRIO_APP_CHECK_SITE_KEY` with the new project's reCAPTCHA Enterprise site key.

Do not paste the web config from the existing BSN 2A project here. Do not put the room password in `index.html`, a JSON file, GitHub Actions, or any other client-side file.

Until this config is filled in, the Trio entry screen intentionally reports that the separate service is not configured.

## 3. Deploy only from this directory to the new project

Install and use Firebase CLI on your development machine or Termux. From the repository root:

```bash
cd trio-service
firebase login
firebase use --add
```

When prompted, select only the new Trio project. Before deploying, run:

```bash
firebase use
```

Confirm that the selected project is the new Trio project and is not `bsn-2a-notes`.

Install the Functions dependencies:

```bash
npm --prefix functions install
npm --prefix functions run lint
```

Set the shared room password as a Secret Manager secret. Enter `supboi2` at the secure CLI prompt; do not add it to source files:

```bash
firebase functions:secrets:set TRIO_ROOM_PASSWORD
```

Then deploy the isolated rules and functions:

```bash
firebase deploy --only database,storage,functions
```

Cloud Functions and scheduled cleanup require the Firebase project to be on the Blaze (pay-as-you-go) plan. Keep an eye on usage and billing. If custom-token creation reports a signing-permission error, grant the function's runtime service account the Service Account Token Creator role on itself, following Firebase's current custom-token guidance.

## 4. Test before sharing

1. Open the feature-branch website over HTTPS.
2. Use a display name and the Trio password.
3. Confirm a valid password enters the chat and an incorrect password is rejected.
4. Send messages from two different devices and verify real-time synchronization.
5. Upload a small test file and verify that another Trio session can download it.
6. Confirm a non-Trio session cannot read the Trio Database or Storage paths.
7. Confirm the scheduled cleanup function is deployed and has a successful execution before sharing the room.

The cleanup job runs hourly. Messages are written with Firebase server timestamps and deleted after the 30-day cutoff; expired messages are also hidden immediately in the browser. File objects are deleted based on Cloud Storage's creation time, and download URLs expire after 10 minutes. Deletion is permanent. Scheduled functions use Cloud Scheduler and are billed; check the current Firebase pricing before enabling the service.

## Important separation

- Existing Group 4 password, School Notes visitor access, admin mode, notes, layouts, offline cache and existing Firebase data are not changed by this feature branch.
- The existing Firebase project and its current rules are not modified by files under `trio-service/`.
- This branch is not deployed to GitHub Pages. Do not merge it until the new Firebase project is configured and all tests above pass.
