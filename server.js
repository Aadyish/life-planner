// Life planner over iMessage (Linq). Zero dependencies: Node 20+ built-ins only.
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { scheduleTasks } = require('./scheduler');
const googleCalendar = require('./google_calendar');

// ---------- config ----------
const PORT = Number(process.env.PORT || 3000);
const LINQ_API_BASE = (process.env.LINQ_API_BASE || 'https://api.linqapp.com/api/partner/v3').replace(/\/$/, '');
const LINQ_API_KEY = process.env.LINQ_API_KEY || '';
const LINQ_WEBHOOK_SECRET = process.env.LINQ_WEBHOOK_SECRET || '';
const LINQ_PHONE = process.env.LINQ_PHONE_E164 || '+15550101234';
const ASI_ONE_API_KEY = process.env.ASI_ONE_API_KEY || '';
const LLM_BASE_URL = (process.env.LLM_BASE_URL || (ASI_ONE_API_KEY ? 'https://api.asi1.ai/v1' : '')).replace(/\/$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY || ASI_ONE_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || (ASI_ONE_API_KEY ? 'asi1' : '');
const HASH_SECRET = process.env.HASH_SECRET || crypto.randomBytes(32).toString('hex');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TZ = 'Europe/London';
const LLM_TIMEOUT_MS = 6000;
const SEND_TIMEOUT_MS = 3500;
const WORKER_EVERY_MS = 20000;
const BOT_NAME = process.env.BOT_NAME || 'Planner';

// ---------- tiny JSON store ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { users: {}, tasks: [], timers: {}, turns: [], nextId: 1 };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); }
    catch (e) { console.error('save failed', e.message); }
  }, 50);
}
const newId = () => 't' + (db.nextId++);

// ---------- time helpers (Europe/London) ----------
const partsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
function lp(date) {
  const o = {};
  for (const p of partsFmt.formatToParts(date)) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, min: +o.minute, wd: o.weekday };
}
function londonToDate(y, m, d, h, min) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const p = lp(new Date(guess));
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - guess;
  return new Date(guess - offset);
}
function parseLocal(s) { // "YYYY-MM-DDTHH:MM" or "HH:MM" (today)
  if (!s) return null;
  let m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/);
  if (m) return londonToDate(+m[1], +m[2], +m[3], +m[4], +m[5]);
  m = String(s).match(/^(\d{1,2}):(\d{2})$/);
  if (m) { const n = lp(new Date()); return londonToDate(n.y, n.m, n.d, +m[1], +m[2]); }
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t);
}
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (dt) => { const p = lp(dt); return `${pad(p.h)}:${pad(p.min)}`; };
const dayKey = (dt) => { const p = lp(dt); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; };
function dayLabel(dt) {
  const today = dayKey(new Date());
  const tmr = dayKey(new Date(Date.now() + 86400000));
  const k = dayKey(dt);
  if (k === today) return 'today';
  if (k === tmr) return 'tomorrow';
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' }).format(dt);
}
const when = (dt) => `${dayLabel(dt)} ${hhmm(dt)}`;
const nowText = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
const mmss = (sec) => `${Math.floor(sec / 60)}:${pad(Math.max(0, Math.round(sec % 60)))}`;

// ---------- privacy ----------
const hashPerson = (raw) => 'u_' + crypto.createHmac('sha256', HASH_SECRET).update(String(raw)).digest('hex').slice(0, 24);
function redact(text) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[phone]')
    .replace(/https?:\/\/\S+/g, '[link]');
}
function logTurn(user, role, text) {
  db.turns.push({ who: user.hashed, role, text: redact(text).slice(0, 500), at: new Date().toISOString(), demo: !!user.demo });
  if (db.turns.length > 200) db.turns.splice(0, db.turns.length - 200);
  save();
}

