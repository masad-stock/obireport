import type { ReportDetails } from '../types/index.ts';
import { getStoredFileBuffer } from './extraction.ts';
import { submitBufferAndAwaitReport } from './dabluesReports.ts';

export interface AnalysisOutput {
  engine: 'turnitin_api';
  similarityScore: number;
  aiScore: number | null;
  reportSummary: string;
  reportDetails: ReportDetails;
  turnitinSubmissionId?: string | null;
  turnitinReportUrl?: string | null;
}

export function isDabluesReportsConfigured(): boolean {
  return Boolean(process.env.DABLUES_REPORTS_API_KEY?.trim());
}

export async function analyzeDocumentContent(params: {
  reference: string;
  filename: string;
  fileType: string;
  storagePath: string;
}): Promise<AnalysisOutput> {
  if (!isDabluesReportsConfigured()) {
    throw new Error('ObiReport verification is not configured on the server.');
  }
  if (params.fileType !== 'pdf' && params.fileType !== 'docx') {
    throw new Error('ObiReport verification supports PDF and DOCX documents only.');
  }

  const fileBuffer = await getStoredFileBuffer(params.storagePath);
  const result = await submitBufferAndAwaitReport({
    fileName: params.filename,
    file: fileBuffer,
    reference: params.reference,
    title: params.filename,
    reportScope: 'full',
  });
  const { similarityScore, aiScore, submission } = result;
  const aiSummary =
    aiScore === null
      ? 'ObiReport could not provide an AI writing indicator for this document.'
      : `ObiReport reported an AI writing indicator of ${aiScore.toFixed(1)}%.`;
  const verdict =
    aiScore === null
      ? similarityScore < 35
        ? 'Similarity result available — AI writing indicator unavailable'
        : 'Review similarity matches — AI writing indicator unavailable'
      : similarityScore < 15 && aiScore < 20
        ? 'Low Risk — Within standard academic thresholds'
        : similarityScore < 35 && aiScore < 45
          ? 'Moderate Risk — Review flagged citations and phrasing'
          : 'High Risk — Significant overlap or synthetic writing markers detected';

  return {
    engine: 'turnitin_api',
    similarityScore,
    aiScore,
    turnitinSubmissionId: submission.id,
    reportSummary:
      aiScore === null
        ? `ObiReport verification completed with ${similarityScore.toFixed(1)}% similarity. ${aiSummary}`
        : `ObiReport verification completed with ${similarityScore.toFixed(1)}% similarity and ${aiScore.toFixed(1)}% AI writing indicator.`,
    reportDetails: {
      engineLabel: 'ObiReport',
      overallVerdict: verdict,
      aiSignalsSummary: aiSummary,
      similaritySignalsSummary: `ObiReport found ${similarityScore.toFixed(1)}% similarity.`,
      clientReference: submission.reference,
      sectionBreakdown: [],
      flaggedPassages: [],
      recommendations: [
        'Inspect source-by-source matches and ensure paraphrased sections include original synthesis.',
        'Verify direct quotations are enclosed in quotation marks with page/author citations.',
      ],
    },
  };
}
