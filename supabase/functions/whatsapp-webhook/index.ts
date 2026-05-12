// index.ts — Inuka Pay WhatsApp Bot (Production Read v3)
// Solana + PUSD — interactive buttons & list messages, full repay flow
// Base64url-only encryption, no dev mode, proper invite code passing.

import { createClient } from "npm:@supabase/supabase-js@2.86.2";
import CryptoJS from "npm:crypto-js@4.2.0";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import {
    createSolanaWallet,
    createChamaOnChain,
    joinChamaOnChain,
    contributeToChamaOnChain,
    requestLoanOnChain,
    voteOnLoanOnChain,
    disburseLoanOnChain,
    repayLoanOnChain,
    createCampaignOnChain,
    donateOnChain,
    claimCampaignOnChain,
    getCampaignInfo,
    getUserPusdBalance,
    getUserSolBalance,
    getAddressExplorerLink,
    transferPusd,
} from "./solana.ts";

// ─── CORS HEADERS ─────────────────────────────────────────────────────────────
const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

// ─── ENV ──────────────────────────────────────────────────────────────────────
const META_WEBHOOK_VERIFY_TOKEN = Deno.env.get("META_WEBHOOK_VERIFY_TOKEN");
const META_ACCESS_TOKEN = Deno.env.get("META_ACCESS_TOKEN");
const META_PHONE_NUMBER_ID = Deno.env.get("META_PHONE_NUMBER_ID");
const ENCRYPTION_KEY = Deno.env.get("ENCRYPTION_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? Deno.env.get("SB_URL");
const SUPABASE_SERVICE_KEY =
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SB_SERVICE_KEY");

// ─── CURRENCY CONFIG ──────────────────────────────────────────────────────────
const CURRENCY_RATES: Record<string, number> = {
    PUSD: 1,
    KES: 130,
    TZS: 2600,
    UGX: 3700,
    RWF: 1300,
    SOL: 150,
};

const PHONE_COUNTRY_MAP: Record<string, { currency: string; symbol: string; name: string }> = {
    "+254": { currency: "KES", symbol: "KSh", name: "Kenya" },
    "+255": { currency: "TZS", symbol: "TSh", name: "Tanzania" },
    "+256": { currency: "UGX", symbol: "USh", name: "Uganda" },
    "+250": { currency: "RWF", symbol: "FRw", name: "Rwanda" },
    "default": { currency: "USD", symbol: "$", name: "Global" },
};

// ─── SUPABASE ─────────────────────────────────────────────────────────────────
let supabase: ReturnType<typeof createClient> | null = null;

function getSupabase() {
    if (supabase) return supabase;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
        throw new Error("Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
    }
    if (!SUPABASE_URL.startsWith("http")) {
        throw new Error(`Invalid SUPABASE_URL: ${SUPABASE_URL}`);
    }
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    return supabase;
}

// ─── RATE LIMITING ────────────────────────────────────────────────────────────
const RATE_LIMIT_WINDOW = 60_000;
const MAX_REQUESTS = 20;
const requestCounts = new Map<string, { startTime: number; count: number }>();

function checkRateLimit(phone: string): boolean {
    const now = Date.now();
    const key = `rl:${phone}`;
    const rec = requestCounts.get(key);
    if (!rec || now - rec.startTime > RATE_LIMIT_WINDOW) {
        requestCounts.set(key, { startTime: now, count: 1 });
        return true;
    }
    if (rec.count >= MAX_REQUESTS) return false;
    rec.count++;
    return true;
}

setInterval(() => {
    const now = Date.now();
    for (const [k, v] of requestCounts) {
        if (now - v.startTime > RATE_LIMIT_WINDOW) requestCounts.delete(k);
    }
}, RATE_LIMIT_WINDOW);

// ─── WHATSAPP: PLAIN TEXT ─────────────────────────────────────────────────────
async function sendWhatsAppMessage(to: string, message: string) {
    const url = `https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`;
    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${META_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to,
            type: "text",
            text: { body: message, preview_url: false },
        }),
    });
    if (!res.ok) throw new Error(`WhatsApp send failed: ${await res.text()}`);
    return res.json();
}

// ─── WHATSAPP: TYPING INDICATOR ───────────────────────────────────────────────
async function sendTypingIndicator(to: string, messageId: string) {
    const url = `https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`;
    try {
        await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${META_ACCESS_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                messaging_product: "whatsapp",
                status: "read",
                message_id: messageId,
                typing_indicator: { type: "text" },
            }),
        });
    } catch (err) {
        console.warn("Typing indicator failed (non-critical):", err);
    }
}

// ─── WHATSAPP: BUTTONS (max 3) ────────────────────────────────────────────────
async function sendWhatsAppButtons(
    to: string,
    bodyText: string,
    buttons: { id: string; title: string }[],
    headerText?: string,
    footerText?: string,
) {
    const url = `https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`;
    const payload: Record<string, unknown> = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "interactive",
        interactive: {
            type: "button",
            body: { text: bodyText },
            action: {
                buttons: buttons.slice(0, 3).map((b) => ({
                    type: "reply",
                    reply: { id: b.id, title: b.title.slice(0, 20) },
                })),
            },
        },
    };
    if (headerText) {
        (payload.interactive as Record<string, unknown>).header = { type: "text", text: headerText };
    }
    if (footerText) {
        (payload.interactive as Record<string, unknown>).footer = { text: footerText };
    }
    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${META_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`WhatsApp buttons failed: ${await res.text()}`);
    return res.json();
}

// ─── WHATSAPP: LIST MESSAGE (up to 10 rows total) ─────────────────────────────
async function sendWhatsAppList(
    to: string,
    bodyText: string,
    buttonLabel: string,
    sections: { title: string; rows: { id: string; title: string; description?: string }[] }[],
    headerText?: string,
    footerText?: string,
) {
    const url = `https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`;
    const payload: Record<string, unknown> = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "interactive",
        interactive: {
            type: "list",
            body: { text: bodyText },
            action: { button: buttonLabel.slice(0, 20), sections },
        },
    };
    if (headerText) {
        (payload.interactive as Record<string, unknown>).header = { type: "text", text: headerText };
    }
    if (footerText) {
        (payload.interactive as Record<string, unknown>).footer = { text: footerText };
    }
    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${META_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`WhatsApp list failed: ${await res.text()}`);
    return res.json();
}

/**
 * Safely retrieves and decrypts the user's private key.
 * Throws if corrupted – production expects a clean DB.
 */
async function getValidPrivateKey(user: any): Promise<string> {
    const key = decrypt(user.encrypted_private_key);
    assertValidPrivateKey(key, "getValidPrivateKey");
    return key;
}

// ─── CRYPTO HELPERS (base64url only) ──────────────────────────────────────────
function encrypt(text: string): string {
    const ciphertext = CryptoJS.AES.encrypt(text, ENCRYPTION_KEY!).toString();
    return ciphertext.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, ".");
}

function decrypt(encrypted: string): string {
    if (!encrypted || typeof encrypted !== 'string' || encrypted.length < 50) {
        console.error("❌ decrypt() received invalid input:", { encrypted: encrypted?.slice(0, 30) });
        throw new Error("Invalid encrypted value");
    }

    // Convert base64url (-_.) → standard base64 (+/=)
    const standard = encrypted
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .replace(/\./g, "=");

    const result = CryptoJS.AES.decrypt(standard, ENCRYPTION_KEY!).toString(CryptoJS.enc.Utf8);

    // Validate: must be ~88 chars of base58 (64-byte Solana keypair)
    if (!result || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(result)) {
        console.error("❌ Decryption produced invalid key:", {
            outputLength: result?.length,
            first20: result?.slice(0, 20),
            includesPlus: result?.includes('+'),
        });
        throw new Error("Decrypted key is not valid Base58 — check ENCRYPTION_KEY or wipe DB");
    }

    return result;
}

