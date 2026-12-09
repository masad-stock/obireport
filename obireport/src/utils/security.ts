import crypto from 'node:crypto';
import type { Request, Response } from 'express';

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '/': '&#x2F;',
};

export function escapeHtml(input: string): string {
  return String(input).replace(/[&<>"'/]/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function sanitizeContentDispositionFilename(rawName: string): string {
  const base = rawName
    .replace(/\.[^/.]+$/, '')
    .replace(/[\r\n\0"';\\/]+/g, '_')
    .replace(/[^\w.\-() ]+/g, '_')
    .trim();
  return (base.slice(0, 120) || 'report').replace(/^\.+/, '');
}

export function isSafeHttpsUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const aHash = crypto.createHash('sha256').update(a).digest();
  const bHash = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

export function timingSafeEqualHex(expectedHex: string, providedHex: string): boolean {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  const normalizedProvided = providedHex.replace(/^sha256=/i, '').trim().toLowerCase();

  if (!/^[0-9a-f]+$/.test(normalizedExpected) || !/^[0-9a-f]+$/.test(normalizedProvided)) {
    return false;
  }
  if (normalizedExpected.length !== normalizedProvided.length) {
    return false;
  }

  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  const providedBuf = Buffer.from(normalizedProvided, 'hex');
  if (expectedBuf.length !== providedBuf.length || expectedBuf.length === 0) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export function isValidIsoDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function sanitizeErrorMessageForClient(rawMessage: string, fallback = 'Processing failed.'): string {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return fallback;
  }
  const firstLine = rawMessage.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) {
    return fallback;
  }
  const redacted = firstLine
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://[REDACTED]@');
  return redacted.slice(0, 400);
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  prefix: string;
  maxEntries?: number;
}) {
  const counters = new Map<string, RateLimitEntry>();
  const maxEntries = options.maxEntries ?? 10_000;
  let lastCleanupAt = Date.now();

  const pruneExpired = (now: number) => {
    if (now - lastCleanupAt < options.windowMs && counters.size < maxEntries) {
      return;
    }
    lastCleanupAt = now;
    for (const [key, entry] of counters.entries()) {
      if (entry.resetAt <= now) {
        counters.delete(key);
      }
    }
    if (counters.size >= maxEntries) {
      const overflow = counters.size - maxEntries + 1;
      let removed = 0;
      for (const key of counters.keys()) {
        counters.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  };

  return (req: Request, res: Response, next: () => void) => {
    const now = Date.now();
    pruneExpired(now);

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${options.prefix}:${ip}`;
    const current = counters.get(key);

    if (!current || current.resetAt <= now) {
      counters.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    current.count += 1;
    if (current.count > options.max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((current.resetAt - now) / 1000))));
      res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
      return;
    }

    next();
  };
}
