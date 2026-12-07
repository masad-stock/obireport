import { analyzeDocumentContent } from '../services/analyzer.ts';
import {
  claimPendingDocuments,
  markDocumentCompleted,
  markDocumentFailedAndRefundCredit,
} from '../db/supabase.ts';

const WORKER_POLL_INTERVAL_MS = 5_000;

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
    const message = error instanceof Error ? error.message : 'Document verification failed.';
    console.error(`Analysis failed for document ${document.id}:`, error);
    await markDocumentFailedAndRefundCredit(document.user_id, document.id, message);
    return false;
  }
}

export async function processPendingDocuments(): Promise<number> {
  const documents = await claimPendingDocuments(1);
  let processed = 0;

  for (const document of documents) {
    if (await processDocumentJob(document)) {
      processed++;
    }
  }

  return processed;
}

export function startDocumentWorker(): () => void {
  let running = false;

  const run = async () => {
    if (running) {
      return;
    }

    running = true;
    try {
      await processPendingDocuments();
    } catch (error) {
      console.error('Document worker cycle failed:', error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void run();
  }, WORKER_POLL_INTERVAL_MS);
  timer.unref();
  void run();

  return () => clearInterval(timer);
}