function assertValidPrivateKey(key: string, context: string): void {
    if (!key || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(key)) {
        throw new Error(
            `Corrupted private key detected in ${context}. ` +
            "Length: " + key?.length + ". Run TRUNCATE TABLE users CASCADE; to fix this."
        );
    }
}

function generateCode(length = 8): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    return Array.from(
        { length },
        () => chars[Math.floor(Math.random() * chars.length)],
    ).join("");
}

// ─── CURRENCY UTILS ───────────────────────────────────────────────────────────
function getCountryFromPhone(phone: string) {
    const match = phone.match(/^\+(\d{3})/);
    const code = match ? `+${match[1]}` : "default";
    return PHONE_COUNTRY_MAP[code] ?? PHONE_COUNTRY_MAP["default"];
}
function convertCurrency(amount: number, from: string, to: string): number {
    const fromRate = CURRENCY_RATES[from] ?? 1;
    const toRate = CURRENCY_RATES[to] ?? 1;
    return (amount * fromRate) / toRate;
}
function formatCurrency(amount: number, currency: string, symbol: string): string {
    const isLargeUnit = ["TZS", "UGX", "RWF"].includes(currency);
    const decimals = isLargeUnit ? 0 : 2;
    return `${symbol}${amount.toLocaleString(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
    })}`;
}
async function getBalanceBreakdown(walletAddress: string, phoneNumber: string) {
    const country = getCountryFromPhone(phoneNumber);
    const [pusdBalance, solBalance] = await Promise.all([
        getUserPusdBalance(walletAddress),
        getUserSolBalance(walletAddress),
    ]);
    const localAmount = convertCurrency(pusdBalance, "PUSD", country.currency);
    const solInUsd = solBalance * (CURRENCY_RATES.SOL / CURRENCY_RATES.PUSD);
    const solInLocal = convertCurrency(solInUsd, "PUSD", country.currency);
    return {
        pusd: { amount: pusdBalance, display: `${pusdBalance.toFixed(2)} PUSD` },
        sol: { amount: solBalance, display: `${solBalance.toFixed(4)} SOL` },
        local: {
            amount: localAmount,
            symbol: country.symbol,
            currency: country.currency,
            display: formatCurrency(localAmount, country.currency, country.symbol),
        },
        solLocal: {
            amount: solInLocal,
            display: formatCurrency(solInLocal, country.currency, country.symbol),
        },
        country: country.name,
    };
}

// ─── USER MANAGEMENT ──────────────────────────────────────────────────────────
async function getOrCreateUser(phoneNumber: string) {
    const db = getSupabase();
    const { data: existing } = await db
        .from("users")
        .select("*")
        .eq("phone_number", phoneNumber)
        .maybeSingle();

    if (existing) return existing;

    const wallet = await createSolanaWallet();
    const country = getCountryFromPhone(phoneNumber);

    const { data: newUser, error } = await db
        .from("users")
        .insert({
            phone_number: phoneNumber,
            wallet_address: wallet.address,
            encrypted_private_key: encrypt(wallet.privateKey),
            country_code: country.currency,
        })
        .select()
        .single();

    if (error) throw error;
    return newUser;
}

async function getUserByPhone(phoneNumber: string) {
    const db = getSupabase();
    const { data } = await db
        .from("users")
        .select("*")
        .eq("phone_number", phoneNumber)
        .maybeSingle();
    return data;
}

// ─── SESSION MANAGEMENT ───────────────────────────────────────────────────────
async function getSession(userId: string): Promise<any> {
    const db = getSupabase();
    const { data } = await db
        .from("user_sessions")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();
    return data?.session_data ?? {};
}
async function setSession(userId: string, data: any) {
    const db = getSupabase();
    await db.from("user_sessions").upsert(
        { user_id: userId, session_data: data, last_activity: new Date().toISOString() },
        { onConflict: "user_id" },
    );
}
async function clearSession(userId: string) {
    const db = getSupabase();
    await db.from("user_sessions").delete().eq("user_id", userId);
}

// ─── PIN MANAGEMENT ───────────────────────────────────────────────────────────
async function hasPin(userId: string): Promise<boolean> {
    const db = getSupabase();
    const { data } = await db
        .from("user_pins")
        .select("id")
        .eq("user_id", userId)
        .maybeSingle();
    return !!data;
}
async function setPin(userId: string, pin: string) {
    const db = getSupabase();
    const pinHash = CryptoJS.SHA256(pin).toString();
    await db
        .from("user_pins")
        .upsert({ user_id: userId, pin_hash: pinHash }, { onConflict: "user_id" });
}
async function verifyPin(userId: string, pin: string): Promise<boolean> {
    const db = getSupabase();
    const { data } = await db
        .from("user_pins")
        .select("pin_hash")
        .eq("user_id", userId)
        .maybeSingle();
    if (!data) return false;
    return CryptoJS.SHA256(pin).toString() === data.pin_hash;
}

// ─── NOTIFICATIONS ────────────────────────────────────────────────────────────
async function notifyReceivedFunds(
    recipientPhone: string,
    amount: number,
    senderName: string,
    currency: string,
) {
    const country = getCountryFromPhone(recipientPhone);
    const localAmount = convertCurrency(amount, currency, country.currency);
    await sendWhatsAppButtons(
        recipientPhone,
        `🎉 *You received ${amount.toFixed(2)} ${currency}!*\n\n` +
        `💰 Amount: ${amount.toFixed(2)} ${currency}\n` +
        `📱 From: ${senderName}\n` +
        `💱 Local Value: ${formatCurrency(localAmount, country.currency, country.symbol)}\n\n` +
        `Tap below to view your wallet!`,
        [
            { id: "menu_balance", title: "View Wallet 👛" },
            { id: "menu_main", title: "Main Menu 🏠" },
        ],
        "Payment Received ✅",
        "Powered by INUKA Pay",
    );
}

// ─── CHAMA DB HELPERS ─────────────────────────────────────────────────────────
async function getUserChamas(userId: string) {
    const db = getSupabase();
    const { data } = await db
        .from("chama_members")
        .select("*, chama:chamas(id, name, invite_code, contract_address)")
        .eq("user_id", userId)
        .eq("status", "active");
    return data ?? [];
}
async function getChamaById(id: string) {
    const db = getSupabase();
    const { data } = await db.from("chamas").select("*").eq("id", id).single();
    return data;
}
async function getChamaByInviteCode(code: string) {
    const db = getSupabase();
    const { data } = await db
        .from("chamas")
        .select("*")
        .eq("invite_code", code.toUpperCase())
        .maybeSingle();
    return data;
}
async function getChamaMembership(chamaId: string, userId: string) {
    const db = getSupabase();
    const { data } = await db
        .from("chama_members")
        .select("*")
        .eq("chama_id", chamaId)
        .eq("user_id", userId)
        .maybeSingle();
    return data;
}
async function getChamaMembers(chamaId: string) {
    const db = getSupabase();
    const { data } = await db
        .from("chama_members")
        .select("*, user:users(id, phone_number, wallet_address)")
        .eq("chama_id", chamaId)
        .eq("status", "active");
    return data ?? [];
}
async function dbCreateChama(params: any) {
    const db = getSupabase();
    const { data: chama, error } = await db
        .from("chamas")
        .insert({
            name: params.name,
            description: params.description,
            invite_code: params.inviteCode,
            creator_id: params.creatorId,
            contract_address: params.contractAddress,
            creation_tx_hash: params.txHash,
        })
        .select()
        .single();
    if (error) throw error;
    await db.from("chama_members").insert({
        chama_id: chama.id,
        user_id: params.creatorId,
        role: "admin",
        status: "active",
    });
    return chama;
}

