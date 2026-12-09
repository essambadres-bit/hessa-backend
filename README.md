# Hessa backend (حصّة) — token server + groups + attendance

One small Node.js server, no dependencies. It does three jobs:

1. Holds teachers, students, groups, invite codes and recurring session times.
2. Signs the LiveKit access token for each participant (the API secret must never ship in the APK).
3. Records attendance from join/leave events.

## Run it locally

```bash
cd backend
LIVEKIT_URL=wss://YOUR-PROJECT.livekit.cloud \
LIVEKIT_API_KEY=APIxxxxxxxx \
LIVEKIT_API_SECRET=xxxxxxxxxxxxxxxx \
DATA_DIR=./data PORT=8080 \
node server.js
```

`node server.js` needs Node 18 or newer. Data is a single JSON file in `DATA_DIR`.

## Deploy free (Render, no card)

1. Push this `backend` folder to a GitHub repo.
2. Render → New → Web Service → pick the repo → Runtime: Node → Build: `npm install` (none needed) → Start: `node server.js`.
3. Add the three `LIVEKIT_*` environment variables. Set `DATA_DIR=/var/data` only if you attach a disk.
4. Copy the public URL (`https://hessa-backend.onrender.com`) into the app's settings screen.

Free-tier caveats: the service sleeps after 15 minutes idle (first request after that takes ~50s), and the disk is temporary, so a redeploy or restart wipes groups and attendance. For a trial that is usually fine; attach a paid disk ($7/mo) or move to a $2-5/mo VPS once real classes depend on it.

## API (all JSON, `Authorization: Bearer <token>`)

| Method | Path | Who | What |
| --- | --- | --- | --- |
| POST | /api/register | anyone | {role: teacher\|student, name, phone, password} → {token, user} |
| POST | /api/login | anyone | {phone, password} → {token, user} |
| GET | /api/groups | signed in | groups for this user + next session |
| POST | /api/groups | teacher | {name, subject, slots:[{day 0-6 Sun, time "HH:MM", durationMin}], timezone} |
| POST | /api/groups/join | student | {code} |
| GET | /api/groups/:id | member | group + members + next session |
| POST | /api/groups/:id/token | member | {sessionKey?} → {url, token, room, sessionKey} |
| POST | /api/groups/:id/attendance | member | {sessionKey, action: join\|leave} |
| GET | /api/groups/:id/attendance | owner | sessions with per-student minutes |
| POST | /api/groups/:id/rotate | owner | new invite code |

Session keys are the epoch milliseconds of the session start, so the same class always maps to the same LiveKit room on every device. Rooms open 15 minutes before the start and close 15 minutes after the end; the teacher can always open a private test room (`sessionKey: "test"`).

## Tests

```bash
node server.js &                 # with any LIVEKIT_* values
BASE=http://127.0.0.1:8080 node test/e2e.mjs
```

`test/livekit-token.mjs` signs a token and checks a real `livekit-server --dev` accepts it and rejects a token signed with the wrong secret.
