# Planner: a life planner you never open (iMessage via Linq)

Text it your day. It plans it, nudges you at the right time, and you tick things off with a ❤️.

- `plan my day: gym, laundry, call mum at 6`
- `remind me in 1 min to stretch` / `remind me at 6pm to call mum`
- `focus 25 on essay` → `pause` / `pause 10 min` / `resume` / `status` / `stop`
- `list`, `done gym`, `move gym to 9pm` (moving needs the AI model)
- React ❤️ to a reminder = done, 👎 = push back 1 hour

## How it works
iPhone → Linq → `POST /webhooks/linq` (signature checked, 200 sent at once) → brain picks an action (AI model if configured, built-in rules otherwise) → saved to `data/db.json` → reply sent through Linq. A worker runs every 20 s and sends reminders and focus-timer "done" messages first.

Judge endpoints: `GET /` (companion page, START button), `GET /api/health`, `GET /api/turns` (last 5 turns, redacted), `POST /api/brain {"text":"..."}`.

No npm packages. Needs Node 20+.

## Run locally
```
copy .env.example .env    (fill it in, or leave it blank to try the rules)
node --env-file=.env server.js
npm test
```
Open http://localhost:3000

## Deploy (Railway, which doesn't sleep)
1. Push this folder to a new GitHub repo.
2. railway.app → New Project → Deploy from GitHub repo → pick it.
3. Variables: paste everything from `.env.example`, filled in.
4. Settings → Networking → Generate Domain. That's your `PUBLIC_URL`.
5. Check `https://PUBLIC_URL/api/health` returns `{"ok":true}`.

Render also works (New → Web Service, start command `node server.js`). The free plan sleeps after 15 min, though, so add a free cron-job.org ping to `/api/health` every 10 min, or reminders and first replies will be late.

## Connect Linq
Create a webhook subscription (Linq CLI or dashboard):
- target URL: `https://PUBLIC_URL/webhooks/linq`
- events: `message.received`, `reaction.added`
- put the signing secret (`whsec_...`) in `LINQ_WEBHOOK_SECRET`

Text START to your Linq number. You should get the welcome message.
