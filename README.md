# Inuka Pay – WhatsApp Banking on Solana

**Inuka Pay** lets users create savings groups (Chamas), request loans, run fundraisers, and send/receive
PUSD stablecoin – all through WhatsApp. Built on Solana devnet (testnet ready).

### Architecture

- **Solana Anchor Program** (`programs/inuka-pay/`) – On‑chain logic for Chamas, loans, campaigns.
- **Supabase Edge Function** (`supabase/functions/whatsapp-webhook/`) – WhatsApp bot handler.
- **Supabase PostgreSQL** – User data, sessions, off‑chain transaction history.
- **Meta WhatsApp Cloud API** – Interactive messages (buttons, lists).

### Quick Start

1. **Clone & install**
   ```bash
   git clone https://github.com/your-org/inuka-pay.git
   cd inuka-pay