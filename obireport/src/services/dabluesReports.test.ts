import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DabluesApiError,
  DabluesReportsClient,
  submitAndAwaitReport,
} from './dabluesReports.ts';

const jsonResponse = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

test('all endpoints send Bearer auth and typed requests reach the expected routes', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), init });
      if (String(input).endsWith('/account')) return jsonResponse({ credits: 5 });
      if (String(input).includes('/reports/')) {
        return new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { 'Content-Type': 'application/pdf' },
        });
      }
      if (String(input).endsWith('/highlights')) {
        return jsonResponse({ id: 'sub-1', reference: 'client-1', status: 'processing' });
      }
      if (String(input).includes('?reference=')) {
        return jsonResponse([{ id: 'sub-1', reference: 'client-1', status: 'completed' }]);
      }
      return jsonResponse({ id: 'sub-1', reference: 'client-1', status: 'completed' });
    },
    createIdempotencyKey: () => 'fixed-key',
  });

  assert.deepEqual(await client.getAccount(), { credits: 5 });
  await client.submit({
    fileName: 'essay.pdf',
    file: new Uint8Array([1, 2, 3]),
    reference: 'client-1',
    reportScope: 'full',
    title: 'Essay',
    excludeBibliography: true,
    excludeQuotes: false,
  });
  assert.equal((await client.listSubmissions({ reference: 'client-1' })).length, 1);
  await client.getSubmission('sub/1');
  assert.equal((await client.getReport('sub-1', 'ai')).length, 4);
  await client.requestHighlights('sub-1');

  assert.equal(requests.length, 6);
  for (const request of requests) {
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer test-key');
    assert.match(request.url, /^https:\/\/dabluesreports\.com\/api\/v1\/reseller/);
  }
  assert.equal(
    new Headers(requests[1].init?.headers).get('Idempotency-Key'),
    'fixed-key'
  );
  const form = requests[1].init?.body as FormData;
  assert.equal(form.get('reference'), 'client-1');
  assert.equal(form.get('report_scope'), 'full');
  assert.equal(form.get('exclude_bibliography'), 'true');
  assert.equal(form.get('exclude_quotes'), 'false');
  assert.match(requests[3].url, /submissions\/sub%2F1$/);
});

test('retries retryable errors with the same idempotency key and honors Retry-After', async () => {
  const idempotencyKeys: Array<string | null> = [];
  const delays: number[] = [];
  let calls = 0;
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    createIdempotencyKey: () => 'same-key',
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
    fetchImpl: async (_input, init) => {
      calls += 1;
      idempotencyKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
      if (calls === 1) {
        return jsonResponse(
          { error: { code: 'rate_limited', message: 'slow down', retryable: true } },
          429,
          { 'Retry-After': '3' }
        );
      }
      return jsonResponse({ id: 'sub-2', reference: 'client-2', status: 'processing' }, 202);
    },
  });

  const result = await client.submit({
    fileName: 'essay.docx',
    file: new Uint8Array([1]),
    reference: 'client-2',
  });
  assert.equal(result.id, 'sub-2');
  assert.deepEqual(idempotencyKeys, ['same-key', 'same-key']);
  assert.deepEqual(delays, [3_000]);
});

test('does not retry errors marked non-retryable', async () => {
  let calls = 0;
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(
        { error: { code: 'insufficient_credits', message: 'No credits', retryable: false } },
        402
      );
    },
  });

  await assert.rejects(client.getAccount(), (error: unknown) => {
    assert.ok(error instanceof DabluesApiError);
    assert.equal(error.code, 'insufficient_credits');
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(calls, 1);
});

test('generates a stable UUID idempotency key from the client reference', async () => {
  const keys: string[] = [];
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async (_input, init) => {
      keys.push(new Headers(init?.headers).get('Idempotency-Key') || '');
      return jsonResponse({
        id: 'sub-stable',
        reference: 'stable-reference',
        status: 'processing',
      }, 202);
    },
  });
  const input = {
    fileName: 'paper.pdf',
    file: new Uint8Array([1]),
    reference: 'stable-reference',
  };
  await client.submit(input);
  await client.submit(input);

  assert.match(keys[0], /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(keys[1], keys[0]);
});

test('accepts submission responses wrapped in data and submission envelopes', async () => {
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async () => jsonResponse({
      status: 'success',
      data: {
        submission: {
          id: 'sub-wrapped',
          reference: 'wrapped-reference',
          status: 'processing',
        },
      },
    }, 202),
  });

  const result = await client.submit({
    fileName: 'paper.pdf',
    file: new Uint8Array([1]),
    reference: 'wrapped-reference',
  });

  assert.equal(result.id, 'sub-wrapped');
  assert.equal(result.status, 'processing');
});

