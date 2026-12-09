import './src/load-env.ts';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import {
  attachGatewayTransaction,
  createDocument,
  createPayment,
  deleteDocument,
  getDocumentById,
  getPaymentByGatewayId,
  getPaymentByReference,
  getUserCredits,
  getUserDashboardStats,
  getUserEmailAndName,
  listDocuments,
  listPayments,
  listPendingPaymentsWithGatewayId,
  reconcilePaymentWebhook,
  reserveCreditAndStartProcessing,
  updatePayment,
  updateUserDisplayName,
} from './src/db/supabase.ts';
import { toDocumentDetail, toDocumentSummary, toPaymentRecord, toUserProfile } from './src/db/mappers.ts';
import { authenticated, requireAuth } from './src/middleware/auth.ts';
import { sendPaymentReceiptEmail } from './src/services/email.ts';
import { isDabluesReportsConfigured } from './src/services/analyzer.ts';
import { DabluesReportsClient } from './src/services/dabluesReports.ts';
import { DocumentValidationError } from './src/services/documentFormats.ts';
import {
  deleteStoredFile,
  MAX_FILE_SIZE_BYTES,
  saveAndExtractDocument,
} from './src/services/extraction.ts';
import { generateReportPdfBuffer } from './src/services/pdfExport.ts';
import { processPendingDocuments, startDocumentWorker } from './src/queue/processor.ts';
import {
  CREDIT_PACKAGES,
  CUSTOM_CREDIT_PRICE_KES,
  MAX_CUSTOM_CREDITS,
  getCustomCreditAmountKes,
  getPaymentStatus,
  initiateStkPush,
  isValidCustomCreditCount,
  isSimulinkPayConfigured,
  mapGatewayStatus,
  normalizeKenyanPhone,
  parseSimulinkPayWebhook,
  SimulinkPayError,
  type SimulinkPayWebhookEvent,
  verifySimulinkPayWebhookSignature,
} from './src/services/simulinkpay.ts';
import { deleteAuthUserAccount } from './src/lib/supabase.ts';
import {
  createRateLimiter,
  sanitizeContentDispositionFilename,
  timingSafeEqualString,
} from './src/utils/security.ts';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
if (process.env.TRUST_PROXY === 'false') {
  app.set('trust proxy', false);
} else {
  app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isProd) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self'; connect-src 'self' https://*.supabase.co wss://*.supabase.co"
    );
  } else {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline'; connect-src 'self' https://*.supabase.co wss://*.supabase.co ws://localhost:* ws://127.0.0.1:*"
    );
  }
  if (isProd && (req.secure || req.header('x-forwarded-proto') === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.use('/api', createRateLimiter({ windowMs: 60_000, max: 180, prefix: 'global' }));
app.use('/api/payments/initiate', createRateLimiter({ windowMs: 60_000, max: 15, prefix: 'payments-init' }));
app.use('/api/payments/reconcile-pending', createRateLimiter({ windowMs: 60_000, max: 30, prefix: 'payments-reconcile' }));
app.use('/api/payments/callback', createRateLimiter({ windowMs: 60_000, max: 120, prefix: 'payments-webhook' }));
app.use('/api/documents/upload', createRateLimiter({ windowMs: 60_000, max: 10, prefix: 'uploads' }));
app.use('/api/user/account', createRateLimiter({ windowMs: 60_000, max: 5, prefix: 'account-delete' }));

// Preserve rawBody for HMAC webhook signature verification
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
  },
});

async function sendReceiptForCompletedPayment(payment: {
  user_id: string;
  description: string | null;
  credits_purchased: number;
  amount_cents: number;
  simulinkpay_reference: string | null;
  reference: string;
}): Promise<void> {
  try {
    const user = await getUserEmailAndName(payment.user_id);
    if (user?.email) {
      await sendPaymentReceiptEmail(
        user.email,
        user.full_name ?? null,
        payment.description || 'Credit Purchase',
        payment.credits_purchased,
        payment.amount_cents / 100,
        payment.simulinkpay_reference || payment.reference
      );
    }
  } catch (emailError) {
    console.warn('Failed to send payment receipt email:', emailError);
  }
}

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'obireport-api',
    timestamp: new Date().toISOString(),
  });
});

