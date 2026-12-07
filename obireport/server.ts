import './src/load-env.ts';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import {
  createDocument,
  deleteDocument,
  getUserDashboardStats,
  getDocumentById,
  listDocuments,
  reserveCreditAndStartProcessing,
} from './src/db/supabase.ts';
import {
  createPayment,
  listPayments,
  reconcilePaymentWebhook,
  attachGatewayTransaction,
  getPaymentByReference,
  getPaymentByGatewayId,
  getUserCredits,
  updatePayment,
} from './src/db/supabase.ts';
import { updateUserDisplayName } from './src/db/supabase.ts';
import { toDocumentDetail, toDocumentSummary, toPaymentRecord, toUserProfile } from './src/db/mappers.ts';
import { authenticated, requireAuth } from './src/middleware/auth.ts';
import { sendPaymentReceiptEmail } from './src/services/email.ts';
import { isTurnitinConfigured } from './src/services/analyzer.ts';
import {
  deleteStoredFile,
  MAX_FILE_SIZE_BYTES,
  saveAndExtractDocument,
} from './src/services/extraction.ts';
import { generateReportPdfBuffer } from './src/services/pdfExport.ts';
import { processPendingDocuments, startDocumentWorker } from './src/queue/processor.ts';
import {
  CREDIT_PACKAGES,
  initiateStkPush,
  isSimulinkPayConfigured,
  normalizeKenyanPhone,
  verifySimulinkPayWebhookSignature,
  parseSimulinkPayWebhook,
  SimulinkPayWebhookEvent,
  SimulinkPayError,
} from './src/services/simulinkpay.ts';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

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
    turnitinConfigured: isTurnitinConfigured(),
    simulinkpayConfigured: isSimulinkPayConfigured(),
    packages: CREDIT_PACKAGES.map((creditPackage) => ({
      ...creditPackage,
      amountCents: creditPackage.amountKes * 100,
    })),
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
        turnitinConfigured: isTurnitinConfigured(),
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
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
    const status = req.query.status as string;
    const search = req.query.search as string;
    const sortBy = req.query.sortBy as string;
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
      totalPages: Math.ceil(result.total / limit),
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

    const pdfBuffer = await generateReportPdfBuffer({
      filename: doc.filename,
      similarityScore: doc.similarity_score || 0,
      aiScore: doc.ai_score || 0,
      reportSummary: doc.report_summary || '',
      reportDetails: doc.report_details as Record<string, unknown> || {},
      engine: doc.engine || 'forensic_ai',
      turnitinReportUrl: doc.turnitin_report_url || undefined,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="obireport-${doc.filename.replace(/\.[^/.]+$/, '')}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to export PDF.';
    res.status(500).json({ error: message });
  }
}));

// Upload document
app.post('/api/documents/upload', requireAuth, upload.single('file'), authenticated(async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }

    const autoProcess = req.query.autoProcess === 'true';
    const extracted = await saveAndExtractDocument({
      userId: req.user.id,
      originalName: req.file.originalname,
      mimetype: req.file.mimetype,
      buffer: req.file.buffer,
    });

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

    if (doc.status !== 'pending' && doc.status !== 'failed') {
      res.status(409).json({ error: 'Document is already processing or completed.' });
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
    const { packageId, phoneNumber } = req.body as { packageId?: string; phoneNumber?: string };

    if (!packageId || !phoneNumber) {
      res.status(400).json({ error: 'Package ID and phone number are required.' });
      return;
    }

    const pkg = CREDIT_PACKAGES.find((p) => p.id === packageId);
    if (!pkg) {
      res.status(400).json({ error: 'Invalid package.' });
      return;
    }

    const normalizedPhone = normalizeKenyanPhone(phoneNumber);
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Invalid Kenyan phone number format.' });
      return;
    }

    const reference = `OBI-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;

    const paymentRecord = await createPayment({
      user_id: req.user.id,
      amount_cents: pkg.amountKes * 100,
      credits_purchased: pkg.credits,
      currency: 'KES',
      phone_number: normalizedPhone,
      reference,
      description: `${pkg.name} (${pkg.credits} ObiReport credits)`,
      status: 'pending',
    });

    if (!paymentRecord) {
      res.status(500).json({ error: 'Failed to create payment record.' });
      return;
    }

    try {
      const stk = await initiateStkPush({
        amountKes: pkg.amountKes,
        phoneNumber: normalizedPhone,
        reference,
        description: paymentRecord.description || pkg.name,
        feeBearer: 'merchant',
      });

      const updatedPayment = await attachGatewayTransaction(paymentRecord.id, String(stk.paymentId), stk.rawResponse);
      if (!updatedPayment) {
        throw new Error('Payment was initiated but its gateway transaction could not be recorded.');
      }

      res.status(201).json({
        payment: toPaymentRecord(updatedPayment),
        message: `M-Pesa STK push sent to +${normalizedPhone}. Confirm on your handset to receive ${pkg.credits} credits.`,
      });
    } catch (gatewayError) {
      const msg = gatewayError instanceof Error ? gatewayError.message : 'SimulinkPay STK Push failed.';
      await updatePayment(paymentRecord.id, { status: 'failed', metadata: { error: msg } });

      if (gatewayError instanceof SimulinkPayError) {
        if (gatewayError.statusCode === 402) {
          res.status(402).json({ error: msg });
        } else if (gatewayError.statusCode === 422) {
          res.status(422).json({ error: msg });
        } else if (gatewayError.statusCode === 403) {
          res.status(403).json({ error: msg });
        } else if (gatewayError.statusCode === 503) {
          res.status(503).json({ error: msg });
        } else {
          res.status(502).json({ error: msg });
        }
      } else {
        res.status(502).json({ error: msg });
      }
    }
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
      webhookEvent = parseSimulinkPayWebhook(rawBody.toString());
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
      try {
        const { supabaseAdmin } = await import('./src/lib/supabase.ts');
        const { data: user } = await supabaseAdmin
          .from('users')
          .select('email, full_name')
          .eq('id', result.payment?.user_id)
          .single();

        if (user?.email) {
          await sendPaymentReceiptEmail(
            user.email,
            user.full_name ?? null,
            result.payment.description || 'Credit Purchase',
            result.payment.credits_purchased,
            result.payment.amount_cents / 100,
            result.payment.simulinkpay_reference || result.payment.reference
          );
        }
      } catch (emailError) {
        console.warn('Failed to send payment receipt email:', emailError);
      }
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
    const { fullName } = req.body as { fullName?: string };

    if (fullName && (typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 100)) {
      res.status(400).json({ error: 'Display name must be between 2 and 100 characters.' });
      return;
    }

    const updated = await updateUserDisplayName(req.user.id, fullName?.trim() || '');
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

// Admin: process pending documents (for cron)
app.post('/api/admin/process-pending', async (req: Request, res: Response) => {
  try {
    const authHeader = req.header('authorization');
    const cronSecret = process.env.CRON_SECRET?.trim();

    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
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

// Serve frontend
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`ObiReport server listening on http://0.0.0.0:${PORT}`);
  });

  const stopWorker = startDocumentWorker();
  const shutdown = () => {
    stopWorker();
    console.log('Stopping ObiReport server.');
    httpServer.close((error) => {
      if (error) {
        console.error('Error while closing the HTTP server:', error);
        process.exitCode = 1;
      }
    });
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void startServer();