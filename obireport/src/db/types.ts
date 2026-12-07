export interface UserRecord {
  id: string;
  email: string;
  full_name: string | null;
  avatar_url: string | null;
  provider: string;
  provider_id: string | null;
  email_verified: boolean;
  credits: number;
  created_at: string;
  updated_at: string;
}

export interface DocumentRecord {
  id: string;
  user_id: string;
  filename: string;
  file_size: number;
  word_count: number;
  file_type: string;
  storage_path: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  extracted_text: string | null;
  engine: 'turnitin_api' | 'forensic_ai' | null;
  similarity_score: number | null;
  ai_score: number | null;
  report_summary: string | null;
  report_details: Record<string, unknown> | null;
  turnitin_submission_id: string | null;
  turnitin_report_url: string | null;
  error_message: string | null;
  credit_reserved: boolean;
  attempt_count: number;
  processing_started_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface PaymentRecord {
  id: string;
  user_id: string;
  document_id: string | null;
  reference: string;
  amount_cents: number;
  credits_purchased: number;
  currency: string;
  status: 'pending' | 'completed' | 'failed' | 'refunded';
  simulinkpay_transaction_id: string | null;
  simulinkpay_reference: string | null;
  phone_number: string | null;
  description: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}
