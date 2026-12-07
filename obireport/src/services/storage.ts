import crypto from 'node:crypto';
import { supabaseAdmin } from '../lib/supabase.ts';

const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'documents';

export interface UploadResult {
  path: string;
}

export async function uploadFile(
  path: string,
  fileBuffer: Buffer,
  contentType: string
): Promise<UploadResult> {
  const { error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .upload(path, fileBuffer, {
      contentType,
      upsert: false,
    });

  if (error) {
    throw new Error(`Storage upload failed: ${error.message}`);
  }

  return { path };
}

export async function downloadFile(path: string): Promise<Buffer> {
  const { data, error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .download(path);

  if (error) {
    throw new Error(`Storage download failed: ${error.message}`);
  }

  return Buffer.from(await data.arrayBuffer());
}

export async function deleteFile(path: string): Promise<void> {
  const { error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .remove([path]);

  if (error) {
    throw new Error(`Storage delete failed: ${error.message}`);
  }
}

export async function getSignedUploadUrl(
  userId: string,
  fileName: string,
  contentType: string
): Promise<{ signedUrl: string; path: string; token: string }> {
  const fileExt = fileName.split('.').pop() || 'bin';
  const uniqueName = `${userId}/${crypto.randomUUID()}.${fileExt}`;

  const { data, error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .createSignedUploadUrl(uniqueName);

  if (error) {
    throw new Error(`Signed upload URL failed: ${error.message}`);
  }

  return { signedUrl: data.signedUrl, path: uniqueName, token: data.token };
}

export async function getSignedDownloadUrl(
  path: string,
  expiresIn = 3600
): Promise<string> {
  const { data, error } = await supabaseAdmin.storage
    .from(STORAGE_BUCKET)
    .createSignedUrl(path, expiresIn);

  if (error) {
    throw new Error(`Signed download URL failed: ${error.message}`);
  }

  return data.signedUrl;
}

export function buildStorageKey(userId: string, fileType: string): string {
  return `${userId}/${crypto.randomUUID()}.${fileType}`;
}