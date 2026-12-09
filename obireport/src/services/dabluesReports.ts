import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const BASE_URL = 'https://dabluesreports.com/api/v1/reseller';
const MAX_RETRIES = 4;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 12_000;

export type ReportType = 'similarity' | 'ai' | 'highlights';
export type ReportScope = 'full' | 'plagiarism_only';

export interface DabluesErrorEnvelope {
  error: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface DabluesAccount {
  credits?: number;
  credit_balance?: number;
  balance?: number;
  limits?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DabluesSubmission {
  id: string;
  reference: string;
  status: string;
  similarity_pct?: number | string | null;
  ai_pct?: number | string | null;
  ai_unavailable?: boolean;
  similarity_score?: number | null;
  ai_score?: number | null;
  similarityScore?: number | null;
  aiScore?: number | null;
  scores?: {
    similarity?: number | null;
    ai?: number | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface DabluesHighlightsResponse {
  status?: string;
  [key: string]: unknown;
}

export interface SubmitDabluesSubmission {
  fileName: string;
  file: Uint8Array;
  reference: string;
  reportScope?: ReportScope;
  title?: string;
  excludeBibliography?: boolean;
  excludeQuotes?: boolean;
}

export interface ListDabluesSubmissions {
  reference?: string;
  status?: string;
}

export class DabluesApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly status: number,
    readonly retryAfter: string | null = null
  ) {
    super(message);
    this.name = 'DabluesApiError';
  }
}

export class DabluesSubmissionFailedError extends Error {
  constructor(readonly submission: DabluesSubmission) {
    super(`Dablues submission ${submission.reference} failed.`);
    this.name = 'DabluesSubmissionFailedError';
  }
}

export interface DabluesClientOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  createIdempotencyKey?: (reference: string) => string;
}

function idempotencyKeyForReference(reference: string): string {
  const bytes = createHash('sha256').update(`dablues-submission:${reference}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isDabluesErrorEnvelope(value: unknown): value is DabluesErrorEnvelope {
  if (!isRecord(value) || !isRecord(value.error)) return false;
  const error = value.error;
  return (
    typeof error.code === 'string' &&
    typeof error.message === 'string' &&
    typeof error.retryable === 'boolean'
  );
}

function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const timestamp = Date.parse(value);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - now);
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function responseError(response: Response, body: unknown): DabluesApiError {
  if (isDabluesErrorEnvelope(body)) {
    return new DabluesApiError(
      body.error.code,
      body.error.message,
      body.error.retryable,
      response.status,
      response.headers.get('Retry-After')
    );
  }
  return new DabluesApiError(
    'invalid_error_response',
    `Dablues API returned an invalid error response (${response.status}).`,
    false,
    response.status
  );
}

function submissionFrom(value: unknown): DabluesSubmission {
  let candidate = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!isRecord(candidate)) break;
    const current = candidate;
    if (
      typeof current.id === 'string' &&
      typeof current.reference === 'string' &&
      typeof current.status === 'string'
    ) {
      break;
    }

    const wrapper = ['submission', 'data', 'result'].find((key) => isRecord(current[key]));
    if (!wrapper) {
      break;
    }
    candidate = current[wrapper];
  }

  if (!isRecord(candidate)) {
    throw new Error('Dablues API returned an invalid submission (expected an object).');
  }
  const id =
    typeof candidate.id === 'string'
      ? candidate.id
      : typeof candidate.id === 'number' && Number.isFinite(candidate.id)
        ? String(candidate.id)
        : undefined;
  if (!id || typeof candidate.reference !== 'string') {
    const receivedFields = Object.entries(candidate)
      .slice(0, 12)
      .map(([key, field]) => `${key}:${field === null ? 'null' : Array.isArray(field) ? 'array' : typeof field}`)
      .join(', ');
    throw new Error(
      `Dablues API returned an invalid submission (expected id and reference; received fields: ${receivedFields || 'none'}).`
    );
  }

  const similarityScore =
    candidate.similarity_pct ??
    candidate.similarity_score ??
    candidate.similarityScore ??
    (isRecord(candidate.scores) ? candidate.scores.similarity : undefined);
  const aiScore =
    candidate.ai_pct ??
    candidate.ai_score ??
    candidate.aiScore ??
    (isRecord(candidate.scores) ? candidate.scores.ai : undefined);
  const hasSimilarityScore =
    similarityScore !== null &&
    similarityScore !== undefined &&
    Number.isFinite(Number(similarityScore));
  const hasAiScore =
    aiScore !== null && aiScore !== undefined && Number.isFinite(Number(aiScore));
  const status =
    typeof candidate.status === 'string' && candidate.status.trim()
      ? candidate.status
      : hasSimilarityScore && (hasAiScore || candidate.ai_unavailable === true)
        ? 'completed'
        : 'processing';

  return { ...candidate, id, status } as DabluesSubmission;
}

function submissionListFrom(value: unknown): DabluesSubmission[] {
  if (Array.isArray(value)) return value.map(submissionFrom);
  if (isRecord(value) && Array.isArray(value.submissions)) {
    return value.submissions.map(submissionFrom);
  }
  throw new Error('Dablues API returned an invalid submissions list.');
}

function getScore(submission: DabluesSubmission, kind: 'similarity'): number;
function getScore(submission: DabluesSubmission, kind: 'ai'): number | null;
function getScore(submission: DabluesSubmission, kind: 'similarity' | 'ai'): number | null {
  const score =
    kind === 'similarity'
      ? submission.similarity_pct ??
        submission.similarity_score ??
        submission.similarityScore ??
        submission.scores?.similarity
      : submission.ai_pct ?? submission.ai_score ?? submission.aiScore ?? submission.scores?.ai;
  if (
    kind === 'ai' &&
    submission.ai_unavailable === true &&
    (score === null || score === undefined || score === '')
  ) {
    return null;
  }
  const parsed = Number(score);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Dablues API did not return a valid ${kind} score.`);
  }
  return Math.min(100, Math.max(0, parsed));
}

