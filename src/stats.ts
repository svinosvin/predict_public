import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';

const STATS_PATH = path.join(__dirname, '..', 'stats.json');

export interface WeekStats {
  /** ISO week number */
  week: number;
  /** Year */
  year: number;
  /** Total uptime in milliseconds */
  uptimeMs: number;
  /** Sum of balance snapshots (for computing average) */
  balanceSum: number;
  /** Number of balance snapshots */
  balanceCount: number;
  /** Number of sessions (bot starts) */
  sessions: number;
}

interface StatsData {
  weeks: WeekStats[];
}

let data: StatsData = { weeks: [] };

/** Current session start timestamp */
let sessionStart = 0;
/** Last time we flushed uptime to disk */
let lastUptimeFlush = 0;

function getISOWeek(date: Date): { week: number; year: number } {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { week, year: d.getUTCFullYear() };
}

function currentWeek(): { week: number; year: number } {
  return getISOWeek(new Date());
}

function getOrCreateWeek(w: number, y: number): WeekStats {
  let entry = data.weeks.find(e => e.week === w && e.year === y);
  if (!entry) {
    entry = { week: w, year: y, uptimeMs: 0, balanceSum: 0, balanceCount: 0, sessions: 0 };
    data.weeks.push(entry);
    // Keep only last 12 weeks
    data.weeks.sort((a, b) => (b.year - a.year) || (b.week - a.week));
    if (data.weeks.length > 12) data.weeks = data.weeks.slice(0, 12);
  }
  return entry;
}

function save(): void {
  try {
    fs.writeFileSync(STATS_PATH, JSON.stringify(data, null, 2));
  } catch (err) {
    logger.error(`Failed to save stats: ${(err as Error).message}`);
  }
}

export function loadStats(): void {
  try {
    const raw = fs.readFileSync(STATS_PATH, 'utf-8');
    data = JSON.parse(raw);
    if (!data.weeks) data.weeks = [];
  } catch {
    data = { weeks: [] };
  }
}

/** Call when bot starts a session. */
export function recordSessionStart(): void {
  sessionStart = Date.now();
  lastUptimeFlush = Date.now();
  const { week, year } = currentWeek();
  const entry = getOrCreateWeek(week, year);
  entry.sessions++;
  save();
}

/** Call when bot stops. Flushes remaining uptime. */
export function recordSessionStop(): void {
  if (sessionStart > 0) {
    flushUptime();
    sessionStart = 0;
  }
}

/** Flush accumulated uptime since last flush. Call periodically. */
function flushUptime(): void {
  if (sessionStart === 0) return;
  const now = Date.now();
  const elapsed = now - lastUptimeFlush;
  lastUptimeFlush = now;

  const { week, year } = currentWeek();
  const entry = getOrCreateWeek(week, year);
  entry.uptimeMs += elapsed;
  save();
}

/** Record a balance snapshot. Call periodically (e.g. every 2 min). */
export function recordBalance(balanceUsd: number): void {
  // Also flush uptime while we're at it
  flushUptime();

  const { week, year } = currentWeek();
  const entry = getOrCreateWeek(week, year);
  entry.balanceSum += balanceUsd;
  entry.balanceCount++;
  save();
}

/** Get weekly stats sorted newest first. */
export function getWeeklyStats(): WeekStats[] {
  // Flush current session uptime before returning
  flushUptime();
  return [...data.weeks].sort((a, b) => (b.year - a.year) || (b.week - a.week));
}
