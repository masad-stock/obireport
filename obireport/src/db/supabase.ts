import { supabaseAdmin } from '../lib/supabase.ts';
import { isValidIsoDateOnly } from '../utils/security.ts';
import type { DocumentRecord, PaymentRecord, UserRecord } from './types.ts';

export interface CreateDocumentData {
  user_id: string;
  filename: string;
  file_size: number;
  word_count: number;
  file_type: 'pdf' | 'docx' | 'txt';
  storage_path: string;
  extracted_text: string;
}

export interface UpdateDocumentData {
  status?: 'pending' | 'processing' | 'completed' | 'failed';
  similarity_score?: number;
  ai_score?: number;
  engine?: 'turnitin_api' | 'forensic_ai';
  report_summary?: string;
  report_details?: Record<string, unknown>;
  turnitin_submission_id?: string;
  turnitin_report_url?: string;
  error_message?: string;
  completed_at?: string;
}

export interface CreatePaymentData {
  user_id: string;
  document_id?: string;
  amount_cents: number;
  currency: string;
  status: 'pending' | 'completed' | 'failed' | 'refunded';
  phone_number: string;
  reference: string;
  description: string;
  credits_purchased: number;
}

export interface UpdatePaymentData {
  status?: 'pending' | 'completed' | 'failed' | 'refunded';
  simulinkpay_reference?: string;
  simulinkpay_transaction_id?: string;
  completed_at?: string;
  metadata?: Record<string, unknown>;
}

function databaseError(action: string, error: { message: string }): never {
  console.error(`${action}:`, error);
  throw new Error(`${action}: ${error.message}`);
}

export async function updateUserDisplayName(userId: string, displayName: string): Promise<UserRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('users')
    .update({ full_name: displayName })
    .eq('id', userId)
    .select('*')
    .maybeSingle();

  if (error) {
    databaseError('Failed to update user display name', error);
  }
  return data as UserRecord | null;
}

export async function createDocument(data: CreateDocumentData): Promise<DocumentRecord> {
  const { data: document, error } = await supabaseAdmin
    .from('documents')
    .insert(data)
    .select('*')
    .single();

  if (error) {
    databaseError('Failed to create document', error);
  }
  return document as DocumentRecord;
}

export async function getDocumentById(id: string, userId: string): Promise<DocumentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('documents')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    databaseError('Failed to get document', error);
  }
  return data as DocumentRecord | null;
}

export async function listDocuments(
  userId: string,
  options: {
    page: number;
    limit: number;
    status?: string;
    search?: string;
    scoreRange?: 'all' | 'low' | 'moderate' | 'high';
    dateFrom?: string;
    dateTo?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }
): Promise<{ documents: DocumentRecord[]; total: number }> {
  const {
    page,
    limit,
    status,
    search,
    scoreRange = 'all',
    dateFrom,
    dateTo,
    sortBy = 'createdAt',
    sortOrder = 'desc',
  } = options;

  let query = supabaseAdmin
    .from('documents')
    .select('*', { count: 'exact' })
    .eq('user_id', userId);

  const ALLOWED_STATUSES = new Set(['pending', 'processing', 'completed', 'failed']);
  if (status && status !== 'all' && ALLOWED_STATUSES.has(status)) {
    query = query.eq('status', status);
  }
  if (search?.trim()) {
    const escapedSearch = search.trim().slice(0, 120).replace(/[\\%_]/g, '\\$&');
    query = query.ilike('filename', `%${escapedSearch}%`);
  }
  if (dateFrom && isValidIsoDateOnly(dateFrom)) {
    query = query.gte('created_at', `${dateFrom}T00:00:00.000Z`);
  }
  if (dateTo && isValidIsoDateOnly(dateTo)) {
    query = query.lte('created_at', `${dateTo}T23:59:59.999Z`);
  }
  if (scoreRange === 'low') {
    query = query.lte('similarity_score', 15).lte('ai_score', 15);
  } else if (scoreRange === 'moderate') {
    query = query.lte('similarity_score', 35).lte('ai_score', 35).or('similarity_score.gt.15,ai_score.gt.15');
  } else if (scoreRange === 'high') {
    query = query.or('similarity_score.gt.35,ai_score.gt.35');
  }

  const sortColumns: Record<string, string> = {
    createdAt: 'created_at',
    filename: 'filename',
    status: 'status',
    similarityScore: 'similarity_score',
    aiScore: 'ai_score',
  };
  query = query.order(sortColumns[sortBy] || 'created_at', { ascending: sortOrder === 'asc' });

  const from = (page - 1) * limit;
  const { data, error, count } = await query.range(from, from + limit - 1);
  if (error) {
    databaseError('Failed to list documents', error);
  }

  return {
    documents: (data || []) as DocumentRecord[],
    total: count || 0,
  };
}

