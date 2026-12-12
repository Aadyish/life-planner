'use strict';

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

/**
 * Deterministically place flexible tasks into a day around fixed tasks and
 * external busy intervals. Times use ISO instants; the caller supplies the
 * planner's local day bounds (Europe/London in the app).
 */
function scheduleTasks(tasks, busy = [], { dayStart, dayEnd, stepMinutes = 15 } = {}) {
  const start = new Date(dayStart);
  const end = new Date(dayEnd);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
    throw new TypeError('A valid dayStart and dayEnd are required');
  }
  const normalized = tasks.map((task, index) => ({
    ...task,
    _index: index,
    durationMinutes: Math.max(5, Math.min(480, Number(task.durationMinutes ?? task.duration_minutes) || 60)),
    start: task.startAt ? new Date(task.startAt) : null,
    deadlineAt: task.deadline && Number.isFinite(Date.parse(task.deadline)) ? new Date(task.deadline) : null,
  }));
  const occupied = busy.map((b) => ({ start: new Date(b.start), end: new Date(b.end), source: b.title || 'Calendar' }))
    .filter((b) => Number.isFinite(b.start.getTime()) && Number.isFinite(b.end.getTime()) && b.start < b.end);
  const fixed = normalized.filter((t) => t.fixed || t.start);
  const flexible = normalized.filter((t) => !(t.fixed || t.start));
  const results = new Map();
  const conflicts = [];

  for (const task of fixed) {
    const taskStart = task.start;
    const taskEnd = taskStart && new Date(taskStart.getTime() + task.durationMinutes * 60000);
    if (!taskStart || !Number.isFinite(taskStart.getTime())) {
      results.set(task._index, { ...task, scheduled: false, reason: 'invalid fixed time' });
      continue;
    }
    const blockers = occupied.filter((b) => overlaps({ start: taskStart, end: taskEnd }, b));
    if (blockers.length) conflicts.push({ taskId: task.id || null, title: task.title, start: taskStart.toISOString(), end: taskEnd.toISOString(), with: blockers.map((b) => b.source) });
    occupied.push({ start: taskStart, end: taskEnd, source: task.title || 'Fixed task', taskId: task.id });
    results.set(task._index, { ...task, scheduled: true, startAt: taskStart.toISOString(), endAt: taskEnd.toISOString(), conflict: blockers.length > 0 });
  }

  flexible.sort((a, b) => {
    const da = a.deadlineAt?.getTime() ?? Infinity, db = b.deadlineAt?.getTime() ?? Infinity;
    if (da !== db) return da - db;
    const pa = ({ high: 0, medium: 1, low: 2 })[String(a.priority || 'medium').toLowerCase()] ?? 1;
    const pb = ({ high: 0, medium: 1, low: 2 })[String(b.priority || 'medium').toLowerCase()] ?? 1;
    return pa - pb || a._index - b._index;
  });

  for (const task of flexible) {
    const duration = task.durationMinutes * 60000;
    const step = Math.max(5, Number(stepMinutes) || 15) * 60000;
    const earliest = Math.max(start.getTime(), task.earliestAt ? Date.parse(task.earliestAt) : start.getTime());
    const latest = Math.min(end.getTime() - duration, task.deadlineAt ? task.deadlineAt.getTime() - duration : end.getTime() - duration);
    let slot = null;
    for (let t = Math.ceil(earliest / step) * step; t <= latest; t += step) {
      const candidate = { start: new Date(t), end: new Date(t + duration) };
      if (!occupied.some((b) => overlaps(candidate, b))) { slot = candidate; break; }
    }
    if (!slot) {
      results.set(task._index, { ...task, scheduled: false, reason: 'no available slot before deadline' });
      continue;
    }
    occupied.push({ ...slot, source: task.title || 'Flexible task', taskId: task.id });
    results.set(task._index, { ...task, scheduled: true, startAt: slot.start.toISOString(), endAt: slot.end.toISOString(), conflict: false });
  }
  return { tasks: normalized.map((t) => results.get(t._index)), conflicts };
}

module.exports = { scheduleTasks, overlaps };
