-- Fix fn_reconcile_internal_transfers so composite UPI transaction_reference
-- strings (e.g. 'UPI/CR/633068077747/Mr R Saran/IDIB/...') match plain 12-digit
-- RRN references ('633068077747') on the counterpart bank statement.

CREATE OR REPLACE FUNCTION public.fn_reconcile_internal_transfers(
  p_user_id text,
  p_lookback_days integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_calling_user text;
  v_calling_role text;
  v_pair RECORD;
  v_matched_count integer := 0;
  v_cleaned_expenses integer := 0;
  v_cleaned_income integer := 0;
  v_transfer_id uuid;
BEGIN
  v_calling_user := auth.uid()::text;
  v_calling_role := public.fn_get_caller_role();

  IF v_calling_role = 'anon' THEN
    RAISE EXCEPTION 'Unauthorized: Anonymous callers are barred from running transfer reconciliation'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided for transfer reconciliation'
      USING ERRCODE = '22023';
  END IF;

  IF v_calling_role <> 'service_role' THEN
    IF v_calling_user IS NULL OR trim(v_calling_user) = '' THEN
      RAISE EXCEPTION 'Unauthorized: Authenticated identity missing for transfer reconciliation'
        USING ERRCODE = '42501';
    END IF;
    IF v_calling_user <> p_user_id THEN
      RAISE EXCEPTION 'Forbidden: Cannot reconcile transfers for user (%)' , p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  FOR v_pair IN
    SELECT DISTINCT ON (d.id)
      d.id AS debit_id,
      d.account_id AS from_acc_id,
      d.transaction_date AS transfer_date,
      d.amount AS amount,
      coalesce(nullif(d.currency, ''), 'INR') AS currency,
      d.original_narration AS debit_narration,
      c.id AS credit_id,
      c.account_id AS to_acc_id,
      c.original_narration AS credit_narration,
      abs(d.transaction_date - c.transaction_date) AS days_diff
    FROM public.canonical_transactions d
    JOIN public.canonical_transactions c
      ON  c.user_id = d.user_id
      AND c.account_id <> d.account_id
      AND coalesce(nullif(c.currency, ''), 'INR') = coalesce(nullif(d.currency, ''), 'INR')
      AND c.direction = 'CREDIT'
      AND c.amount = d.amount
      AND abs(d.transaction_date - c.transaction_date) <= 3
      AND c.transfer_counterpart_id IS NULL
    WHERE d.user_id = p_user_id
      AND d.direction = 'DEBIT'
      AND d.transfer_counterpart_id IS NULL
      AND d.transaction_date >= current_date - (greatest(1, least(3650, coalesce(p_lookback_days, 60))) || ' days')::interval
      AND NOT (
        d.transaction_reference IS NOT NULL
        AND c.transaction_reference IS NOT NULL
        AND length(regexp_replace(upper(trim(d.transaction_reference)), '[^A-Z0-9]', '', 'g')) >= 6
        AND length(regexp_replace(upper(trim(c.transaction_reference)), '[^A-Z0-9]', '', 'g')) >= 6
        AND regexp_replace(upper(trim(d.transaction_reference)), '[^A-Z0-9]', '', 'g')
            <> regexp_replace(upper(trim(c.transaction_reference)), '[^A-Z0-9]', '', 'g')
        AND coalesce(substring(upper(d.transaction_reference) from '\y([0-9]{10,16})\y'), '')
            <> coalesce(substring(upper(c.transaction_reference) from '\y([0-9]{10,16})\y'), '__NO_MATCH__')
      )
      AND (
        (d.transaction_reference IS NOT NULL AND c.transaction_reference IS NOT NULL
          AND length(trim(d.transaction_reference)) >= 6
          AND d.transaction_reference = c.transaction_reference)
        OR
        (
          coalesce(substring(upper(coalesce(d.transaction_reference, '') || ' ' || coalesce(d.original_narration, '')) from '\y([0-9]{10,16})\y'), '') <> ''
          AND substring(upper(coalesce(d.transaction_reference, '') || ' ' || coalesce(d.original_narration, '')) from '\y([0-9]{10,16})\y')
              = substring(upper(coalesce(c.transaction_reference, '') || ' ' || coalesce(c.original_narration, '')) from '\y([0-9]{10,16})\y')
        )
        OR
        d.original_narration ~* '\y(SELF TRANSFER|OWN A/?C|TO OWN ACCOUNT|INTERNAL TRANSFER|CC BILL PAY|CREDIT CARD PAYMENT|AUTOSWEEP|SWEEP TRANSFER)\y'
        OR
        c.original_narration ~* '\y(SELF TRANSFER|OWN A/?C|FROM OWN ACCOUNT|INTERNAL TRANSFER|CC BILL PAY|CREDIT CARD PAYMENT|AUTOSWEEP|SWEEP TRANSFER)\y'
        OR
        (
          d.original_narration ~* '\y(TRANSFER|TRF|SWEEP|NEFT|RTGS|IMPS|SELF|OWN A/?C|TO A/?C|FROM A/?C)\y'
          AND
          c.original_narration ~* '\y(TRANSFER|TRF|SWEEP|NEFT|RTGS|IMPS|SELF|OWN A/?C|TO A/?C|FROM A/?C)\y'
        )
      )
    ORDER BY d.id, abs(d.transaction_date - c.transaction_date) ASC
  LOOP
    UPDATE public.canonical_transactions
    SET is_transfer = true,
        transfer_counterpart_id = v_pair.credit_id,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_pair.debit_id
      AND user_id = p_user_id
      AND transfer_counterpart_id IS NULL;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    UPDATE public.canonical_transactions
    SET is_transfer = true,
        transfer_counterpart_id = v_pair.debit_id,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_pair.credit_id
      AND user_id = p_user_id
      AND transfer_counterpart_id IS NULL;

    IF NOT FOUND THEN
      UPDATE public.canonical_transactions
      SET is_transfer = false,
          transfer_counterpart_id = NULL
      WHERE id = v_pair.debit_id;
      CONTINUE;
    END IF;

    INSERT INTO public.transfers (
      user_id, from_account_id, to_account_id, amount, currency,
      transfer_date, notes, canonical_transfer_id
    ) VALUES (
      p_user_id, v_pair.from_acc_id, v_pair.to_acc_id, v_pair.amount, v_pair.currency,
      v_pair.transfer_date,
      'Reconciled statement transfer (' || v_pair.days_diff || 'd settlement window)',
      v_pair.debit_id
    )
    ON CONFLICT (user_id, canonical_transfer_id) WHERE canonical_transfer_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_transfer_id;

    DELETE FROM public.expenses
    WHERE user_id = p_user_id AND canonical_transaction_id = v_pair.debit_id;
    IF FOUND THEN
      v_cleaned_expenses := v_cleaned_expenses + 1;
    END IF;

    DELETE FROM public.income
    WHERE user_id = p_user_id AND canonical_transaction_id = v_pair.credit_id;
    IF FOUND THEN
      v_cleaned_income := v_cleaned_income + 1;
    END IF;

    v_matched_count := v_matched_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', p_user_id,
    'transfers_reconciled', v_matched_count,
    'expenses_cleaned', v_cleaned_expenses,
    'income_cleaned', v_cleaned_income
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_reconcile_internal_transfers(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_reconcile_internal_transfers(text, integer) TO authenticated, service_role;