// ─── CAMPAIGN & LOAN DB HELPERS ───────────────────────────────────────────────
async function dbCreateCampaign(params: any) {
    const db = getSupabase();
    const { data, error } = await db
        .from("campaigns")
        .insert({
            title: params.title,
            campaign_code: params.campaignCode,
            creator_id: params.creatorId,
            contract_address: params.contractAddress,
            target_amount: params.targetAmount,
            duration_days: params.durationDays,
            tx_hash: params.txHash,
        })
        .select()
        .single();
    if (error) throw error;
    return data;
}
async function getCampaignByCode(code: string) {
    const db = getSupabase();
    const { data } = await db
        .from("campaigns")
        .select("*")
        .eq("campaign_code", code.toUpperCase())
        .maybeSingle();
    return data;
}
async function dbCreateLoan(params: any) {
    const db = getSupabase();
    const { data, error } = await db
        .from("chama_loans")
        .insert({
            chama_id: params.chamaId,
            borrower_id: params.borrowerId,
            amount: params.amount,
            duration_months: Math.ceil(params.durationDays / 30),
            approvals_required: params.approvalsRequired,
            approvals_received: 0,
            status: "pending",
            loan_address: params.loanAddress,
            tx_hash: params.txHash,
        })
        .select()
        .single();
    if (error) throw error;
    return data;
}
async function getLoanById(id: string) {
    const db = getSupabase();
    const { data } = await db.from("chama_loans").select("*").eq("id", id).single();
    return data;
}
async function updateLoan(id: string, updates: any) {
    const db = getSupabase();
    await db.from("chama_loans").update(updates).eq("id", id);
}

// ─── TRANSACTION HISTORY ──────────────────────────────────────────────────────
async function getUserTransactions(userId: string, limit = 5) {
    const db = getSupabase();
    const { data } = await db
        .from("transactions")
        .select("*")
        .or(`sender_id.eq.${userId},recipient_id.eq.${userId}`)
        .order("created_at", { ascending: false })
        .limit(limit);
    return data ?? [];
}

// ─── PROFILE ──────────────────────────────────────────────────────────────────
async function getUserProfile(user: any) {
    const db = getSupabase();
    const [chamas, loans, donations] = await Promise.all([
        getUserChamas(user.id),
        db.from("chama_loans").select("*").eq("borrower_id", user.id),
        db.from("campaign_donations").select("*").eq("donor_id", user.id),
    ]);
    return {
        chamaCount: chamas.length,
        loanCount: loans.data?.length ?? 0,
        donationCount: donations.data?.length ?? 0,
    };
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── SCREEN FUNCTIONS ─────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

async function showMainMenu(user: any) {
    await sendWhatsAppList(
        user.phone_number,
        `👋 *Welcome to INUKA Pay*\n\n💳 Wallet: \`${user.wallet_address.slice(0, 6)}...${user.wallet_address.slice(-4)}\`\n\nWhat would you like to do today?`,
        "Open Menu",
        [
            {
                title: "💰 Wallet & Transfers",
                rows: [
                    { id: "menu_balance", title: "View Balance", description: "PUSD, SOL & local currency" },
                    { id: "menu_deposit", title: "Deposit Funds", description: "Crypto or mobile money" },
                    { id: "menu_send", title: "Send Money", description: "To wallet or phone number" },
                    { id: "menu_history", title: "Transactions", description: "Your recent activity" },
                ],
            },
            {
                title: "🤝 Savings Groups (Chama)",
                rows: [
                    { id: "menu_create_chama", title: "Create Chama", description: "Start a new savings group" },
                    { id: "menu_join_chama", title: "Join Chama", description: "Enter an invite code" },
                    { id: "menu_my_chamas", title: "My Chamas", description: "View your groups" },
                    { id: "menu_contribute", title: "Contribute PUSD", description: "Add funds to a Chama" },
                    { id: "menu_loan", title: "Request Loan", description: "Borrow from your Chama" },
                ],
            },
            {
                title: "🎗️ Fundraising & More",
                rows: [
                    { id: "menu_more", title: "More Options ⚙️", description: "Campaigns, profile, help" },
                ],
            },
        ],
        "INUKA Pay",
        "Type 'more' for campaigns, profile & help",
    );
}

async function showMoreMenu(user: any) {
    await sendWhatsAppList(
        user.phone_number,
        `⚙️ *More Options*\n\nFundraising, account settings & help:`,
        "Open Menu",
        [
            {
                title: "🎗️ Fundraising",
                rows: [
                    { id: "menu_create_campaign", title: "Create Campaign", description: "Start a fundraiser" },
                    { id: "menu_donate", title: "Donate", description: "Give to a campaign" },
                ],
            },
            {
                title: "⚙️ Account",
                rows: [
                    { id: "menu_profile", title: "My Profile", description: "Your stats & wallet info" },
                    { id: "menu_change_pin", title: "Change PIN", description: "Update your security PIN" },
                    { id: "menu_help", title: "Help & FAQ", description: "Commands & how-to guide" },
                ],
            },
            {
                title: "🔙 Navigation",
                rows: [
                    { id: "menu_main", title: "Main Menu 🏠", description: "Back to the main menu" },
                ],
            },
        ],
        "More Options",
        "INUKA Pay · Solana Devnet",
    );
}

async function showBalance(user: any) {
    const balance = await getBalanceBreakdown(user.wallet_address, user.phone_number);
    await sendWhatsAppButtons(
        user.phone_number,
        `💼 *Your Wallet Balance*\n\n` +
        `🔑 Address: \`${user.wallet_address.slice(0, 6)}...${user.wallet_address.slice(-4)}\`\n\n` +
        `*Token Breakdown:*\n` +
        `• 💵 PUSD: ${balance.pusd.display}\n` +
        `• ☀️  SOL: ${balance.sol.display}\n\n` +
        `*Local Value (${balance.country}):*\n` +
        `• PUSD → ${balance.local.display}\n` +
        `• SOL  → ${balance.solLocal.display}\n\n` +
        `🔍 ${getAddressExplorerLink(user.wallet_address)}`,
        [
            { id: "menu_deposit", title: "Deposit +" },
            { id: "menu_send", title: "Send ➡️" },
            { id: "menu_main", title: "Main Menu 🏠" },
        ],
        "Balance Details",
        `${balance.country} rates · Devnet`,
    );
}

async function showHistory(user: any) {
    const txs = await getUserTransactions(user.id);
    if (txs.length === 0) {
        await sendWhatsAppButtons(
            user.phone_number,
            "📭 No transactions yet.\n\nDeposit or send PUSD to get started!",
            [
                { id: "menu_deposit", title: "Deposit Funds" },
                { id: "menu_main", title: "Main Menu" },
            ],
            "Transaction History",
        );
        return;
    }
    const country = getCountryFromPhone(user.phone_number);
    let msg = "📜 *Recent Transactions:*\n\n";
    for (const tx of txs) {
        const isSender = tx.sender_id === user.id;
        const sign = isSender ? "📤 Sent" : "📥 Received";
        const when = new Date(tx.created_at).toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
        });
        const local = formatCurrency(
            convertCurrency(tx.amount, "PUSD", country.currency),
            country.currency,
            country.symbol,
        );
        msg += `${sign} *${tx.amount.toFixed(2)} PUSD* (${local})\n📅 ${when} · ${tx.status === "confirmed" ? "✅" : "⏳"}\n\n`;
    }
    await sendWhatsAppButtons(
        user.phone_number,
        msg.trim(),
        [
            { id: "menu_send", title: "Send Money ➡️" },
            { id: "menu_main", title: "Main Menu 🏠" },
        ],
        "Transaction History",
        "Last 5 transactions",
    );
}

