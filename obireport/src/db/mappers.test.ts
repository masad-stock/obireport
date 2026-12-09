import assert from 'node:assert/strict';
import test from 'node:test';
import { toDocumentDetail } from './mappers.ts';
import type { DocumentRecord } from './types.ts';

test('brands stored provider report text as ObiReport for customer views', () => {
  const document: DocumentRecord = {
    id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
    filename: 'essay.pdf',
    file_size: 100,
    word_count: 20,
    file_type: 'pdf',
    storage_path: 'user/essay.pdf',
    status: 'completed',
    extracted_text: null,
    engine: 'turnitin_api',
    similarity_score: 12.5,
    ai_score: 20,
    report_summary: 'Dablues Reports verification completed.',
    report_details: {
      engineLabel: 'Dablues Reports API',
      overallVerdict: 'Low Risk',
      aiSignalsSummary: 'Dablues Reports AI detection reported 20%.',
      similaritySignalsSummary: 'Dablues Reports detected 12.5% similarity.',
      sectionBreakdown: [],
      flaggedPassages: [],
      recommendations: [],
    },
    turnitin_submission_id: 'submission-id',
    turnitin_report_url: null,
    error_message: null,
    credit_reserved: false,
    attempt_count: 1,
    processing_started_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    completed_at: '2026-01-01T00:00:00.000Z',
  };

  const result = toDocumentDetail(document);

  assert.equal(result.reportSummary, 'ObiReport verification completed.');
  assert.equal(result.reportDetails?.engineLabel, 'ObiReport API');
  assert.equal(result.reportDetails?.aiSignalsSummary, 'ObiReport AI detection reported 20%.');
  assert.equal(result.reportDetails?.similaritySignalsSummary, 'ObiReport detected 12.5% similarity.');
});
