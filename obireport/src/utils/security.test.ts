import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import {
  createRateLimiter,
  escapeHtml,
  isSafeHttpsUrl,
  isValidIsoDateOnly,
  sanitizeContentDispositionFilename,
  sanitizeErrorMessageForClient,
  timingSafeEqualHex,
  timingSafeEqualString,
} from './security.ts';

test('escapeHtml escapes HTML special characters', () => {
  assert.equal(
    escapeHtml('<script>alert("x")</script> & \'test\''),
    '&lt;script&gt;alert(&quot;x&quot;)&lt;&#x2F;script&gt; &amp; &#39;test&#39;'
  );
});

test('sanitizeContentDispositionFilename prevents header injection', () => {
  assert.equal(
    sanitizeContentDispositionFilename('thesis"; filename="evil.exe\r\n.pdf'),
    'thesis_ filename__evil.exe_'
  );
  assert.equal(sanitizeContentDispositionFilename('...hidden.pdf'), 'hidden');
});

test('isSafeHttpsUrl accepts only valid https URLs', () => {
  assert.equal(isSafeHttpsUrl('https://turnitin.com/viewer/123'), true);
  assert.equal(isSafeHttpsUrl('http://turnitin.com/viewer/123'), false);
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpsUrl(null), false);
});

test('timingSafeEqualString and timingSafeEqualHex compare secrets securely', () => {
  assert.equal(timingSafeEqualString('Bearer secret-1', 'Bearer secret-1'), true);
  assert.equal(timingSafeEqualString('Bearer secret-1', 'Bearer secret-2'), false);
  assert.equal(timingSafeEqualHex('abcdef01', 'sha256=ABCDEF01'), true);
  assert.equal(timingSafeEqualHex('abcdef01', 'abcdef02'), false);
  assert.equal(timingSafeEqualHex('abcdef01', 'zzzzzzzz'), false);
});

test('isValidIsoDateOnly validates real YYYY-MM-DD dates', () => {
  assert.equal(isValidIsoDateOnly('2026-02-28'), true);
  assert.equal(isValidIsoDateOnly('2026-02-30'), false);
  assert.equal(isValidIsoDateOnly('2026-12-09; DROP TABLE users'), false);
});

test('sanitizeErrorMessageForClient redacts bearer tokens and credentials', () => {
  const sanitized = sanitizeErrorMessageForClient(
    'Failed calling https://user:pass@api.example.com with Bearer abc.def.ghi\nstack trace'
  );
  assert.equal(sanitized.includes('pass'), false);
  assert.equal(sanitized.includes('abc.def.ghi'), false);
  assert.equal(sanitized.includes('stack trace'), false);
});

test('createRateLimiter enforces per-IP limits and returns 429 with Retry-After', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, prefix: 'test' });
  const headers = new Map<string, string>();
  let statusCode = 200;
  let nextCount = 0;

  const req = { ip: '203.0.113.10', socket: {} } as unknown as Request;
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name, value);
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;

  limiter(req, res, () => {
    nextCount += 1;
  });
  limiter(req, res, () => {
    nextCount += 1;
  });
  limiter(req, res, () => {
    nextCount += 1;
  });

  assert.equal(nextCount, 2);
  assert.equal(statusCode, 429);
  assert.ok(Number(headers.get('Retry-After')) >= 1);
});