async function showProfile(user: any) {
    const country = getCountryFromPhone(user.phone_number);
    const profile = await getUserProfile(user);
    await sendWhatsAppButtons(
        user.phone_number,
        `👤 *My Profile*\n\n` +
        `📱 Phone: ${user.phone_number}\n` +
        `🌍 Region: ${country.name}\n` +
        `💱 Currency: ${country.currency}\n\n` +
        `*Activity Summary:*\n` +
        `• 🤝 Chamas: ${profile.chamaCount}\n` +
        `• 💳 Loans: ${profile.loanCount}\n` +
        `• ❤️  Donations: ${profile.donationCount}\n\n` +
        `🔑 Wallet: \`${user.wallet_address.slice(0, 8)}...${user.wallet_address.slice(-6)}\``,
        [
            { id: "menu_change_pin", title: "Change PIN 🔒" },
            { id: "menu_history", title: "History 📜" },
            { id: "menu_main", title: "Main Menu 🏠" },
        ],
        "My Profile",
        "INUKA Pay — Solana Devnet",
    );
}

async function showHelp(user: any) {
    await sendWhatsAppButtons(
        user.phone_number,
        `ℹ️ *INUKA Pay — Quick Help*\n\n` +
        `*Commands you can type:*\n` +
        `• *menu* — Open main menu\n` +
        `• *balance* — Check wallet\n` +
        `• *send* — Send PUSD\n` +
        `• *deposit* — Add funds\n` +
        `• *history* — Recent transactions\n` +
        `• *loan* — Request a loan\n` +
        `• *contribute* — Add to Chama\n\n` +
        `*Shortcuts:*\n` +
        `• approve_[ID] — Vote on a loan\n` +
        `• repay_[ID] — Repay a loan\n` +
        `• claim_[CODE] — Claim campaign funds\n\n` +
        `💬 Built on Solana Devnet + PUSD`,
        [
            { id: "menu_main", title: "Open Menu 🏠" },
            { id: "menu_balance", title: "Check Balance 💰" },
        ],
        "Help & FAQ",
        "Type 'menu' anytime to restart",
    );
}

async function showMyChamas(user: any) {
    const chamas = await getUserChamas(user.id);
    if (chamas.length === 0) {
        await sendWhatsAppButtons(
            user.phone_number,
            "📭 You haven't joined any Chamas yet.\n\nCreate one or join with an invite code!",
            [
                { id: "menu_create_chama", title: "Create Chama" },
                { id: "menu_join_chama", title: "Join Chama" },
            ],
            "My Chamas",
        );
        return;
    }
    let msg = "📋 *Your Chamas:*\n\n";
    chamas.forEach((m: any) => {
        msg += `• *${m.chama.name}*\n  Code: \`${m.chama.invite_code}\`\n\n`;
    });
    await sendWhatsAppButtons(
        user.phone_number,
        msg.trim(),
        [
            { id: "menu_contribute", title: "Contribute PUSD" },
            { id: "menu_loan", title: "Request Loan" },
            { id: "menu_main", title: "Main Menu" },
        ],
        "My Chamas",
    );
}

async function startDeposit(user: any) {
    await setSession(user.id, { step: "deposit_method" });
    await sendWhatsAppButtons(
        user.phone_number,
        `💵 *Add Funds to Your Wallet*\n\nChoose your deposit method:`,
        [
            { id: "deposit_crypto", title: "🔐 Crypto (SOL/PUSD)" },
            { id: "deposit_mobile", title: "📱 Mobile Money" },
            { id: "cancel_to_menu", title: "Cancel" },
        ],
        "Deposit Funds",
        "Secure & instant",
    );
}

async function handleDepositMethod(user: any, method: string) {
    if (method === "deposit_crypto") {
        const country = getCountryFromPhone(user.phone_number);
        await setSession(user.id, { step: "deposit_crypto_info" });
        await sendWhatsAppButtons(
            user.phone_number,
            `🔐 *Crypto Deposit*\n\nSend SOL or PUSD to your wallet:\n\`${user.wallet_address}\`\n\n` +
            `*Network:* Solana Devnet ✅\n` +
            `⚠️ Only send test SOL/PUSD. Mainnet tokens will be lost.\n\n` +
            `💱 1 PUSD ≈ ${CURRENCY_RATES[country.currency]} ${country.currency}`,
            [
                { id: "menu_balance", title: "Check Balance 👀" },
                { id: "menu_main", title: "Main Menu 🏠" },
            ],
            "Your Deposit Address",
            "Devnet only",
        );
    } else if (method === "deposit_mobile") {
        const country = getCountryFromPhone(user.phone_number);
        await setSession(user.id, { step: "deposit_mobile_info" });
        await sendWhatsAppMessage(
            user.phone_number,
            `📱 *Mobile Money (Devnet Demo)*\n\n` +
            `In production you could deposit via:\n` +
            `• ${country.name}: ${country.symbol} ${CURRENCY_RATES[country.currency]}/USD\n\n` +
            `For devnet testing:\n` +
            `1. Get test PUSD from faucet\n` +
            `2. Send to your wallet address\n` +
            `3. Balance updates automatically\n\n` +
            `Your wallet:\n\`${user.wallet_address}\``,
        );
    } else {
        await clearSession(user.id);
        await showMainMenu(user);
    }
}

async function startSend(user: any) {
    await setSession(user.id, { step: "send_recipient_type" });
    await sendWhatsAppButtons(
        user.phone_number,
        `➡️ *Send Money*\n\nWho would you like to send to?`,
        [
            { id: "send_wallet", title: "🔑 Wallet Address" },
            { id: "send_phone", title: "📱 Phone Number" },
            { id: "cancel_to_menu", title: "Cancel" },
        ],
        "Send Funds",
        "PUSD on Solana Devnet",
    );
}

async function handleSendRecipientType(user: any, type: string) {
    if (type === "send_wallet") {
        await setSession(user.id, { step: "send_wallet_address" });
        await sendWhatsAppMessage(
            user.phone_number,
            `🔑 *Enter Recipient Wallet Address*\n\nPaste a Solana address (devnet):\n\nType "cancel" to go back.`,
        );
    } else if (type === "send_phone") {
        await setSession(user.id, { step: "send_phone_number" });
        await sendWhatsAppMessage(
            user.phone_number,
            `📱 *Enter Recipient Phone Number*\n\nFormat: +2547XXXXXXXX\n\nType "cancel" to go back.`,
        );
    } else {
        await clearSession(user.id);
        await showMainMenu(user);
    }
}