export async function updateDocument(
  id: string,
  userId: string,
  updates: UpdateDocumentData
): Promise<DocumentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('documents')
    .update(updates)
    .eq('id', id)
    .eq('user_id', userId)
    .select('*')
    .maybeSingle();

  if (error) {
    databaseError('Failed to update document', error);
  }
  return data as DocumentRecord | null;
}

export async function deleteDocument(id: string, userId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('documents')
    .delete()
    .eq('id', id)
    .eq('user_id', userId)
    .eq('credit_reserved', false)
    .neq('status', 'processing')
    .select('id')
    .maybeSingle();

  if (error) {
    databaseError('Failed to delete document', error);
  }
  return Boolean(data);
}

export async function getUserDashboardStats(userId: string): Promise<{
  totalDocuments: number;
  completedDocuments: number;
  avgSimilarity: number | null;
  avgAi: number | null;
}> {
  const { data, error } = await supabaseAdmin
    .from('documents')
    .select('status, similarity_score, ai_score')
    .eq('user_id', userId);

  if (error) {
    databaseError('Failed to get dashboard stats', error);
  }

  const documents = data || [];
  const completed = documents.filter((document) => document.status === 'completed');
  const average = (scores: Array<number | string | null>) => {
    const values = scores.filter((score): score is number | string => score !== null).map(Number);
    return values.length ? values.reduce((sum, score) => sum + score, 0) / values.length : null;
  };

  return {
    totalDocuments: documents.length,
    completedDocuments: completed.length,
    avgSimilarity: average(completed.map((document) => document.similarity_score)),
    avgAi: average(completed.map((document) => document.ai_score)),
  };
}

export async function createPayment(data: CreatePaymentData): Promise<PaymentRecord> {
  const { data: payment, error } = await supabaseAdmin
    .from('payments')
    .insert(data)
    .select('*')
    .single();

  if (error) {
    databaseError('Failed to create payment', error);
  }
  return payment as PaymentRecord;
}

export async function getPaymentByReference(reference: string): Promise<PaymentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('*')
    .eq('reference', reference)
    .maybeSingle();

  if (error) {
    databaseError('Failed to get payment by reference', error);
  }
  return data as PaymentRecord | null;
}

export async function getPaymentById(id: string): Promise<PaymentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    databaseError('Failed to get payment by id', error);
  }
  return data as PaymentRecord | null;
}

export async function getPaymentByGatewayId(id: string): Promise<PaymentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('*')
    .eq('simulinkpay_transaction_id', id)
    .maybeSingle();

  if (error) {
    databaseError('Failed to get payment by gateway id', error);
  }
  return data as PaymentRecord | null;
}

export async function updatePayment(id: string, updates: UpdatePaymentData): Promise<PaymentRecord | null> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .update(updates)
    .eq('id', id)
    .select('*')
    .maybeSingle();

  if (error) {
    databaseError('Failed to update payment', error);
  }
  return data as PaymentRecord | null;
}

export async function listPayments(userId: string, limit = 50): Promise<PaymentRecord[]> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    databaseError('Failed to list payments', error);
  }
  return (data || []) as PaymentRecord[];
}

export async function listPendingPaymentsWithGatewayId(userId: string, limit = 10): Promise<PaymentRecord[]> {
  const { data, error } = await supabaseAdmin
    .from('payments')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'pending')
    .not('simulinkpay_transaction_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    databaseError('Failed to list pending payments', error);
  }
  return (data || []) as PaymentRecord[];
}

