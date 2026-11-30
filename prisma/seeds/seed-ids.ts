import { createHash } from 'node:crypto';

// VRMS spec 0032, AC-22: every history row the seed writes has an id from a fixed seed id space,
// a UUID v5 of `welinc-auth-seed:<key>`, so a reseed can compute the ids it owns and replace only
// those. Rows made by real people get random v4 ids from Postgres and are never in the set.

/** RFC 4122's URL namespace: the seed names are URL like strings. */
const NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

export function seedUuid(key: string): string {
  const ns = Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1')
    .update(ns)
    .update(`welinc-auth-seed:${key}`)
    .digest();
  const b = hash.subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The same default story as the VRMS seed (`seeds/random.ts`, AC-7); `SEED` gives another. */
export const DEFAULT_SEED = 20261130;

export function seedNumber(raw: string | undefined): number {
  const n = Number(raw);
  return raw && Number.isInteger(n) ? n : DEFAULT_SEED;
}

/** A small seeded generator (mulberry32), so two runs on the same day write the same history. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** A whole number from min to max, both included. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
}

// Manila has no daylight saving, so a fixed +8 hours is exact.
const MANILA_MS = 8 * 3_600_000;
export const DAY_MS = 86_400_000;

/** Midnight in Manila of the day `at` falls on, as a UTC instant. */
export function manilaMidnight(at: Date): Date {
  const local = at.getTime() + MANILA_MS;
  return new Date(local - (local % DAY_MS) - MANILA_MS);
}

/** 0 is Sunday, as `Date.getUTCDay`, for the Manila day of `at`. */
export function manilaWeekday(at: Date): number {
  return new Date(at.getTime() + MANILA_MS).getUTCDay();
}

/** `day` (a Manila midnight) plus a Manila clock time in minutes. */
export function atManila(day: Date, minutes: number): Date {
  return new Date(day.getTime() + minutes * 60_000);
}