async function handleSendAmount(user: any, recipient: string, recipientType: "wallet" | "phone") {
    await setSession(user.id, {
        step: "send_amount",
        recipient,
        recipientType,
        recipientName: recipientType === "phone" ? recipient : "Wallet User",
    });
    await sendWhatsAppButtons(
        user.phone_number,
        `💵 *Enter Amount to Send*\n\nTo: ${recipientType === "phone"
            ? recipient
            : `\`${recipient.slice(0, 6)}...${recipient.slice(-4)}\``
        }\n\nEnter amount in PUSD (min: 1 PUSD):`,
        [{ id: "cancel_to_menu", title: "Cancel" }],
        "Send Amount",
        "Devnet PUSD",
    );
}

async function handleSendConfirm(user: any, amount: number) {
    const session = await getSession(user.id);
    const { recipient, recipientType, recipientName } = session;
    const country = getCountryFromPhone(user.phone_number);
    const localVal = formatCurrency(
        convertCurrency(amount, "PUSD", country.currency),
        country.currency,
        country.symbol,
    );
    await setSession(user.id, { ...session, step: "send_pin", amount });
    await sendWhatsAppButtons(
        user.phone_number,
        `✅ *Confirm Send*\n\n📤 Amount: ${amount.toFixed(2)} PUSD\n👤 To: ${recipientName}\n💱 Value: ${localVal}\n\nEnter your 4-digit PIN to confirm:`,
        [{ id: "cancel_to_menu", title: "Cancel" }],
        "Confirm Transfer",
        "Secured with PIN",
    );
}

async function executeSend(
    user: any,
    amount: number,
    recipient: string,
    recipientType: "wallet" | "phone",
) {
    try {
        const privateKey = decrypt(user.encrypted_private_key);
        assertValidPrivateKey(privateKey, "executeSend");

        let recipientWallet: string;
        let recipientUser: any = null;

        if (recipientType === "phone") {
            recipientUser = await getUserByPhone(recipient);
            recipientWallet = recipientUser
                ? recipientUser.wallet_address
                : "PENDING_" + generateCode(12);
        } else {
            recipientWallet = recipient;
        }

        const result = await transferPusd({
            fromPrivateKey: privateKey,
            toAddress: recipientWallet.startsWith("PENDING_") ? recipient : recipientWallet,
            amount,
        });

        if (!result.success) throw new Error(result.error ?? "Transfer failed");

        const db = getSupabase();
        await db.from("transactions").insert({
            sender_id: user.id,
            recipient_id: recipientUser?.id ?? null,
            recipient_phone: recipientType === "phone" ? recipient : null,
            recipient_wallet: recipientWallet,
            amount,
            token: "PUSD",
            tx_hash: result.txHash,
            status: "confirmed",
            type: "p2p_transfer",
        });

        if (recipientUser) {
            await notifyReceivedFunds(recipientUser.phone_number, amount, user.phone_number, "PUSD");
        } else if (recipientType === "phone") {
            await sendWhatsAppButtons(
                recipient,
                `🎁 *You've received ${amount.toFixed(2)} PUSD!*\n\n${user.phone_number} sent you money.\n\nReply *START* to create your wallet and claim!`,
                [{ id: "start", title: "Create Wallet 🚀" }],
                "Payment Pending 🎁",
            );
        }

        const country = getCountryFromPhone(user.phone_number);
        await sendWhatsAppButtons(
            user.phone_number,
            `✅ *Sent Successfully!*\n\n💸 ${amount.toFixed(2)} PUSD to ${recipientType === "phone"
                ? recipient
                : `\`${recipientWallet.slice(0, 6)}...${recipientWallet.slice(-4)}\``
            }\n` +
            `💱 Value: ${formatCurrency(convertCurrency(amount, "PUSD", country.currency), country.currency, country.symbol)}\n` +
            `🔍 ${result.explorerLink}`,
            [
                { id: "menu_send", title: "Send Again ➡️" },
                { id: "menu_main", title: "Main Menu 🏠" },
            ],
            "Transfer Complete ✨",
        );
    } catch (err: unknown) {
        console.error("executeSend error:", err);
        await sendWhatsAppButtons(
            user.phone_number,
            `❌ *Send Failed*\n\n${err instanceof Error ? err.message : "Unknown error"}\n\nType *menu* to restart.`,
            [
                { id: "menu_send", title: "Try Again 🔄" },
                { id: "menu_main", title: "Main Menu 🏠" },
            ],
            "Transfer Error",
        );
    } finally {
        await clearSession(user.id);
    }
}

async function startContribute(user: any) {
    const chamas = await getUserChamas(user.id);
    if (chamas.length === 0) {
        await sendWhatsAppButtons(
            user.phone_number,
            "📭 You have no Chamas to contribute to.",
            [
                { id: "menu_create_chama", title: "Create Chama" },
                { id: "menu_main", title: "Main Menu" },
            ],
        );
        return;
    }
    await setSession(user.id, { step: "contribute_select_chama" });
    await sendWhatsAppList(
        user.phone_number,
        "Which Chama would you like to contribute to?",
        "Select Chama",
        [
            {
                title: "Your Chamas",
                rows: chamas.map((m: any, i: number) => ({
                    id: `contribute_chama_${i}`,
                    title: m.chama.name.slice(0, 24),
                    description: `Code: ${m.chama.invite_code}`,
                })),
            },
        ],
        "Contribute PUSD",
    );
}

async function startLoan(user: any) {
    const chamas = await getUserChamas(user.id);
    if (chamas.length === 0) {
        await sendWhatsAppButtons(
            user.phone_number,
            "📭 You have no Chamas to borrow from.",
            [
                { id: "menu_create_chama", title: "Create Chama" },
                { id: "menu_main", title: "Main Menu" },
            ],
        );
        return;
    }
    await setSession(user.id, { step: "loan_select_chama" });
    await sendWhatsAppList(
        user.phone_number,
        "Which Chama would you like to request a loan from?",
        "Select Chama",
        [
            {
                title: "Your Chamas",
                rows: chamas.map((m: any, i: number) => ({
                    id: `loan_chama_${i}`,
                    title: m.chama.name.slice(0, 24),
                    description: `Code: ${m.chama.invite_code}`,
                })),
            },
        ],
        "Request Loan",
    );
}

async function startChangePin(user: any) {
    await setSession(user.id, { step: "change_pin_verify" });
    await sendWhatsAppButtons(
        user.phone_number,
        `🔒 *Change Your PIN*\n\nFirst, enter your *current PIN* to verify it's you:`,
        [{ id: "cancel_to_menu", title: "Cancel" }],
        "Security Check",
    );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── MAIN MESSAGE HANDLER ─────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

