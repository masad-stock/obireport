import assert from 'node:assert/strict';
import test from 'node:test';
import { transform } from 'esbuild';

test('esbuild transforms TypeScript input', async () => {
  const result = await transform('const value: number = 42', { loader: 'ts' });
  assert.match(result.code, /const value = 42/);
});