// Config endpoint
app.get('/api/config', (_req: Request, res: Response) => {
  res.json({
    dabluesReportsConfigured: isDabluesReportsConfigured(),
    simulinkpayConfigured: isSimulinkPayConfigured(),
    packages: CREDIT_PACKAGES.map((creditPackage) => ({
      ...creditPackage,
      amountCents: creditPackage.amountKes * 100,
    })),
    customCredit: {
      pricePerCreditKes: CUSTOM_CREDIT_PRICE_KES,
      maxCredits: MAX_CUSTOM_CREDITS,
    },
  });
});

// Get current user
app.get('/api/auth/me', requireAuth, authenticated(async (req, res) => {
  try {
    const stats = await getUserDashboardStats(req.user.id);
    res.json({
      user: toUserProfile(req.user),
      stats,
      integrations: {
        dabluesReportsConfigured: isDabluesReportsConfigured(),
        simulinkpayConfigured: isSimulinkPayConfigured(),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to load account.';
    res.status(500).json({ error: message });
  }
}));

// List documents
app.get('/api/documents', requireAuth, authenticated(async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    const status = req.query.status as string | undefined;
    const search = req.query.search as string | undefined;
    const sortBy = req.query.sortBy as string | undefined;
    const sortOrder = req.query.sortDir === 'asc' ? 'asc' : 'desc';
    const scoreRange = ['low', 'moderate', 'high'].includes(req.query.scoreRange as string)
      ? (req.query.scoreRange as 'low' | 'moderate' | 'high')
      : 'all';

    const result = await listDocuments(req.user.id, {
      page,
      limit,
      status,
      search,
      scoreRange,
      dateFrom: req.query.dateFrom as string | undefined,
      dateTo: req.query.dateTo as string | undefined,
      sortBy,
      sortOrder,
    });

    res.json({
      documents: result.documents.map(toDocumentSummary),
      total: result.total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(result.total / limit)),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to list documents.';
    res.status(500).json({ error: message });
  }
}));

// Get document by ID
app.get('/api/documents/:id', requireAuth, authenticated(async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    res.json({ document: toDocumentDetail(doc) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to get document.';
    res.status(500).json({ error: message });
  }
}));

// Get document status (for polling)
app.get('/api/documents/:id/status', requireAuth, authenticated(async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    res.json({
      id: doc.id,
      status: doc.status,
      creditReserved: Boolean(doc.credit_reserved),
      similarityScore: doc.similarity_score === null ? null : String(doc.similarity_score),
      aiScore: doc.ai_score === null ? null : String(doc.ai_score),
      errorMessage: doc.error_message,
      completedAt: doc.completed_at,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to get document status.';
    res.status(500).json({ error: message });
  }
}));

// Delete document
app.delete('/api/documents/:id', requireAuth, authenticated(async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    const deleted = await deleteDocument(id, req.user.id);
    if (!deleted) {
      res.status(409).json({ error: 'Document is processing or its credit reservation is active.' });
      return;
    }

    await deleteStoredFile(req.user.id, doc.storage_path);

    res.json({ deletedId: id });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to delete document.';
    res.status(500).json({ error: message });
  }
}));

// Export document as PDF
app.get('/api/documents/:id/export', requireAuth, authenticated(async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    if (doc.status !== 'completed') {
      res.status(400).json({ error: 'Document is not ready for export.' });
      return;
    }

    const report = toDocumentDetail(doc);
    const pdfBuffer = await generateReportPdfBuffer({
      filename: doc.filename,
      similarityScore: Number(doc.similarity_score ?? 0),
      aiScore: doc.ai_score === null ? null : Number(doc.ai_score),
      reportSummary: report.reportSummary || '',
      reportDetails: (report.reportDetails as Record<string, unknown>) || {},
      engine: doc.engine || 'turnitin_api',
      turnitinReportUrl: doc.turnitin_report_url || undefined,
    });

    const safeFilename = sanitizeContentDispositionFilename(doc.filename);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="obireport-${safeFilename}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to export PDF.';
    res.status(500).json({ error: message });
  }
}));

