import type {
  DocumentDetail,
  DocumentSummary,
  PaymentRecord as ApiPaymentRecord,
  ReportDetails,
  UserProfile,
} from '../types/index.ts';
import type { DocumentRecord, PaymentRecord, UserRecord } from './types.ts';

function brandReportText(value: string): string {
  return value.replace(/\bDablues Reports\b/gi, 'ObiReport');
}

export function toUserProfile(user: UserRecord): UserProfile {
  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    avatarUrl: user.avatar_url,
    credits: user.credits,
    createdAt: user.created_at,
  };
}

export function toDocumentSummary(document: DocumentRecord): DocumentSummary {
  return {
    id: document.id,
    userId: document.user_id,
    filename: document.filename,
    fileSize: Number(document.file_size),
    fileType: document.file_type,
    wordCount: document.word_count,
    status: document.status,
    creditReserved: Boolean(document.credit_reserved),
    engine: document.engine || '',
    similarityScore: document.similarity_score === null ? null : String(document.similarity_score),
    aiScore: document.ai_score === null ? null : String(document.ai_score),
    reportSummary: document.report_summary ? brandReportText(document.report_summary) : null,
    errorMessage: document.error_message,
    createdAt: document.created_at,
    completedAt: document.completed_at,
  };
}

export function toDocumentDetail(document: DocumentRecord): DocumentDetail {
  const reportDetails = document.report_details as ReportDetails | null;
  return {
    ...toDocumentSummary(document),
    extractedText: document.extracted_text,
    reportDetails: reportDetails
      ? {
          ...reportDetails,
          engineLabel: brandReportText(reportDetails.engineLabel),
          aiSignalsSummary: brandReportText(reportDetails.aiSignalsSummary),
          similaritySignalsSummary: brandReportText(reportDetails.similaritySignalsSummary),
        }
      : null,
    turnitinSubmissionId: document.turnitin_submission_id,
    turnitinReportUrl: document.turnitin_report_url,
  };
}

export function toPaymentRecord(payment: PaymentRecord): ApiPaymentRecord {
  return {
    id: payment.id,
    userId: payment.user_id,
    documentId: payment.document_id,
    amountCents: payment.amount_cents,
    creditsPurchased: payment.credits_purchased,
    currency: payment.currency,
    status: payment.status,
    simulinkpayTransactionId: payment.simulinkpay_transaction_id,
    simulinkpayReference: payment.simulinkpay_reference || payment.reference,
    phoneNumber: payment.phone_number,
    description: payment.description,
    createdAt: payment.created_at,
    completedAt: payment.completed_at,
  };
}
