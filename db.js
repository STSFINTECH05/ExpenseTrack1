const { Pool } = require('pg');
require('dotenv').config();

/**
 * PostgreSQL Connection Pool for STS FINTECH PRIVATE LIMITED
 * Configured with SSL support for Render, production, and cloud environments.
 */
const databaseUrl = process.env.DATABASE_URL || '';
const isLocalhost = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
const requiresSsl = !isLocalhost && Boolean(databaseUrl);

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: requiresSsl ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
});

pool.on('error', (err) => {
  console.error('[STS FINTECH] Unexpected idle PostgreSQL client error:', err.message || err);
});

/**
 * Automatically initializes and migrates all required PostgreSQL tables on startup:
 * - wallets (id, name, type, balance, user_id, created_at)
 * - segregation (id, name, description, date, time, category, wallet_id, amount, schedule, type, user_id, created_at)
 * - payments (id, name, amount, date, status, user_id, created_at)
 * - goal_wallets & finance_records (referenced in routes)
 * - split_groups & split_group_members & split_expenses & split_expense_shares & split_settlements
 * - ai_conversations & ai_chat_messages
 * - bills, goal_targets, expenses
 */
const initDatabase = async (client = pool) => {
  if (!process.env.DATABASE_URL) {
    console.log('ℹ️ [STS FINTECH] No DATABASE_URL provided; skipping PostgreSQL table auto-initialization.');
    return;
  }

  // 0. Base users and session tables created first so foreign keys and migrations succeed
  const baseUsersSql = `
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(150),
      full_name VARCHAR(150),
      email VARCHAR(255) NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(50) NOT NULL DEFAULT 'finance_member',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS name VARCHAR(150);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name VARCHAR(150);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(50) DEFAULT 'finance_member';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;

    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (LOWER(email));

    CREATE TABLE IF NOT EXISTS user_sessions (
      sid VARCHAR NOT NULL PRIMARY KEY,
      sess JSON NOT NULL,
      expire TIMESTAMP(6) NOT NULL
    );
    CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions (expire);

    CREATE TABLE IF NOT EXISTS schema_migrations (
      id SERIAL PRIMARY KEY,
      filename VARCHAR(255) UNIQUE NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `;

  const statements = [
    { name: 'users and sessions base schema', sql: baseUsersSql },
    {
      name: 'wallets table',
      sql: `
        CREATE TABLE IF NOT EXISTS wallets (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(100) DEFAULT 'general',
          balance NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          target_amount NUMERIC(12, 2) DEFAULT 0.00,
          saved_amount NUMERIC(12, 2) DEFAULT 0.00,
          description TEXT DEFAULT '',
          status VARCHAR(50) DEFAULT 'active',
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS type VARCHAR(100) DEFAULT 'general';
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS balance NUMERIC(12, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS target_amount NUMERIC(12, 2) DEFAULT 0.00;
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS saved_amount NUMERIC(12, 2) DEFAULT 0.00;
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'active';
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE wallets ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id);
        CREATE INDEX IF NOT EXISTS idx_wallets_user_email ON wallets(user_email);
      `,
    },
    {
      name: 'segregation table',
      sql: `
        CREATE TABLE IF NOT EXISTS segregation (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          description TEXT DEFAULT '',
          date DATE DEFAULT CURRENT_DATE,
          time VARCHAR(50),
          category VARCHAR(100) DEFAULT 'General',
          wallet_id VARCHAR(100),
          associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet',
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          schedule VARCHAR(100) DEFAULT 'One-time',
          type VARCHAR(50) NOT NULL DEFAULT 'additional_expense',
          flow_type VARCHAR(30) NOT NULL DEFAULT 'expense',
          flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional',
          source_type VARCHAR(30) NOT NULL DEFAULT 'manual',
          source_statement_id UUID NULL,
          source_extracted_row_id UUID NULL,
          bank_account_id UUID NULL,
          import_job_id UUID NULL,
          refund_of_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL,
          is_user_edited BOOLEAN NOT NULL DEFAULT FALSE,
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          user_email VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS name VARCHAR(255);
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS time VARCHAR(50);
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'General';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS wallet_id VARCHAR(100);
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS schedule VARCHAR(100) DEFAULT 'One-time';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'additional_expense';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS flow_type VARCHAR(30) NOT NULL DEFAULT 'expense';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) NOT NULL DEFAULT 'manual';
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS source_statement_id UUID NULL;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS source_extracted_row_id UUID NULL;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS bank_account_id UUID NULL;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS import_job_id UUID NULL;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS refund_of_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS is_user_edited BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
        ALTER TABLE segregation ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
      `,
    },
    {
      name: 'segregation user_id type alignment',
      sql: `
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'segregation'
              AND column_name = 'user_id' AND data_type <> 'integer'
          ) THEN
            ALTER TABLE segregation
              ALTER COLUMN user_id TYPE INTEGER USING (
                CASE
                  WHEN TRIM(user_id::text) ~ '^[0-9]+$' THEN TRIM(user_id::text)::integer
                  ELSE NULL
                END
              );
          END IF;
        END $$;
      `,
    },
    {
      name: 'segregation generated columns',
      sql: `
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'statement_month'
          ) THEN
            ALTER TABLE segregation
              ADD COLUMN statement_month CHAR(7) GENERATED ALWAYS AS (
                CASE
                  WHEN date IS NOT NULL
                  THEN LPAD(EXTRACT(YEAR FROM date)::int::text, 4, '0') || '-' || LPAD(EXTRACT(MONTH FROM date)::int::text, 2, '0')
                  ELSE NULL
                END
              ) STORED;
          END IF;

          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'excluded_from_totals'
          ) THEN
            ALTER TABLE segregation
              ADD COLUMN excluded_from_totals BOOLEAN GENERATED ALWAYS AS (
                flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')
              ) STORED;
          END IF;
        END $$;
      `,
    },
    {
      name: 'segregation flow backfill, sync trigger, and indexes',
      sql: `
        UPDATE segregation
        SET
          flow_type = CASE type
            WHEN 'fixed_income' THEN 'income'
            WHEN 'additional_income' THEN 'income'
            WHEN 'fixed_expense' THEN 'expense'
            WHEN 'additional_expense' THEN 'expense'
            WHEN 'bill' THEN 'bill'
            WHEN 'self_transfer' THEN 'self_transfer'
            WHEN 'refund' THEN 'refund'
            WHEN 'investment' THEN 'investment'
            WHEN 'cc_bill_payment' THEN 'cc_bill_payment'
            ELSE COALESCE(NULLIF(flow_type, ''), 'expense')
          END,
          flow_nature = CASE type
            WHEN 'fixed_income' THEN 'fixed'
            WHEN 'fixed_expense' THEN 'fixed'
            WHEN 'bill' THEN 'fixed'
            WHEN 'self_transfer' THEN 'neutral'
            WHEN 'refund' THEN 'neutral'
            WHEN 'investment' THEN 'neutral'
            WHEN 'cc_bill_payment' THEN 'neutral'
            ELSE 'additional'
          END
        WHERE flow_type IS DISTINCT FROM (
          CASE type
            WHEN 'fixed_income' THEN 'income'
            WHEN 'additional_income' THEN 'income'
            WHEN 'fixed_expense' THEN 'expense'
            WHEN 'additional_expense' THEN 'expense'
            WHEN 'bill' THEN 'bill'
            WHEN 'self_transfer' THEN 'self_transfer'
            WHEN 'refund' THEN 'refund'
            WHEN 'investment' THEN 'investment'
            WHEN 'cc_bill_payment' THEN 'cc_bill_payment'
            ELSE COALESCE(NULLIF(flow_type, ''), 'expense')
          END
        )
        OR flow_nature IS DISTINCT FROM (
          CASE type
            WHEN 'fixed_income' THEN 'fixed'
            WHEN 'fixed_expense' THEN 'fixed'
            WHEN 'bill' THEN 'fixed'
            WHEN 'self_transfer' THEN 'neutral'
            WHEN 'refund' THEN 'neutral'
            WHEN 'investment' THEN 'neutral'
            WHEN 'cc_bill_payment' THEN 'neutral'
            ELSE 'additional'
          END
        );

        CREATE OR REPLACE FUNCTION fn_segregation_sync_flow()
        RETURNS TRIGGER AS $$
        BEGIN
          IF TG_OP = 'INSERT' THEN
            IF NEW.type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
              NEW.flow_type := NEW.type;
              NEW.flow_nature := 'neutral';
            ELSIF NEW.flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
              NEW.type := NEW.flow_type;
              NEW.flow_nature := 'neutral';
            ELSE
              IF NEW.type = 'fixed_income' THEN
                NEW.flow_type := 'income';
                NEW.flow_nature := 'fixed';
              ELSIF NEW.type = 'additional_income' THEN
                NEW.flow_type := 'income';
                NEW.flow_nature := 'additional';
              ELSIF NEW.type = 'fixed_expense' THEN
                NEW.flow_type := 'expense';
                NEW.flow_nature := 'fixed';
              ELSIF NEW.type = 'additional_expense' THEN
                NEW.flow_type := 'expense';
                NEW.flow_nature := 'additional';
              ELSIF NEW.type = 'bill' THEN
                NEW.flow_type := 'bill';
                IF NEW.flow_nature = 'neutral' OR NEW.flow_nature IS NULL THEN
                  NEW.flow_nature := 'fixed';
                END IF;
              END IF;
            END IF;
            NEW.updated_at := CURRENT_TIMESTAMP;
            RETURN NEW;
          END IF;

          IF NEW.flow_type IS DISTINCT FROM OLD.flow_type THEN
            IF NEW.flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
              NEW.type := NEW.flow_type;
              NEW.flow_nature := 'neutral';
            ELSIF NEW.flow_type = 'bill' THEN
              NEW.type := 'bill';
              IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'fixed';
              END IF;
            ELSIF NEW.flow_type = 'income' THEN
              IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'additional';
              END IF;
              NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_income' ELSE 'additional_income' END;
            ELSIF NEW.flow_type = 'expense' THEN
              IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'additional';
              END IF;
              NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_expense' ELSE 'additional_expense' END;
            END IF;
          ELSIF NEW.type IS DISTINCT FROM OLD.type THEN
            IF NEW.type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
              NEW.flow_type := NEW.type;
              NEW.flow_nature := 'neutral';
            ELSIF NEW.type = 'fixed_income' THEN
              NEW.flow_type := 'income';
              NEW.flow_nature := 'fixed';
            ELSIF NEW.type = 'additional_income' THEN
              NEW.flow_type := 'income';
              NEW.flow_nature := 'additional';
            ELSIF NEW.type = 'fixed_expense' THEN
              NEW.flow_type := 'expense';
              NEW.flow_nature := 'fixed';
            ELSIF NEW.type = 'additional_expense' THEN
              NEW.flow_type := 'expense';
              NEW.flow_nature := 'additional';
            ELSIF NEW.type = 'bill' THEN
              NEW.flow_type := 'bill';
              NEW.flow_nature := 'fixed';
            END IF;
          ELSIF NEW.flow_nature IS DISTINCT FROM OLD.flow_nature THEN
            IF NEW.flow_type = 'income' AND NEW.flow_nature IN ('fixed', 'additional') THEN
              NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_income' ELSE 'additional_income' END;
            ELSIF NEW.flow_type = 'expense' AND NEW.flow_nature IN ('fixed', 'additional') THEN
              NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_expense' ELSE 'additional_expense' END;
            END IF;
          END IF;

          NEW.updated_at := CURRENT_TIMESTAMP;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS trg_segregation_sync_flow ON segregation;
        CREATE TRIGGER trg_segregation_sync_flow
          BEFORE INSERT OR UPDATE ON segregation
          FOR EACH ROW
          EXECUTE FUNCTION fn_segregation_sync_flow();

        CREATE INDEX IF NOT EXISTS idx_segregation_user_id ON segregation(user_id);
        CREATE INDEX IF NOT EXISTS idx_segregation_user_email ON segregation(user_email);
        CREATE INDEX IF NOT EXISTS idx_segregation_user_type ON segregation(user_id, type);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_segregation_id_user_unique ON segregation(id, user_id);
        CREATE INDEX IF NOT EXISTS idx_segregation_refund_of ON segregation(refund_of_segregation_id) WHERE refund_of_segregation_id IS NOT NULL;
      `,
    },
    {
      name: 'payments table',
      sql: `
        CREATE TABLE IF NOT EXISTS payments (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255),
          title VARCHAR(255),
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          date DATE DEFAULT CURRENT_DATE,
          status VARCHAR(50) DEFAULT 'completed',
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE payments ADD COLUMN IF NOT EXISTS name VARCHAR(255);
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS title VARCHAR(255);
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'completed';
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE payments ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);
        CREATE INDEX IF NOT EXISTS idx_payments_user_email ON payments(user_email);
      `,
    },
    {
      name: 'goal_wallets table',
      sql: `
        CREATE TABLE IF NOT EXISTS goal_wallets (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          target_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          saved_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          description TEXT DEFAULT '',
          status VARCHAR(50) DEFAULT 'in_progress',
          type VARCHAR(100) DEFAULT 'goal',
          balance NUMERIC(12, 2) DEFAULT 0.00,
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE goal_wallets ADD COLUMN IF NOT EXISTS type VARCHAR(100) DEFAULT 'goal';
        ALTER TABLE goal_wallets ADD COLUMN IF NOT EXISTS balance NUMERIC(12, 2) DEFAULT 0.00;
        ALTER TABLE goal_wallets ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE goal_wallets ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_goal_wallets_user_id ON goal_wallets(user_id);
        CREATE INDEX IF NOT EXISTS idx_goal_wallets_user_email ON goal_wallets(user_email);
      `,
    },
    {
      name: 'finance_records table',
      sql: `
        CREATE TABLE IF NOT EXISTS finance_records (
          id SERIAL PRIMARY KEY,
          type VARCHAR(50) NOT NULL DEFAULT 'additional_expense',
          name VARCHAR(255) NOT NULL,
          description TEXT DEFAULT '',
          date DATE DEFAULT CURRENT_DATE,
          time VARCHAR(50),
          schedule VARCHAR(100) DEFAULT 'One-time',
          category VARCHAR(100) DEFAULT 'General',
          associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet',
          wallet_id VARCHAR(100),
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          flow_type VARCHAR(30) DEFAULT 'expense',
          flow_nature VARCHAR(20) DEFAULT 'additional',
          excluded_from_totals BOOLEAN DEFAULT FALSE,
          source_type VARCHAR(30) DEFAULT 'manual',
          is_user_edited BOOLEAN DEFAULT FALSE,
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          user_email VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'additional_expense';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS name VARCHAR(255);
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS time VARCHAR(50);
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS schedule VARCHAR(100) DEFAULT 'One-time';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'General';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS wallet_id VARCHAR(100);
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS flow_type VARCHAR(30) DEFAULT 'expense';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS flow_nature VARCHAR(20) DEFAULT 'additional';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS excluded_from_totals BOOLEAN DEFAULT FALSE;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) DEFAULT 'manual';
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS is_user_edited BOOLEAN DEFAULT FALSE;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
        ALTER TABLE finance_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;

        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'finance_records'
              AND column_name = 'user_id' AND data_type <> 'integer'
          ) THEN
            ALTER TABLE finance_records
              ALTER COLUMN user_id TYPE INTEGER USING (
                CASE
                  WHEN TRIM(user_id::text) ~ '^[0-9]+$' THEN TRIM(user_id::text)::integer
                  ELSE NULL
                END
              );
          END IF;
        END $$;

        CREATE INDEX IF NOT EXISTS idx_finance_records_user_id ON finance_records(user_id);
        CREATE INDEX IF NOT EXISTS idx_finance_records_user_email ON finance_records(user_email);
        CREATE INDEX IF NOT EXISTS idx_finance_records_user_type ON finance_records(user_id, type);
      `,
    },
    {
      name: 'split_groups and related tables',
      sql: `
        CREATE TABLE IF NOT EXISTS split_groups (
          id SERIAL PRIMARY KEY,
          title VARCHAR(255) NOT NULL,
          location VARCHAR(255) DEFAULT '',
          currency VARCHAR(50) DEFAULT 'INR (₹)',
          description TEXT DEFAULT '',
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS split_group_members (
          id SERIAL PRIMARY KEY,
          group_id INTEGER NOT NULL REFERENCES split_groups(id) ON DELETE CASCADE,
          user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          name VARCHAR(150) NOT NULL,
          email VARCHAR(255),
          role VARCHAR(50) NOT NULL DEFAULT 'member',
          status VARCHAR(50) NOT NULL DEFAULT 'accepted',
          is_self BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS split_expenses (
          id SERIAL PRIMARY KEY,
          group_id INTEGER NOT NULL REFERENCES split_groups(id) ON DELETE CASCADE,
          title VARCHAR(255) NOT NULL,
          amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
          paid_by_member_id INTEGER REFERENCES split_group_members(id) ON DELETE SET NULL,
          paid_by_name VARCHAR(150) NOT NULL,
          created_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          expense_date DATE DEFAULT CURRENT_DATE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS split_expense_shares (
          id SERIAL PRIMARY KEY,
          expense_id INTEGER NOT NULL REFERENCES split_expenses(id) ON DELETE CASCADE,
          member_id INTEGER NOT NULL REFERENCES split_group_members(id) ON DELETE CASCADE,
          share_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          is_paid BOOLEAN NOT NULL DEFAULT FALSE
        );

        CREATE TABLE IF NOT EXISTS split_settlements (
          id SERIAL PRIMARY KEY,
          group_id INTEGER NOT NULL REFERENCES split_groups(id) ON DELETE CASCADE,
          from_member_id INTEGER REFERENCES split_group_members(id) ON DELETE SET NULL,
          from_name VARCHAR(150) NOT NULL,
          to_member_id INTEGER REFERENCES split_group_members(id) ON DELETE SET NULL,
          to_name VARCHAR(150) NOT NULL,
          amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
          debt_key VARCHAR(255),
          settled_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          notes TEXT DEFAULT '',
          settled_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `,
    },
    {
      name: 'ai_conversations and ai_chat_messages tables',
      sql: `
        CREATE TABLE IF NOT EXISTS ai_conversations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title VARCHAR(255) DEFAULT 'Financial Advisory Session',
          language VARCHAR(10) DEFAULT 'en-IN',
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_ai_conversations_user_id ON ai_conversations(user_id);
        CREATE INDEX IF NOT EXISTS idx_ai_conversations_updated_at ON ai_conversations(updated_at DESC);

        CREATE TABLE IF NOT EXISTS ai_chat_messages (
          id SERIAL PRIMARY KEY,
          conversation_id UUID NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role VARCHAR(20) NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
          content TEXT NOT NULL,
          tool_calls JSONB,
          tool_call_id VARCHAR(100),
          financial_data JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_conv_created ON ai_chat_messages(conversation_id, created_at ASC);
        CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_user_id ON ai_chat_messages(user_id);
      `,
    },
    {
      name: 'bills table',
      sql: `
        CREATE TABLE IF NOT EXISTS bills (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          description TEXT DEFAULT '',
          date DATE DEFAULT CURRENT_DATE,
          due_date DATE DEFAULT CURRENT_DATE,
          time VARCHAR(50),
          schedule VARCHAR(100) DEFAULT 'Monthly (1st)',
          category VARCHAR(100) DEFAULT 'Utilities',
          associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet',
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) DEFAULT 'pending',
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          user_email VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE bills ADD COLUMN IF NOT EXISTS due_date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE bills ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'pending';
        ALTER TABLE bills ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE bills ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_bills_user_id ON bills(user_id);
        CREATE INDEX IF NOT EXISTS idx_bills_user_email ON bills(user_email);
      `,
    },
    {
      name: 'goal_targets table',
      sql: `
        CREATE TABLE IF NOT EXISTS goal_targets (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          target_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          saved_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          description TEXT DEFAULT '',
          status VARCHAR(50) DEFAULT 'in_progress',
          type VARCHAR(100) DEFAULT 'goal',
          balance NUMERIC(12, 2) DEFAULT 0.00,
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          user_email VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE goal_targets ADD COLUMN IF NOT EXISTS type VARCHAR(100) DEFAULT 'goal';
        ALTER TABLE goal_targets ADD COLUMN IF NOT EXISTS balance NUMERIC(12, 2) DEFAULT 0.00;
        ALTER TABLE goal_targets ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE goal_targets ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_goal_targets_user_id ON goal_targets(user_id);
        CREATE INDEX IF NOT EXISTS idx_goal_targets_user_email ON goal_targets(user_email);
      `,
    },
    {
      name: 'expenses table',
      sql: `
        CREATE TABLE IF NOT EXISTS expenses (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          description TEXT DEFAULT '',
          date DATE DEFAULT CURRENT_DATE,
          time VARCHAR(50),
          category VARCHAR(100) DEFAULT 'General',
          associated_wallet VARCHAR(100) DEFAULT 'Primary Wallet',
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
          type VARCHAR(50) DEFAULT 'additional_expense',
          user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
          user_email VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE expenses ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'additional_expense';
        ALTER TABLE expenses ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE expenses ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);
        CREATE INDEX IF NOT EXISTS idx_expenses_user_id ON expenses(user_id);
        CREATE INDEX IF NOT EXISTS idx_expenses_user_email ON expenses(user_email);
      `,
    },
    {
      name: 'ai_pending_actions table',
      sql: `
        CREATE TABLE IF NOT EXISTS ai_pending_actions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          conversation_id UUID REFERENCES ai_conversations(id) ON DELETE SET NULL,
          action_type VARCHAR(50) NOT NULL,
          record_type VARCHAR(50),
          target_id INTEGER,
          payload JSONB NOT NULL,
          original_record JSONB,
          status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'executed', 'cancelled', 'expired')),
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          executed_at TIMESTAMPTZ,
          cancelled_at TIMESTAMPTZ
        );

        CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_user_status ON ai_pending_actions(user_id, status);
        CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_expires_at ON ai_pending_actions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_user_expires ON ai_pending_actions(user_id, expires_at);
      `,
    },
  ];

  for (const step of statements) {
    try {
      await client.query(step.sql);
    } catch (err) {
      console.warn(`⚠️ [STS FINTECH] Non-fatal notice in table initialization (${step.name}):`, err.message);
    }
  }

  // Ensure pending SQL migrations (including 006-013 bank statement ingestion) are verified/applied on startup
  try {
    const { runUp } = require('./scripts/migrate');
    const ownsClient = client === pool && typeof pool.connect === 'function';
    const migrationClient = ownsClient ? await pool.connect() : client;
    try {
      const newlyApplied = await runUp(migrationClient, { autoBaseline: true });
      if (newlyApplied.length > 0) {
        console.log(`✅ [STS FINTECH] Applied pending migrations on startup: ${newlyApplied.join(', ')}`);
      }
    } finally {
      if (ownsClient && migrationClient && typeof migrationClient.release === 'function') {
        migrationClient.release();
      }
    }
  } catch (migrationErr) {
    console.warn('⚠️ [STS FINTECH] Startup migration verification notice:', migrationErr.message);
  }

  try {
    await client.query(`
      ALTER TABLE extracted_rows ADD COLUMN IF NOT EXISTS txn_time VARCHAR(16) NULL;
    `);
  } catch (colErr) {
    console.warn('⚠️ [STS FINTECH] Non-fatal notice adding extracted_rows.txn_time:', colErr.message);
  }

  console.log('✅ [STS FINTECH] PostgreSQL tables verified and initialized: "users", "wallets", "segregation", "payments", "goal_wallets", "finance_records", "split_groups", "ai_conversations", "bills", "goal_targets", "expenses", "statement_files".');
};

pool.initDatabase = initDatabase;

module.exports = pool;