// ---------- users ----------
function getUser({ chatId, handle, demoSession }) {
  const key = demoSession ? 'demo:' + demoSession : 'chat:' + chatId;
  if (!db.users[key]) {
    db.users[key] = { key, chatId: demoSession ? null : chatId, hashed: hashPerson(handle || key), demo: !!demoSession, createdAt: new Date().toISOString() };
    save();
  }
  return db.users[key];
}
const userTasks = (u) => db.tasks.filter((t) => t.user === u.key && t.status !== 'deleted');
const todayTasks = (u) => userTasks(u).filter((t) => dayKey(new Date(t.dueAt)) === dayKey(new Date())).sort((a, b) => a.dueAt.localeCompare(b.dueAt));
function upcomingTasks(u) {
  const start = Date.now() - 12 * 3600e3;
  return userTasks(u).filter((t) => Date.parse(t.dueAt) >= start).sort((a, b) => a.dueAt.localeCompare(b.dueAt)).slice(0, 25);
}
function resolveTask(u, ref) {
  if (!ref) return null;
  const r = String(ref).toLowerCase().trim();
  const list = userTasks(u);
  const byId = list.find((t) => t.id === r);
  if (byId) return byId;
  const pending = list.filter((t) => t.status === 'pending').sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  return pending.find((t) => t.title.toLowerCase() === r)
    || pending.find((t) => t.title.toLowerCase().includes(r) || r.includes(t.title.toLowerCase()))
    || pending.find((t) => r.split(/\s+/).some((w) => w.length > 2 && t.title.toLowerCase().includes(w)))
    || null;
}
function remindAtFor(due) {
  const lead = due - Date.now() > 15 * 60e3 ? 5 * 60e3 : 0;
  return new Date(due - lead).toISOString();
}
async function syncCalendarTask(task) {
  if (!googleCalendar.configured()) return false;
  try {
    task.googleEventId = await googleCalendar.upsertTask(task);
    save();
    return true;
  } catch (e) { console.warn('Google Calendar sync failed:', e.message); return false; }
}
function progressLine(u) {
  const t = todayTasks(u);
  if (!t.length) return '';
  const done = t.filter((x) => x.status === 'done').length;
  return `${done}/${t.length} done today`;
}
function nextPending(u, exceptId) {
  return userTasks(u).filter((t) => t.status === 'pending' && t.id !== exceptId && Date.parse(t.dueAt) > Date.now() - 3600e3)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))[0];
}

