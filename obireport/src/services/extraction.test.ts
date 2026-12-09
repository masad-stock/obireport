import assert from 'node:assert/strict';
import test from 'node:test';

const {
  detectDocumentType,
  sanitizeFilename,
  validateDocumentSignature,
} = await import('./documentFormats.ts');

test('detectDocumentType accepts supported document formats', () => {
  assert.equal(detectDocumentType('paper.pdf', 'application/pdf'), 'pdf');
  assert.equal(
    detectDocumentType(
      'thesis.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ),
    'docx'
  );
  assert.equal(detectDocumentType('notes.txt', 'text/plain'), 'txt');
});

test('detectDocumentType rejects unsupported formats', () => {
  assert.equal(detectDocumentType('malware.exe', 'application/octet-stream'), null);
  assert.equal(detectDocumentType('paper.pdf', 'text/plain'), null);
});

test('sanitizeFilename removes unsafe characters and limits length', () => {
  assert.equal(sanitizeFilename('../../bad<script>.pdf'), 'bad_script_.pdf');
  assert.equal(sanitizeFilename('x'.repeat(200) + '.pdf').length <= 180, true);
});

test('validateDocumentSignature accepts valid PDF, DOCX, and TXT signatures', () => {
  assert.equal(
    validateDocumentSignature('pdf', Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1')).valid,
    true
  );
  assert.equal(
    validateDocumentSignature('docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])).valid,
    true
  );
  assert.equal(
    validateDocumentSignature('txt', Buffer.from('Hello academic world.\nLine 2.', 'utf8')).valid,
    true
  );
});

test('validateDocumentSignature rejects spoofed or binary payloads', () => {
  assert.equal(
    validateDocumentSignature('pdf', Buffer.from('<html><script>alert(1)</script></html>', 'utf8')).valid,
    false
  );
  assert.equal(
    validateDocumentSignature('docx', Buffer.from('MZ\x90\x00not-a-zip', 'latin1')).valid,
    false
  );
  assert.equal(
    validateDocumentSignature('txt', Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f])).valid,
    false
  );
  assert.equal(validateDocumentSignature('pdf', Buffer.alloc(0)).valid, false);
});
