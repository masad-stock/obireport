import path from 'node:path';

export const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt']);

export class DocumentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentValidationError';
  }
}

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || 'document.txt').replace(/[^\w.\-() ]+/g, '_').trim();
  return base.slice(0, 180) || 'document.txt';
}

export function detectDocumentType(
  filename: string,
  mimetype: string
): 'pdf' | 'docx' | 'txt' | null {
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) return null;

  if (ext === '.pdf' && (mimetype === 'application/pdf' || mimetype === 'application/octet-stream')) return 'pdf';
  if (
    ext === '.docx' &&
    (mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      mimetype === 'application/zip' ||
      mimetype === 'application/octet-stream')
  ) return 'docx';
  if (ext === '.txt' && (mimetype.startsWith('text/') || mimetype === 'application/octet-stream')) return 'txt';
  if (!mimetype) return ext.slice(1) as 'pdf' | 'docx' | 'txt';
  return null;
}

export function validateDocumentSignature(
  fileType: 'pdf' | 'docx' | 'txt',
  buffer: Buffer
): { valid: boolean; reason?: string } {
  if (!buffer || buffer.length === 0) {
    return { valid: false, reason: 'Uploaded file is empty.' };
  }

  if (fileType === 'pdf') {
    const headerSlice = buffer.subarray(0, Math.min(1024, buffer.length)).toString('latin1');
    const trimmed = headerSlice.replace(/^\u00ef\u00bb\u00bf/, '').trimStart();
    if (!trimmed.startsWith('%PDF-')) {
      return { valid: false, reason: 'File contents do not match a valid PDF header.' };
    }
    return { valid: true };
  }

  if (fileType === 'docx') {
    if (
      buffer.length < 4 ||
      buffer[0] !== 0x50 ||
      buffer[1] !== 0x4b ||
      buffer[2] !== 0x03 ||
      buffer[3] !== 0x04
    ) {
      return { valid: false, reason: 'File contents do not match a valid DOCX archive.' };
    }
    return { valid: true };
  }

  // txt: reject binary files containing NUL bytes or excessive control characters
  const sampleLength = Math.min(buffer.length, 65_536);
  let controlChars = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = buffer[i];
    if (byte === 0x00) {
      return { valid: false, reason: 'Binary content is not allowed in TXT files.' };
    }
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      controlChars += 1;
    }
  }
  if (sampleLength > 0 && controlChars / sampleLength > 0.05) {
    return { valid: false, reason: 'TXT file contains invalid control characters.' };
  }

  return { valid: true };
}
