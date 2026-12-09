import { writeFile } from 'node:fs/promises';
import { submitAndAwaitReport } from '../services/dabluesReports.ts';

async function main(): Promise<void> {
  const [, , reference, filePath] = process.argv;
  if (!reference || !filePath) {
    throw new Error('Usage: npx tsx src/examples/dabluesReports.ts <client-reference> <file-path>');
  }

  const result = await submitAndAwaitReport(reference, filePath);
  const safeReference = reference.replace(/[^\w.-]/g, '_');
  await Promise.all([
    writeFile(`${safeReference}-similarity.pdf`, result.reports.similarity),
    writeFile(`${safeReference}-ai.pdf`, result.reports.ai),
  ]);
  console.log(
    JSON.stringify({
      reference: result.submission.reference,
      submissionId: result.submission.id,
      status: result.submission.status,
      similarityScore: result.similarityScore,
      aiScore: result.aiScore,
      reports: [`${safeReference}-similarity.pdf`, `${safeReference}-ai.pdf`],
    }, null, 2)
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Dablues report submission failed.');
  process.exitCode = 1;
});