// ---------- actions (the "tools") ----------
const actions = {
  async add_task(u, { title, due_at, in_minutes, duration_minutes }) {
    if (!title) return '🤔 What should I remind you about?';
    let due = in_minutes != null ? new Date(Date.now() + Number(in_minutes) * 60e3) : parseLocal(due_at);
    if (!due || isNaN(due)) due = new Date(Date.now() + 60 * 60e3);
    const t = { id: newId(), user: u.key, title: String(title).slice(0, 80), dueAt: due.toISOString(), remindAt: remindAtFor(due.getTime()), durationMinutes: Math.max(5, Number(duration_minutes) || 15), fixed: due_at != null, status: 'pending', nudged: false, nudgeMsgId: null, createdAt: new Date().toISOString() };
    db.tasks.push(t); save();
    await syncCalendarTask(t);
    const soon = due - Date.now() < 15 * 60e3;
    return `✅ ${t.title} · ${when(due)}. I'll nudge you ${soon ? 'then' : '5 min before'}.`;
  },
  async plan_day(u, { date, items }) {
    if (!Array.isArray(items) || !items.length) return '🤔 What do you want on the plan?';
    const targetDay = date || dayKey(new Date());
    const dayStart = parseLocal(`${targetDay}T00:00`);
    const dayEnd = parseLocal(`${targetDay}T23:59`);
    if (!dayStart || !dayEnd) return '🤔 I could not read that date.';
    let rangeStart = londonToDate(lp(dayStart).y, lp(dayStart).m, lp(dayStart).d, 9, 0);
    if (targetDay === dayKey(new Date())) rangeStart = new Date(Math.max(rangeStart.getTime(), Math.ceil(Date.now() / 900000) * 900000));
    const rangeEnd = londonToDate(lp(dayEnd).y, lp(dayEnd).m, lp(dayEnd).d, 22, 0);
    const existing = userTasks(u).filter((t) => t.status === 'pending' && dayKey(new Date(t.dueAt)) === targetDay);
    const ownedIds = new Set(existing.map((t) => t.googleEventId).filter(Boolean));
    let externalBusy = [];
    try { externalBusy = await googleCalendar.listBusy(rangeStart, rangeEnd, ownedIds); }
    catch (e) { console.warn('Google Calendar availability failed:', e.message); }
    const scheduledExisting = existing.map((t) => ({ id: t.id, title: t.title, startAt: t.fixed === false ? null : t.dueAt, fixed: t.fixed !== false, durationMinutes: t.durationMinutes || 30, deadline: t.deadline, priority: t.priority, task: t }));
    const incoming = items.slice(0, 12).map((it) => {
      const tm = it.time && String(it.time).match(/^(\d{1,2}):(\d{2})$/);
      const st = tm ? londonToDate(lp(dayStart).y, lp(dayStart).m, lp(dayStart).d, +tm[1], +tm[2]) : null;
      const deadline = it.deadline ? parseLocal(`${targetDay}T${it.deadline}`) : null;
      return { id: null, title: String(it.title || 'Task').slice(0, 80), startAt: st?.toISOString() || null, fixed: !!st, durationMinutes: it.duration_minutes || 30, deadline: deadline?.toISOString(), priority: it.priority || 'medium', task: null };
    });
    const candidates = [...scheduledExisting, ...incoming];
    const result = scheduleTasks(candidates, externalBusy, { dayStart: rangeStart, dayEnd: rangeEnd, stepMinutes: 15 });
    const placed = [];
    for (const item of result.tasks) {
      if (!item.scheduled) continue;
      let t = item.task;
      if (!t) {
        t = { id: newId(), user: u.key, title: item.title, dueAt: item.startAt, remindAt: remindAtFor(Date.parse(item.startAt)), status: 'pending', nudged: false, nudgeMsgId: null, createdAt: new Date().toISOString() };
        db.tasks.push(t);
      } else if (t.dueAt !== item.startAt) {
        t.dueAt = item.startAt; t.remindAt = remindAtFor(Date.parse(item.startAt)); t.nudged = false;
      }
      t.durationMinutes = item.durationMinutes; t.fixed = !!item.fixed; t.priority = item.priority || 'medium';
      if (item.deadlineAt) t.deadline = item.deadlineAt.toISOString();
      t.endsAt = item.endAt;
      placed.push(t);
    }
    save();
    for (const t of placed) await syncCalendarTask(t);
    const conflicts = result.conflicts.length ? `\n⚠️ Conflicts: ${result.conflicts.map((c) => `${c.title} overlaps ${c.with.join(', ')}`).join('; ')}` : '';
    const unscheduled = result.tasks.filter((t) => !t.scheduled).map((t) => t.title);
    const note = unscheduled.length ? `\n⚠️ Couldn't fit: ${unscheduled.join(', ')}.` : '';
    const ordered = placed.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    const head = `📋 Plan for ${dayLabel(new Date(rangeStart))}`;
    return `${head}\n${ordered.map((t) => `${hhmm(new Date(t.dueAt))} ${t.title}`).join('\n')}${conflicts}${note}\nI'll nudge you before each one. ❤️ = done · 👎 = later`;
  },
  list_tasks(u) {
    const t = upcomingTasks(u).filter((x) => x.status !== 'deleted');
    if (!t.length) return '📭 Nothing planned yet. Try: "plan my day: gym, laundry, call mum at 6"';
    return `📋 ${progressLine(u) || 'Coming up'}\n${t.slice(0, 10).map((x) => `${x.status === 'done' ? '✅' : '⬜'} ${dayLabel(new Date(x.dueAt)) === 'today' ? '' : dayLabel(new Date(x.dueAt)) + ' '}${hhmm(new Date(x.dueAt))} ${x.title}`).join('\n')}`;
  },
  complete_task(u, { task }) {
    const t = resolveTask(u, task);
    if (!t) return `🤔 Couldn't find "${task}". Text "list" to see your tasks.`;
    t.status = 'done'; t.doneAt = new Date().toISOString(); save();
    const nx = nextPending(u, t.id);
    return `Nice 💪 ${t.title} done. ${progressLine(u)}${nx ? `\nNext: ${nx.title} at ${hhmm(new Date(nx.dueAt))}` : ''}`.trim();
  },
  async reschedule_task(u, { task, new_due_at, in_minutes }) {
    const t = resolveTask(u, task);
    if (!t) return `🤔 Couldn't find "${task}".`;
    const due = in_minutes != null ? new Date(Date.now() + Number(in_minutes) * 60e3) : parseLocal(new_due_at);
    if (!due || isNaN(due)) return '🤔 When should I move it to?';
    const d = lp(due); let start = londonToDate(d.y, d.m, d.d, 9, 0); const end = londonToDate(d.y, d.m, d.d, 22, 0);
    if (dayKey(due) === dayKey(new Date())) start = new Date(Math.max(start.getTime(), Math.ceil(Date.now() / 900000) * 900000));
    const sameDay = userTasks(u).filter((x) => x.status === 'pending' && x.id !== t.id && dayKey(new Date(x.dueAt)) === dayKey(due));
    const owned = new Set([...sameDay, t].map((x) => x.googleEventId).filter(Boolean));
    let externalBusy = [];
    try { externalBusy = await googleCalendar.listBusy(start, end, owned); } catch (e) { console.warn('Google Calendar availability failed:', e.message); }
    const target = { id: t.id, title: t.title, startAt: due.toISOString(), fixed: true, durationMinutes: t.durationMinutes || 30, task: t };
    const neighbors = sameDay.map((x) => ({ id: x.id, title: x.title, startAt: x.fixed === false ? null : x.dueAt, fixed: x.fixed !== false, durationMinutes: x.durationMinutes || 30, priority: x.priority, deadline: x.deadline, task: x }));
    const originalTimes = new Map(sameDay.map((x) => [x.id, x.dueAt]));
    const result = scheduleTasks([target, ...neighbors], externalBusy, { dayStart: start, dayEnd: end });
    const placed = [];
    for (const item of result.tasks) {
      if (!item.scheduled) continue;
      const taskObj = item.task;
      if (taskObj.dueAt !== item.startAt) { taskObj.dueAt = item.startAt; taskObj.remindAt = remindAtFor(Date.parse(item.startAt)); taskObj.nudged = false; }
      taskObj.fixed = !!item.fixed; taskObj.durationMinutes = item.durationMinutes; taskObj.endsAt = item.endAt;
      placed.push(taskObj);
    }
    save();
    for (const item of placed) await syncCalendarTask(item);
    const displaced = placed.filter((x) => x.id !== t.id && sameDay.some((old) => old.id === x.id && originalTimes.get(old.id) !== x.dueAt));
    const conflict = result.conflicts.some((c) => c.taskId === t.id);
    return `🔁 ${t.title} moved to ${when(due)}.${conflict ? ' ⚠️ This overlaps another fixed appointment.' : ''}${displaced.length ? `\nI moved ${displaced.map((x) => x.title).join(', ')} to clear space.` : ''}`;
  },
  async snooze_task(u, { task, minutes }) {
    const t = resolveTask(u, task) || (task == null ? lastNudged(u) : null);
    if (!t) return '🤔 Which task should I push back?';
    const mins = Number(minutes) || 60;
    const due = new Date(Date.now() + mins * 60e3);
    t.dueAt = due.toISOString(); t.remindAt = due.toISOString(); t.nudged = false;
    t.endsAt = new Date(due.getTime() + (t.durationMinutes || 15) * 60000).toISOString(); save();
    await syncCalendarTask(t);
    return `😴 ${t.title} pushed to ${hhmm(due)}.`;
  },
  async delete_task(u, { task }) {
    const t = resolveTask(u, task);
    if (!t) return `🤔 Couldn't find "${task}".`;
    t.status = 'deleted'; save();
    try { await googleCalendar.removeTask(t); } catch (e) { console.warn('Google Calendar delete failed:', e.message); }
    return `🗑️ Removed ${t.title}.`;
  },
  start_focus(u, { minutes, label }) {
    const mins = Math.max(1, Math.min(180, Number(minutes) || 25));
    db.timers[u.key] = { label: String(label || 'focus').slice(0, 60), minutes: mins, status: 'running', endsAt: new Date(Date.now() + mins * 60e3).toISOString(), remaining: null, autoResumeAt: null, startedAt: new Date().toISOString() };
    save();
    return `⏱️ ${mins}:00 on "${db.timers[u.key].label}" started. Ends ${hhmm(new Date(db.timers[u.key].endsAt))}.\nText pause · status · stop`;
  },
  pause_focus(u, { resume_after_minutes }) {
    const tm = db.timers[u.key];
    if (!tm || tm.status !== 'running') return '🤷 No timer running. Try "focus 25 on essay".';
    tm.remaining = Math.max(0, (Date.parse(tm.endsAt) - Date.now()) / 1000); tm.status = 'paused'; tm.endsAt = null;
    tm.autoResumeAt = resume_after_minutes ? new Date(Date.now() + Number(resume_after_minutes) * 60e3).toISOString() : null;
    save();
    return `⏸️ Paused with ${mmss(tm.remaining)} left.${tm.autoResumeAt ? ` I'll auto-resume at ${hhmm(new Date(tm.autoResumeAt))}.` : ' Text resume when ready.'}`;
  },
  resume_focus(u) {
    const tm = db.timers[u.key];
    if (!tm || tm.status !== 'paused') return '🤷 Nothing paused right now.';
    tm.status = 'running'; tm.endsAt = new Date(Date.now() + tm.remaining * 1000).toISOString(); tm.autoResumeAt = null; save();
    return `▶️ Back on "${tm.label}". ${mmss(tm.remaining)} left, ends ${hhmm(new Date(tm.endsAt))}.`;
  },
  focus_status(u) {
    const tm = db.timers[u.key];
    if (!tm || tm.status === 'done') return '🤷 No timer running. Try "focus 25 on essay".';
    const left = tm.status === 'running' ? (Date.parse(tm.endsAt) - Date.now()) / 1000 : tm.remaining;
    const pct = Math.round(100 * (1 - left / (tm.minutes * 60)));
    return `${tm.status === 'paused' ? '⏸️ Paused' : '⏱️'} ${mmss(left)} left on "${tm.label}" (${pct}% done)`;
  },
  stop_focus(u) {
    const tm = db.timers[u.key];
    if (!tm || tm.status === 'done') return '🤷 No timer running.';
    const spent = Math.round((Date.now() - Date.parse(tm.startedAt)) / 60e3);
    tm.status = 'done'; save();
    return `⏹️ Stopped. ~${spent} min on "${tm.label}".`;
  },
  reply(u, { text }) { return String(text || '').slice(0, 600) || HELP; },
};
function lastNudged(u) {
  return userTasks(u).filter((t) => t.nudged && t.status === 'pending').sort((a, b) => (b.nudgedAt || '').localeCompare(a.nudgedAt || ''))[0];
}

