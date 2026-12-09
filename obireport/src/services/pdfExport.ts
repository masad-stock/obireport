import PDFDocument from 'pdfkit';
import { isSafeHttpsUrl } from '../utils/security.ts';

export interface ReportPdfData {
  filename: string;
  similarityScore: number;
  aiScore: number | null;
  reportSummary: string;
  reportDetails: Record<string, unknown>;
  engine: string;
  turnitinReportUrl?: string;
}

function toFiniteNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

export async function generateReportPdfBuffer(data: ReportPdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const similarityScore = toFiniteNumber(data.similarityScore);
    const aiScore = data.aiScore === null ? null : toFiniteNumber(data.aiScore);

    // Header
    doc.fontSize(24).font('Helvetica-Bold').text('ObiReport', { align: 'center' });
    doc.fontSize(14).font('Helvetica').text('Document Similarity & AI Detection Report', { align: 'center' });
    doc.moveDown();

    // Document info
    doc.fontSize(12).font('Helvetica-Bold').text('Document: ');
    doc.font('Helvetica').text(data.filename || 'Untitled Document');
    doc.moveDown();

    // Scores
    doc.fontSize(16).font('Helvetica-Bold').text('Scores', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(12).font('Helvetica-Bold').text('Similarity Score: ');
    doc.font('Helvetica').text(`${similarityScore.toFixed(1)}%`);
    doc.moveDown(0.3);
    doc.fontSize(12).font('Helvetica-Bold').text('AI Writing Score: ');
    doc.font('Helvetica').text(aiScore === null ? 'Not available' : `${aiScore.toFixed(1)}%`);
    doc.moveDown();

    // Engine
    doc.fontSize(12).font('Helvetica-Bold').text('Analysis Engine: ');
    doc.font('Helvetica').text(data.engine === 'turnitin_api' ? 'Dablues Reports API' : 'ObiReport Forensic AI');
    doc.moveDown();

    // Summary
    doc.fontSize(14).font('Helvetica-Bold').text('Executive Summary', { underline: true });
    doc.moveDown(0.5);
    doc.fontSize(12).font('Helvetica').text(data.reportSummary || 'No summary provided.');
    doc.moveDown();

    // Verdict
    const details = (data.reportDetails || {}) as Record<string, unknown>;
    if (typeof details.overallVerdict === 'string' && details.overallVerdict) {
      doc.fontSize(14).font('Helvetica-Bold').text('Verdict', { underline: true });
      doc.moveDown(0.5);
      doc.fontSize(12).font('Helvetica').text(details.overallVerdict);
      doc.moveDown();
    }

    // Section breakdown
    if (details.sectionBreakdown && Array.isArray(details.sectionBreakdown) && details.sectionBreakdown.length > 0) {
      doc.fontSize(14).font('Helvetica-Bold').text('Section Breakdown', { underline: true });
      doc.moveDown(0.5);

      (details.sectionBreakdown as Array<{ section?: unknown; similarityPercent?: unknown; aiPercent?: unknown; notes?: unknown }>).forEach((section) => {
        doc.fontSize(11).font('Helvetica-Bold').text(String(section.section || 'Section'));
        doc.fontSize(10).font('Helvetica').text(
          `  Similarity: ${toFiniteNumber(section.similarityPercent).toFixed(1)}% | AI: ${toFiniteNumber(section.aiPercent).toFixed(1)}%`
        );
        if (section.notes) {
          doc.fontSize(10).font('Helvetica-Oblique').text(`  ${String(section.notes)}`);
        }
        doc.moveDown(0.3);
      });
      doc.moveDown();
    }

    // Flagged passages
    if (details.flaggedPassages && Array.isArray(details.flaggedPassages) && details.flaggedPassages.length > 0) {
      doc.fontSize(14).font('Helvetica-Bold').text('Flagged Passages', { underline: true });
      doc.moveDown(0.5);

      (details.flaggedPassages as Array<{ excerpt?: unknown; category?: unknown; confidence?: unknown; sourceHint?: unknown; explanation?: unknown }>).forEach((passage, index) => {
        doc.fontSize(11).font('Helvetica-Bold').text(
          `${index + 1}. [${String(passage.category || 'ai_pattern')}] ${toFiniteNumber(passage.confidence).toFixed(0)}% confidence`
        );
        doc.fontSize(10).font('Helvetica').text(`"${String(passage.excerpt || '')}"`);
        doc.fontSize(9).font('Helvetica-Oblique').text(`Source: ${String(passage.sourceHint || 'N/A')}`);
        doc.fontSize(9).font('Helvetica').text(`Explanation: ${String(passage.explanation || '')}`);
        doc.moveDown(0.4);
      });
      doc.moveDown();
    }

    // Recommendations
    if (details.recommendations && Array.isArray(details.recommendations) && details.recommendations.length > 0) {
      doc.fontSize(14).font('Helvetica-Bold').text('Recommendations', { underline: true });
      doc.moveDown(0.5);

      (details.recommendations as unknown[]).forEach((rec, index) => {
        doc.fontSize(11).font('Helvetica').text(`${index + 1}. ${String(rec)}`);
        doc.moveDown(0.2);
      });
      doc.moveDown();
    }

    // Turnitin link (only allow verified HTTPS URLs)
    if (isSafeHttpsUrl(data.turnitinReportUrl)) {
      doc.moveDown();
      doc.fontSize(12).font('Helvetica-Bold').text('Full Turnitin Report:');
      doc.fontSize(10).font('Helvetica').fillColor('blue').text(data.turnitinReportUrl!, { link: data.turnitinReportUrl! });
      doc.fillColor('black');
    }

    // Footer
    doc.moveDown(2);
    doc.fontSize(8).font('Helvetica').text(
      `Generated by ObiReport on ${new Date().toISOString().slice(0, 10)}`,
      { align: 'center' }
    );

    doc.end();
  });
}
