-- ObiReport Supabase schema and server-only RPCs.
-- Apply to a development project first and review existing data before migration.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY CONSTRAINT users_auth_user_fkey REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT UNIQUE NOT NULL,
    full_name TEXT,
    avatar_url TEXT,
    provider TEXT NOT NULL DEFAULT 'email',
    provider_id TEXT,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    file_size BIGINT NOT NULL CHECK (file_size > 0 AND file_size <= 52428800),
    word_count INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
    file_type TEXT NOT NULL CHECK (file_type IN ('pdf', 'docx', 'txt')),
    storage_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    extracted_text TEXT,
    engine TEXT CHECK (engine IN ('turnitin_api', 'forensic_ai')),
    similarity_score NUMERIC(5,2) CHECK (similarity_score BETWEEN 0 AND 100),
    ai_score NUMERIC(5,2) CHECK (ai_score BETWEEN 0 AND 100),
    report_summary TEXT,
    report_details JSONB,
    turnitin_submission_id TEXT,
    turnitin_report_url TEXT,
    error_message TEXT,
    credit_reserved BOOLEAN NOT NULL DEFAULT FALSE,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    processing_started_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    document_id UUID REFERENCES public.documents(id) ON DELETE SET NULL,
    reference TEXT NOT NULL UNIQUE,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    credits_purchased INTEGER NOT NULL CHECK (credits_purchased > 0),
    currency TEXT NOT NULL DEFAULT 'KES',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'failed', 'refunded')),
    simulinkpay_transaction_id TEXT,
    simulinkpay_reference TEXT,
    phone_number TEXT,
    description TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

-- Add fields introduced by this migration when these tables already exist.
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS word_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS credit_reserved BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS reference TEXT;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS simulinkpay_reference TEXT;

UPDATE public.payments
SET reference = 'LEGACY-' || id::TEXT
WHERE reference IS NULL;

ALTER TABLE public.payments ALTER COLUMN reference SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_reference ON public.payments(reference);

CREATE INDEX IF NOT EXISTS idx_documents_user_created ON public.documents(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_status_created ON public.documents(status, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON public.payments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status ON public.payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_gateway_reference ON public.payments(simulinkpay_reference);

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own profile" ON public.users;
CREATE POLICY "Users can view own profile" ON public.users
    FOR SELECT TO authenticated USING ((SELECT auth.uid()) = id);

DROP POLICY IF EXISTS "Users can update own profile" ON public.users;
DROP POLICY IF EXISTS "Users can view own documents" ON public.documents;
CREATE POLICY "Users can view own documents" ON public.documents
    FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can insert own documents" ON public.documents;
DROP POLICY IF EXISTS "Users can update own documents" ON public.documents;
DROP POLICY IF EXISTS "Users can delete own documents" ON public.documents;
DROP POLICY IF EXISTS "Users can view own payments" ON public.payments;
CREATE POLICY "Users can view own payments" ON public.payments
    FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can insert own payments" ON public.payments;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'documents',
    'documents',
    FALSE,
    52428800,
    ARRAY[
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'text/plain'
    ]
)
ON CONFLICT (id) DO UPDATE
SET public = FALSE,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Users can upload own documents" ON storage.objects;
CREATE POLICY "Users can upload own documents" ON storage.objects
    FOR INSERT TO authenticated WITH CHECK (
        bucket_id = 'documents'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::TEXT
    );

DROP POLICY IF EXISTS "Users can view own documents" ON storage.objects;
CREATE POLICY "Users can view own documents" ON storage.objects
    FOR SELECT TO authenticated USING (
        bucket_id = 'documents'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::TEXT
    );

DROP POLICY IF EXISTS "Users can delete own documents" ON storage.objects;
CREATE POLICY "Users can delete own documents" ON storage.objects
    FOR DELETE TO authenticated USING (
        bucket_id = 'documents'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::TEXT
    );

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_set_updated_at ON public.users;
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS documents_set_updated_at ON public.documents;
CREATE TRIGGER documents_set_updated_at BEFORE UPDATE ON public.documents
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS payments_set_updated_at ON public.payments;
CREATE TRIGGER payments_set_updated_at BEFORE UPDATE ON public.payments
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.sync_auth_user_profile()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.users (
        id,
        email,
        full_name,
        avatar_url,
        provider,
        email_verified
    )
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data ->> 'full_name', NEW.raw_user_meta_data ->> 'name'),
        NEW.raw_user_meta_data ->> 'avatar_url',
        COALESCE(NEW.raw_app_meta_data ->> 'provider', 'email'),
        NEW.email_confirmed_at IS NOT NULL
    )
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = COALESCE(NULLIF(BTRIM(public.users.full_name), ''), EXCLUDED.full_name),
        avatar_url = COALESCE(NULLIF(BTRIM(public.users.avatar_url), ''), EXCLUDED.avatar_url),
        provider = EXCLUDED.provider,
        email_verified = EXCLUDED.email_verified,
        updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS auth_user_profile_sync ON auth.users;