const HELP = `Hey 👋 I'm your planner. Try:
• plan my day: gym, laundry, call mum at 6
• remind me in 1 min to stretch
• focus 25 on essay (then pause / status / stop)
• list · done gym · move gym to 9pm
React ❤️ to a reminder to tick it off, 👎 to push it back an hour.`;

// ---------- LLM (OpenAI-compatible chat completions with tools) ----------
const S = (props, required = []) => ({ type: 'object', properties: props, required });
const TOOLS = [
  ['add_task', 'Add one task/reminder. Use in_minutes for relative times ("in 10 min"), due_at for clock times.', S({ title: { type: 'string' }, due_at: { type: 'string', description: 'Local London time YYYY-MM-DDTHH:MM' }, in_minutes: { type: 'number' }, duration_minutes: { type: 'number' } }, ['title'])],
  ['plan_day', 'Schedule tasks deterministically around fixed appointments and Google Calendar busy periods. Give time only when the user stated a fixed time; include reasonable durations and deadlines when given.', S({ date: { type: 'string', description: 'YYYY-MM-DD, omit for today' }, items: { type: 'array', items: S({ title: { type: 'string' }, time: { type: 'string', description: 'Fixed time HH:MM 24h, only when stated' }, duration_minutes: { type: 'number' }, deadline: { type: 'string', description: 'Deadline clock time HH:MM' }, priority: { type: 'string', enum: ['high', 'medium', 'low'] } }, ['title']) } }, ['items'])],
  ['list_tasks', 'Show the plan / what is left.', S({})],
  ['complete_task', 'Mark a task done. task = id like t12 or title words.', S({ task: { type: 'string' } }, ['task'])],
  ['reschedule_task', 'Move a task to a new time.', S({ task: { type: 'string' }, new_due_at: { type: 'string', description: 'YYYY-MM-DDTHH:MM London' }, in_minutes: { type: 'number' } }, ['task'])],
  ['snooze_task', 'Push a task back by some minutes (default 60).', S({ task: { type: 'string' }, minutes: { type: 'number' } })],
  ['delete_task', 'Remove a task.', S({ task: { type: 'string' } }, ['task'])],
  ['start_focus', 'Start a focus timer.', S({ minutes: { type: 'number' }, label: { type: 'string' } }, ['minutes'])],
  ['pause_focus', 'Pause the focus timer, optionally auto-resume after N minutes.', S({ resume_after_minutes: { type: 'number' } })],
  ['resume_focus', 'Resume the paused focus timer.', S({})],
  ['focus_status', 'How long is left on the focus timer.', S({})],
  ['stop_focus', 'Stop/cancel the focus timer.', S({})],
  ['reply', 'Only for greetings, thanks or questions that need no action. Keep it to 1-2 short lines and steer back to planning.', S({ text: { type: 'string' } }, ['text'])],
].map(([name, description, parameters]) => ({ type: 'function', function: { name, description, parameters } }));

