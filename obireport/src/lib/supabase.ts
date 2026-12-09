import { createClient, type SupabaseClient, type User as SupabaseAuthUser } from '@supabase/supabase-js';
import type { UserRecord } from '../db/types.ts';

const SUPABASE_URL = process.env.SUPABASE_URL?.trim();
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
}

export const supabaseAdmin: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});

export function getSupabaseAdmin(): SupabaseClient {
  return supabaseAdmin;
}

export async function syncAuthUserProfile(user: SupabaseAuthUser): Promise<UserRecord> {
  if (!user.email) {
    throw new Error('Authenticated Supabase user does not have an email address.');
  }

  const { data: existingUser, error: lookupError } = await supabaseAdmin
    .from('users')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();

  if (lookupError) {
    throw new Error(`Failed to look up Supabase profile: ${lookupError.message}`);
  }

  if (existingUser) {
    return existingUser as UserRecord;
  }

  const { error: insertError } = await supabaseAdmin.from('users').insert({
    id: user.id,
    email: user.email,
    full_name: user.user_metadata.full_name ?? user.user_metadata.name ?? null,
    avatar_url: user.user_metadata.avatar_url ?? null,
    provider: user.app_metadata.provider ?? 'email',
    email_verified: Boolean(user.email_confirmed_at),
  });

  if (insertError && insertError.code !== '23505') {
    throw new Error(`Failed to create Supabase profile: ${insertError.message}`);
  }

  const { data, error } = await supabaseAdmin
    .from('users')
    .select('*')
    .eq('id', user.id)
    .single();

  if (error) {
    throw new Error(`Failed to load synchronized Supabase profile: ${error.message}`);
  }

  return data as UserRecord;
}

export async function deleteAuthUserAccount(userId: string): Promise<void> {
  const bucket = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'documents';
  const batchSize = 1000;
  let offset = 0;

  while (true) {
    const { data: objects, error: listError } = await supabaseAdmin.storage
      .from(bucket)
      .list(userId, { limit: batchSize, offset });

    if (listError) {
      throw new Error(`Failed to prepare account file deletion: ${listError.message}`);
    }

    if (!objects || objects.length === 0) {
      break;
    }

    const objectPaths = objects
      .filter((object) => Boolean(object.name) && object.id !== null)
      .map((object) => `${userId}/${object.name}`);

    if (objectPaths.length > 0) {
      const { error: removeError } = await supabaseAdmin.storage
        .from(bucket)
        .remove(objectPaths);
      if (removeError) {
        throw new Error(`Failed to delete account files: ${removeError.message}`);
      }
    }

    if (objects.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  const { error } = await supabaseAdmin.auth.admin.deleteUser(userId);
  if (error) {
    throw new Error(`Failed to delete account: ${error.message}`);
  }
}