app.get('/api/documents/:id/dablues-reports/:type', requireAuth, authenticated(async (req, res) => {
  try {
    const { id, type } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }
    if (type !== 'similarity' && type !== 'ai') {
      res.status(400).json({ error: 'Invalid report type.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }
    if (doc.status !== 'completed' || !doc.turnitin_submission_id) {
      res.status(409).json({ error: 'Reports are not available for this document.' });
      return;
    }

    const report = await new DabluesReportsClient().getReport(doc.turnitin_submission_id, type);
    const filename = sanitizeContentDispositionFilename(doc.filename);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}_ObiReport_${type}_Report.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(report);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to download the report.';
    res.status(500).json({ error: message });
  }
}));

// Upload document
app.post('/api/documents/upload', requireAuth, upload.single('file'), authenticated(async (req, res) => {
  let storagePath: string | null = null;
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }
    if (!['.pdf', '.docx'].includes(path.extname(req.file.originalname).toLowerCase())) {
      res.status(400).json({ error: 'ObiReport verification supports PDF and DOCX documents only.' });
      return;
    }

    const autoProcess = req.query.autoProcess === 'true';
    const extracted = await saveAndExtractDocument({
      userId: req.user.id,
      originalName: req.file.originalname,
      mimetype: req.file.mimetype,
      buffer: req.file.buffer,
    });
    storagePath = extracted.storagePath;

    const created = await createDocument({
      user_id: req.user.id,
      filename: extracted.safeOriginalName,
      file_size: req.file.size,
      word_count: extracted.wordCount,
      file_type: extracted.fileType,
      storage_path: extracted.storagePath,
      extracted_text: extracted.extractedText,
    });

    if (autoProcess) {
      const reservation = await reserveCreditAndStartProcessing(req.user.id, created.id);
      if (reservation.kind === 'insufficient_credits') {
        res.status(201).json({
          document: toDocumentDetail(created),
          processingStarted: false,
          requiresCredits: true,
          message: 'Document saved. Purchase credits to start verification.',
        });
        return;
      }
      if (reservation.kind !== 'started' || !reservation.document) {
        res.status(reservation.kind === 'not_found' ? 404 : 409).json({
          error: reservation.kind === 'not_found' ? 'Document not found.' : 'Document cannot be processed.',
        });
        return;
      }

      res.status(202).json({
        document: toDocumentDetail(reservation.document),
        processingStarted: true,
        message: 'Document uploaded and queued for processing.',
      });
      return;
    }

    res.status(201).json({
      document: toDocumentDetail(created),
      processingStarted: false,
      message: 'Document uploaded. Call /api/documents/:id/process to start verification.',
    });
  } catch (error) {
    if (storagePath) {
      await deleteStoredFile(req.user.id, storagePath).catch((cleanupError) => {
        console.error('Failed to clean up uploaded document after request failure:', cleanupError);
      });
    }
    if (error instanceof DocumentValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : 'Upload failed.';
    res.status(500).json({ error: message });
  }
}));

