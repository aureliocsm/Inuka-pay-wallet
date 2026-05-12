-- Users
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT UNIQUE NOT NULL,
  wallet_address TEXT NOT NULL,
  encrypted_private_key TEXT NOT NULL,
  country_code TEXT DEFAULT 'USD',
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Sessions
CREATE TABLE user_sessions (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  session_data JSONB DEFAULT '{}',
  last_activity TIMESTAMPTZ DEFAULT now()
);

-- PINs
CREATE TABLE user_pins (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL
);

-- Chamas (savings groups)
CREATE TABLE chamas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  invite_code TEXT UNIQUE NOT NULL,
  creator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  contract_address TEXT NOT NULL,
  creation_tx_hash TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Chama members
CREATE TABLE chama_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chama_id UUID REFERENCES chamas(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  role TEXT DEFAULT 'member' CHECK (role IN ('member','admin')),
  status TEXT DEFAULT 'active' CHECK (status IN ('active','inactive')),
  joined_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(chama_id, user_id)
);

-- Chama contributions
CREATE TABLE chama_contributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chama_id UUID REFERENCES chamas(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  amount_usd NUMERIC NOT NULL,
  token_symbol TEXT DEFAULT 'PUSD',
  tx_hash TEXT,
  status TEXT DEFAULT 'confirmed',
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Chama loans
CREATE TABLE chama_loans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chama_id UUID REFERENCES chamas(id) ON DELETE CASCADE,
  borrower_id UUID REFERENCES users(id) ON DELETE SET NULL,
  amount NUMERIC NOT NULL,
  duration_months INT NOT NULL,
  approvals_required INT DEFAULT 1,
  approvals_received INT DEFAULT 0,
  amount_repaid NUMERIC DEFAULT 0,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending','approved','active','repaid','defaulted')),
  loan_address TEXT UNIQUE,
  tx_hash TEXT,
  disbursement_tx_hash TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Campaigns (fundraisers)
CREATE TABLE campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  campaign_code TEXT UNIQUE NOT NULL,
  creator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  contract_address TEXT NOT NULL,
  target_amount NUMERIC NOT NULL,
  duration_days INT NOT NULL,
  is_claimed BOOLEAN DEFAULT false,
  tx_hash TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Campaign donations
CREATE TABLE campaign_donations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID REFERENCES campaigns(id) ON DELETE CASCADE,
  donor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  amount NUMERIC NOT NULL,
  tx_hash TEXT,
  status TEXT DEFAULT 'confirmed',
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Transactions (off‑chain log)
CREATE TABLE transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id UUID REFERENCES users(id) ON DELETE SET NULL,
  recipient_id UUID REFERENCES users(id) ON DELETE SET NULL,
  recipient_phone TEXT,
  recipient_wallet TEXT,
  amount NUMERIC NOT NULL,
  token TEXT DEFAULT 'PUSD',
  tx_hash TEXT,
  status TEXT DEFAULT 'pending',
  type TEXT DEFAULT 'p2p_transfer',
  created_at TIMESTAMPTZ DEFAULT now()
);