function systemPrompt(u) {
  const tasks = upcomingTasks(u).map((t) => `${t.id} | ${when(new Date(t.dueAt))} | ${t.status} | ${t.title}`).join('\n') || '(none)';
  const tm = db.timers[u.key];
  const timer = tm && tm.status !== 'done' ? `${tm.status}, label "${tm.label}"` : 'none';
  return `You are ${BOT_NAME}, a life planner that lives in iMessage. Now: ${nowText()} (Europe/London).
Always act by calling tools; you may call several. Never invent task ids.
Relative times ("in 20 min", "in an hour") -> in_minutes. Clock times -> local London "YYYY-MM-DDTHH:MM". "tonight" ~19:00, "morning" ~09:00, "afternoon" ~14:00.
"done"/"finished X" -> complete_task. "later"/"not now" -> snooze_task. "move X to Y" -> reschedule_task.
Tasks:\n${tasks}\nFocus timer: ${timer}`;
}

async function callLLM(u, text) {
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) throw new Error('LLM not configured');
  const history = db.turns.filter((t) => t.who === u.hashed).slice(-6).map((t) => ({ role: t.role === 'user' ? 'user' : 'assistant', content: t.text }));
  const body = { model: LLM_MODEL, temperature: 0.2, max_tokens: 600, tool_choice: 'auto', tools: TOOLS, messages: [{ role: 'system', content: systemPrompt(u) }, ...history, { role: 'user', content: text }] };
  const res = await fetch(`${LLM_BASE_URL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${LLM_API_KEY}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(LLM_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const msg = (await res.json()).choices?.[0]?.message || {};
  const calls = (msg.tool_calls || []).map((c) => { let args = {}; try { args = JSON.parse(c.function.arguments || '{}'); } catch {} return { name: c.function.name, args }; });
  if (!calls.length && msg.content) calls.push({ name: 'reply', args: { text: msg.content } });
  return calls;
}

// ---------- rule-based fallback (works with no LLM, and when the LLM is slow) ----------
function ruleParse(text) {
  const s = text.trim();
  let m;
  if (/^(start|hi|hey|hello|help|\?)\b/i.test(s)) return [{ name: 'reply', args: { text: HELP } }];
  if ((m = s.match(/remind me in (\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b(?:\s+to)?\s+(.+)/i)))
    return [{ name: 'add_task', args: { title: m[3], in_minutes: /^h/i.test(m[2]) ? +m[1] * 60 : +m[1] } }];
  if ((m = s.match(/remind me (?:at|by)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s+(?:to\s+)?(.+)/i))) {
    let h = +m[1]; if (m[3]?.toLowerCase() === 'pm' && h < 12) h += 12; if (m[3]?.toLowerCase() === 'am' && h === 12) h = 0;
    return [{ name: 'add_task', args: { title: m[4], due_at: `${dayKey(new Date())}T${pad(h)}:${m[2] || '00'}` } }];
  }
  if ((m = s.match(/^focus(?:\s+for)?\s+(\d+)(?:\s*(?:m|mins?|minutes)\b)?(?:\s+(?:on|for)\s+(.+))?/i))) return [{ name: 'start_focus', args: { minutes: +m[1], label: m[2] || 'focus' } }];
  if ((m = s.match(/^pause(?:.*?(\d+)\s*(?:m|min))?/i))) return [{ name: 'pause_focus', args: { resume_after_minutes: m[1] ? +m[1] : undefined } }];
  if (/^(resume|unpause|continue|back)\b/i.test(s)) return [{ name: 'resume_focus', args: {} }];
  if (/^(status|time left|how long|timer)\b/i.test(s)) return [{ name: 'focus_status', args: {} }];
  if (/^(stop|cancel timer|end timer)\b/i.test(s)) return [{ name: 'stop_focus', args: {} }];
  if (/^(list|today|plan\??$|my plan|what'?s (on|left|next)|my tasks)\b/i.test(s)) return [{ name: 'list_tasks', args: {} }];
  if ((m = s.match(/^(?:done|finished|did)\s+(.+)/i))) return [{ name: 'complete_task', args: { task: m[1] } }];
  if ((m = s.match(/^(?:move|reschedule|push)\s+(.+?)\s+to\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i))) {
    let h = +m[2]; if ((m[4]?.toLowerCase() === 'pm' || (!m[4] && h < 8)) && h < 12) h += 12; if (m[4]?.toLowerCase() === 'am' && h === 12) h = 0;
    return [{ name: 'reschedule_task', args: { task: m[1], new_due_at: `${dayKey(new Date())}T${pad(h)}:${m[3] || '00'}` } }];
  }
  if ((m = s.match(/^(?:snooze|later)\s*(.*)$/i))) return [{ name: 'snooze_task', args: { task: m[1] || undefined, minutes: 60 } }];
  if ((m = s.match(/^plan (?:my )?(?:day|today|saturday|sunday|monday|tuesday|wednesday|thursday|friday)?\s*[:\-]?\s*(.+)/i))) {
    const items = m[1].split(/,|\band\b/).map((x) => x.trim()).filter(Boolean).map((x) => {
      const t = x.match(/(.+?)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
      if (!t) return { title: x };
      let h = +t[2]; if ((t[4]?.toLowerCase() === 'pm' || (!t[4] && h < 8)) && h < 12) h += 12;
      return { title: t[1], time: `${pad(h)}:${t[3] || '00'}` };
    });
    return [{ name: 'plan_day', args: { items } }];
  }
  return [{ name: 'reply', args: { text: `I'm not sure what to do with that 🤔\n\n${HELP}` } }];
}