test('normalizes Dablues percentage fields and missing status from completed response data', async () => {
  const requests: string[] = [];
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    sleep: async () => {
      assert.fail('A completed response should not be polled again.');
    },
    fetchImpl: async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/submissions')) {
        return jsonResponse({
          id: 'sub-percent',
          reference: 'percentage-reference',
          status: null,
          similarity_pct: 21.5,
          ai_pct: 36.2,
          ai_unavailable: false,
          reports: { similarity: true, ai: true },
        }, 202);
      }
      return new Response(new Uint8Array([37, 80, 68, 70]), {
        headers: { 'Content-Type': 'application/pdf' },
      });
    },
  });

  const result = await client.submitAndAwaitReport({
    fileName: 'paper.pdf',
    file: new Uint8Array([1]),
    reference: 'percentage-reference',
  });

  assert.equal(result.submission.status, 'completed');
  assert.equal(result.similarityScore, 21.5);
  assert.equal(result.aiScore, 36.2);
  assert.equal(requests.filter((url) => url.includes('/reports/')).length, 2);
});

test('completes successfully when Dablues marks the AI score unavailable', async () => {
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async (input) => {
      if (String(input).endsWith('/submissions')) {
        return jsonResponse({
          id: 'sub-ai-unavailable',
          reference: 'ai-unavailable-reference',
          status: null,
          similarity_pct: 12.4,
          ai_pct: null,
          ai_unavailable: true,
          reports: { similarity: true },
        }, 202);
      }
      return new Response(new Uint8Array([37, 80, 68, 70]), {
        headers: { 'Content-Type': 'application/pdf' },
      });
    },
  });

  const result = await client.submitAndAwaitReport({
    fileName: 'paper.pdf',
    file: new Uint8Array([1]),
    reference: 'ai-unavailable-reference',
  });

  assert.equal(result.submission.status, 'completed');
  assert.equal(result.similarityScore, 12.4);
  assert.equal(result.aiScore, null);
});

test('reports received fields when a submission response has an unexpected shape', async () => {
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    fetchImpl: async () => jsonResponse({ data: { message: 'accepted' } }, 202),
  });

  await assert.rejects(
    client.submit({
      fileName: 'paper.pdf',
      file: new Uint8Array([1]),
      reference: 'unexpected-reference',
    }),
    /received fields: message/
  );
});

test('submitAndAwaitReport polls to completion and downloads the PDF reports', async () => {
  const requests: string[] = [];
  const delays: number[] = [];
  let statusPolls = 0;
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
    fetchImpl: async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/submissions')) {
        return jsonResponse({ id: 'sub-3', reference: 'customer-3', status: 'queued' }, 202);
      }
      if (url.endsWith('/submissions/sub-3')) {
        statusPolls += 1;
        return jsonResponse({
          id: 'sub-3',
          reference: 'customer-3',
          status: statusPolls === 1 ? 'processing' : 'completed',
          similarity_score: 18,
          ai_score: 42,
        });
      }
      return new Response(new Uint8Array([37, 80, 68, 70]), {
        headers: { 'Content-Type': 'application/pdf' },
      });
    },
  });
  const result = await client.submitAndAwaitReport(
    { fileName: 'paper.pdf', file: new Uint8Array([1]), reference: 'customer-3' },
    { pollIntervalMs: 12_000 }
  );

  assert.equal(result.submission.reference, 'customer-3');
  assert.equal(result.similarityScore, 18);
  assert.equal(result.aiScore, 42);
  assert.equal(result.reports.similarity.length, 4);
  assert.equal(result.reports.ai.length, 4);
  assert.deepEqual(delays, [12_000, 12_000]);
  assert.equal(requests.filter((url) => url.includes('/reports/')).length, 2);
});

test('path helper reads the file and uses the caller reference', async () => {
  const submissions: Array<{ reference: string; fileName: string }> = [];
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dablues-test-'));
  const filePath = path.join(directory, 'paper.pdf');
  await writeFile(filePath, new Uint8Array([37, 80, 68, 70]));
  const client = new DabluesReportsClient({
    apiKey: 'test-key',
    sleep: async () => {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/submissions')) {
        const form = init?.body as FormData;
        submissions.push({
          reference: String(form.get('reference')),
          fileName: (form.get('file') as File).name,
        });
        return jsonResponse({
          id: 'sub-4',
          reference: 'client-ref',
          status: 'completed',
          similarity_score: 0,
          ai_score: 0,
        }, 202);
      }
      return new Response(new Uint8Array([1]), {
        headers: { 'Content-Type': 'application/pdf' },
      });
    },
  });
  try {
    const result = await submitAndAwaitReport('client-ref', filePath, {
      client,
      pollIntervalMs: 0,
    });
    assert.equal(result.submission.reference, 'client-ref');
    assert.deepEqual(submissions, [{ reference: 'client-ref', fileName: 'paper.pdf' }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
