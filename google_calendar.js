'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const API = 'https://www.googleapis.com/calendar/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
let cachedToken = process.env.GOOGLE_ACCESS_TOKEN || '';
let cachedUntil = cachedToken ? Date.now() + 50 * 60 * 1000 : 0;
const tokenFile = () => path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'google-oauth.json');
function storedRefreshToken() {
  if (process.env.GOOGLE_REFRESH_TOKEN) return process.env.GOOGLE_REFRESH_TOKEN;
  try { return JSON.parse(fs.readFileSync(tokenFile(), 'utf8')).refresh_token || ''; } catch { return ''; }
}
function oauthConfigured() { return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET); }
function configured() {
  return !!(process.env.GOOGLE_ACCESS_TOKEN || (storedRefreshToken() && oauthConfigured()));
}
function authorizationUrl(state, redirectUri) {
  if (!oauthConfigured()) throw new Error('Google OAuth client is not configured');
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: 'https://www.googleapis.com/auth/calendar.events', access_type: 'offline', prompt: 'consent', state }).toString();
  return url.toString();
}
async function exchangeCode(code, redirectUri) {
  if (!oauthConfigured()) throw new Error('Google OAuth client is not configured');
  const response = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, code, redirect_uri: redirectUri, grant_type: 'authorization_code' }), signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !(data.refresh_token || storedRefreshToken())) throw new Error(`Google OAuth exchange failed (${response.status})`);
  if (data.refresh_token) {
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
    fs.writeFileSync(tokenFile(), JSON.stringify({ refresh_token: data.refresh_token }), { mode: 0o600 });
    try { fs.chmodSync(tokenFile(), 0o600); } catch {}
    cachedToken = ''; cachedUntil = 0;
  }
  return true;
}

async function accessToken() {
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  const refreshToken = storedRefreshToken();
  if (!refreshToken || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return '';
  if (cachedToken && Date.now() < cachedUntil) return cachedToken;
  const response = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error(`Google token refresh failed (${response.status})`);
  cachedToken = data.access_token;
  cachedUntil = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000;
  return cachedToken;
}

async function request(url, options = {}) {
  const token = await accessToken();
  if (!token) return null;
  const response = await fetch(url, { ...options, headers: { authorization: `Bearer ${token}`, ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers }, signal: options.signal || AbortSignal.timeout(8000) });
  if (response.status === 404 && options.allow404) return null;
  if (!response.ok) throw new Error(`Google Calendar ${response.status}`);
  return response.status === 204 ? {} : response.json();
}

const calendarId = () => encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || 'primary');
function isoBounds(dayStart, dayEnd) { return { timeMin: new Date(dayStart).toISOString(), timeMax: new Date(dayEnd).toISOString() }; }

async function listBusy(dayStart, dayEnd, ownedEventIds = new Set()) {
  if (!configured()) return [];
  const q = new URLSearchParams({ timeMin: isoBounds(dayStart, dayEnd).timeMin, timeMax: isoBounds(dayStart, dayEnd).timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500', fields: 'items(id,status,transparency,start(date,dateTime),end(date,dateTime))' });
  const data = await request(`${API}/calendars/${calendarId()}/events?${q}`);
  return (data?.items || []).filter((e) => e.status !== 'cancelled' && e.transparency !== 'transparent' && !ownedEventIds.has(e.id))
    .map((e) => ({ start: e.start?.dateTime || `${e.start?.date}T00:00:00Z`, end: e.end?.dateTime || `${e.end?.date}T00:00:00Z`, title: 'Google Calendar' }));
}

function eventBody(task) {
  return {
    summary: task.title,
    description: `Life planner task ${task.id}`,
    start: { dateTime: task.dueAt, timeZone: 'Europe/London' },
    end: { dateTime: task.endsAt || new Date(Date.parse(task.dueAt) + Number(task.durationMinutes || 60) * 60000).toISOString(), timeZone: 'Europe/London' },
    extendedProperties: { private: { plannerTaskId: task.id } },
  };
}
async function upsertTask(task) {
  if (!configured()) return null;
  const body = JSON.stringify(eventBody(task));
  const base = `${API}/calendars/${calendarId()}/events`;
  const updated = task.googleEventId
    ? await request(`${base}/${encodeURIComponent(task.googleEventId)}`, { method: 'PATCH', body, allow404: true })
    : null;
  const data = updated || await request(base, { method: 'POST', body });
  return data?.id || task.googleEventId || null;
}
async function removeTask(task) {
  if (!configured() || !task.googleEventId) return false;
  await request(`${API}/calendars/${calendarId()}/events/${encodeURIComponent(task.googleEventId)}`, { method: 'DELETE', allow404: true });
  return true;
}

module.exports = { configured, accessToken, listBusy, upsertTask, removeTask, oauthConfigured, authorizationUrl, exchangeCode };