async function think(u, text) {
  let calls;
  if (/^start$/i.test(text.trim())) calls = [{ name: 'reply', args: { text: HELP } }];
  else {
    try { calls = await callLLM(u, text); }
    catch (e) { console.warn('LLM fallback:', e.message); calls = ruleParse(text); }
  }
  const out = [];
  for (const c of calls.slice(0, 6)) {
    const fn = actions[c.name];
    out.push(fn ? await fn(u, c.args || {}) : HELP);
  }
  return out.filter(Boolean).join('\n\n') || HELP;
}

// ---------- Linq ----------
async function linqSend(chatId, text) {
  if (!LINQ_API_KEY || !chatId) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${LINQ_API_BASE}/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${LINQ_API_KEY}` },
        body: JSON.stringify({ message: { parts: [{ type: 'text', value: text }] } }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Linq ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const j = await res.json();
      return j?.message?.id || null;
    } catch (e) { console.error('send failed', e.message); }
  }
  return null;
}

function verifySignature(headers, raw) {
  if (!LINQ_WEBHOOK_SECRET) return true; // allow local testing without a secret
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'], sig = headers['webhook-signature'];
  if (!id || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(LINQ_WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest();
  return String(sig).split(' ').some((part) => {
    const v = part.includes(',') ? part.split(',')[1] : part;
    let b; try { b = Buffer.from(v, 'base64'); } catch { return false; }
    return b.length === expected.length && crypto.timingSafeEqual(b, expected);
  });
}

const seenEvents = new Set();
async function handleEvent(evt) {
  if (evt.event_id) { if (seenEvents.has(evt.event_id)) return; seenEvents.add(evt.event_id); if (seenEvents.size > 5000) seenEvents.clear(); }
  const type = evt.event_type || evt.type;
  const d = evt.data || {};
  if (type === 'message.received') {
    const chatId = d.chat?.id || d.chat_id;
    const sender = d.sender_handle || d.from_handle || {};
    if (sender.is_me || d.direction === 'outbound' || d.is_from_me) return;
    const parts = d.parts || d.message?.parts || [];
    const fromParts = parts.filter((p) => p.type === 'text').map((p) => p.value || p.text || '').join(' ').trim();
    const text = (fromParts || d.body || d.text || d.message?.body || d.message?.text || '').toString().trim();
    if (!chatId || !text) return;
    const u = getUser({ chatId, handle: sender.handle || d.from });
    logTurn(u, 'user', text);
    const reply = await think(u, text);
    await linqSend(chatId, reply);
    logTurn(u, 'bot', reply);
  } else if (type === 'reaction.added') {
    if (d.is_from_me) return;
    const msgId = d.message_id;
    const t = db.tasks.find((x) => x.nudgeMsgId && x.nudgeMsgId === msgId);
    if (!t) return;
    const u = Object.values(db.users).find((x) => x.key === t.user);
    if (!u) return;
    let reply = null;
    if (['love', 'like', 'emphasize'].includes(d.reaction_type)) reply = actions.complete_task(u, { task: t.id });
    else if (d.reaction_type === 'dislike') reply = await actions.snooze_task(u, { task: t.id, minutes: 60 });
    if (reply) { logTurn(u, 'user', `[reacted ${d.reaction_type}]`); await linqSend(u.chatId, reply); logTurn(u, 'bot', reply); }
  }
}

// ---------- worker: nudges + timers ----------
async function tick() {
  const now = Date.now();
  for (const t of db.tasks) {
    if (t.status !== 'pending' || t.nudged || Date.parse(t.remindAt) > now) continue;
    const u = db.users[t.user];
    t.nudged = true; t.nudgedAt = new Date().toISOString(); save();
    if (!u) continue;
    const due = Date.parse(t.dueAt);
    if (now - due > 30 * 60e3) continue; // planned in the past: don't spam
    const text = `⏰ ${t.title} ${due - now > 60e3 ? `at ${hhmm(new Date(due))}` : 'now'}!\n❤️ when done · 👎 push back 1h`;
    logTurn(u, 'bot', text);
    if (u.chatId) { const id = await linqSend(u.chatId, text); if (id) { t.nudgeMsgId = id; save(); } }
  }
  for (const [key, tm] of Object.entries(db.timers)) {
    const u = db.users[key];
    if (tm.status === 'paused' && tm.autoResumeAt && Date.parse(tm.autoResumeAt) <= now) {
      const msg = actions.resume_focus(u || { key });
      if (u) { logTurn(u, 'bot', msg); await linqSend(u.chatId, msg); }
    } else if (tm.status === 'running' && Date.parse(tm.endsAt) <= now) {
      tm.status = 'done'; save();
      const msg = `✅ Done! ${tm.minutes} min on "${tm.label}". Take a 5-min break 🧘`;
      if (u) { logTurn(u, 'bot', msg); await linqSend(u.chatId, msg); }
    }
  }
}
setInterval(() => tick().catch((e) => console.error('tick', e)), WORKER_EVERY_MS);

// ---------- HTTP ----------
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const brainHits = new Map();
let googleOAuthState = null;
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); }
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST' }); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE.replaceAll('{{PHONE}}', LINQ_PHONE).replaceAll('{{BOT}}', BOT_NAME));
    }
    if (req.method === 'GET' && url.pathname === '/oauth/google/start') {
      if (!googleCalendar.oauthConfigured()) return json(res, 503, { error: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.' });
      googleOAuthState = crypto.randomBytes(24).toString('hex');
      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/oauth/google/callback`;
      res.writeHead(302, { location: googleCalendar.authorizationUrl(googleOAuthState, redirectUri), 'cache-control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/oauth/google/callback') {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/oauth/google/callback`;
      if (!googleOAuthState || !state || state !== googleOAuthState || !code) return json(res, 400, { error: 'Invalid or expired Google authorization. Start again at /oauth/google/start.' });
      googleOAuthState = null;
      try {
        await googleCalendar.exchangeCode(code, redirectUri);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end('<h1>Google Calendar connected</h1><p>You can close this page and return to Life Planner.</p>');
      } catch (e) { console.error('Google OAuth failed:', e.message); return json(res, 502, { error: 'Google authorization failed. Please start again.' }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true, time: new Date().toISOString(), llm: !!(LLM_BASE_URL && LLM_API_KEY && LLM_MODEL), asione: !!ASI_ONE_API_KEY, linq: !!LINQ_API_KEY, googleCalendar: googleCalendar.configured() });
    if (req.method === 'GET' && url.pathname === '/api/turns') {
      const real = db.turns.filter((t) => !t.demo);
      const src = real.length ? real : db.turns;
      return json(res, 200, { turns: src.slice(-5).map(({ who, role, text, at }) => ({ who, role, text, at })) });
    }
    if (req.method === 'POST' && url.pathname === '/api/brain') {
      const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
      const minute = Math.floor(Date.now() / 60e3);
      const k = `${ip}:${minute}`; brainHits.set(k, (brainHits.get(k) || 0) + 1);
      if (brainHits.size > 5000) brainHits.clear();
      if (brainHits.get(k) > 30) return json(res, 429, { error: 'slow down' });
      let body = {}; try { body = JSON.parse(await readBody(req, 2e4) || '{}'); } catch {}
      const text = String(body.text || body.message || '').slice(0, 500);
      if (!text) return json(res, 400, { error: 'send {"text": "..."}' });
      const session = String(body.session || 'judge').replace(/[^\w-]/g, '').slice(0, 40) || 'judge';
      const u = getUser({ demoSession: session, handle: 'demo:' + session });
      const t0 = Date.now();
      logTurn(u, 'user', text);
      const reply = await think(u, text);
      logTurn(u, 'bot', reply);
      return json(res, 200, { reply, ms: Date.now() - t0, note: 'Demo session: reminders are delivered in iMessage for real users.' });
    }
    if (req.method === 'POST' && (url.pathname === '/webhooks/linq' || url.pathname === '/webhook')) {
      const raw = await readBody(req);
      if (!verifySignature(req.headers, raw)) return json(res, 401, { error: 'bad signature' });
      json(res, 200, { ok: true }); // ack fast, work after
      let evt; try { evt = JSON.parse(raw); } catch { return; }
      handleEvent(evt).catch((e) => console.error('event', e));
      return;
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`${BOT_NAME} listening on :${PORT}`));
module.exports = { server, think, ruleParse, verifySignature, getUser, actions, tick, db, syncCalendarTask };