export class DabluesReportsClient {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly createIdempotencyKey: (reference: string) => string;

  constructor(options: DabluesClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.DABLUES_REPORTS_API_KEY?.trim() ?? '';
    if (!this.apiKey) {
      throw new Error('DABLUES_REPORTS_API_KEY is not configured in server environment.');
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.createIdempotencyKey = options.createIdempotencyKey ?? idempotencyKeyForReference;
  }

  async getAccount(): Promise<DabluesAccount> {
    return this.requestJson<DabluesAccount>('/account');
  }

  async submit(input: SubmitDabluesSubmission): Promise<DabluesSubmission> {
    const form = new FormData();
    const bytes = new Uint8Array(input.file);
    form.append('file', new Blob([bytes.buffer]), input.fileName);
    form.append('reference', input.reference);
    if (input.reportScope) form.append('report_scope', input.reportScope);
    if (input.title) form.append('title', input.title);
    if (input.excludeBibliography !== undefined) {
      form.append('exclude_bibliography', String(input.excludeBibliography));
    }
    if (input.excludeQuotes !== undefined) {
      form.append('exclude_quotes', String(input.excludeQuotes));
    }

    const submission = submissionFrom(await this.requestJson('/submissions', {
      method: 'POST',
      headers: { 'Idempotency-Key': this.createIdempotencyKey(input.reference) },
      body: form,
    }));
    if (submission.reference !== input.reference) {
      throw new Error('Dablues API returned a submission with a different reference.');
    }
    return submission;
  }

  async listSubmissions(filters: ListDabluesSubmissions = {}): Promise<DabluesSubmission[]> {
    const query = new URLSearchParams();
    if (filters.reference) query.set('reference', filters.reference);
    if (filters.status) query.set('status', filters.status);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return submissionListFrom(await this.requestJson(`/submissions${suffix}`));
  }

  async getSubmission(id: string): Promise<DabluesSubmission> {
    return submissionFrom(await this.requestJson(`/submissions/${encodeURIComponent(id)}`));
  }

  async getReport(id: string, type: ReportType): Promise<Buffer> {
    const response = await this.request(
      `/submissions/${encodeURIComponent(id)}/reports/${type}`,
      { headers: { Accept: 'application/pdf' } }
    );
    const contentType = response.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().includes('application/pdf')) {
      throw new Error(`Dablues ${type} report response was not a PDF.`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async requestHighlights(id: string): Promise<DabluesHighlightsResponse> {
    const result = await this.requestJson(
      `/submissions/${encodeURIComponent(id)}/highlights`,
      { method: 'POST' }
    );
    if (!isRecord(result)) {
      throw new Error('Dablues API returned an invalid highlights response.');
    }
    return result;
  }

  async submitAndAwaitReport(
    input: SubmitDabluesSubmission,
    options: { pollIntervalMs?: number } = {}
  ): Promise<DabluesReportResult> {
    const created = await this.submit(input);
    let submission = created;
    while (submission.status !== 'completed' && submission.status !== 'failed') {
      await this.sleep(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      submission = await this.getSubmission(submission.id);
    }
    if (submission.status === 'failed') {
      throw new DabluesSubmissionFailedError(submission);
    }
    const [similarityReport, aiReport] = await Promise.all([
      this.getReport(submission.id, 'similarity'),
      this.getReport(submission.id, 'ai'),
    ]);
    return {
      submission,
      similarityScore: getScore(submission, 'similarity'),
      aiScore: getScore(submission, 'ai'),
      reports: { similarity: similarityReport, ai: aiReport },
    };
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.request(path, init);
    const body = parseJson(await response.text());
    if (body === undefined) {
      throw new Error('Dablues API returned invalid JSON.');
    }
    return body as T;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    let attempt = 0;
    while (true) {
      const response = await this.fetchImpl(`${BASE_URL}${path}`, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...init?.headers,
        },
      });
      if (response.ok) return response;

      const body = parseJson(await response.text());
      const error = responseError(response, body);
      if (!error.retryable || attempt >= MAX_RETRIES) throw error;

      const retryAfter =
        error.code === 'rate_limited'
          ? parseRetryAfter(error.retryAfter)
          : undefined;
      const delay =
        retryAfter ??
        Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
      attempt += 1;
      await this.sleep(delay);
    }
  }
}

export interface DabluesReportResult {
  submission: DabluesSubmission;
  similarityScore: number;
  aiScore: number | null;
  reports: {
    similarity: Buffer;
    ai: Buffer;
  };
}

export async function submitAndAwaitReport(
  reference: string,
  filePath: string,
  options: {
    client?: DabluesReportsClient;
    reportScope?: ReportScope;
    pollIntervalMs?: number;
  } = {}
): Promise<DabluesReportResult> {
  const client = options.client ?? new DabluesReportsClient();
  const file = await readFile(filePath);
  const fileName = filePath.split(/[\\/]/).pop() || 'document';
  return client.submitAndAwaitReport(
    { fileName, file, reference, reportScope: options.reportScope },
    { pollIntervalMs: options.pollIntervalMs }
  );
}

export async function submitBufferAndAwaitReport(
  input: SubmitDabluesSubmission,
  options: {
    client?: DabluesReportsClient;
    pollIntervalMs?: number;
  } = {}
): Promise<DabluesReportResult> {
  const client = options.client ?? new DabluesReportsClient();
  return client.submitAndAwaitReport(input, { pollIntervalMs: options.pollIntervalMs });
}
