import { timingSafeEqual } from 'node:crypto';

export const EAT_OFFSET_MS = 3 * 60 * 60 * 1000; // Ethiopia time, UTC+3

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const number = new Intl.NumberFormat('en-US');
export const fmt = (n) => number.format(n);

export const toEat = (date) =>
  new Date(date.getTime() + EAT_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16);

export function todayEat() {
  return new Date(Date.now() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}

// "2026-12-01 18:30" (Ethiopia time) -> Date, or null if it is not in that format
export function parseEat(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

// The public address of this site, e.g. https://gmae-coral.vercel.app (no trailing slash)
export function siteUrl() {
  return (process.env.SITE_URL || '').replace(/\/+$/, '');
}

// The addresses start at the root of the site
export const BASE = '';
export const miniAppUrl = () => `${siteUrl()}${BASE}/bonuses`;
export const webhookUrl = () => `${siteUrl()}${BASE}/webhook`;
export const cronUrl = () => `${siteUrl()}${BASE}/cron`;