export async function getUserEmailAndName(
  userId: string
): Promise<{ email: string; full_name: string | null } | null> {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('email, full_name')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    databaseError('Failed to look up user email', error);
  }
  return data as { email: string; full_name: string | null } | null;
}

export async function getUserCredits(userId: string): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('credits')
    .eq('id', userId)
    .single();

  if (error) {
    databaseError('Failed to get user credits', error);
  }
  return data.credits;
}

export async function reserveCreditAndStartProcessing(
  userId: string,
  documentId: string
): Promise<{ kind: 'insufficient_credits' | 'started' | 'not_found' | 'not_processable'; document?: DocumentRecord }> {
  const { data, error } = await supabaseAdmin.rpc('reserve_credit_and_start_processing', {
    p_user_id: userId,
    p_document_id: documentId,
  });

  if (error) {
    databaseError('Failed to reserve credit', error);
  }
  return data as { kind: 'insufficient_credits' | 'started' | 'not_found' | 'not_processable'; document?: DocumentRecord };
}

export async function claimPendingDocuments(limit = 1): Promise<DocumentRecord[]> {
  const { data, error } = await supabaseAdmin.rpc('claim_pending_documents', {
    p_limit: limit,
    p_max_attempts: 3,
    p_stale_minutes: 30,
  });

  if (error) {
    databaseError('Failed to claim pending documents', error);
  }
  return (data || []) as DocumentRecord[];
}

export async function markDocumentCompleted(
  documentId: string,
  userId: string,
  result: {
    engine: 'turnitin_api' | 'forensic_ai';
    similarityScore: number;
    aiScore: number | null;
    reportSummary: string;
    reportDetails: Record<string, unknown>;
    turnitinSubmissionId?: string;
    turnitinReportUrl?: string;
  }
): Promise<void> {
  const { error } = await supabaseAdmin.rpc('complete_document_job', {
    p_user_id: userId,
    p_document_id: documentId,
    p_engine: result.engine,
    p_similarity_score: result.similarityScore,
    p_ai_score: result.aiScore,
    p_report_summary: result.reportSummary,
    p_report_details: result.reportDetails,
    p_turnitin_submission_id: result.turnitinSubmissionId ?? null,
    p_turnitin_report_url: result.turnitinReportUrl ?? null,
  });

  if (error) {
    databaseError('Failed to complete document processing', error);
  }
}

export async function markDocumentFailedAndRefundCredit(
  userId: string,
  documentId: string,
  errorMessage: string
): Promise<'retrying' | 'failed' | 'ignored'> {
  const { data, error } = await supabaseAdmin.rpc('handle_document_job_failure', {
    p_user_id: userId,
    p_document_id: documentId,
    p_error_message: errorMessage,
    p_max_attempts: 3,
  });

  if (error) {
    databaseError('Failed to record document processing failure', error);
  }
  return data as 'retrying' | 'failed' | 'ignored';
}

export async function attachGatewayTransaction(
  paymentId: string,
  transactionId: string,
  rawResponse: Record<string, unknown>
): Promise<PaymentRecord | null> {
  return updatePayment(paymentId, {
    simulinkpay_transaction_id: transactionId,
    metadata: { gateway_response: rawResponse },
  });
}

export async function reconcilePaymentWebhook(data: {
  referenceOrExternalId: string;
  status: 'pending' | 'completed' | 'failed';
  transactionId?: string;
  gatewayReference?: string;
  metadata?: Record<string, unknown>;
}): Promise<{
  found: boolean;
  payment: PaymentRecord | null;
  alreadyProcessed: boolean;
}> {
  const { data: result, error } = await supabaseAdmin.rpc('reconcile_payment_webhook', {
    p_reference: data.referenceOrExternalId,
    p_status: data.status,
    p_transaction_id: data.transactionId ?? null,
    p_gateway_reference: data.gatewayReference ?? null,
    p_metadata: data.metadata ?? {},
  });

  if (error) {
    databaseError('Failed to reconcile payment callback', error);
  }
  return result as {
    found: boolean;
    payment: PaymentRecord | null;
    alreadyProcessed: boolean;
  };
}
