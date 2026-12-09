import assert from 'node:assert/strict';
import test from 'node:test';
import { generateReportPdfBuffer } from './pdfExport.ts';

test('generateReportPdfBuffer creates a valid PDF buffer and handles numeric/string inputs', async () => {
  const buffer = await generateReportPdfBuffer({
    filename: 'Thesis_Draft.pdf',
    similarityScore: '14.5' as unknown as number,
    aiScore: 8.2,
    reportSummary: 'Low similarity and low AI writing risk.',
    reportDetails: {
      overallVerdict: 'Low Risk',
      sectionBreakdown: [
        { section: 'Introduction', similarityPercent: 10, aiPercent: 5, notes: 'Well cited.' },
      ],
      flaggedPassages: [
        {
          excerpt: 'Sample excerpt.',
          category: 'citation_gap',
          confidence: 62,
          sourceHint: 'Literature',
          explanation: 'Add citation.',
        },
      ],
      recommendations: ['Review citation style.'],
    },
    engine: 'forensic_ai',
    turnitinReportUrl: 'javascript:alert(1)',
  });

  assert.equal(Buffer.isBuffer(buffer), true);
  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.equal(buffer.length > 500, true);
});

test('generateReportPdfBuffer supports unavailable AI scores', async () => {
  const buffer = await generateReportPdfBuffer({
    filename: 'Thesis_Draft.pdf',
    similarityScore: 14.5,
    aiScore: null,
    reportSummary: 'The AI writing indicator is unavailable.',
    reportDetails: {},
    engine: 'turnitin_api',
  });

  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.equal(buffer.length > 500, true);
});