// Process document (trigger verification)
app.post('/api/documents/:id/process', requireAuth, authenticated(async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid document ID.' });
      return;
    }

    const doc = await getDocumentById(id, req.user.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    if ((doc.status !== 'pending' && doc.status !== 'failed') || doc.credit_reserved) {
      res.status(409).json({ error: 'Document is already queued, processing, or completed.' });
      return;
    }

    const reservation = await reserveCreditAndStartProcessing(req.user.id, id);
    if (reservation.kind === 'insufficient_credits') {
      res.status(402).json({ error: 'Insufficient credits.' });
      return;
    }
    if (reservation.kind !== 'started' || !reservation.document) {
      res.status(reservation.kind === 'not_found' ? 404 : 409).json({
        error: reservation.kind === 'not_found' ? 'Document not found.' : 'Document cannot be processed.',
      });
      return;
    }

    res.status(202).json({
      document: toDocumentDetail(reservation.document),
      processingStarted: true,
      message: 'Document queued for processing.',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to start processing.';
    res.status(500).json({ error: message });
  }
}));

// Dashboard stats
app.get('/api/dashboard/stats', requireAuth, authenticated(async (req, res) => {
  try {
    const stats = await getUserDashboardStats(req.user.id);
    res.json(stats);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to get stats.';
    res.status(500).json({ error: message });
  }
}));

