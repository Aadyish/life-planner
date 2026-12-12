process.env.DATA_DIR = require('path').join(require('os').tmpdir(), 'lp-test-' + Date.now());
process.env.LINQ_WEBHOOK_SECRET = 'whsec_' + Buffer.from('supersecretkey123').toString('base64');
const crypto = require('crypto');
const { server, think, verifySignature, getUser, tick, db } = require('./server.js');
const { scheduleTasks } = require('./scheduler.js');
const googleCalendar = require('./google_calendar.js');
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok  ', m); };
(async () => {
  const scheduled = scheduleTasks([
    { id: 'fixed', title: 'appointment', fixed: true, startAt: '2026-12-14T10:00:00.000Z', durationMinutes: 60 },
    { id: 'flex', title: 'study', fixed: false, durationMinutes: 60 },
  ], [{ start: '2026-12-14T09:00:00.000Z', end: '2026-12-14T09:45:00.000Z', title: 'calendar event' }], {
    dayStart: '2026-12-14T09:00:00.000Z', dayEnd: '2026-12-14T13:00:00.000Z',
  });
  assert(scheduled.tasks[0].startAt === '2026-12-14T10:00:00.000Z' && scheduled.tasks[1].startAt === '2026-12-14T11:00:00.000Z', 'deterministic schedule avoids calendar and fixed appointments');
  const collided = scheduleTasks([
    { id: 'fixed', title: 'appointment', fixed: true, startAt: '2026-12-14T10:00:00.000Z', durationMinutes: 60 },
  ], [{ start: '2026-12-14T10:30:00.000Z', end: '2026-12-14T11:00:00.000Z', title: 'Google Calendar' }], {
    dayStart: '2026-12-14T09:00:00.000Z', dayEnd: '2026-12-14T13:00:00.000Z',
  });
  assert(collided.conflicts.length === 1, 'fixed appointment conflict detected');

  const oldFetch = global.fetch;
  const oldGoogle = Object.fromEntries(['GOOGLE_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALENDAR_ID'].map((k) => [k, process.env[k]]));
  process.env.GOOGLE_ACCESS_TOKEN = 'test-token'; process.env.GOOGLE_CALENDAR_ID = 'primary';
  const googleCalls = [];
  global.fetch = async (url, options = {}) => {
    googleCalls.push({ url: String(url), method: options.method || 'GET' });
    if (String(url).includes('/events?')) return { ok: true, status: 200, json: async () => ({ items: [{ id: 'busy', start: { dateTime: '2026-12-14T10:00:00Z' }, end: { dateTime: '2026-12-14T11:00:00Z' } }, { id: 'owned', start: { dateTime: '2026-12-14T11:00:00Z' }, end: { dateTime: '2026-12-14T12:00:00Z' } }] }) };
    if (options.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 'planner-event' }) };
  };
  const busy = await googleCalendar.listBusy('2026-12-14T09:00:00Z', '2026-12-14T18:00:00Z', new Set(['owned']));
  assert(busy.length === 1 && busy[0].start.includes('10:00'), 'Google Calendar busy events exclude planner-owned events');
  const ev = await googleCalendar.upsertTask({ id: 't-calendar', title: 'Test event', dueAt: '2026-12-14T10:00:00Z', durationMinutes: 30 });
  assert(ev === 'planner-event' && googleCalls.some((x) => x.method === 'POST'), 'Google Calendar event created');
  await googleCalendar.upsertTask({ id: 't-calendar', googleEventId: 'planner-event', title: 'Test event', dueAt: '2026-12-14T11:00:00Z', durationMinutes: 30 });
  await googleCalendar.removeTask({ googleEventId: 'planner-event' });
  assert(googleCalls.some((x) => x.method === 'PATCH') && googleCalls.some((x) => x.method === 'DELETE'), 'Google Calendar event rescheduled and deleted');
  delete process.env.GOOGLE_ACCESS_TOKEN; delete process.env.GOOGLE_REFRESH_TOKEN;
  process.env.GOOGLE_CLIENT_ID = 'client-id'; process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
  const authUrl = new URL(googleCalendar.authorizationUrl('state-value', 'http://localhost:3000/oauth/google/callback'));
  assert(authUrl.searchParams.get('scope') === 'https://www.googleapis.com/auth/calendar.events' && authUrl.searchParams.get('access_type') === 'offline', 'Google OAuth requests calendar access and a refresh token');
  global.fetch = async (url) => ({ ok: true, status: 200, json: async () => String(url).includes('oauth2.googleapis.com') ? (googleCalls.push({ method: 'TOKEN' }), { refresh_token: 'local-test-refresh' }) : ({}) });
  await googleCalendar.exchangeCode('test-code', 'http://localhost:3000/oauth/google/callback');
  assert(googleCalendar.configured(), 'Google OAuth token stored in local data directory');
  global.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({ access_token: 'refreshed-access', expires_in: 3600 }) });
  assert(await googleCalendar.accessToken() === 'refreshed-access', 'Google OAuth refresh token obtains an access token');
  global.fetch = oldFetch;
  for (const [k, v] of Object.entries(oldGoogle)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

  const u = getUser({ demoSession: 't1' });
  let r = await think(u, 'START'); assert(/planner/.test(r), 'welcome');
  r = await think(u, 'plan my day: gym, laundry, groceries, call mum at 6'); console.log(r); assert(/18:00 call mum/.test(r), 'plan with time');
  r = await think(u, 'remind me in 1 min to stretch'); console.log(r); assert(/stretch/.test(r), 'remind in 1 min');
  r = await think(u, 'remind me at 9pm to take meds'); console.log(r); assert(/21:00/.test(r), 'remind at 9pm');
  r = await think(u, 'done gym'); console.log(r); assert(/gym done/i.test(r), 'complete');
  r = await think(u, 'move laundry to 8pm'); console.log(r); assert(/20:00/.test(r), 'move rule');
  r = await think(u, 'list'); console.log(r); assert(/✅/.test(r), 'list');
  r = await think(u, 'focus 25 on essay'); console.log(r); assert(/25:00/.test(r), 'focus');
  r = await think(u, 'pause for 10 min'); console.log(r); assert(/auto-resume/.test(r), 'pause auto');
  r = await think(u, 'resume'); console.log(r); assert(/Back on/.test(r), 'resume');
  r = await think(u, 'status'); console.log(r); assert(/left/.test(r), 'status');
  // nudge via worker: force remindAt into the past
  db.tasks.find(t => t.title === 'stretch').remindAt = new Date(Date.now() - 1000).toISOString();
  await tick(); assert(db.tasks.find(t => t.title === 'stretch').nudged, 'worker nudged');
  // signature
  const raw = '{"event_type":"message.received"}', id = 'msg_1', ts = String(Math.floor(Date.now()/1000));
  const key = Buffer.from('supersecretkey123');
  const sig = 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  assert(verifySignature({ 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,bad ' + sig }, raw), 'sig valid');
  assert(!verifySignature({ 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,AAAA' }, raw), 'sig invalid rejected');
  assert(!verifySignature({ 'webhook-id': id, 'webhook-timestamp': String(+ts - 400), 'webhook-signature': sig }, raw), 'old ts rejected');
  // HTTP
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let res = await fetch(base + '/'); assert(res.status === 200 && (await res.text()).includes('sms:'), 'GET / 200 with sms link');
  res = await fetch(base + '/api/health'); assert(res.status === 200, 'health 200');
  res = await fetch(base + '/api/brain', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'remind me in 5 min to call +44 7700 900123 or bob@example.com' }) });
  const j = await res.json(); assert(res.status === 200 && j.reply, 'brain 200');
  res = await fetch(base + '/api/turns'); const tj = await res.json();
  assert(tj.turns.length >= 1 && tj.turns.length <= 5 && !/7700|example\.com/.test(JSON.stringify(tj)), 'turns 5 and redacted');
  // webhook end-to-end (no LINQ key, so send is skipped)
  const evt = JSON.stringify({ event_type: 'message.received', event_id: 'e1', data: { chat: { id: 'chat-123' }, id: 'm1', direction: 'inbound', sender_handle: { handle: '+447700900123', is_me: false }, body: 'focus 1 on test' } });
  const sig2 = 'v1,' + crypto.createHmac('sha256', key).update(`w1.${ts}.${evt}`).digest('base64');
  res = await fetch(base + '/webhooks/linq', { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': 'w1', 'webhook-timestamp': ts, 'webhook-signature': sig2 }, body: evt });
  assert(res.status === 200, 'webhook 200');
  res = await fetch(base + '/webhooks/linq', { method: 'POST', body: evt }); assert(res.status === 401, 'webhook unsigned 401');
  await new Promise(r => setTimeout(r, 200));
  assert(db.timers['chat:chat-123']?.status === 'running', 'webhook started timer for chat');
  server.close(); process.exit();
})();
