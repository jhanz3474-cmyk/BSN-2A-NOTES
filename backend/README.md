# A16-hosted BSN 2A backend

This directory contains a Node.js server that serves the existing website and provides the first self-hosted feature: the 7-Eleven Trio chat.

## Requirements

- Node.js 22.5+ (the Samsung A16 currently has Node.js 24.x)
- Termux
- Internet connection for npm install and for remote access through Cloudflare Tunnel

The chat uses Node's built-in `node:sqlite` module, so it does not need a native SQLite npm add-on. Messages and file uploads are stored privately outside the public website folder under `~/BSN2A_PRIVATE_DATA/` on the A16.

## First-time setup on the A16

1. In the current Termux session, switch the local clone from `main` to the feature branch:

```bash
cd ~/BSN-2A-NOTES
git fetch origin
git switch --track -c feature/self-hosted-trio-chat origin/feature/self-hosted-trio-chat
```

If Git says that local branch already exists, use `git switch feature/self-hosted-trio-chat` instead.

2. Stop the old static `http-server` process with Ctrl+C. The new Node server must be the only process using port 8080; it serves the same website plus the Trio API and Socket.IO.

3. In Termux:

```bash
cd ~/BSN-2A-NOTES/backend
npm install
read -rsp "Enter a private Trio room password: " TRIO_PASS; printf '\n'
TRIO_SECRET=$(node -p 'require("node:crypto").randomBytes(48).toString("hex")')
printf 'TRIO_PASSWORD=%s\nTRIO_SESSION_SECRET=%s\nPORT=8080\nHOST=0.0.0.0\n' "$TRIO_PASS" "$TRIO_SECRET" > .env
chmod 600 .env
unset TRIO_PASS TRIO_SECRET
npm run check
npm start
```

The command creates a private `.env` file locally on the A16. It is excluded from Git. Do not paste its contents into chat or take screenshots showing the secret.

The app should report that it is listening on port 8080. Test locally from a second Termux session:

```bash
curl -s http://127.0.0.1:8080/api/health
```

Expected: a JSON response with `"ok":true`.

## Cloudflare Tunnel

Keep the Node server running. In another Termux session run:

```bash
cloudflared tunnel --url http://127.0.0.1:8080
```

Use the HTTPS URL printed by Cloudflare to access the website away from your Wi-Fi. A Quick Tunnel URL changes when restarted. Do not share it until you have tested the Trio login and chat from a separate device. The server must remain running for the A16-hosted chat to work.

## Trio behavior

- Password validation happens on the A16 server, not in browser JavaScript.
- Login attempts are limited to five per IP within a rolling 15-minute window.
- Session cookies are HttpOnly and expire after seven days.
- Messages are synchronized live with Socket.IO.
- File uploads are limited to 15 MB and stored privately outside the website's public folder.
- Messages and associated files older than 30 days are deleted hourly and once again at server startup.
- The chat is not end-to-end encrypted. Use it for ordinary group conversation, not highly sensitive material.
- The shared password lets anyone who knows it enter. Change it in `backend/.env` before sharing if it has been exposed; restart the server after changing it.
- The A16 is the source of truth. The Trio chat is unavailable while the A16 or its internet connection is down. Back up `~/BSN2A_PRIVATE_DATA/` separately. It contains the SQLite database and private file uploads and is not committed to Git.

## Scope

This is the first step toward replacing Firebase. The existing BSN 2A notes, schedules, members, storage and AI features still use the current Firebase project. This backend does **not** remove or migrate those features yet. Keep the existing Firebase setup and data until a complete migration is implemented and tested.