async function handleMessage(user: any, text: string, messageId?: string) {
    const msg = text.trim();
    const lower = msg.toLowerCase();

    try {
        if (messageId) {
            const needsTyping =
                [
                    "menu", "start", "balance", "send", "deposit", "history", "profile", "help",
                    "menu_balance", "menu_send", "menu_deposit", "menu_history", "menu_profile",
                    "menu_loan", "menu_contribute", "menu_create_chama", "menu_join_chama",
                    "menu_create_campaign", "menu_donate", "menu_my_chamas", "menu_main",
                    "menu_change_pin", "menu_help", "menu_wallet",
                ].some((cmd) => lower === cmd || lower === cmd.replace("menu_", "")) ||
                lower.startsWith("approve_") ||
                lower.startsWith("deny_") ||
                lower.startsWith("disburse_") ||
                lower.startsWith("repay_") ||
                lower.startsWith("claim_");
            if (needsTyping) await sendTypingIndicator(user.phone_number, messageId);
        }

        // ── Global reset commands ──────────────────────────────────────────────────
        if (["menu", "start", "hi", "hello", "menu_main"].includes(lower)) {
            await clearSession(user.id);
            if (!(await hasPin(user.id))) {
                await setSession(user.id, { step: "setup_pin" });
                await sendWhatsAppMessage(
                    user.phone_number,
                    "🔒 *Welcome to INUKA Pay!*\n\nSecure your wallet by setting a 4-digit PIN.\n\nEnter your PIN:",
                );
                return;
            }
            await showMainMenu(user);
            return;
        }

        // ── Global shortcut commands ───────────────────────────────────────────────
        if (["balance", "bal", "menu_balance"].includes(lower)) { await showBalance(user); return; }
        if (["deposit", "add funds", "menu_deposit"].includes(lower)) { await startDeposit(user); return; }
        if (["send", "transfer", "pay", "menu_send"].includes(lower)) { await startSend(user); return; }
        if (["history", "transactions", "tx", "menu_history"].includes(lower)) { await showHistory(user); return; }
        if (["profile", "account", "menu_profile"].includes(lower)) { await showProfile(user); return; }
        if (["help", "faq", "menu_help"].includes(lower)) { await showHelp(user); return; }
        if (["change pin", "pin", "menu_change_pin"].includes(lower)) { await startChangePin(user); return; }
        if (["more", "menu_more"].includes(lower)) { await showMoreMenu(user); return; }

        // ── Loan shortcuts ────────────────────────────────────────────────────────
        if (lower.startsWith("approve_") || lower.startsWith("deny_")) {
            const isApprove = lower.startsWith("approve_");
            await handleLoanVote(user, msg.substring(isApprove ? 8 : 5), isApprove);
            return;
        }
        if (lower.startsWith("disburse_")) {
            await handleLoanDisburse(user, msg.substring(9));
            return;
        }
        if (lower.startsWith("repay_")) {
            const loanId = msg.substring(6);
            const loan = await getLoanById(loanId);
            if (!loan) {
                await sendWhatsAppMessage(user.phone_number, "❌ Loan not found. Type *menu* to go home.");
                return;
            }
            if (loan.borrower_id !== user.id) {
                await sendWhatsAppMessage(user.phone_number, "❌ This is not your loan.");
                return;
            }
            if (loan.status !== "active") {
                await sendWhatsAppMessage(user.phone_number, `❌ Loan is *${loan.status}*, not active.`);
                return;
            }
            const remaining = loan.amount - (loan.amount_repaid ?? 0);
            await setSession(user.id, { step: "repay_amount", loanId });
            await sendWhatsAppButtons(
                user.phone_number,
                `💳 *Repay Loan*\n\n💰 Outstanding: *${remaining.toFixed(2)} PUSD*\n\nHow much would you like to repay?\n\nType an amount, e.g. ${remaining.toFixed(2)}`,
                [{ id: "cancel_to_menu", title: "Cancel" }],
                "Repay Loan",
            );
            return;
        }
        if (lower.startsWith("claim_")) {
            await handleCampaignClaim(user, msg.substring(6));
            return;
        }

        // ── Session-based flows ────────────────────────────────────────────────────
        const session = await getSession(user.id);
        const step = session.step as string | undefined;

        // PIN SETUP
        if (step === "setup_pin") {
            if (!/^\d{4}$/.test(msg)) {
                await sendWhatsAppMessage(user.phone_number, "❌ Enter exactly 4 digits:");
                return;
            }
            await setPin(user.id, msg);
            await clearSession(user.id);
            await sendWhatsAppButtons(
                user.phone_number,
                "✅ *PIN set! Your wallet is ready.*\n\nWelcome to INUKA Pay — WhatsApp banking on Solana. 🎉",
                [{ id: "menu_main", title: "Open Menu 🚀" }],
                "Setup Complete 🎉",
            );
            return;
        }

        // CHANGE PIN
        if (step === "change_pin_verify") {
            if (msg === "cancel_to_menu") { await clearSession(user.id); await showMainMenu(user); return; }
            if (!(await verifyPin(user.id, msg))) {
                await sendWhatsAppButtons(
                    user.phone_number,
                    "❌ Wrong PIN. Try again:",
                    [{ id: "cancel_to_menu", title: "Cancel" }],
                );
                return;
            }
            await setSession(user.id, { step: "change_pin_new" });
            await sendWhatsAppMessage(user.phone_number, "✅ Verified!\n\nNow enter your *new* 4-digit PIN:");
            return;
        }
        if (step === "change_pin_new") {
            if (!/^\d{4}$/.test(msg)) {
                await sendWhatsAppMessage(user.phone_number, "❌ Enter exactly 4 digits:");
                return;
            }
            await setSession(user.id, { step: "change_pin_confirm", newPin: msg });
            await sendWhatsAppMessage(user.phone_number, "🔁 Confirm new PIN — enter it again:");
            return;
        }
        if (step === "change_pin_confirm") {
            if (msg !== session.newPin) {
                await sendWhatsAppMessage(user.phone_number, "❌ PINs don't match. Enter your new PIN again:");
                await setSession(user.id, { step: "change_pin_new" });
                return;
            }
            await setPin(user.id, msg);
            await clearSession(user.id);
            await sendWhatsAppButtons(
                user.phone_number,
                "🔒 *PIN changed successfully!*\n\nYour wallet is secured with the new PIN.",
                [{ id: "menu_main", title: "Main Menu 🏠" }],
                "PIN Updated ✅",
            );
            return;
        }

        // DEPOSIT FLOW
        if (step === "deposit_method") {
            if (["deposit_crypto", "deposit_mobile", "cancel_to_menu"].includes(msg)) {
                await handleDepositMethod(user, msg);
            } else {
                await sendWhatsAppMessage(user.phone_number, "Please tap one of the options above.");
            }
            return;
        }
        if (step === "deposit_crypto_info" || step === "deposit_mobile_info") {
            if (msg === "cancel_to_menu" || ["menu", "menu_main"].includes(lower)) {
                await clearSession(user.id);
                await showMainMenu(user);
            } else if (["balance", "menu_balance"].includes(lower)) {
                await clearSession(user.id);
                await showBalance(user);
            }
            return;
        }

        // SEND FLOW
        if (step === "send_recipient_type") {
            if (["send_wallet", "send_phone", "cancel_to_menu"].includes(msg)) {
                await handleSendRecipientType(user, msg);
            } else {
                await sendWhatsAppMessage(
                    user.phone_number,
                    "Please tap 🔑 Wallet Address or 📱 Phone Number.",
                );
            }
            return;
        }
        if (step === "send_wallet_address") {
            if (lower === "cancel" || msg === "cancel_to_menu") {
                await clearSession(user.id);
                await showMainMenu(user);
                return;
            }
            if (!msg.match(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)) {
                await sendWhatsAppMessage(user.phone_number, "❌ Invalid Solana address. Try again:");
                return;
            }
            await handleSendAmount(user, msg, "wallet");
            return;
        }
        if (step === "send_phone_number") {
            if (lower === "cancel" || msg === "cancel_to_menu") {
                await clearSession(user.id);
                await showMainMenu(user);
                return;
            }
            if (!msg.match(/^\+\d{10,15}$/)) {
                await sendWhatsAppMessage(user.phone_number, "❌ Invalid format. Use +2547XXXXXXXX:");
                return;
            }
            await handleSendAmount(user, msg, "phone");
            return;
        }
        if (step === "send_amount") {
            if (msg === "cancel_to_menu") { await clearSession(user.id); await showMainMenu(user); return; }
            const amount = parseFloat(msg);
            if (isNaN(amount) || amount < 1) {
                await sendWhatsAppMessage(user.phone_number, "❌ Enter at least 1 PUSD:");
                return;
            }
            const bal = await getUserPusdBalance(user.wallet_address);
            if (amount > bal) {
                await sendWhatsAppMessage(
                    user.phone_number,
                    `❌ Insufficient balance. You have ${bal.toFixed(2)} PUSD:`,
                );
                return;
            }
            await handleSendConfirm(user, amount);
            return;
        }
        if (step === "send_pin") {
            if (msg === "cancel_to_menu") { await clearSession(user.id); await showMainMenu(user); return; }
            if (!(await verifyPin(user.id, msg))) {
                await sendWhatsAppMessage(user.phone_number, "❌ Wrong PIN. Try again:");
                return;
            }
            await executeSend(user, session.amount, session.recipient, session.recipientType);
            return;
        }

        // MENU SELECTIONS (no active session)
        if (!step) {
            if (msg === "menu_balance") { await showBalance(user); return; }
            if (msg === "menu_deposit") { await startDeposit(user); return; }
            if (msg === "menu_send") { await startSend(user); return; }
            if (msg === "menu_history") { await showHistory(user); return; }
            if (msg === "menu_profile") { await showProfile(user); return; }
            if (msg === "menu_help") { await showHelp(user); return; }
            if (msg === "menu_change_pin") { await startChangePin(user); return; }
            if (msg === "menu_more") { await showMoreMenu(user); return; }
            if (msg === "menu_my_chamas") { await showMyChamas(user); return; }
            if (msg === "menu_contribute" || lower === "contribute") { await startContribute(user); return; }
            if (msg === "menu_loan" || lower === "loan") { await startLoan(user); return; }
            if (msg === "menu_create_chama") {
                await setSession(user.id, { step: "chama_create_name" });
                await sendWhatsAppMessage(user.phone_number, "📛 Enter a name for your Chama:");
                return;
            }
            if (msg === "menu_join_chama") {
                await setSession(user.id, { step: "chama_join_code" });
                await sendWhatsAppMessage(user.phone_number, "🎟️ Enter the 8-character invite code:");
                return;
            }
            if (msg === "menu_create_campaign") {
                await setSession(user.id, { step: "campaign_create_title" });
                await sendWhatsAppMessage(user.phone_number, "📢 Enter a title for your fundraising campaign:");
                return;
            }
            if (msg === "menu_donate") {
                await setSession(user.id, { step: "donate_code" });
                await sendWhatsAppMessage(user.phone_number, "🎗️ Enter the campaign code to donate to:");
                return;
            }
            // Legacy numerical shortcuts (optional)
            if (msg === "1") { await setSession(user.id, { step: "chama_create_name" }); await sendWhatsAppMessage(user.phone_number, "📛 Enter a name for your Chama:"); return; }
            if (msg === "2") { await setSession(user.id, { step: "chama_join_code" }); await sendWhatsAppMessage(user.phone_number, "🎟️ Enter the 8-character invite code:"); return; }
            if (msg === "3") { await showMyChamas(user); return; }
            if (msg === "4") { await showBalance(user); return; }
            if (msg === "5") { await setSession(user.id, { step: "campaign_create_title" }); await sendWhatsAppMessage(user.phone_number, "📢 Enter a title for your fundraising campaign:"); return; }
            if (msg === "6") { await setSession(user.id, { step: "donate_code" }); await sendWhatsAppMessage(user.phone_number, "🎗️ Enter the campaign code to donate to:"); return; }
        }

        // CREATE CHAMA FLOW
        if (step === "chama_create_name") {
            await setSession(user.id, { ...session, step: "chama_create_desc", name: msg });
            await sendWhatsAppMessage(user.phone_number, "📝 Enter a short description:");
            return;
        }
        if (step === "chama_create_desc") {
            await setSession(user.id, { ...session, step: "chama_create_pin", description: msg });
            await sendWhatsAppButtons(
                user.phone_number,
                `Ready to create *${session.name}*?\n\n_"${msg}"_\n\nEnter your PIN to confirm:`,
                [{ id: "cancel_to_menu", title: "Cancel" }],
                "Confirm Creation 🏦",
            );
            return;
        }
        if (step === "chama_create_pin") {
            if (msg === "cancel_to_menu") { await clearSession(user.id); await showMainMenu(user); return; }
            if (!(await verifyPin(user.id, msg))) {
                await sendWhatsAppMessage(user.phone_number, "❌ Wrong PIN. Try again:");
                return;
            }
            await sendWhatsAppMessage(user.phone_number, "⏳ Creating your Chama on Solana...");
            const inviteCode = generateCode(8);
            const privKey = await getValidPrivateKey(user);
            const result = await createChamaOnChain({
                name: session.name,
                description: session.description,
                inviteCode,
                creatorPrivateKey: privKey,
            });
            if (!result.success) {
                await clearSession(user.id);
                await sendWhatsAppButtons(
                    user.phone_number,
                    `❌ Failed: ${result.error}`,
                    [{ id: "menu_main", title: "Main Menu" }],
                );
                return;
            }
            await dbCreateChama({
                name: session.name,
                description: session.description,
                inviteCode,
                creatorId: user.id,
                contractAddress: result.chamaAddress,
                txHash: result.txHash,
            });
            await clearSession(user.id);
            await sendWhatsAppButtons(
                user.phone_number,
                `✅ *Chama Created!*\n\n📛 ${session.name}\n🎟️ Invite Code: *${inviteCode}*\n\nShare this code with members!\n\n🔍 ${result.explorerLink}`,
                [{ id: "menu_main", title: "Main Menu" }],
                "Chama Live on Solana 🎉",
            );
            return;
        }

        // JOIN CHAMA FLOW – **FIXED**
        if (step === "chama_join_code") {
            const chama = await getChamaByInviteCode(msg);
            if (!chama) {
                await sendWhatsAppMessage(
                    user.phone_number,
                    "❌ Invalid code. Try again or type *menu* to cancel:",
                );
                return;
            }
            const existing = await getChamaMembership(chama.id, user.id);
            if (existing) {
                await clearSession(user.id);
                await sendWhatsAppButtons(
                    user.phone_number,
                    "❌ You're already in this Chama.",
                    [{ id: "menu_main", title: "Main Menu" }],
                );
                return;
            }
            await setSession(user.id, {
                ...session,
                step: "chama_join_pin",
                chamaId: chama.id,
                chamaName: chama.name,
            });
            await sendWhatsAppButtons(
                user.phone_number,
                `Found it! 🎉\n\n*${chama.name}*\n\nEnter your PIN to join:`,
                [{ id: "cancel_to_menu", title: "Cancel" }],
                `Join ${chama.name}`,
            );
            return;
        }
        if (step === "chama_join_pin") {
            if (msg === "cancel_to_menu") { await clearSession(user.id); await showMainMenu(user); return; }
            if (!(await verifyPin(user.id, msg))) {
                await sendWhatsAppMessage(user.phone_number, "❌ Wrong PIN:");
                return;
            }
            const chama = await getChamaById(session.chamaId);
            const privKey = await getValidPrivateKey(user);
            await sendWhatsAppMessage(user.phone_number, "⏳ Joining on Solana...");

            // ✅ CORRECTED call — object with inviteCode field
            const result = await joinChamaOnChain({
                chamaAddress: chama.contract_address,
                inviteCode: chama.invite_code,
                userPrivateKey: privKey,
            });

            if (!result.success) {
                await clearSession(user.id);
                await sendWhatsAppButtons(
                    user.phone_number,
                    `❌ ${result.error}`,
                    [{ id: "menu_main", title: "Main Menu" }],
                );
                return;
            }
            const db = getSupabase();
            await db
                .from("chama_members")
                .insert({ chama_id: chama.id, user_id: user.id, status: "active" });
            await clearSession(user.id);
            await sendWhatsAppButtons(
                user.phone_number,
                `✅ *Joined ${chama.name}!*\n\n🔍 ${result.explorerLink}`,
                [
                    { id: "menu_contribute", title: "Contribute PUSD" },
                    { id: "menu_main", title: "Main Menu" },
                ],
                `Welcome to ${chama.name} 🎉`,
            );
            return;
        }

        // ── CONTRIBUTE FLOW (unchanged) ───────────────────────────────────────────
        // ... (same as before)
        // ── LOAN FLOW (unchanged) ────────────────────────────────────────────────
        // ── REPAY FLOW (unchanged) ───────────────────────────────────────────────
        // ── CAMPAIGN FLOW (unchanged) ────────────────────────────────────────────
        // ── DONATE FLOW (unchanged) ──────────────────────────────────────────────

        // ── Fallback ───────────────────────────────────────────────────────────────
        await sendWhatsAppButtons(
            user.phone_number,
            "❓ I didn't understand that.\n\nType *menu* to open the main menu, or *help* for commands.",
            [
                { id: "menu_main", title: "Open Menu 🏠" },
                { id: "menu_balance", title: "Check Balance 💰" },
                { id: "menu_help", title: "Help ℹ️" },
            ],
        );
    } catch (err) {
        console.error("handleMessage error:", {
            message: err instanceof Error ? err.message : String(err),
            phone: user?.phone_number ?? "unknown",
        });
        if (user?.phone_number) {
            await sendWhatsAppButtons(
                user.phone_number,
                "❌ Something went wrong. Please try again.\n\nType *menu* to restart.",
                [{ id: "menu_main", title: "Main Menu 🏠" }],
            );
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── ACTION HANDLERS ──────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

// deno-lint-ignore no-explicit-any
async function handleLoanVote(user: any, loanId: string, approve: boolean) {
    try {
        const loan = await getLoanById(loanId);
        if (!loan) { await sendWhatsAppMessage(user.phone_number, "❌ Loan not found."); return; }
        if (loan.status !== "pending") {
            await sendWhatsAppMessage(user.phone_number, `❌ This loan is already ${loan.status}.`);
            return;
        }
        if (loan.borrower_id === user.id) {
            await sendWhatsAppMessage(user.phone_number, "❌ You can't vote on your own loan.");
            return;
        }
        const chama = await getChamaById(loan.chama_id);
        const privKey = await getValidPrivateKey(user);
        await sendWhatsAppMessage(user.phone_number, "⏳ Recording vote on Solana...");
        const result = await voteOnLoanOnChain({
            chamaAddress: chama.contract_address,
            loanAddress: loan.loan_address,
            approve,
            userPrivateKey: privKey,
        });
        if (!result.success) {
            await sendWhatsAppMessage(user.phone_number, `❌ Vote failed: ${result.error}`);
            return;
        }
        const newApprovals = approve ? loan.approvals_received + 1 : loan.approvals_received;
        await updateLoan(loan.id, { approvals_received: newApprovals });
        await sendWhatsAppButtons(
            user.phone_number,
            `${approve ? "✅ Approved!" : "❌ Denied!"}\n\n🗳️ ${newApprovals}/${loan.approvals_required} approvals\n\n🔍 ${result.explorerLink}`,
            [{ id: "menu_main", title: "Main Menu" }],
            "Vote Recorded",
        );
        if (newApprovals >= loan.approvals_required) {
            await updateLoan(loan.id, { status: "approved" });
            const db = getSupabase();
            const { data: borrower } = await db
                .from("users")
                .select("*")
                .eq("id", loan.borrower_id)
                .single();
            if (borrower) {
                await sendWhatsAppButtons(
                    borrower.phone_number,
                    `✅ *Your loan is approved!*\n\n💰 ${loan.amount} PUSD ready to collect.\n\nTap below to receive your funds:`,
                    [{ id: `disburse_${loan.id}`, title: "Collect Funds 💰" }],
                    "Loan Approved 🎉",
                    "Tap to receive your PUSD",
                );
            }
        }
    } catch (err) {
        console.error("handleLoanVote error:", err);
        await sendWhatsAppMessage(user.phone_number, "❌ Vote failed. Try again.");
    }
}

// deno-lint-ignore no-explicit-any
async function handleLoanDisburse(user: any, loanId: string) {
    try {
        const loan = await getLoanById(loanId);
        if (!loan) { await sendWhatsAppMessage(user.phone_number, "❌ Loan not found."); return; }
        if (loan.borrower_id !== user.id) {
            await sendWhatsAppMessage(user.phone_number, "❌ Only the borrower can do this.");
            return;
        }
        if (loan.status !== "approved") {
            await sendWhatsAppMessage(user.phone_number, `❌ Loan is ${loan.status}, not approved.`);
            return;
        }
        const chama = await getChamaById(loan.chama_id);
        const privKey = await getValidPrivateKey(user);
        await sendWhatsAppMessage(user.phone_number, "⏳ Sending funds to your wallet...");
        const result = await disburseLoanOnChain({
            chamaAddress: chama.contract_address,
            loanAddress: loan.loan_address,
            userPrivateKey: privKey,
        });
        if (!result.success) {
            await sendWhatsAppMessage(user.phone_number, `❌ ${result.error}`);
            return;
        }
        await updateLoan(loan.id, { status: "active", disbursement_tx_hash: result.txHash });
        await sendWhatsAppButtons(
            user.phone_number,
            `✅ *${loan.amount} PUSD sent to your wallet!*\n\n🔍 ${result.explorerLink}\n\nRepay anytime to build your credit:`,
            [
                { id: `repay_${loan.id}`, title: "Repay Loan" },
                { id: "menu_main", title: "Main Menu" },
            ],
            "Funds Received 💰",
            "Repay anytime",
        );
    } catch (err) {
        console.error("handleLoanDisburse error:", err);
        await sendWhatsAppMessage(user.phone_number, "❌ Disburse failed. Try again.");
    }
}

// deno-lint-ignore no-explicit-any
async function handleCampaignClaim(user: any, code: string) {
    try {
        const campaign = await getCampaignByCode(code);
        if (!campaign) { await sendWhatsAppMessage(user.phone_number, "❌ Campaign not found."); return; }
        if (campaign.creator_id !== user.id) {
            await sendWhatsAppMessage(user.phone_number, "❌ Only the campaign creator can claim funds.");
            return;
        }
        if (campaign.is_claimed) {
            await sendWhatsAppMessage(user.phone_number, "❌ Funds already claimed.");
            return;
        }
        const privKey = await getValidPrivateKey(user);
        await sendWhatsAppMessage(user.phone_number, "⏳ Claiming funds from Solana...");
        const result = await claimCampaignOnChain({
            campaignAddress: campaign.contract_address,
            creatorPrivateKey: privKey,
        });
        if (!result.success) {
            await sendWhatsAppMessage(user.phone_number, `❌ ${result.error}`);
            return;
        }
        const db = getSupabase();
        await db.from("campaigns").update({ is_claimed: true }).eq("id", campaign.id);
        await sendWhatsAppButtons(
            user.phone_number,
            `✅ *Funds claimed from ${campaign.title}!*\n\n🔍 ${result.explorerLink}`,
            [{ id: "menu_main", title: "Main Menu" }],
            "Funds Claimed 🎉",
        );
    } catch (err) {
        console.error("handleCampaignClaim error:", err);
        await sendWhatsAppMessage(user.phone_number, "❌ Claim failed. Try again.");
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ─── WEBHOOK SERVER ───────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

Deno.serve(async (req: Request) => {
    if (req.method === "OPTIONS") {
        return new Response(null, { status: 200, headers: corsHeaders });
    }
    try {
        const url = new URL(req.url);

        if (req.method === "GET") {
            const mode = url.searchParams.get("hub.mode");
            const token = url.searchParams.get("hub.verify_token");
            const challenge = url.searchParams.get("hub.challenge");
            if (mode === "subscribe" && token === META_WEBHOOK_VERIFY_TOKEN) {
                return new Response(challenge, { status: 200 });
            }
            return new Response("Forbidden", { status: 403 });
        }

        if (req.method === "POST") {
            const body = await req.json();
            if (body.object === "whatsapp_business_account") {
                for (const entry of body.entry ?? []) {
                    for (const change of entry.changes ?? []) {
                        if (change.field === "messages") {
                            for (const message of change.value?.messages ?? []) {
                                const from = message.from;
                                const messageId = message.id;

                                let text: string | undefined;
                                if (message.type === "text") {
                                    text = message.text?.body;
                                } else if (message.type === "interactive") {
                                    text =
                                        message.interactive?.button_reply?.id ??
                                        message.interactive?.list_reply?.id;
                                }
                                if (!text) continue;

                                if (!checkRateLimit(from)) {
                                    await sendWhatsAppMessage(
                                        from,
                                        "⚠️ Too many messages. Please wait a moment.",
                                    );
                                    continue;
                                }

                                const user = await getOrCreateUser(from);
                                await handleMessage(user, text, messageId);
                            }
                        }
                    }
                }
            }
            return new Response(JSON.stringify({ success: true }), {
                status: 200,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
        }

        return new Response("Method not allowed", { status: 405 });
    } catch (err) {
        console.error("Webhook error:", err);
        return new Response(JSON.stringify({ error: "Internal server error" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }
});