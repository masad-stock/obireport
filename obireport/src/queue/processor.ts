import { analyzeDocumentContent } from '../services/analyzer.ts';
import {
  claimPendingDocuments,
  markDocumentCompleted,
  markDocumentFailedAndRefundCredit,
} from '../db/supabase.ts';
import { sanitizeErrorMessageForClient } from '../utils/security.ts';

const WORKER_POLL_INTERVAL_MS = 5_000;
const MAX_JOBS_PER_CYCLE = 5;

export async function processDocumentJob(document: {
  user_id: string;
  id: string;
  filename: string;
  file_type: string;
  storage_path: string;
  extracted_text: string | null;
}): Promise<boolean> {
  try {
    const result = await analyzeDocumentContent({
      userId: document.user_id,
      filename: document.filename,
      fileType: document.file_type,
      storagePath: document.storage_path,
      extractedText: document.extracted_text || '',
    });

    await markDocumentCompleted(document.id, document.user_id, {
      engine: result.engine,
      similarityScore: result.similarityScore,
      aiScore: result.aiScore,
      reportSummary: result.reportSummary,
      reportDetails: result.reportDetails,
      turnitinSubmissionId: result.turnitinSubmissionId ?? undefined,
      turnitinReportUrl: result.turnitinReportUrl ?? undefined,
    });
    return true;
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Document verification failed.';
    const safeMessage = sanitizeErrorMessageForClient(rawMessage, 'Document verification failed.');
    console.error(`Analysis failed for document ${document.id}:`, error);
    await markDocumentFailedAndRefundCredit(document.user_id, document.id, safeMessage);
    return false;
  }
}

export async function processPendingDocuments(shouldStop?: () => boolean): Promise<number> {
  let processed = 0;

  for (let i = 0; i < MAX_JOBS_PER_CYCLE; i += 1) {
    if (shouldStop?.()) break;
    const documents = await claimPendingDocuments(1);
    if (documents.length === 0) {
      break;
    }

    for (const document of documents) {
      if (await processDocumentJob(document)) {
        processed += 1;
      }
    }
  }

  return processed;
}

export function startDocumentWorker(): () => Promise<void> {
  let running = false;
  let stopping = false;
  let activeRun: Promise<void> | null = null;

  const run = async () => {
    if (running || stopping) {
      return;
    }

    running = true;
    activeRun = (async () => {
      try {
        await processPendingDocuments(() => stopping);
      } catch (error) {
        console.error('Document worker cycle failed:', error);
      } finally {
        running = false;
        activeRun = null;
      }
    })();

    await activeRun;
  };

  const timer = setInterval(() => {
    void run();
  }, WORKER_POLL_INTERVAL_MS);
  timer.unref();
  void run();

  return async () => {
    stopping = true;
    clearInterval(timer);
    if (activeRun) {
      await Promise.race([
        activeRun,
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
  };
}
