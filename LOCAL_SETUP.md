# Run BSN 2A Notes on this PC

The local version saves notes, schedules, study materials, members, and uploaded files on the PC running the server. It does not need the deleted Firebase project.

## Start it

1. Keep this folder on the PC where the data should live.
2. Double-click `start-local.bat`, or open PowerShell in this folder and run:

   ```powershell
   .\run-local.ps1
   ```

3. Open <http://127.0.0.1:8765> in your browser.
4. Leave the PowerShell window open while using the app. Press Ctrl+C in that window to stop it.

The server uses Node.js built-in features only. It stores app data in `data/db.json` and uploaded files in `data/uploads/`. Those files stay on this PC and are excluded from Git.

## Move any browser-saved notes

If the old website saved data in this browser before Firebase was deleted, open `backup.html` on the old website and download **Browser saved data**. Then open `http://127.0.0.1:8765/backup.html`, choose that file, and import it into the local PC server.

Data that existed only in the deleted Firebase project cannot be read by this local copy. The browser backup only contains data that was already saved on that browser.

## Current limits

- The PC is the only device that can reach the server right now. Notes and uploads are stored on this PC.
- The AI Note Builder needs an on-device AI model and is left unavailable for now. The rest of the app does not call Firebase.
- Keep this server on `127.0.0.1`. Before letting a phone connect over Wi-Fi, add server-side sign-in and access controls; the app's existing admin password is checked in the browser.
- Back up `data/` regularly. `backup.html` can download a JSON copy of the database; uploaded files are in `data/uploads/`.