// Payments
app.get('/api/payments/history', requireAuth, authenticated(async (req, res) => {
  try {
    const payments = await listPayments(req.user.id);
    res.json({ payments: payments.map(toPaymentRecord) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to get payment history.';
    res.status(500).json({ error: message });
  }
}));

app.post('/api/payments/reconcile-pending', requireAuth, authenticated(async (req, res) => {
  try {
    let updatedCount = 0;

    if (isSimulinkPayConfigured()) {
      const pendingPayments = await listPendingPaymentsWithGatewayId(req.user.id, 5);
      for (const pending of pendingPayments) {
        const gatewayId = Number(pending.simulinkpay_transaction_id);
        if (!Number.isSafeInteger(gatewayId) || gatewayId <= 0) {
          continue;
        }

        try {
          const gatewayPayment = await getPaymentStatus(gatewayId);
          if (
            gatewayPayment.currency !== pending.currency ||
            Math.round(gatewayPayment.amount * 100) !== pending.amount_cents
          ) {
            continue;
          }

          const mappedStatus = mapGatewayStatus(gatewayPayment.status);
          if (mappedStatus === 'pending') {
            continue;
          }

          const result = await reconcilePaymentWebhook({
            referenceOrExternalId: pending.reference,
            status: mappedStatus,
            transactionId: String(gatewayPayment.id),
            gatewayReference: gatewayPayment.receipt_number ?? undefined,
            metadata: { polledStatus: gatewayPayment },
          });

          if (result.found && !result.alreadyProcessed && result.payment) {
            updatedCount += 1;
            if (mappedStatus === 'completed') {
              await sendReceiptForCompletedPayment(result.payment);
            }
          }
        } catch (pollErr) {
          console.warn(`Pending payment status check failed for ${pending.id}:`, pollErr);
        }
      }
    }

    const payments = await listPayments(req.user.id);
    res.json({ payments: payments.map(toPaymentRecord), updatedCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to reconcile pending payments.';
    res.status(500).json({ error: message });
  }
}));

app.get('/api/payments/balance', requireAuth, authenticated(async (req, res) => {
  try {
    const credits = await getUserCredits(req.user.id);
    res.json({ credits });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to get balance.';
    res.status(500).json({ error: message });
  }
}));

app.post('/api/payments/initiate', requireAuth, authenticated(async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }

    const { packageId, customCredits, phoneNumber, documentId } = req.body as {
      packageId?: unknown;
      customCredits?: unknown;
      phoneNumber?: unknown;
      documentId?: unknown;
    };

    if (typeof packageId !== 'string' || typeof phoneNumber !== 'string' || !packageId || !phoneNumber) {
      res.status(400).json({ error: 'Package ID and phone number are required.' });
      return;
    }

    if (documentId !== undefined) {
      if (typeof documentId !== 'string' || !UUID_REGEX.test(documentId)) {
        res.status(400).json({ error: 'Invalid document ID.' });
        return;
      }
      const doc = await getDocumentById(documentId, req.user.id);
      if (!doc) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }
    }

    let purchase: { name: string; credits: number; amountKes: number };
    if (packageId === 'custom') {
      if (!isValidCustomCreditCount(customCredits)) {
        res.status(400).json({
          error: `Choose a whole number of credits between 1 and ${MAX_CUSTOM_CREDITS}.`,
        });
        return;
      }
      purchase = {
        name: 'Custom Credit Purchase',
        credits: customCredits,
        amountKes: getCustomCreditAmountKes(customCredits),
      };
    } else {
      if (customCredits !== undefined) {
        res.status(400).json({ error: 'Custom credits can only be used with the custom option.' });
        return;
      }
      const pkg = CREDIT_PACKAGES.find((p) => p.id === packageId);
      if (!pkg) {
        res.status(400).json({ error: 'Invalid package.' });
        return;
      }
      purchase = pkg;
    }

    const normalizedPhone = normalizeKenyanPhone(phoneNumber);
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Invalid Kenyan phone number format.' });
      return;
    }

    const reference = `OBI-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;

    const paymentRecord = await createPayment({
      user_id: req.user.id,
      document_id: typeof documentId === 'string' ? documentId : undefined,
      amount_cents: purchase.amountKes * 100,
      credits_purchased: purchase.credits,
      currency: 'KES',
      phone_number: normalizedPhone,
      reference,
      description: `${purchase.name} (${purchase.credits} ObiReport credits)`,
      status: 'pending',
    });

    if (!paymentRecord) {
      res.status(500).json({ error: 'Failed to create payment record.' });
      return;
    }

    let stk;
    try {
      stk = await initiateStkPush({
        amountKes: purchase.amountKes,
        phoneNumber: normalizedPhone,
        reference,
        description: paymentRecord.description || purchase.name,
        feeBearer: 'merchant',
        idempotencyKey: paymentRecord.id,
      });
    } catch (gatewayError) {
      const msg = gatewayError instanceof Error ? gatewayError.message : 'SimulinkPay STK Push failed.';
      await updatePayment(paymentRecord.id, { status: 'failed', metadata: { error: msg } }).catch((updateErr) => {
        console.error('Failed to mark failed payment:', updateErr);
      });

      if (gatewayError instanceof SimulinkPayError) {
        const mappedStatus = [402, 403, 422, 503].includes(gatewayError.statusCode)
          ? gatewayError.statusCode
          : 502;
        res.status(mappedStatus).json({ error: msg });
      } else {
        res.status(502).json({ error: msg });
      }
      return;
    }

    const updatedPayment = await attachGatewayTransaction(
      paymentRecord.id,
      String(stk.paymentId),
      stk.rawResponse
    );
    if (!updatedPayment) {
      res.status(500).json({
        error: 'STK push was sent, but the transaction record could not be updated. Check your payment history shortly.',
      });
      return;
    }

    res.status(201).json({
      payment: toPaymentRecord(updatedPayment),
      message: `M-Pesa STK push sent to +${normalizedPhone}. Confirm on your handset to receive ${purchase.credits} credits.`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to initiate payment.';
    res.status(500).json({ error: message });
  }
}));

app.post('/api/payments/callback', async (req: Request, res: Response) => {
  try {
    if (!isSimulinkPayConfigured()) {
      res.status(503).json({ error: 'Payment gateway webhook is not configured.' });
      return;
    }

    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const signature = req.header('x-simulinkpay-signature') || req.header('x-signature');

    if (!rawBody || !verifySimulinkPayWebhookSignature(rawBody, signature)) {
      res.status(401).json({ error: 'Invalid webhook signature.' });
      return;
    }

    let webhookEvent: SimulinkPayWebhookEvent;
    try {
      webhookEvent = parseSimulinkPayWebhook(rawBody.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'Invalid webhook payload.' });
      return;
    }

    const payment = webhookEvent.payment;
    const status = webhookEvent.type === 'payment.succeeded'
      ? 'completed'
      : webhookEvent.type === 'payment.failed'
        ? 'failed'
        : 'pending';

    const storedPayment =
      (payment.reference ? await getPaymentByReference(payment.reference) : null) ||
      (await getPaymentByGatewayId(String(payment.id)));

    if (!storedPayment) {
      res.status(404).json({ error: 'Referenced payment not found.' });
      return;
    }

    if (
      storedPayment.simulinkpay_transaction_id &&
      storedPayment.simulinkpay_transaction_id !== String(payment.id)
    ) {
      res.status(409).json({ error: 'Webhook transaction ID conflicts with stored payment.' });
      return;
    }

    if (
      payment.currency !== storedPayment.currency ||
      Math.round(payment.amount * 100) !== storedPayment.amount_cents
    ) {
      res.status(400).json({ error: 'Webhook amount or currency does not match the payment.' });
      return;
    }

    const result = await reconcilePaymentWebhook({
      referenceOrExternalId: storedPayment.reference,
      status,
      transactionId: String(payment.id),
      gatewayReference: payment.receipt_number ?? undefined,
      metadata: { webhookEvent },
    });

    if (!result.found) {
      res.status(404).json({ error: 'Referenced payment not found.' });
      return;
    }

    if (status === 'completed' && result.payment && !result.alreadyProcessed) {
      await sendReceiptForCompletedPayment(result.payment);
    }

    res.json({ received: true, status: result.payment?.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Webhook processing failed.';
    res.status(500).json({ error: message });
  }
});

// User profile
app.patch('/api/user/profile', requireAuth, authenticated(async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ error: 'Invalid request body.' });
      return;
    }

    const { fullName } = req.body as { fullName?: unknown };
    if (typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 100) {
      res.status(400).json({ error: 'Display name must be between 2 and 100 characters.' });
      return;
    }

    const updated = await updateUserDisplayName(req.user.id, fullName.trim());
    if (!updated) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    res.json({ user: toUserProfile(updated) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update profile.';
    res.status(500).json({ error: message });
  }
}));

app.delete('/api/user/account', requireAuth, authenticated(async (req, res) => {
  try {
    await deleteAuthUserAccount(req.user.id);
    res.json({ deleted: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to delete account.';
    res.status(500).json({ error: message });
  }
}));

// Admin: process pending documents (for cron)
app.post('/api/admin/process-pending', async (req: Request, res: Response) => {
  try {
    const authHeader = req.header('authorization') || '';
    const cronSecret = process.env.CRON_SECRET?.trim();

    if (!cronSecret || !timingSafeEqualString(authHeader, `Bearer ${cronSecret}`)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const processed = await processPendingDocuments();
    res.json({ processed });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to process pending documents.';
    res.status(500).json({ error: message });
  }
});

// Unknown API routes must return JSON 404 rather than SPA index.html
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((error: unknown, _req: Request, res: Response, next: (err?: unknown) => void) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'File exceeds the 50 MB upload limit.' });
      return;
    }
    res.status(400).json({ error: `Upload rejected: ${error.message}` });
    return;
  }
  if (error instanceof SyntaxError && 'body' in error) {
    res.status(400).json({ error: 'Malformed JSON request body.' });
    return;
  }
  next(error);
});

// Serve frontend
async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(import.meta.dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(
        express.static(distPath, {
          maxAge: '1y',
          immutable: true,
          setHeaders: (res, filePath) => {
            if (filePath.endsWith('index.html')) {
              res.setHeader('Cache-Control', 'no-cache');
            }
          },
        })
      );
      app.get('*', (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`ObiReport server listening on http://0.0.0.0:${PORT}`);
  });

  const stopWorker = startDocumentWorker();
  let shuttingDown = false;

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Stopping ObiReport server...');

    void stopWorker().finally(() => {
      httpServer.close((error) => {
        if (error) {
          console.error('Error while closing the HTTP server:', error);
          process.exitCode = 1;
        }
      });
      httpServer.closeIdleConnections?.();
    });
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void startServer();
