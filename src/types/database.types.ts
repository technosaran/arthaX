export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.2"
  }
  public: {
    Tables: {
      accounts: {
        Row: {
          annual_fee: number | null
          apr_pct: number | null
          archived_at: string | null
          balance: number
          billing_cycle_day: number | null
          classification: string
          created_at: string
          credit_limit: number | null
          currency: string
          fee_waiver_spend: number | null
          id: string
          is_active: boolean
          last_four: string | null
          late_fee: number | null
          min_due_floor: number | null
          min_due_pct: number | null
          name: string
          nominee_name: string | null
          nominee_relation: string | null
          payment_due_day: number | null
          reward_point_value_inr: number | null
          reward_points: number | null
          type: string
          updated_at: string
          user_id: string
          utilization_alert_pct: number | null
        }
        ComputedFields: never
        Insert: {
          annual_fee?: number | null
          apr_pct?: number | null
          archived_at?: string | null
          balance?: number
          billing_cycle_day?: number | null
          classification?: string
          created_at?: string
          credit_limit?: number | null
          currency?: string
          fee_waiver_spend?: number | null
          id?: string
          is_active?: boolean
          last_four?: string | null
          late_fee?: number | null
          min_due_floor?: number | null
          min_due_pct?: number | null
          name: string
          nominee_name?: string | null
          nominee_relation?: string | null
          payment_due_day?: number | null
          reward_point_value_inr?: number | null
          reward_points?: number | null
          type: string
          updated_at?: string
          user_id: string
          utilization_alert_pct?: number | null
        }
        Update: {
          annual_fee?: number | null
          apr_pct?: number | null
          archived_at?: string | null
          balance?: number
          billing_cycle_day?: number | null
          classification?: string
          created_at?: string
          credit_limit?: number | null
          currency?: string
          fee_waiver_spend?: number | null
          id?: string
          is_active?: boolean
          last_four?: string | null
          late_fee?: number | null
          min_due_floor?: number | null
          min_due_pct?: number | null
          name?: string
          nominee_name?: string | null
          nominee_relation?: string | null
          payment_due_day?: number | null
          reward_point_value_inr?: number | null
          reward_points?: number | null
          type?: string
          updated_at?: string
          user_id?: string
          utilization_alert_pct?: number | null
        }
        Relationships: []
      }
      ai_copilot_messages: {
        Row: {
          content: string
          created_at: string
          id: string
          mode: string | null
          role: string
          simulation: Json | null
          sources: NonNullable<Json>
          thread_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          content: string
          created_at?: string
          id?: string
          mode?: string | null
          role: string
          simulation?: Json | null
          sources?: NonNullable<Json>
          thread_id: string
          user_id?: string
        }
        Update: {
          content?: string
          created_at?: string
          id?: string
          mode?: string | null
          role?: string
          simulation?: Json | null
          sources?: NonNullable<Json>
          thread_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ai_copilot_messages_thread_id_fkey"
            columns: ["thread_id"]
            isOneToOne: false
            referencedRelation: "ai_copilot_threads"
            referencedColumns: ["id"]
          },
        ]
      }
      ai_copilot_threads: {
        Row: {
          created_at: string
          id: string
          title: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          title?: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          created_at?: string
          id?: string
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      automation_jobs: {
        Row: {
          checkpoint: Json | null
          completed_at: string | null
          created_at: string
          error_message: string | null
          id: string
          job_type: string
          retry_count: number
          started_at: string | null
          stats: Json | null
          status: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          checkpoint?: Json | null
          completed_at?: string | null
          created_at?: string
          error_message?: string | null
          id?: string
          job_type: string
          retry_count?: number
          started_at?: string | null
          stats?: Json | null
          status?: string
          user_id: string
        }
        Update: {
          checkpoint?: Json | null
          completed_at?: string | null
          created_at?: string
          error_message?: string | null
          id?: string
          job_type?: string
          retry_count?: number
          started_at?: string | null
          stats?: Json | null
          status?: string
          user_id?: string
        }
        Relationships: []
      }
      bank_statements: {
        Row: {
          account_id: string | null
          bank_name: string
          closing_balance: number
          created_at: string
          file_hash: string
          file_name: string
          id: string
          opening_balance: number
          parser_version: string
          period_end: string
          period_start: string
          raw_metadata: Json | null
          reconciliation_error: string | null
          reconciliation_status: string
          statement_source: string
          total_credits: number
          total_debits: number
          transaction_count: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          bank_name: string
          closing_balance: number
          created_at?: string
          file_hash: string
          file_name: string
          id?: string
          opening_balance: number
          parser_version?: string
          period_end: string
          period_start: string
          raw_metadata?: Json | null
          reconciliation_error?: string | null
          reconciliation_status?: string
          statement_source?: string
          total_credits?: number
          total_debits?: number
          transaction_count?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          bank_name?: string
          closing_balance?: number
          created_at?: string
          file_hash?: string
          file_name?: string
          id?: string
          opening_balance?: number
          parser_version?: string
          period_end?: string
          period_start?: string
          raw_metadata?: Json | null
          reconciliation_error?: string | null
          reconciliation_status?: string
          statement_source?: string
          total_credits?: number
          total_debits?: number
          transaction_count?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bank_statements_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      binance_integrations: {
        Row: {
          api_key: string
          api_secret: string
          auto_sync: boolean
          created_at: string
          id: string
          is_active: boolean
          last_synced_at: string | null
          sync_error: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          api_key: string
          api_secret: string
          auto_sync?: boolean
          created_at?: string
          id?: string
          is_active?: boolean
          last_synced_at?: string | null
          sync_error?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          api_key?: string
          api_secret?: string
          auto_sync?: boolean
          created_at?: string
          id?: string
          is_active?: boolean
          last_synced_at?: string | null
          sync_error?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      bond_holdings: {
        Row: {
          avg_buy_price: number
          bond_type: string
          coupon_frequency: string
          coupon_rate: number
          created_at: string
          credit_rating: string | null
          current_price: number | null
          demat_account: string
          demat_account_id: string | null
          demat_broker: string
          face_value: number
          id: string
          invested_amount: number
          isin: string
          issue_date: string | null
          issuer_name: string
          last_statement_date: string | null
          last_synced_at: string | null
          maturity_date: string
          name: string
          next_coupon_date: string | null
          nominee_name: string | null
          nominee_relation: string | null
          notes: string | null
          order_reference: string | null
          platform: string
          quantity: number
          rating_agency: string | null
          seniority: string
          source: string
          tax_status: string
          updated_at: string
          user_id: string
          ytm: number | null
        }
        ComputedFields: never
        Insert: {
          avg_buy_price?: number
          bond_type?: string
          coupon_frequency?: string
          coupon_rate?: number
          created_at?: string
          credit_rating?: string | null
          current_price?: number | null
          demat_account?: string
          demat_account_id?: string | null
          demat_broker?: string
          face_value?: number
          id?: string
          invested_amount?: number
          isin: string
          issue_date?: string | null
          issuer_name: string
          last_statement_date?: string | null
          last_synced_at?: string | null
          maturity_date: string
          name: string
          next_coupon_date?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          order_reference?: string | null
          platform?: string
          quantity?: number
          rating_agency?: string | null
          seniority?: string
          source?: string
          tax_status?: string
          updated_at?: string
          user_id: string
          ytm?: number | null
        }
        Update: {
          avg_buy_price?: number
          bond_type?: string
          coupon_frequency?: string
          coupon_rate?: number
          created_at?: string
          credit_rating?: string | null
          current_price?: number | null
          demat_account?: string
          demat_account_id?: string | null
          demat_broker?: string
          face_value?: number
          id?: string
          invested_amount?: number
          isin?: string
          issue_date?: string | null
          issuer_name?: string
          last_statement_date?: string | null
          last_synced_at?: string | null
          maturity_date?: string
          name?: string
          next_coupon_date?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          order_reference?: string | null
          platform?: string
          quantity?: number
          rating_agency?: string | null
          seniority?: string
          source?: string
          tax_status?: string
          updated_at?: string
          user_id?: string
          ytm?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "bond_holdings_demat_account_id_fkey"
            columns: ["demat_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      bond_transactions: {
        Row: {
          amount: number
          created_at: string
          dedup_hash: string | null
          demat_account: string
          demat_account_id: string | null
          holding_id: string | null
          id: string
          isin: string
          notes: string | null
          platform: string
          price: number
          quantity: number
          source: string
          statement_id: string | null
          transaction_date: string
          type: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount?: number
          created_at?: string
          dedup_hash?: string | null
          demat_account?: string
          demat_account_id?: string | null
          holding_id?: string | null
          id?: string
          isin: string
          notes?: string | null
          platform?: string
          price?: number
          quantity?: number
          source?: string
          statement_id?: string | null
          transaction_date?: string
          type: string
          user_id: string
        }
        Update: {
          amount?: number
          created_at?: string
          dedup_hash?: string | null
          demat_account?: string
          demat_account_id?: string | null
          holding_id?: string | null
          id?: string
          isin?: string
          notes?: string | null
          platform?: string
          price?: number
          quantity?: number
          source?: string
          statement_id?: string | null
          transaction_date?: string
          type?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bond_transactions_demat_account_id_fkey"
            columns: ["demat_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bond_transactions_holding_id_fkey"
            columns: ["holding_id"]
            isOneToOne: false
            referencedRelation: "bond_holdings"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bond_transactions_statement_id_fkey"
            columns: ["statement_id"]
            isOneToOne: false
            referencedRelation: "investment_statements"
            referencedColumns: ["id"]
          },
        ]
      }
      budgets: {
        Row: {
          alert_threshold: number
          amount: number
          category: string
          created_at: string
          id: string
          month_year: string
          notes: string | null
          period: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          alert_threshold?: number
          amount?: number
          category: string
          created_at?: string
          id?: string
          month_year?: string
          notes?: string | null
          period?: string
          user_id: string
        }
        Update: {
          alert_threshold?: number
          amount?: number
          category?: string
          created_at?: string
          id?: string
          month_year?: string
          notes?: string | null
          period?: string
          user_id?: string
        }
        Relationships: []
      }
      bullion_holdings: {
        Row: {
          account_id: string | null
          buy_price_per_gram: number
          cert_id: string | null
          created_at: string
          id: string
          item_type: string
          making_charges: number
          metal: string
          name: string
          notes: string | null
          purchase_date: string
          purity: string
          purity_percentage: number
          quantity: number
          storage_location: string
          tax_gst: number
          total_buy_price: number
          updated_at: string
          user_id: string
          weight_grams: number
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          buy_price_per_gram: number
          cert_id?: string | null
          created_at?: string
          id?: string
          item_type?: string
          making_charges?: number
          metal: string
          name: string
          notes?: string | null
          purchase_date?: string
          purity: string
          purity_percentage?: number
          quantity?: number
          storage_location?: string
          tax_gst?: number
          total_buy_price: number
          updated_at?: string
          user_id: string
          weight_grams: number
        }
        Update: {
          account_id?: string | null
          buy_price_per_gram?: number
          cert_id?: string | null
          created_at?: string
          id?: string
          item_type?: string
          making_charges?: number
          metal?: string
          name?: string
          notes?: string | null
          purchase_date?: string
          purity?: string
          purity_percentage?: number
          quantity?: number
          storage_location?: string
          tax_gst?: number
          total_buy_price?: number
          updated_at?: string
          user_id?: string
          weight_grams?: number
        }
        Relationships: [
          {
            foreignKeyName: "bullion_holdings_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      bullion_transactions: {
        Row: {
          created_at: string
          holding_id: string | null
          id: string
          making_charges: number
          metal: string
          notes: string | null
          price_per_gram: number
          tax_gst: number
          total_amount: number
          transaction_date: string
          type: string
          user_id: string
          weight_grams: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          holding_id?: string | null
          id?: string
          making_charges?: number
          metal: string
          notes?: string | null
          price_per_gram: number
          tax_gst?: number
          total_amount: number
          transaction_date?: string
          type: string
          user_id: string
          weight_grams: number
        }
        Update: {
          created_at?: string
          holding_id?: string | null
          id?: string
          making_charges?: number
          metal?: string
          notes?: string | null
          price_per_gram?: number
          tax_gst?: number
          total_amount?: number
          transaction_date?: string
          type?: string
          user_id?: string
          weight_grams?: number
        }
        Relationships: [
          {
            foreignKeyName: "bullion_transactions_holding_id_fkey"
            columns: ["holding_id"]
            isOneToOne: false
            referencedRelation: "bullion_holdings"
            referencedColumns: ["id"]
          },
        ]
      }
      calculation_audit_logs: {
        Row: {
          calculation_id: string
          calculation_type: string
          created_at: string
          error: string | null
          execution_time_ms: number
          id: string
          result_summary: NonNullable<Json>
          status: string
          user_id: string
          version: string
        }
        ComputedFields: never
        Insert: {
          calculation_id: string
          calculation_type: string
          created_at?: string
          error?: string | null
          execution_time_ms?: number
          id?: string
          result_summary?: NonNullable<Json>
          status: string
          user_id: string
          version: string
        }
        Update: {
          calculation_id?: string
          calculation_type?: string
          created_at?: string
          error?: string | null
          execution_time_ms?: number
          id?: string
          result_summary?: NonNullable<Json>
          status?: string
          user_id?: string
          version?: string
        }
        Relationships: []
      }
      canonical_transactions: {
        Row: {
          account_id: string | null
          amount: number
          category: string
          channel: string
          classification_confidence: number
          classification_reason: string | null
          counterparty_identifier: string | null
          counterparty_name: string | null
          created_at: string
          currency: string
          dedup_hash: string
          direction: string
          id: string
          is_transfer: boolean
          is_verified: boolean
          merchant_category: string | null
          merchant_name: string | null
          normalized_narration: string
          original_narration: string
          raw_data: Json | null
          statement_id: string | null
          transaction_date: string
          transaction_reference: string | null
          transaction_type: string
          transfer_counterpart_id: string | null
          updated_at: string
          user_id: string
          user_overridden: boolean
          value_date: string | null
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          amount: number
          category?: string
          channel?: string
          classification_confidence?: number
          classification_reason?: string | null
          counterparty_identifier?: string | null
          counterparty_name?: string | null
          created_at?: string
          currency?: string
          dedup_hash: string
          direction: string
          id?: string
          is_transfer?: boolean
          is_verified?: boolean
          merchant_category?: string | null
          merchant_name?: string | null
          normalized_narration: string
          original_narration: string
          raw_data?: Json | null
          statement_id?: string | null
          transaction_date: string
          transaction_reference?: string | null
          transaction_type?: string
          transfer_counterpart_id?: string | null
          updated_at?: string
          user_id: string
          user_overridden?: boolean
          value_date?: string | null
        }
        Update: {
          account_id?: string | null
          amount?: number
          category?: string
          channel?: string
          classification_confidence?: number
          classification_reason?: string | null
          counterparty_identifier?: string | null
          counterparty_name?: string | null
          created_at?: string
          currency?: string
          dedup_hash?: string
          direction?: string
          id?: string
          is_transfer?: boolean
          is_verified?: boolean
          merchant_category?: string | null
          merchant_name?: string | null
          normalized_narration?: string
          original_narration?: string
          raw_data?: Json | null
          statement_id?: string | null
          transaction_date?: string
          transaction_reference?: string | null
          transaction_type?: string
          transfer_counterpart_id?: string | null
          updated_at?: string
          user_id?: string
          user_overridden?: boolean
          value_date?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "canonical_transactions_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "canonical_transactions_statement_id_fkey"
            columns: ["statement_id"]
            isOneToOne: false
            referencedRelation: "bank_statements"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "canonical_transactions_transfer_counterpart_id_fkey"
            columns: ["transfer_counterpart_id"]
            isOneToOne: false
            referencedRelation: "canonical_transactions"
            referencedColumns: ["id"]
          },
        ]
      }
      cron_execution_locks: {
        Row: {
          attempt_count: number
          completed_at: string | null
          created_at: string
          dedup_key: string
          error_message: string | null
          id: string
          job_name: string
          lease_expires_at: string
          run_id: string
          schedule_slot: string
          started_at: string
          status: string
          summary: NonNullable<Json>
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          attempt_count?: number
          completed_at?: string | null
          created_at?: string
          dedup_key: string
          error_message?: string | null
          id?: string
          job_name: string
          lease_expires_at: string
          run_id: string
          schedule_slot: string
          started_at?: string
          status?: string
          summary?: NonNullable<Json>
          updated_at?: string
        }
        Update: {
          attempt_count?: number
          completed_at?: string | null
          created_at?: string
          dedup_key?: string
          error_message?: string | null
          id?: string
          job_name?: string
          lease_expires_at?: string
          run_id?: string
          schedule_slot?: string
          started_at?: string
          status?: string
          summary?: NonNullable<Json>
          updated_at?: string
        }
        Relationships: []
      }
      crypto_holdings: {
        Row: {
          asset: string
          change_24h: number
          created_at: string
          current_price_usd: number
          free_amount: number
          id: string
          last_synced_at: string
          locked_amount: number
          name: string
          total_quantity: number
          total_value_usd: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          asset: string
          change_24h?: number
          created_at?: string
          current_price_usd?: number
          free_amount?: number
          id?: string
          last_synced_at?: string
          locked_amount?: number
          name?: string
          total_quantity?: number
          total_value_usd?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          asset?: string
          change_24h?: number
          created_at?: string
          current_price_usd?: number
          free_amount?: number
          id?: string
          last_synced_at?: string
          locked_amount?: number
          name?: string
          total_quantity?: number
          total_value_usd?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      crypto_trades: {
        Row: {
          commission: number
          commission_asset: string
          created_at: string
          executed_at: string
          id: string
          is_buyer: boolean
          is_maker: boolean
          order_id: number
          price: number
          qty: number
          quote_qty: number
          side: string
          symbol: string
          trade_id: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          commission?: number
          commission_asset?: string
          created_at?: string
          executed_at: string
          id?: string
          is_buyer: boolean
          is_maker?: boolean
          order_id: number
          price?: number
          qty?: number
          quote_qty?: number
          side: string
          symbol: string
          trade_id: number
          user_id: string
        }
        Update: {
          commission?: number
          commission_asset?: string
          created_at?: string
          executed_at?: string
          id?: string
          is_buyer?: boolean
          is_maker?: boolean
          order_id?: number
          price?: number
          qty?: number
          quote_qty?: number
          side?: string
          symbol?: string
          trade_id?: number
          user_id?: string
        }
        Relationships: []
      }
      expenses: {
        Row: {
          account_id: string | null
          amount: number
          canonical_transaction_id: string | null
          category: string
          created_at: string
          currency: string
          excluded_from_cashflow: boolean
          expense_date: string
          id: string
          notes: string | null
          provenance_metadata: Json | null
          recurring_rule_id: string | null
          refund_amount: number
          refund_income_id: string | null
          source_statement_id: string | null
          source_type: string
          splits: Json | null
          tags: string[]
          title: string
          transaction_type: string
          transfer_id: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          amount?: number
          canonical_transaction_id?: string | null
          category?: string
          created_at?: string
          currency?: string
          excluded_from_cashflow?: boolean
          expense_date?: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          recurring_rule_id?: string | null
          refund_amount?: number
          refund_income_id?: string | null
          source_statement_id?: string | null
          source_type?: string
          splits?: Json | null
          tags?: string[]
          title: string
          transaction_type?: string
          transfer_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          amount?: number
          canonical_transaction_id?: string | null
          category?: string
          created_at?: string
          currency?: string
          excluded_from_cashflow?: boolean
          expense_date?: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          recurring_rule_id?: string | null
          refund_amount?: number
          refund_income_id?: string | null
          source_statement_id?: string | null
          source_type?: string
          splits?: Json | null
          tags?: string[]
          title?: string
          transaction_type?: string
          transfer_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "expenses_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "expenses_canonical_transaction_id_fkey"
            columns: ["canonical_transaction_id"]
            isOneToOne: false
            referencedRelation: "canonical_transactions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "expenses_source_statement_id_fkey"
            columns: ["source_statement_id"]
            isOneToOne: false
            referencedRelation: "bank_statements"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "fk_expenses_refund_income_id"
            columns: ["refund_income_id"]
            isOneToOne: false
            referencedRelation: "income"
            referencedColumns: ["id"]
          },
        ]
      }
      family_emergency_vault: {
        Row: {
          contact_number: string | null
          created_at: string
          id: string
          notes: string | null
          provider_or_name: string
          reference_number: string | null
          title: string
          type: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          contact_number?: string | null
          created_at?: string
          id?: string
          notes?: string | null
          provider_or_name: string
          reference_number?: string | null
          title: string
          type?: string
          user_id: string
        }
        Update: {
          contact_number?: string | null
          created_at?: string
          id?: string
          notes?: string | null
          provider_or_name?: string
          reference_number?: string | null
          title?: string
          type?: string
          user_id?: string
        }
        Relationships: []
      }
      family_goals: {
        Row: {
          assigned_members: Json | null
          category: string
          created_at: string
          current_amount: number
          icon: string
          id: string
          linked_account_ids: string[]
          monthly_sip: number
          notes: string | null
          priority: string
          status: string
          target_amount: number
          target_date: string | null
          title: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          assigned_members?: Json | null
          category?: string
          created_at?: string
          current_amount?: number
          icon?: string
          id?: string
          linked_account_ids?: string[]
          monthly_sip?: number
          notes?: string | null
          priority?: string
          status?: string
          target_amount?: number
          target_date?: string | null
          title: string
          user_id: string
        }
        Update: {
          assigned_members?: Json | null
          category?: string
          created_at?: string
          current_amount?: number
          icon?: string
          id?: string
          linked_account_ids?: string[]
          monthly_sip?: number
          notes?: string | null
          priority?: string
          status?: string
          target_amount?: number
          target_date?: string | null
          title?: string
          user_id?: string
        }
        Relationships: []
      }
      family_members: {
        Row: {
          aliases: string[]
          avatar_color: string
          created_at: string
          current_spending: number
          email: string | null
          id: string
          monthly_allowance: number
          name: string
          notes: string | null
          phone: string | null
          relationship: string
          role: string
          telegram_chat_id: string | null
          telegram_username: string | null
          upi_vpa: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          aliases?: string[]
          avatar_color?: string
          created_at?: string
          current_spending?: number
          email?: string | null
          id?: string
          monthly_allowance?: number
          name: string
          notes?: string | null
          phone?: string | null
          relationship?: string
          role?: string
          telegram_chat_id?: string | null
          telegram_username?: string | null
          upi_vpa?: string | null
          user_id: string
        }
        Update: {
          aliases?: string[]
          avatar_color?: string
          created_at?: string
          current_spending?: number
          email?: string | null
          id?: string
          monthly_allowance?: number
          name?: string
          notes?: string | null
          phone?: string | null
          relationship?: string
          role?: string
          telegram_chat_id?: string | null
          telegram_username?: string | null
          upi_vpa?: string | null
          user_id?: string
        }
        Relationships: []
      }
      family_responsibilities: {
        Row: {
          amount: number
          assigned_to: string | null
          category: string
          created_at: string
          due_date: string | null
          frequency: string
          id: string
          is_completed: boolean
          notes: string | null
          title: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount?: number
          assigned_to?: string | null
          category?: string
          created_at?: string
          due_date?: string | null
          frequency?: string
          id?: string
          is_completed?: boolean
          notes?: string | null
          title: string
          user_id: string
        }
        Update: {
          amount?: number
          assigned_to?: string | null
          category?: string
          created_at?: string
          due_date?: string | null
          frequency?: string
          id?: string
          is_completed?: boolean
          notes?: string | null
          title?: string
          user_id?: string
        }
        Relationships: []
      }
      financial_audit_logs: {
        Row: {
          action: string
          created_at: string
          delta_amount: number | null
          entity_id: string
          entity_type: string
          id: string
          new_state: Json | null
          old_state: Json | null
          performed_by: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action: string
          created_at?: string
          delta_amount?: number | null
          entity_id: string
          entity_type: string
          id?: string
          new_state?: Json | null
          old_state?: Json | null
          performed_by?: string
          user_id: string
        }
        Update: {
          action?: string
          created_at?: string
          delta_amount?: number | null
          entity_id?: string
          entity_type?: string
          id?: string
          new_state?: Json | null
          old_state?: Json | null
          performed_by?: string
          user_id?: string
        }
        Relationships: []
      }
      financial_document_vault: {
        Row: {
          created_at: string
          document_date: string | null
          document_type: string
          expiry_date: string | null
          file_name: string | null
          file_size_bytes: number | null
          financial_year: string | null
          id: string
          issuer_or_counterparty: string
          linked_entity_id: string | null
          linked_entity_type: string | null
          mime_type: string | null
          nominee_or_beneficiary: string | null
          notes: string | null
          parent_document_id: string | null
          retention_until: string | null
          sha256_hash: string | null
          storage_path: string | null
          tags: string[]
          title: string
          updated_at: string
          user_id: string
          version: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          document_date?: string | null
          document_type: string
          expiry_date?: string | null
          file_name?: string | null
          file_size_bytes?: number | null
          financial_year?: string | null
          id?: string
          issuer_or_counterparty?: string
          linked_entity_id?: string | null
          linked_entity_type?: string | null
          mime_type?: string | null
          nominee_or_beneficiary?: string | null
          notes?: string | null
          parent_document_id?: string | null
          retention_until?: string | null
          sha256_hash?: string | null
          storage_path?: string | null
          tags?: string[]
          title: string
          updated_at?: string
          user_id?: string
          version?: number
        }
        Update: {
          created_at?: string
          document_date?: string | null
          document_type?: string
          expiry_date?: string | null
          file_name?: string | null
          file_size_bytes?: number | null
          financial_year?: string | null
          id?: string
          issuer_or_counterparty?: string
          linked_entity_id?: string | null
          linked_entity_type?: string | null
          mime_type?: string | null
          nominee_or_beneficiary?: string | null
          notes?: string | null
          parent_document_id?: string | null
          retention_until?: string | null
          sha256_hash?: string | null
          storage_path?: string | null
          tags?: string[]
          title?: string
          updated_at?: string
          user_id?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "financial_document_vault_parent_document_id_fkey"
            columns: ["parent_document_id"]
            isOneToOne: false
            referencedRelation: "financial_document_vault"
            referencedColumns: ["id"]
          },
        ]
      }
      financial_life_events: {
        Row: {
          created_at: string
          down_payment: number
          estimated_cost: number
          event_type: string
          funding_source: string
          id: string
          linked_goal_id: string | null
          linked_loan_account_id: string | null
          notes: string | null
          priority: string
          status: string
          target_date: string
          title: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          down_payment?: number
          estimated_cost: number
          event_type: string
          funding_source?: string
          id?: string
          linked_goal_id?: string | null
          linked_loan_account_id?: string | null
          notes?: string | null
          priority?: string
          status?: string
          target_date: string
          title: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          created_at?: string
          down_payment?: number
          estimated_cost?: number
          event_type?: string
          funding_source?: string
          id?: string
          linked_goal_id?: string | null
          linked_loan_account_id?: string | null
          notes?: string | null
          priority?: string
          status?: string
          target_date?: string
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "fk_financial_life_events_goal"
            columns: ["linked_goal_id"]
            isOneToOne: false
            referencedRelation: "family_goals"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "fk_financial_life_events_loan_account"
            columns: ["linked_loan_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      fixed_deposits: {
        Row: {
          auto_renew: boolean
          bank_name: string
          compounding_frequency: string
          created_at: string
          deposit_name: string
          id: string
          interest_rate_pct: number
          linked_account_id: string | null
          maturity_amount: number | null
          maturity_date: string
          nominee_name: string | null
          nominee_relation: string | null
          notes: string | null
          payout_method: string
          premature_penalty_pct: number
          principal_amount: number
          start_date: string
          status: string
          tds_deducted: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          auto_renew?: boolean
          bank_name: string
          compounding_frequency?: string
          created_at?: string
          deposit_name?: string
          id?: string
          interest_rate_pct: number
          linked_account_id?: string | null
          maturity_amount?: number | null
          maturity_date: string
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          payout_method?: string
          premature_penalty_pct?: number
          principal_amount: number
          start_date: string
          status?: string
          tds_deducted?: number
          updated_at?: string
          user_id?: string
        }
        Update: {
          auto_renew?: boolean
          bank_name?: string
          compounding_frequency?: string
          created_at?: string
          deposit_name?: string
          id?: string
          interest_rate_pct?: number
          linked_account_id?: string | null
          maturity_amount?: number | null
          maturity_date?: string
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          payout_method?: string
          premature_penalty_pct?: number
          principal_amount?: number
          start_date?: string
          status?: string
          tds_deducted?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "fixed_deposits_linked_account_id_fkey"
            columns: ["linked_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      fno_executions: {
        Row: {
          action: string
          allocated_entry_charges: number
          brokerage: number
          created_at: string
          exchange_charges: number
          executed_at: string
          execution_id: string
          expiry_date: string
          gross_pnl: number
          gst: number
          id: string
          instrument_type: string
          net_pnl: number
          notes: string | null
          position_id: string
          price: number
          quantity: number
          sebi_charges: number
          side: string
          source: string
          stamp_duty: number
          strike_price: number | null
          stt: number
          symbol: string
          total_charges: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action: string
          allocated_entry_charges?: number
          brokerage?: number
          created_at?: string
          exchange_charges?: number
          executed_at?: string
          execution_id: string
          expiry_date: string
          gross_pnl?: number
          gst?: number
          id?: string
          instrument_type: string
          net_pnl?: number
          notes?: string | null
          position_id: string
          price: number
          quantity: number
          sebi_charges?: number
          side: string
          source?: string
          stamp_duty?: number
          strike_price?: number | null
          stt?: number
          symbol: string
          total_charges?: number
          user_id: string
        }
        Update: {
          action?: string
          allocated_entry_charges?: number
          brokerage?: number
          created_at?: string
          exchange_charges?: number
          executed_at?: string
          execution_id?: string
          expiry_date?: string
          gross_pnl?: number
          gst?: number
          id?: string
          instrument_type?: string
          net_pnl?: number
          notes?: string | null
          position_id?: string
          price?: number
          quantity?: number
          sebi_charges?: number
          side?: string
          source?: string
          stamp_duty?: number
          strike_price?: number | null
          stt?: number
          symbol?: string
          total_charges?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "fno_executions_position_id_fkey"
            columns: ["position_id"]
            isOneToOne: false
            referencedRelation: "fno_positions"
            referencedColumns: ["id"]
          },
        ]
      }
      fno_positions: {
        Row: {
          account_id: string | null
          avg_price: number
          broker_contract_symbol: string | null
          broker_greeks: Json | null
          broker_margin: number | null
          closed_quantity: number
          created_at: string
          exit_date: string | null
          exit_price: number | null
          expiry_date: string
          external_position_key: string | null
          id: string
          implied_volatility: number | null
          instrument_type: string
          lot_size: number
          lots: number
          ltp: number | null
          margin_source: string
          notes: string | null
          original_quantity: number | null
          product: string
          quantity: number
          realized_pnl: number
          side: string
          status: string
          stop_loss: number | null
          strategy_name: string | null
          strike_price: number | null
          symbol: string
          target_price: number | null
          underlying_spot: number | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          avg_price?: number
          broker_contract_symbol?: string | null
          broker_greeks?: Json | null
          broker_margin?: number | null
          closed_quantity?: number
          created_at?: string
          exit_date?: string | null
          exit_price?: number | null
          expiry_date: string
          external_position_key?: string | null
          id?: string
          implied_volatility?: number | null
          instrument_type: string
          lot_size?: number
          lots?: number
          ltp?: number | null
          margin_source?: string
          notes?: string | null
          original_quantity?: number | null
          product?: string
          quantity: number
          realized_pnl?: number
          side: string
          status?: string
          stop_loss?: number | null
          strategy_name?: string | null
          strike_price?: number | null
          symbol: string
          target_price?: number | null
          underlying_spot?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          avg_price?: number
          broker_contract_symbol?: string | null
          broker_greeks?: Json | null
          broker_margin?: number | null
          closed_quantity?: number
          created_at?: string
          exit_date?: string | null
          exit_price?: number | null
          expiry_date?: string
          external_position_key?: string | null
          id?: string
          implied_volatility?: number | null
          instrument_type?: string
          lot_size?: number
          lots?: number
          ltp?: number | null
          margin_source?: string
          notes?: string | null
          original_quantity?: number | null
          product?: string
          quantity?: number
          realized_pnl?: number
          side?: string
          status?: string
          stop_loss?: number | null
          strategy_name?: string | null
          strike_price?: number | null
          symbol?: string
          target_price?: number | null
          underlying_spot?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "fno_positions_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      fno_trades: {
        Row: {
          action: string
          allocated_entry_charges: number
          brokerage: number | null
          created_at: string
          exchange_charges: number | null
          execution_id: string | null
          expiry_date: string
          gross_pnl: number | null
          gst: number | null
          id: string
          instrument_type: string
          notes: string | null
          pnl: number | null
          position_id: string | null
          price: number
          quantity: number
          sebi_charges: number
          side: string
          stamp_duty: number
          strike_price: number | null
          stt: number | null
          symbol: string
          trade_date: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action?: string
          allocated_entry_charges?: number
          brokerage?: number | null
          created_at?: string
          exchange_charges?: number | null
          execution_id?: string | null
          expiry_date: string
          gross_pnl?: number | null
          gst?: number | null
          id?: string
          instrument_type: string
          notes?: string | null
          pnl?: number | null
          position_id?: string | null
          price: number
          quantity: number
          sebi_charges?: number
          side: string
          stamp_duty?: number
          strike_price?: number | null
          stt?: number | null
          symbol: string
          trade_date?: string
          user_id: string
        }
        Update: {
          action?: string
          allocated_entry_charges?: number
          brokerage?: number | null
          created_at?: string
          exchange_charges?: number | null
          execution_id?: string | null
          expiry_date?: string
          gross_pnl?: number | null
          gst?: number | null
          id?: string
          instrument_type?: string
          notes?: string | null
          pnl?: number | null
          position_id?: string | null
          price?: number
          quantity?: number
          sebi_charges?: number
          side?: string
          stamp_duty?: number
          strike_price?: number | null
          stt?: number | null
          symbol?: string
          trade_date?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "fno_trades_position_id_fkey"
            columns: ["position_id"]
            isOneToOne: false
            referencedRelation: "fno_positions"
            referencedColumns: ["id"]
          },
        ]
      }
      forex_positions: {
        Row: {
          base_currency: string
          broker: string | null
          created_at: string
          current_rate: number | null
          direction: string
          entry_rate: number
          exit_date: string | null
          exit_rate: number | null
          id: string
          margin_currency: string
          margin_used: number
          market_type: string
          notes: string | null
          opened_at: string
          pair: string
          quote_currency: string
          realized_pnl: number | null
          realized_pnl_currency: string | null
          status: string
          units: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          base_currency: string
          broker?: string | null
          created_at?: string
          current_rate?: number | null
          direction: string
          entry_rate: number
          exit_date?: string | null
          exit_rate?: number | null
          id?: string
          margin_currency?: string
          margin_used?: number
          market_type?: string
          notes?: string | null
          opened_at: string
          pair: string
          quote_currency: string
          realized_pnl?: number | null
          realized_pnl_currency?: string | null
          status?: string
          units: number
          updated_at?: string
          user_id: string
        }
        Update: {
          base_currency?: string
          broker?: string | null
          created_at?: string
          current_rate?: number | null
          direction?: string
          entry_rate?: number
          exit_date?: string | null
          exit_rate?: number | null
          id?: string
          margin_currency?: string
          margin_used?: number
          market_type?: string
          notes?: string | null
          opened_at?: string
          pair?: string
          quote_currency?: string
          realized_pnl?: number | null
          realized_pnl_currency?: string | null
          status?: string
          units?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      forex_trades: {
        Row: {
          action: string
          broker: string | null
          created_at: string
          fee_currency: string
          fees: number
          id: string
          notes: string | null
          pair: string
          pnl: number
          pnl_currency: string
          position_id: string | null
          rate: number
          side: string
          trade_date: string
          units: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action?: string
          broker?: string | null
          created_at?: string
          fee_currency?: string
          fees?: number
          id?: string
          notes?: string | null
          pair: string
          pnl?: number
          pnl_currency?: string
          position_id?: string | null
          rate: number
          side: string
          trade_date: string
          units: number
          user_id: string
        }
        Update: {
          action?: string
          broker?: string | null
          created_at?: string
          fee_currency?: string
          fees?: number
          id?: string
          notes?: string | null
          pair?: string
          pnl?: number
          pnl_currency?: string
          position_id?: string | null
          rate?: number
          side?: string
          trade_date?: string
          units?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "forex_trades_position_id_fkey"
            columns: ["position_id"]
            isOneToOne: false
            referencedRelation: "forex_positions"
            referencedColumns: ["id"]
          },
        ]
      }
      gmail_integrations: {
        Row: {
          access_token_encrypted: string | null
          auto_sync_enabled: boolean
          created_at: string
          email_address: string
          error_details: string | null
          id: string
          last_cas_sync_at: string | null
          last_history_id: string | null
          last_sync_at: string | null
          refresh_token_encrypted: string | null
          scope: string | null
          sync_status: string | null
          token_expiry: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          access_token_encrypted?: string | null
          auto_sync_enabled?: boolean
          created_at?: string
          email_address: string
          error_details?: string | null
          id?: string
          last_cas_sync_at?: string | null
          last_history_id?: string | null
          last_sync_at?: string | null
          refresh_token_encrypted?: string | null
          scope?: string | null
          sync_status?: string | null
          token_expiry?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          access_token_encrypted?: string | null
          auto_sync_enabled?: boolean
          created_at?: string
          email_address?: string
          error_details?: string | null
          id?: string
          last_cas_sync_at?: string | null
          last_history_id?: string | null
          last_sync_at?: string | null
          refresh_token_encrypted?: string | null
          scope?: string | null
          sync_status?: string | null
          token_expiry?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      idempotency_keys: {
        Row: {
          created_at: string
          id: string
          idempotency_key: string
          locked_until: string
          operation_type: string
          request_fingerprint: string
          response_body: Json | null
          response_status: number | null
          status: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          idempotency_key: string
          locked_until: string
          operation_type: string
          request_fingerprint: string
          response_body?: Json | null
          response_status?: number | null
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          idempotency_key?: string
          locked_until?: string
          operation_type?: string
          request_fingerprint?: string
          response_body?: Json | null
          response_status?: number | null
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      in_app_notifications: {
        Row: {
          action_tab: string | null
          category: string
          created_at: string
          dedup_key: string
          id: string
          is_dismissed: boolean
          is_read: boolean
          message: string
          read_at: string | null
          severity: string
          source_entity_id: string | null
          source_entity_type: string | null
          title: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action_tab?: string | null
          category: string
          created_at?: string
          dedup_key: string
          id?: string
          is_dismissed?: boolean
          is_read?: boolean
          message: string
          read_at?: string | null
          severity?: string
          source_entity_id?: string | null
          source_entity_type?: string | null
          title: string
          user_id?: string
        }
        Update: {
          action_tab?: string | null
          category?: string
          created_at?: string
          dedup_key?: string
          id?: string
          is_dismissed?: boolean
          is_read?: boolean
          message?: string
          read_at?: string | null
          severity?: string
          source_entity_id?: string | null
          source_entity_type?: string | null
          title?: string
          user_id?: string
        }
        Relationships: []
      }
      income: {
        Row: {
          account_id: string | null
          amount: number
          canonical_transaction_id: string | null
          category: string
          created_at: string
          currency: string
          frequency: string
          id: string
          notes: string | null
          provenance_metadata: Json | null
          received_date: string
          recurring_rule_id: string | null
          source_statement_id: string | null
          source_type: string
          tags: string[]
          title: string
          transaction_type: string
          transfer_id: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          amount?: number
          canonical_transaction_id?: string | null
          category?: string
          created_at?: string
          currency?: string
          frequency?: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          received_date?: string
          recurring_rule_id?: string | null
          source_statement_id?: string | null
          source_type?: string
          tags?: string[]
          title: string
          transaction_type?: string
          transfer_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          amount?: number
          canonical_transaction_id?: string | null
          category?: string
          created_at?: string
          currency?: string
          frequency?: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          received_date?: string
          recurring_rule_id?: string | null
          source_statement_id?: string | null
          source_type?: string
          tags?: string[]
          title?: string
          transaction_type?: string
          transfer_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "income_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "income_canonical_transaction_id_fkey"
            columns: ["canonical_transaction_id"]
            isOneToOne: false
            referencedRelation: "canonical_transactions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "income_source_statement_id_fkey"
            columns: ["source_statement_id"]
            isOneToOne: false
            referencedRelation: "bank_statements"
            referencedColumns: ["id"]
          },
        ]
      }
      insurance_policies: {
        Row: {
          coverage_amount: number
          created_at: string
          document_url: string | null
          id: string
          is_active: boolean
          nominee_name: string | null
          nominee_relation: string | null
          nominee_share_pct: number | null
          policy_name: string
          policy_number_masked: string | null
          policy_type: string
          premium_amount: number
          premium_frequency: string
          provider: string
          renewal_date: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          coverage_amount?: number
          created_at?: string
          document_url?: string | null
          id?: string
          is_active?: boolean
          nominee_name?: string | null
          nominee_relation?: string | null
          nominee_share_pct?: number | null
          policy_name: string
          policy_number_masked?: string | null
          policy_type?: string
          premium_amount?: number
          premium_frequency?: string
          provider?: string
          renewal_date?: string | null
          updated_at?: string
          user_id?: string
        }
        Update: {
          coverage_amount?: number
          created_at?: string
          document_url?: string | null
          id?: string
          is_active?: boolean
          nominee_name?: string | null
          nominee_relation?: string | null
          nominee_share_pct?: number | null
          policy_name?: string
          policy_number_masked?: string | null
          policy_type?: string
          premium_amount?: number
          premium_frequency?: string
          provider?: string
          renewal_date?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      investment_journal_entries: {
        Row: {
          asset_class: string
          created_at: string
          entry_price: number
          exit_conditions: string
          expected_annual_return_pct: number
          id: string
          invested_amount: number
          outcome_notes: string | null
          purchase_reason: string
          review_date: string | null
          risk_assumptions: string
          status: string
          symbol_or_scheme: string
          target_horizon_months: number
          thesis: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          asset_class: string
          created_at?: string
          entry_price?: number
          exit_conditions?: string
          expected_annual_return_pct?: number
          id?: string
          invested_amount?: number
          outcome_notes?: string | null
          purchase_reason?: string
          review_date?: string | null
          risk_assumptions?: string
          status?: string
          symbol_or_scheme: string
          target_horizon_months?: number
          thesis: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          asset_class?: string
          created_at?: string
          entry_price?: number
          exit_conditions?: string
          expected_annual_return_pct?: number
          id?: string
          invested_amount?: number
          outcome_notes?: string | null
          purchase_reason?: string
          review_date?: string | null
          risk_assumptions?: string
          status?: string
          symbol_or_scheme?: string
          target_horizon_months?: number
          thesis?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      investment_statements: {
        Row: {
          approval_note: string | null
          approved_at: string | null
          approved_by: string | null
          completeness_status: string
          conflict_details: Json | null
          created_at: string
          file_hash: string
          file_name: string
          holdings_count: number
          id: string
          identity_verification_status: string
          import_status: string
          parsing_status: string
          period_end: string | null
          period_start: string | null
          quarantined_payload: Json | null
          raw_metadata: NonNullable<Json>
          reconciliation_status: string
          source_type: string
          statement_date: string | null
          status: string
          transactions_count: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          approval_note?: string | null
          approved_at?: string | null
          approved_by?: string | null
          completeness_status?: string
          conflict_details?: Json | null
          created_at?: string
          file_hash: string
          file_name: string
          holdings_count?: number
          id?: string
          identity_verification_status?: string
          import_status?: string
          parsing_status?: string
          period_end?: string | null
          period_start?: string | null
          quarantined_payload?: Json | null
          raw_metadata?: NonNullable<Json>
          reconciliation_status?: string
          source_type: string
          statement_date?: string | null
          status?: string
          transactions_count?: number
          user_id: string
        }
        Update: {
          approval_note?: string | null
          approved_at?: string | null
          approved_by?: string | null
          completeness_status?: string
          conflict_details?: Json | null
          created_at?: string
          file_hash?: string
          file_name?: string
          holdings_count?: number
          id?: string
          identity_verification_status?: string
          import_status?: string
          parsing_status?: string
          period_end?: string | null
          period_start?: string | null
          quarantined_payload?: Json | null
          raw_metadata?: NonNullable<Json>
          reconciliation_status?: string
          source_type?: string
          statement_date?: string | null
          status?: string
          transactions_count?: number
          user_id?: string
        }
        Relationships: []
      }
      job_outbox: {
        Row: {
          attempts: number
          created_at: string
          dedup_key: string | null
          id: string
          job_type: string
          last_error: string | null
          locked_by: string | null
          max_attempts: number
          payload: NonNullable<Json>
          priority: number
          result: Json | null
          scheduled_at: string
          status: string
          updated_at: string
          user_id: string
          visibility_timeout: string | null
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          created_at?: string
          dedup_key?: string | null
          id?: string
          job_type: string
          last_error?: string | null
          locked_by?: string | null
          max_attempts?: number
          payload?: NonNullable<Json>
          priority?: number
          result?: Json | null
          scheduled_at?: string
          status?: string
          updated_at?: string
          user_id: string
          visibility_timeout?: string | null
        }
        Update: {
          attempts?: number
          created_at?: string
          dedup_key?: string | null
          id?: string
          job_type?: string
          last_error?: string | null
          locked_by?: string | null
          max_attempts?: number
          payload?: NonNullable<Json>
          priority?: number
          result?: Json | null
          scheduled_at?: string
          status?: string
          updated_at?: string
          user_id?: string
          visibility_timeout?: string | null
        }
        Relationships: []
      }
      ledger_accounts: {
        Row: {
          account_code: string
          account_type: string
          created_at: string
          currency: string
          id: string
          is_active: boolean
          is_system: boolean
          linked_account_id: string | null
          name: string
          normal_balance: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_code: string
          account_type: string
          created_at?: string
          currency?: string
          id?: string
          is_active?: boolean
          is_system?: boolean
          linked_account_id?: string | null
          name: string
          normal_balance: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_code?: string
          account_type?: string
          created_at?: string
          currency?: string
          id?: string
          is_active?: boolean
          is_system?: boolean
          linked_account_id?: string | null
          name?: string
          normal_balance?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_accounts_linked_account_id_fkey"
            columns: ["linked_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      ledger_journals: {
        Row: {
          created_at: string
          currency: string
          description: string
          entry_date: string
          entry_type: string
          id: string
          idempotency_key: string | null
          metadata: Json
          reverses_journal_id: string | null
          source_id: string | null
          source_table: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          currency?: string
          description: string
          entry_date?: string
          entry_type?: string
          id?: string
          idempotency_key?: string | null
          metadata?: Json
          reverses_journal_id?: string | null
          source_id?: string | null
          source_table?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          currency?: string
          description?: string
          entry_date?: string
          entry_type?: string
          id?: string
          idempotency_key?: string | null
          metadata?: Json
          reverses_journal_id?: string | null
          source_id?: string | null
          source_table?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_journals_reverses_journal_id_fkey"
            columns: ["reverses_journal_id"]
            isOneToOne: false
            referencedRelation: "ledger_journals"
            referencedColumns: ["id"]
          },
        ]
      }
      ledger_postings: {
        Row: {
          amount_paise: number
          created_at: string
          currency: string
          direction: string
          id: string
          journal_id: string
          ledger_account_id: string
          memo: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount_paise: number
          created_at?: string
          currency?: string
          direction: string
          id?: string
          journal_id: string
          ledger_account_id: string
          memo?: string | null
          user_id: string
        }
        Update: {
          amount_paise?: number
          created_at?: string
          currency?: string
          direction?: string
          id?: string
          journal_id?: string
          ledger_account_id?: string
          memo?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_postings_journal_id_fkey"
            columns: ["journal_id"]
            isOneToOne: false
            referencedRelation: "ledger_journals"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ledger_postings_ledger_account_id_fkey"
            columns: ["ledger_account_id"]
            isOneToOne: false
            referencedRelation: "ledger_accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      loans: {
        Row: {
          annual_interest_rate: number
          created_at: string
          emi_amount: number
          emi_due_day: number | null
          id: string
          lender: string
          linked_account_id: string | null
          loan_type: string
          maturity_date: string | null
          name: string
          notes: string | null
          original_principal: number
          outstanding_principal: number
          payment_frequency: string
          rate_type: string
          remaining_months: number | null
          start_date: string | null
          status: string
          tenure_months: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          annual_interest_rate: number
          created_at?: string
          emi_amount?: number
          emi_due_day?: number | null
          id?: string
          lender?: string
          linked_account_id?: string | null
          loan_type?: string
          maturity_date?: string | null
          name: string
          notes?: string | null
          original_principal: number
          outstanding_principal: number
          payment_frequency?: string
          rate_type?: string
          remaining_months?: number | null
          start_date?: string | null
          status?: string
          tenure_months?: number
          updated_at?: string
          user_id?: string
        }
        Update: {
          annual_interest_rate?: number
          created_at?: string
          emi_amount?: number
          emi_due_day?: number | null
          id?: string
          lender?: string
          linked_account_id?: string | null
          loan_type?: string
          maturity_date?: string | null
          name?: string
          notes?: string | null
          original_principal?: number
          outstanding_principal?: number
          payment_frequency?: string
          rate_type?: string
          remaining_months?: number | null
          start_date?: string | null
          status?: string
          tenure_months?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "loans_linked_account_id_fkey"
            columns: ["linked_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      mutual_fund_holdings: {
        Row: {
          account_id: string | null
          avg_nav: number
          category: string
          classification_date: string | null
          classification_source: string
          classification_version: string | null
          created_at: string
          current_nav: number
          dividend_option: string
          equity_allocation_pct: number | null
          folio_number: string
          fund_house: string
          id: string
          invested_amount: number
          is_sip_active: boolean
          isin: string | null
          last_statement_date: string | null
          last_synced_at: string | null
          nav_date: string | null
          nominee_name: string | null
          nominee_relation: string | null
          notes: string | null
          plan_type: string
          previous_nav: number | null
          provenance_record: Json | null
          scheme_code: string
          scheme_name: string
          sip_amount: number | null
          sip_day: number | null
          sip_frequency: string | null
          sip_step_up_percent: number | null
          source: string
          source_reference: string | null
          sub_category: string | null
          units: number
          updated_at: string
          user_id: string
          verified_at: string | null
          verified_by: string | null
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          avg_nav?: number
          category?: string
          classification_date?: string | null
          classification_source?: string
          classification_version?: string | null
          created_at?: string
          current_nav?: number
          dividend_option?: string
          equity_allocation_pct?: number | null
          folio_number?: string
          fund_house?: string
          id?: string
          invested_amount?: number
          is_sip_active?: boolean
          isin?: string | null
          last_statement_date?: string | null
          last_synced_at?: string | null
          nav_date?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          plan_type?: string
          previous_nav?: number | null
          provenance_record?: Json | null
          scheme_code: string
          scheme_name: string
          sip_amount?: number | null
          sip_day?: number | null
          sip_frequency?: string | null
          sip_step_up_percent?: number | null
          source?: string
          source_reference?: string | null
          sub_category?: string | null
          units?: number
          updated_at?: string
          user_id: string
          verified_at?: string | null
          verified_by?: string | null
        }
        Update: {
          account_id?: string | null
          avg_nav?: number
          category?: string
          classification_date?: string | null
          classification_source?: string
          classification_version?: string | null
          created_at?: string
          current_nav?: number
          dividend_option?: string
          equity_allocation_pct?: number | null
          folio_number?: string
          fund_house?: string
          id?: string
          invested_amount?: number
          is_sip_active?: boolean
          isin?: string | null
          last_statement_date?: string | null
          last_synced_at?: string | null
          nav_date?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          plan_type?: string
          previous_nav?: number | null
          provenance_record?: Json | null
          scheme_code?: string
          scheme_name?: string
          sip_amount?: number | null
          sip_day?: number | null
          sip_frequency?: string | null
          sip_step_up_percent?: number | null
          source?: string
          source_reference?: string | null
          sub_category?: string | null
          units?: number
          updated_at?: string
          user_id?: string
          verified_at?: string | null
          verified_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "mutual_fund_holdings_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      mutual_fund_transactions: {
        Row: {
          amount: number
          created_at: string
          dedup_hash: string | null
          folio_number: string | null
          holding_id: string | null
          id: string
          isin: string | null
          nav: number
          notes: string | null
          scheme_code: string
          scheme_name: string
          source: string
          stamp_duty: number | null
          statement_id: string | null
          transaction_date: string
          type: string
          units: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          dedup_hash?: string | null
          folio_number?: string | null
          holding_id?: string | null
          id?: string
          isin?: string | null
          nav: number
          notes?: string | null
          scheme_code: string
          scheme_name: string
          source?: string
          stamp_duty?: number | null
          statement_id?: string | null
          transaction_date?: string
          type: string
          units: number
          user_id: string
        }
        Update: {
          amount?: number
          created_at?: string
          dedup_hash?: string | null
          folio_number?: string | null
          holding_id?: string | null
          id?: string
          isin?: string | null
          nav?: number
          notes?: string | null
          scheme_code?: string
          scheme_name?: string
          source?: string
          stamp_duty?: number | null
          statement_id?: string | null
          transaction_date?: string
          type?: string
          units?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "mutual_fund_transactions_holding_id_fkey"
            columns: ["holding_id"]
            isOneToOne: false
            referencedRelation: "mutual_fund_holdings"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "mutual_fund_transactions_statement_id_fkey"
            columns: ["statement_id"]
            isOneToOne: false
            referencedRelation: "investment_statements"
            referencedColumns: ["id"]
          },
        ]
      }
      net_worth_snapshots: {
        Row: {
          breakdown: Json | null
          created_at: string
          currency: string
          id: string
          net_worth: number
          snapshot_date: string
          total_assets: number
          total_liabilities: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          breakdown?: Json | null
          created_at?: string
          currency?: string
          id?: string
          net_worth?: number
          snapshot_date: string
          total_assets?: number
          total_liabilities?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          breakdown?: Json | null
          created_at?: string
          currency?: string
          id?: string
          net_worth?: number
          snapshot_date?: string
          total_assets?: number
          total_liabilities?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      notification_preferences: {
        Row: {
          cc_due_days_before: number
          cc_utilization_threshold_pct: number
          document_expiry_days_before: number
          email_enabled: boolean
          emi_due_days_before: number
          fd_maturity_days_before: number
          in_app_enabled: boolean
          insurance_renewal_days_before: number
          missed_payment_alerts: boolean
          updated_at: string
          user_id: string
          weekly_digest: boolean
        }
        ComputedFields: never
        Insert: {
          cc_due_days_before?: number
          cc_utilization_threshold_pct?: number
          document_expiry_days_before?: number
          email_enabled?: boolean
          emi_due_days_before?: number
          fd_maturity_days_before?: number
          in_app_enabled?: boolean
          insurance_renewal_days_before?: number
          missed_payment_alerts?: boolean
          updated_at?: string
          user_id?: string
          weekly_digest?: boolean
        }
        Update: {
          cc_due_days_before?: number
          cc_utilization_threshold_pct?: number
          document_expiry_days_before?: number
          email_enabled?: boolean
          emi_due_days_before?: number
          fd_maturity_days_before?: number
          in_app_enabled?: boolean
          insurance_renewal_days_before?: number
          missed_payment_alerts?: boolean
          updated_at?: string
          user_id?: string
          weekly_digest?: boolean
        }
        Relationships: []
      }
      oauth_state_nonces: {
        Row: {
          code_challenge: string | null
          code_verifier_hash: string | null
          consumed: boolean
          consumed_at: string | null
          created_at: string
          expires_at: string
          id: string
          nonce: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          code_challenge?: string | null
          code_verifier_hash?: string | null
          consumed?: boolean
          consumed_at?: string | null
          created_at?: string
          expires_at: string
          id?: string
          nonce: string
          user_id: string
        }
        Update: {
          code_challenge?: string | null
          code_verifier_hash?: string | null
          consumed?: boolean
          consumed_at?: string | null
          created_at?: string
          expires_at?: string
          id?: string
          nonce?: string
          user_id?: string
        }
        Relationships: []
      }
      real_estate_properties: {
        Row: {
          annual_property_tax: number
          created_at: string
          current_valuation: number
          id: string
          linked_loan_account_id: string | null
          monthly_maintenance_expense: number
          monthly_rental_income: number
          name: string
          nominee_name: string | null
          nominee_relation: string | null
          notes: string | null
          outstanding_loan: number
          property_type: string
          purchase_cost: number
          purchase_date: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          annual_property_tax?: number
          created_at?: string
          current_valuation?: number
          id?: string
          linked_loan_account_id?: string | null
          monthly_maintenance_expense?: number
          monthly_rental_income?: number
          name: string
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          outstanding_loan?: number
          property_type?: string
          purchase_cost?: number
          purchase_date?: string | null
          updated_at?: string
          user_id?: string
        }
        Update: {
          annual_property_tax?: number
          created_at?: string
          current_valuation?: number
          id?: string
          linked_loan_account_id?: string | null
          monthly_maintenance_expense?: number
          monthly_rental_income?: number
          name?: string
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          outstanding_loan?: number
          property_type?: string
          purchase_cost?: number
          purchase_date?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "real_estate_properties_linked_loan_account_id_fkey"
            columns: ["linked_loan_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      reconciliation_issue_events: {
        Row: {
          actor_role: string
          created_at: string
          event_type: string
          id: string
          issue_id: string
          metadata: Json
          new_status: string | null
          note: string | null
          previous_status: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          actor_role?: string
          created_at?: string
          event_type: string
          id?: string
          issue_id: string
          metadata?: Json
          new_status?: string | null
          note?: string | null
          previous_status?: string | null
          user_id: string
        }
        Update: {
          actor_role?: string
          created_at?: string
          event_type?: string
          id?: string
          issue_id?: string
          metadata?: Json
          new_status?: string | null
          note?: string | null
          previous_status?: string | null
          user_id?: string
        }
        Relationships: []
      }
      reconciliation_issues: {
        Row: {
          affected_records: NonNullable<Json>
          confidence_score: number | null
          created_at: string
          description: string
          id: string
          issue_fingerprint: string
          issue_type: string
          resolution_note: string | null
          resolved_at: string | null
          severity: string
          source_document: string | null
          source_module: string
          status: string
          suggested_correction: Json | null
          suggested_resolution: string
          title: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          affected_records?: NonNullable<Json>
          confidence_score?: number | null
          created_at?: string
          description: string
          id?: string
          issue_fingerprint: string
          issue_type: string
          resolution_note?: string | null
          resolved_at?: string | null
          severity?: string
          source_document?: string | null
          source_module: string
          status?: string
          suggested_correction?: Json | null
          suggested_resolution: string
          title: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          affected_records?: NonNullable<Json>
          confidence_score?: number | null
          created_at?: string
          description?: string
          id?: string
          issue_fingerprint?: string
          issue_type?: string
          resolution_note?: string | null
          resolved_at?: string | null
          severity?: string
          source_document?: string | null
          source_module?: string
          status?: string
          suggested_correction?: Json | null
          suggested_resolution?: string
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      recurring_rule_executions: {
        Row: {
          created_at: string
          id: string
          ledger_id: string | null
          recurring_rule_id: string
          scheduled_date: string
          status: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          ledger_id?: string | null
          recurring_rule_id: string
          scheduled_date: string
          status?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          ledger_id?: string | null
          recurring_rule_id?: string
          scheduled_date?: string
          status?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_rule_executions_recurring_rule_id_fkey"
            columns: ["recurring_rule_id"]
            isOneToOne: false
            referencedRelation: "recurring_rules"
            referencedColumns: ["id"]
          },
        ]
      }
      recurring_rules: {
        Row: {
          amount: number
          category: string
          created_at: string
          frequency: string
          from_account_id: string | null
          id: string
          is_active: boolean
          last_run_at: string | null
          last_run_date: string | null
          next_run_date: string
          notes: string | null
          start_date: string
          title: string
          to_account_id: string | null
          transaction_type: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          category?: string
          created_at?: string
          frequency: string
          from_account_id?: string | null
          id?: string
          is_active?: boolean
          last_run_at?: string | null
          last_run_date?: string | null
          next_run_date: string
          notes?: string | null
          start_date?: string
          title: string
          to_account_id?: string | null
          transaction_type: string
          updated_at?: string
          user_id: string
        }
        Update: {
          amount?: number
          category?: string
          created_at?: string
          frequency?: string
          from_account_id?: string | null
          id?: string
          is_active?: boolean
          last_run_at?: string | null
          last_run_date?: string | null
          next_run_date?: string
          notes?: string | null
          start_date?: string
          title?: string
          to_account_id?: string | null
          transaction_type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_rules_from_account_id_fkey"
            columns: ["from_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "recurring_rules_to_account_id_fkey"
            columns: ["to_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      retirement_accounts: {
        Row: {
          account_name: string
          created_at: string
          current_balance: number
          expected_return_pct: number
          id: string
          maturity_date: string | null
          monthly_contribution: number
          nominee_name: string | null
          nominee_relation: string | null
          nominee_share_pct: number | null
          scheme_type: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_name: string
          created_at?: string
          current_balance?: number
          expected_return_pct?: number
          id?: string
          maturity_date?: string | null
          monthly_contribution?: number
          nominee_name?: string | null
          nominee_relation?: string | null
          nominee_share_pct?: number | null
          scheme_type?: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          account_name?: string
          created_at?: string
          current_balance?: number
          expected_return_pct?: number
          id?: string
          maturity_date?: string | null
          monthly_contribution?: number
          nominee_name?: string | null
          nominee_relation?: string | null
          nominee_share_pct?: number | null
          scheme_type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      statement_attachment_jobs: {
        Row: {
          attachment_id: string
          bank_name: string | null
          created_at: string
          error_code: string | null
          error_message: string | null
          file_hash: string | null
          filename: string
          id: string
          message_id: string
          metadata: Json | null
          retry_count: number
          statement_id: string | null
          status: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          attachment_id: string
          bank_name?: string | null
          created_at?: string
          error_code?: string | null
          error_message?: string | null
          file_hash?: string | null
          filename: string
          id?: string
          message_id: string
          metadata?: Json | null
          retry_count?: number
          statement_id?: string | null
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          attachment_id?: string
          bank_name?: string | null
          created_at?: string
          error_code?: string | null
          error_message?: string | null
          file_hash?: string | null
          filename?: string
          id?: string
          message_id?: string
          metadata?: Json | null
          retry_count?: number
          statement_id?: string | null
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "statement_attachment_jobs_statement_id_fkey"
            columns: ["statement_id"]
            isOneToOne: false
            referencedRelation: "bank_statements"
            referencedColumns: ["id"]
          },
        ]
      }
      statement_password_hints: {
        Row: {
          account_id: string | null
          bank_name: string
          created_at: string
          encrypted_secret: string | null
          hint_pattern: string
          id: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          bank_name: string
          created_at?: string
          encrypted_secret?: string | null
          hint_pattern: string
          id?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          bank_name?: string
          created_at?: string
          encrypted_secret?: string | null
          hint_pattern?: string
          id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "statement_password_hints_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      security_events: {
        Row: {
          created_at: string
          event_type: string
          id: string
          ip_address: string | null
          metadata: Json
          severity: string
          user_agent: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          event_type: string
          id?: string
          ip_address?: string | null
          metadata?: Json
          severity?: string
          user_agent?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          event_type?: string
          id?: string
          ip_address?: string | null
          metadata?: Json
          severity?: string
          user_agent?: string | null
          user_id?: string
        }
        Relationships: []
      }
      stock_holdings: {
        Row: {
          account_id: string | null
          avg_buy_price: number
          company_name: string
          created_at: string
          currency: string
          demat_account: string
          exchange: string
          id: string
          isin: string | null
          last_statement_date: string | null
          last_synced_at: string | null
          nominee_name: string | null
          nominee_relation: string | null
          notes: string | null
          quantity: number
          sector: string | null
          source: string
          stop_loss: number | null
          symbol: string
          target_price: number | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account_id?: string | null
          avg_buy_price?: number
          company_name: string
          created_at?: string
          currency?: string
          demat_account?: string
          exchange?: string
          id?: string
          isin?: string | null
          last_statement_date?: string | null
          last_synced_at?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          quantity?: number
          sector?: string | null
          source?: string
          stop_loss?: number | null
          symbol: string
          target_price?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          avg_buy_price?: number
          company_name?: string
          created_at?: string
          currency?: string
          demat_account?: string
          exchange?: string
          id?: string
          isin?: string | null
          last_statement_date?: string | null
          last_synced_at?: string | null
          nominee_name?: string | null
          nominee_relation?: string | null
          notes?: string | null
          quantity?: number
          sector?: string | null
          source?: string
          stop_loss?: number | null
          symbol?: string
          target_price?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "stock_holdings_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      stock_transactions: {
        Row: {
          amount: number
          brokerage_charges: number | null
          created_at: string
          dedup_hash: string | null
          demat_account: string
          exchange: string
          holding_id: string | null
          id: string
          isin: string | null
          notes: string | null
          price: number
          quantity: number
          source: string
          split_ratio: number | null
          statement_id: string | null
          symbol: string
          transaction_date: string
          type: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount?: number
          brokerage_charges?: number | null
          created_at?: string
          dedup_hash?: string | null
          demat_account?: string
          exchange?: string
          holding_id?: string | null
          id?: string
          isin?: string | null
          notes?: string | null
          price: number
          quantity: number
          source?: string
          split_ratio?: number | null
          statement_id?: string | null
          symbol: string
          transaction_date?: string
          type: string
          user_id: string
        }
        Update: {
          amount?: number
          brokerage_charges?: number | null
          created_at?: string
          dedup_hash?: string | null
          demat_account?: string
          exchange?: string
          holding_id?: string | null
          id?: string
          isin?: string | null
          notes?: string | null
          price?: number
          quantity?: number
          source?: string
          split_ratio?: number | null
          statement_id?: string | null
          symbol?: string
          transaction_date?: string
          type?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "stock_transactions_holding_id_fkey"
            columns: ["holding_id"]
            isOneToOne: false
            referencedRelation: "stock_holdings"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "stock_transactions_statement_id_fkey"
            columns: ["statement_id"]
            isOneToOne: false
            referencedRelation: "investment_statements"
            referencedColumns: ["id"]
          },
        ]
      }
      transaction_revisions: {
        Row: {
          actor_role: string
          canonical_transaction_id: string | null
          created_at: string
          delta_amount: number | null
          entity_id: string
          entity_type: string
          event_type: string
          id: string
          new_amount: number | null
          new_snapshot: Json | null
          previous_amount: number | null
          previous_snapshot: Json | null
          revision_number: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          actor_role?: string
          canonical_transaction_id?: string | null
          created_at?: string
          delta_amount?: number | null
          entity_id: string
          entity_type: string
          event_type: string
          id?: string
          new_amount?: number | null
          new_snapshot?: Json | null
          previous_amount?: number | null
          previous_snapshot?: Json | null
          revision_number: number
          user_id: string
        }
        Update: {
          actor_role?: string
          canonical_transaction_id?: string | null
          created_at?: string
          delta_amount?: number | null
          entity_id?: string
          entity_type?: string
          event_type?: string
          id?: string
          new_amount?: number | null
          new_snapshot?: Json | null
          previous_amount?: number | null
          previous_snapshot?: Json | null
          revision_number?: number
          user_id?: string
        }
        Relationships: []
      }
      transfers: {
        Row: {
          amount: number
          canonical_transfer_id: string | null
          created_at: string
          currency: string
          from_account_id: string
          id: string
          notes: string | null
          provenance_metadata: Json | null
          source_statement_id: string | null
          source_type: string
          to_account_id: string
          transfer_date: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          canonical_transfer_id?: string | null
          created_at?: string
          currency?: string
          from_account_id: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          source_statement_id?: string | null
          source_type?: string
          to_account_id: string
          transfer_date?: string
          user_id: string
        }
        Update: {
          amount?: number
          canonical_transfer_id?: string | null
          created_at?: string
          currency?: string
          from_account_id?: string
          id?: string
          notes?: string | null
          provenance_metadata?: Json | null
          source_statement_id?: string | null
          source_type?: string
          to_account_id?: string
          transfer_date?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "transfers_canonical_transfer_id_fkey"
            columns: ["canonical_transfer_id"]
            isOneToOne: false
            referencedRelation: "canonical_transactions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_from_account_id_fkey"
            columns: ["from_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_source_statement_id_fkey"
            columns: ["source_statement_id"]
            isOneToOne: false
            referencedRelation: "bank_statements"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transfers_to_account_id_fkey"
            columns: ["to_account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      user_classification_rules: {
        Row: {
          assigned_category: string
          assigned_type: string
          created_at: string
          id: string
          match_field: string
          match_pattern: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          assigned_category: string
          assigned_type: string
          created_at?: string
          id?: string
          match_field: string
          match_pattern: string
          updated_at?: string
          user_id: string
        }
        Update: {
          assigned_category?: string
          assigned_type?: string
          created_at?: string
          id?: string
          match_field?: string
          match_pattern?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      user_settings: {
        Row: {
          id: string
          name: string
          retirement_assumptions: NonNullable<Json>
          tax_regime_assumptions: NonNullable<Json>
          tax_rule_overrides: NonNullable<Json>
          telegram_chat_id: string | null
          telegram_link_token: string | null
          telegram_link_token_expires_at: string | null
          telegram_link_token_hash: string | null
          telegram_linked_at: string | null
          telegram_username: string | null
          theme: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          id: string
          name: string
          retirement_assumptions?: NonNullable<Json>
          tax_regime_assumptions?: NonNullable<Json>
          tax_rule_overrides?: NonNullable<Json>
          telegram_chat_id?: string | null
          telegram_link_token?: string | null
          telegram_link_token_expires_at?: string | null
          telegram_link_token_hash?: string | null
          telegram_linked_at?: string | null
          telegram_username?: string | null
          theme?: string
          updated_at?: string
        }
        Update: {
          id?: string
          name?: string
          retirement_assumptions?: NonNullable<Json>
          tax_regime_assumptions?: NonNullable<Json>
          tax_rule_overrides?: NonNullable<Json>
          telegram_chat_id?: string | null
          telegram_link_token?: string | null
          telegram_link_token_expires_at?: string | null
          telegram_link_token_hash?: string | null
          telegram_linked_at?: string | null
          telegram_username?: string | null
          theme?: string
          updated_at?: string
        }
        Relationships: []
      }
      vehicles: {
        Row: {
          annual_depreciation_pct: number
          created_at: string
          current_estimated_value: number
          id: string
          linked_insurance_id: string | null
          linked_loan_id: string | null
          name: string
          notes: string | null
          purchase_cost: number
          purchase_date: string | null
          registration_masked: string | null
          updated_at: string
          user_id: string
          vehicle_type: string
        }
        ComputedFields: never
        Insert: {
          annual_depreciation_pct?: number
          created_at?: string
          current_estimated_value: number
          id?: string
          linked_insurance_id?: string | null
          linked_loan_id?: string | null
          name: string
          notes?: string | null
          purchase_cost: number
          purchase_date?: string | null
          registration_masked?: string | null
          updated_at?: string
          user_id?: string
          vehicle_type?: string
        }
        Update: {
          annual_depreciation_pct?: number
          created_at?: string
          current_estimated_value?: number
          id?: string
          linked_insurance_id?: string | null
          linked_loan_id?: string | null
          name?: string
          notes?: string | null
          purchase_cost?: number
          purchase_date?: string | null
          registration_masked?: string | null
          updated_at?: string
          user_id?: string
          vehicle_type?: string
        }
        Relationships: [
          {
            foreignKeyName: "vehicles_linked_insurance_id_fkey"
            columns: ["linked_insurance_id"]
            isOneToOne: false
            referencedRelation: "insurance_policies"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "vehicles_linked_loan_id_fkey"
            columns: ["linked_loan_id"]
            isOneToOne: false
            referencedRelation: "loans"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_wipe_operations: {
        Row: {
          completed_at: string | null
          created_at: string
          error_message: string | null
          id: string
          idempotency_key: string
          stages: Json
          status: string
          updated_at: string
          user_id: string
          verification_report: Json
        }
        ComputedFields: never
        Insert: {
          completed_at?: string | null
          created_at?: string
          error_message?: string | null
          id?: string
          idempotency_key: string
          stages?: Json
          status: string
          updated_at?: string
          user_id: string
          verification_report?: Json
        }
        Update: {
          completed_at?: string | null
          created_at?: string
          error_message?: string | null
          id?: string
          idempotency_key?: string
          stages?: Json
          status?: string
          updated_at?: string
          user_id?: string
          verification_report?: Json
        }
        Relationships: []
      }
      zerodha_integrations: {
        Row: {
          access_token: string | null
          api_key: string
          api_secret: string
          created_at: string
          id: string
          is_active: boolean
          last_sync_at: string | null
          last_sync_error: string | null
          last_sync_status: string | null
          last_sync_summary: Json | null
          public_token: string | null
          request_token: string | null
          token_generated_at: string | null
          updated_at: string
          user_id: string
          user_profile: Json | null
        }
        ComputedFields: never
        Insert: {
          access_token?: string | null
          api_key: string
          api_secret: string
          created_at?: string
          id?: string
          is_active?: boolean
          last_sync_at?: string | null
          last_sync_error?: string | null
          last_sync_status?: string | null
          last_sync_summary?: Json | null
          public_token?: string | null
          request_token?: string | null
          token_generated_at?: string | null
          updated_at?: string
          user_id: string
          user_profile?: Json | null
        }
        Update: {
          access_token?: string | null
          api_key?: string
          api_secret?: string
          created_at?: string
          id?: string
          is_active?: boolean
          last_sync_at?: string | null
          last_sync_error?: string | null
          last_sync_status?: string | null
          last_sync_summary?: Json | null
          public_token?: string | null
          request_token?: string | null
          token_generated_at?: string | null
          updated_at?: string
          user_id?: string
          user_profile?: Json | null
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      fn_apply_investment_statement_payload: {
        Args: {
          p_effective_date: string
          p_holdings?: Json
          p_period_end: string
          p_raw_metadata?: Json
          p_source_type: string
          p_stmt_id: string
          p_transactions?: Json
          p_user_id: string
        }
        Returns: Json
      }
      fn_approve_quarantined_investment_statement: {
        Args: {
          p_approval_note?: string
          p_statement_id: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_claim_cron_execution: {
        Args: {
          p_allow_overlap?: boolean
          p_dedup_key: string
          p_force?: boolean
          p_job_name: string
          p_lease_seconds?: number
          p_run_id: string
          p_schedule_slot: string
        }
        Returns: Json
      }
      fn_claim_idempotency_key: {
        Args: {
          p_fingerprint: string
          p_key: string
          p_lease_seconds?: number
          p_operation_type: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_claim_outbox_jobs: {
        Args: {
          p_batch_size?: number
          p_lease_seconds?: number
          p_max_per_user?: number
          p_worker_id: string
        }
        Returns: {
          current_attempts: number
          job_id: string
          job_payload: Json
          job_priority: number
          target_job_type: string
          target_user_id: string
        }[]
      }
      fn_complete_idempotency_key: {
        Args: {
          p_key: string
          p_response_body: Json
          p_response_status: number
          p_user_id: string
        }
        Returns: undefined
      }
      fn_complete_outbox_job: {
        Args: { p_job_id: string; p_result?: Json }
        Returns: undefined
      }
      fn_consume_oauth_nonce: {
        Args: { p_nonce: string; p_user_id: string }
        Returns: boolean
      }
      fn_delete_account_atomic: {
        Args: {
          p_account_id: string
          p_clear_transfers?: boolean
          p_user_id: string
        }
        Returns: Json
      }
      fn_delete_bank_statement_atomic: {
        Args: {
          p_purge_transactions?: boolean
          p_statement_id: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_delete_expense_atomic: {
        Args: { p_expense_id: string; p_user_id: string }
        Returns: Json
      }
      fn_delete_income_atomic: {
        Args: { p_income_id: string; p_user_id: string }
        Returns: Json
      }
      fn_delete_transfer_atomic: {
        Args: { p_transfer_id: string; p_user_id: string }
        Returns: Json
      }
      fn_enqueue_outbox_jobs: { Args: { p_jobs: Json }; Returns: Json }
      fn_execute_recurring_rule_atomic: {
        Args: {
          p_recurring_rule_id: string
          p_scheduled_date?: string
          p_tags?: string[]
          p_user_id: string
        }
        Returns: Json
      }
      fn_fail_outbox_job: {
        Args: {
          p_error: string
          p_job_id: string
          p_retry_delay_seconds?: number
        }
        Returns: undefined
      }
      fn_finish_cron_execution: {
        Args: {
          p_dedup_key: string
          p_error_message?: string
          p_run_id: string
          p_status: string
          p_summary?: Json
        }
        Returns: Json
      }
      fn_get_caller_role: { Args: Record<PropertyKey, never>; Returns: string }
      fn_ingest_bank_statement_atomic: {
        Args: {
          p_account_id: string
          p_bank_name: string
          p_closing_balance: number
          p_default_expense_category?: string
          p_file_hash: string
          p_file_name: string
          p_new_account_classification?: string
          p_new_account_last_four?: string
          p_new_account_name?: string
          p_new_account_type?: string
          p_note_prefix?: string
          p_opening_balance: number
          p_parser_version?: string
          p_period_end: string
          p_period_start: string
          p_raw_metadata?: Json
          p_reconciliation_error?: string
          p_reconciliation_status: string
          p_statement_source: string
          p_total_credits: number
          p_total_debits: number
          p_transactions?: Json
          p_user_id: string
        }
        Returns: Json
      }
      fn_ingest_bank_statement_atomic_pre_period_guard: {
        Args: {
          p_account_id: string
          p_bank_name: string
          p_closing_balance: number
          p_default_expense_category?: string
          p_file_hash: string
          p_file_name: string
          p_new_account_classification?: string
          p_new_account_last_four?: string
          p_new_account_name?: string
          p_new_account_type?: string
          p_note_prefix?: string
          p_opening_balance: number
          p_parser_version?: string
          p_period_end: string
          p_period_start: string
          p_raw_metadata?: Json
          p_reconciliation_error?: string
          p_reconciliation_status: string
          p_statement_source: string
          p_total_credits: number
          p_total_debits: number
          p_transactions?: Json
          p_user_id: string
        }
        Returns: Json
      }
      fn_ingest_investment_statement_atomic: {
        Args: {
          p_file_hash: string
          p_file_name: string
          p_holdings?: Json
          p_period_end?: string
          p_period_start?: string
          p_raw_metadata?: Json
          p_source_type: string
          p_statement_date?: string
          p_transactions?: Json
          p_user_id: string
        }
        Returns: Json
      }
      fn_post_ledger_journal: {
        Args: {
          p_currency?: string
          p_description: string
          p_entry_date: string
          p_entry_type?: string
          p_idempotency_key?: string
          p_metadata?: Json
          p_postings?: Json
          p_reverses_journal_id?: string
          p_source_id?: string
          p_source_table?: string
          p_user_id: string
        }
        Returns: string
      }
      fn_prune_cron_execution_locks: {
        Args: { p_batch_limit?: number; p_retention_days?: number }
        Returns: number
      }
      fn_prune_operational_tables: {
        Args: {
          p_batch_limit?: number
          p_jobs_days?: number
          p_outbox_days?: number
        }
        Returns: Json
      }
      fn_purge_user_revisions_for_account_deletion: {
        Args: { p_user_id: string }
        Returns: number
      }
      fn_reconcile_internal_transfers: {
        Args: { p_lookback_days?: number; p_user_id: string }
        Returns: Json
      }
      fn_record_expense_atomic: {
        Args: {
          p_account_id: string
          p_amount: number
          p_category: string
          p_expense_date: string
          p_notes?: string
          p_tags?: string[]
          p_title: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_record_fno_execution_atomic: {
        Args: {
          p_action: string
          p_allocated_entry_charges?: number
          p_brokerage?: number
          p_exchange_charges?: number
          p_executed_at?: string
          p_execution_id: string
          p_gross_pnl?: number
          p_gst?: number
          p_net_pnl?: number
          p_new_avg_price?: number
          p_notes?: string
          p_position_id: string
          p_price: number
          p_quantity: number
          p_sebi_charges?: number
          p_side: string
          p_source?: string
          p_stamp_duty?: number
          p_stt?: number
          p_user_id: string
        }
        Returns: Json
      }
      fn_record_income_atomic: {
        Args: {
          p_account_id: string
          p_amount: number
          p_category: string
          p_frequency: string
          p_notes?: string
          p_received_date: string
          p_tags?: string[]
          p_title: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_record_security_event: {
        Args: {
          p_event_type: string
          p_ip_address?: string
          p_metadata?: Json
          p_severity?: string
          p_user_agent?: string
          p_user_id: string
        }
        Returns: string
      }
      fn_record_transfer_atomic: {
        Args: {
          p_amount: number
          p_from_account_id: string
          p_notes?: string
          p_to_account_id: string
          p_transfer_date: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_recover_stale_outbox_jobs: {
        Args: { p_stale_threshold_seconds?: number }
        Returns: number
      }
      fn_release_api_idempotency: {
        Args: { p_key: string; p_user_id: string }
        Returns: undefined
      }
      fn_create_forex_position_atomic: {
        Args: {
          p_broker: string | null
          p_base_currency: string
          p_current_rate: number | null
          p_direction: string
          p_entry_rate: number
          p_fee_currency: string
          p_fees: number
          p_margin_currency: string
          p_margin_used: number
          p_market_type: string
          p_notes?: string | null
          p_opened_at: string
          p_pair: string
          p_quote_currency: string
          p_units: number
          p_user_id: string
        }
        Returns: Json
      }
      fn_square_off_fno_position_atomic: {
        Args: {
          p_brokerage: number
          p_exchange_charges: number
          p_exit_price: number
          p_exit_side: string
          p_gst: number
          p_net_pnl: number
          p_notes?: string
          p_position_id: string
          p_stt: number
          p_user_id: string
        }
        Returns: Json
      }
      fn_square_off_forex_position_atomic: {
        Args: {
          p_exit_date: string
          p_exit_rate: number
          p_exit_units: number
          p_expected_open_units?: number | null
          p_fee_currency: string
          p_fees: number
          p_leg_pnl: number
          p_notes?: string | null
          p_pnl_currency: string
          p_position_id: string
          p_updated_realized_pnl: number
          p_user_id: string
        }
        Returns: Json
      }
      fn_sync_canonical_transaction_to_ledger: {
        Args: {
          p_account_id: string
          p_amount: number
          p_canonical_tx_id: string
          p_category: string
          p_direction: string
          p_is_transfer?: boolean
          p_original_narration: string
          p_title: string
          p_transaction_date: string
          p_transfer_to_account_id?: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_update_expense_atomic: {
        Args: {
          p_account_id: string
          p_amount: number
          p_category: string
          p_expense_date: string
          p_expense_id: string
          p_notes?: string
          p_tags?: string[]
          p_title: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_update_income_atomic: {
        Args: {
          p_account_id: string
          p_amount: number
          p_category: string
          p_frequency: string
          p_income_id: string
          p_notes?: string
          p_received_date: string
          p_tags?: string[]
          p_title: string
          p_user_id: string
        }
        Returns: Json
      }
      fn_wipe_user_data: { Args: { p_user_id: string }; Returns: Json }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