CREATE TRIGGER auth_user_profile_sync
    AFTER INSERT OR UPDATE ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.sync_auth_user_profile();

CREATE OR REPLACE FUNCTION public.add_credits(p_user_id UUID, p_credits INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_credits INTEGER;
BEGIN
    IF p_credits <= 0 THEN
        RAISE EXCEPTION 'Credits to add must be positive';
    END IF;

    UPDATE public.users
    SET credits = credits + p_credits
    WHERE id = p_user_id
    RETURNING credits INTO v_credits;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'User profile not found';
    END IF;

    RETURN v_credits;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_credit_and_start_processing(
    p_user_id UUID,
    p_document_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_document public.documents%ROWTYPE;
    v_credits INTEGER;
BEGIN
    SELECT * INTO v_document
    FROM public.documents
    WHERE id = p_document_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN JSONB_BUILD_OBJECT('kind', 'not_found');
    END IF;

    IF v_document.status NOT IN ('pending', 'failed') OR v_document.credit_reserved THEN
        RETURN JSONB_BUILD_OBJECT('kind', 'not_processable');
    END IF;

    UPDATE public.users
    SET credits = credits - 1
    WHERE id = p_user_id AND credits > 0
    RETURNING credits INTO v_credits;

    IF NOT FOUND THEN
        RETURN JSONB_BUILD_OBJECT('kind', 'insufficient_credits');
    END IF;

    UPDATE public.documents
    SET status = 'pending',
        credit_reserved = TRUE,
        attempt_count = 0,
        processing_started_at = NULL,
        error_message = NULL,
        completed_at = NULL
    WHERE id = p_document_id AND user_id = p_user_id
    RETURNING * INTO v_document;

    RETURN JSONB_BUILD_OBJECT('kind', 'started', 'document', TO_JSONB(v_document));
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_pending_documents(
    p_limit INTEGER DEFAULT 1,
    p_max_attempts INTEGER DEFAULT 3,
    p_stale_minutes INTEGER DEFAULT 30
)
RETURNS SETOF public.documents
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    WITH exhausted AS (
        UPDATE public.documents
        SET status = 'failed',
            credit_reserved = FALSE,
            processing_started_at = NULL,
            error_message = 'Processing stopped after repeated worker interruptions.',
            updated_at = NOW()
        WHERE status = 'processing'
          AND credit_reserved
          AND attempt_count >= p_max_attempts
          AND processing_started_at < NOW() - MAKE_INTERVAL(mins => p_stale_minutes)
        RETURNING user_id
    ),
    refunds AS (
        SELECT user_id, COUNT(*)::INTEGER AS credit_count
        FROM exhausted
        GROUP BY user_id
    )
    UPDATE public.users AS u
    SET credits = u.credits + refunds.credit_count,
        updated_at = NOW()
    FROM refunds
    WHERE u.id = refunds.user_id;

    RETURN QUERY
    WITH candidates AS (
        SELECT id
        FROM public.documents
        WHERE credit_reserved
          AND (
              status = 'pending'
              OR (
                  status = 'processing'
                  AND attempt_count < p_max_attempts
                  AND processing_started_at < NOW() - MAKE_INTERVAL(mins => p_stale_minutes)
              )
          )
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT GREATEST(1, LEAST(p_limit, 10))
    )
    UPDATE public.documents AS d
    SET status = 'processing',
        attempt_count = d.attempt_count + 1,
        processing_started_at = NOW(),
        updated_at = NOW()
    FROM candidates
    WHERE d.id = candidates.id
    RETURNING d.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_document_job_failure(
    p_user_id UUID,
    p_document_id UUID,
    p_error_message TEXT,
    p_max_attempts INTEGER DEFAULT 3
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_document public.documents%ROWTYPE;
BEGIN
    SELECT * INTO v_document
    FROM public.documents
    WHERE id = p_document_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND OR v_document.status <> 'processing' OR NOT v_document.credit_reserved THEN
        RETURN 'ignored';
    END IF;

    IF v_document.attempt_count < p_max_attempts THEN
        UPDATE public.documents
        SET status = 'pending',
            processing_started_at = NULL,
            error_message = LEFT(p_error_message, 2000),
            updated_at = NOW()
        WHERE id = p_document_id;
        RETURN 'retrying';
    END IF;

    UPDATE public.documents
    SET status = 'failed',
        credit_reserved = FALSE,
        processing_started_at = NULL,
        error_message = LEFT(p_error_message, 2000),
        updated_at = NOW()
    WHERE id = p_document_id;

    UPDATE public.users
    SET credits = credits + 1
    WHERE id = p_user_id;

    RETURN 'failed';
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_document_job(
    p_user_id UUID,
    p_document_id UUID,
    p_engine TEXT,
    p_similarity_score NUMERIC,
    p_ai_score NUMERIC,
    p_report_summary TEXT,
    p_report_details JSONB,
    p_turnitin_submission_id TEXT DEFAULT NULL,
    p_turnitin_report_url TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.documents
    SET status = 'completed',
        credit_reserved = FALSE,
        processing_started_at = NULL,
        engine = p_engine,
        similarity_score = p_similarity_score,
        ai_score = p_ai_score,
        report_summary = p_report_summary,
        report_details = p_report_details,
        turnitin_submission_id = p_turnitin_submission_id,
        turnitin_report_url = p_turnitin_report_url,
        error_message = NULL,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE id = p_document_id
      AND user_id = p_user_id
      AND status = 'processing'
      AND credit_reserved;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Document is not reserved for processing';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_payment_webhook(
    p_reference TEXT,
    p_status TEXT,
    p_transaction_id TEXT DEFAULT NULL,
    p_gateway_reference TEXT DEFAULT NULL,
    p_metadata JSONB DEFAULT '{}'::JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_payment public.payments%ROWTYPE;
BEGIN
    IF p_status NOT IN ('pending', 'completed', 'failed') THEN
        RAISE EXCEPTION 'Unsupported payment status';
    END IF;

    SELECT * INTO v_payment
    FROM public.payments
    WHERE reference = p_reference
       OR id::TEXT = p_reference
       OR simulinkpay_transaction_id = p_reference
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN JSONB_BUILD_OBJECT('found', FALSE, 'alreadyProcessed', FALSE, 'payment', NULL);
    END IF;

    IF v_payment.status IN ('completed', 'refunded')
       OR (v_payment.status = 'failed' AND p_status = 'failed') THEN
        RETURN JSONB_BUILD_OBJECT('found', TRUE, 'alreadyProcessed', TRUE, 'payment', TO_JSONB(v_payment));
    END IF;

    IF p_status = 'completed' THEN
        UPDATE public.payments
        SET status = 'completed',
            simulinkpay_transaction_id = COALESCE(p_transaction_id, simulinkpay_transaction_id),
            simulinkpay_reference = COALESCE(p_gateway_reference, simulinkpay_reference),
            metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_metadata, '{}'::JSONB),
            completed_at = NOW(),
            updated_at = NOW()
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        UPDATE public.users
        SET credits = credits + v_payment.credits_purchased
        WHERE id = v_payment.user_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Payment owner profile not found';
        END IF;
    ELSIF p_status = 'failed' AND v_payment.status = 'pending' THEN
        UPDATE public.payments
        SET status = 'failed',
            simulinkpay_transaction_id = COALESCE(p_transaction_id, simulinkpay_transaction_id),
            simulinkpay_reference = COALESCE(p_gateway_reference, simulinkpay_reference),
            metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_metadata, '{}'::JSONB),
            updated_at = NOW()
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;
    ELSE
        UPDATE public.payments
        SET simulinkpay_transaction_id = COALESCE(p_transaction_id, simulinkpay_transaction_id),
            simulinkpay_reference = COALESCE(p_gateway_reference, simulinkpay_reference),
            metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_metadata, '{}'::JSONB),
            updated_at = NOW()
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;
    END IF;

    RETURN JSONB_BUILD_OBJECT('found', TRUE, 'alreadyProcessed', FALSE, 'payment', TO_JSONB(v_payment));
END;
$$;

REVOKE ALL ON FUNCTION public.sync_auth_user_profile() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.add_credits(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_credit_and_start_processing(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_pending_documents(INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_document_job_failure(UUID, UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_document_job(UUID, UUID, TEXT, NUMERIC, NUMERIC, TEXT, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_payment_webhook(TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.add_credits(UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_credit_and_start_processing(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_pending_documents(INTEGER, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.handle_document_job_failure(UUID, UUID, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_document_job(UUID, UUID, TEXT, NUMERIC, NUMERIC, TEXT, JSONB, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_payment_webhook(TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;
