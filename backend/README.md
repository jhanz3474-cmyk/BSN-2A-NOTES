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

## Free video and voice calls with LiveKit

Trio can use LiveKit Cloud for three-person WebRTC calls. The A16 only creates short-lived join tokens and sends call invitations; it does not relay the audio/video streams.

1. Create a free LiveKit Cloud project at https://cloud.livekit.io/ and open its project settings/API keys. Copy the secure WebSocket URL (beginning with `wss://`), API key, and API secret. Keep the API secret private.
2. On the A16, add the three values to `backend/.env`. Do not put the API secret in `index.html`, GitHub, or this chat:

```bash
cd ~/BSN-2A-NOTES/backend
read -rp "LiveKit secure WebSocket URL (wss://...): " LK_URL
read -rp "LiveKit API key: " LK_KEY
read -rsp "LiveKit API secret: " LK_SECRET; printf '\\n'
{
  printf '\\nLIVEKIT_URL=%s\\n' "$LK_URL"
  printf 'LIVEKIT_API_KEY=%s\\n' "$LK_KEY"
  printf 'LIVEKIT_API_SECRET=%s\\n' "$LK_SECRET"
} >> .env
chmod 600 .env
unset LK_URL LK_KEY LK_SECRET
```

3. Install the new server dependency and run the checks:

```bash
npm install
npm run check
```

4. Restart the Node server with `npm start`. Keep Cloudflare Tunnel running in its separate Termux session. Open the Trio site using the current Cloudflare HTTPS address, then use **Video call** or **Voice call**. Participants must accept microphone/camera permissions and join the same Trio room. The browser uses the official LiveKit client SDK from jsDelivr; the API secret remains on the A16.

The LiveKit Build plan currently includes 5,000 WebRTC participant-minutes and 50 GB downstream transfer per month. Free-plan metered limits are hard caps: when an allowance is exhausted, new requests fail until it resets; no automatic overage is charged on the Build plan. Check the current [LiveKit pricing](https://livekit.com/pricing) and [quota documentation](https://docs.livekit.io/deploy/admin/quotas-and-limits/) before relying on the allowance.

Call media is sent through LiveKit Cloud, not stored on the A16. This feature does not record calls. A call requires internet access and a browser/device with working microphone and camera permissions. If the browser or network cannot connect directly, LiveKit's managed media network handles supported connectivity paths; the user still needs a reliable internet connection.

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
