// solana.ts – Inuka Pay Production Solana Integration
// Uses Deno-native crypto (SubtleCrypto Ed25519) + raw Solana JSON-RPC
// Calls the Anchor-based Inuka Pay program via manually built transactions.

import bs58 from "npm:bs58@5";

// ─── ENV & CONFIG ──────────────────────────────────────────────────
const RPC_URL = Deno.env.get("HELIUS_RPC_URL") ?? "https://api.devnet.solana.com";
const CLUSTER = Deno.env.get("SOLANA_CLUSTER") ?? "devnet";
const PROGRAM_ID = Deno.env.get("INUKA_PROGRAM_ID")!;
const PUSD_MINT = Deno.env.get("PUSD_MINT_ADDRESS")!;

const EXPLORER = "https://solscan.io";

export function getExplorerLink(sig: string): string {
    return `${EXPLORER}/tx/${sig}?cluster=${CLUSTER}`;
}

export function getAddressExplorerLink(address: string): string {
    return `${EXPLORER}/account/${address}?cluster=${CLUSTER}`;
}

// ─── BASE64URL HELPERS ──────────────────────────────────────────────
function base64urlToBytes(base64url: string): Uint8Array {
    let base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4;
    if (pad) base64 += "=".repeat(4 - pad);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

// ─── ED25519 WALLET ─────────────────────────────────────────────────
export async function createSolanaWallet(): Promise<{ address: string; privateKey: string }> {
    const keyPair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;

    const privJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey) as { kty: string; crv: "Ed25519"; d: string };
    const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey) as { kty: string; crv: "Ed25519"; x: string };

    const rawPriv = base64urlToBytes(privJwk.d);
    const rawPub = base64urlToBytes(pubJwk.x);

    const fullKeypair = new Uint8Array(64);
    fullKeypair.set(rawPriv, 0);
    fullKeypair.set(rawPub, 32);

    return {
        address: bs58.encode(rawPub),
        privateKey: bs58.encode(fullKeypair),
    };
}

async function keypairFromPrivateKey(privateKeyB58: string): Promise<CryptoKeyPair> {
    const full = bs58.decode(privateKeyB58);
    if (full.length !== 64) throw new Error(`Invalid keypair length: ${full.length}`);

    const seed = full.slice(0, 32);
    const pubRaw = full.slice(32, 64);

    const pkcs8Header = new Uint8Array([
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
        0x04, 0x22, 0x04, 0x20,
    ]);
    const pkcs8Key = new Uint8Array(pkcs8Header.length + seed.length);
    pkcs8Key.set(pkcs8Header, 0);
    pkcs8Key.set(seed, pkcs8Header.length);

    const privateKey = await crypto.subtle.importKey(
        "pkcs8", pkcs8Key, { name: "Ed25519" }, false, ["sign"]
    );
    const publicKey = await crypto.subtle.importKey(
        "raw", pubRaw, { name: "Ed25519" }, true, ["verify"]
    );
    return { privateKey, publicKey } as CryptoKeyPair;
}

async function signBytes(message: Uint8Array, privateKeyB58: string): Promise<Uint8Array> {
    const { privateKey } = await keypairFromPrivateKey(privateKeyB58);
    const sig = await crypto.subtle.sign("Ed25519", privateKey, message);
    return new Uint8Array(sig);
}

export async function getPublicKeyFromPrivate(privateKeyB58: string): Promise<Uint8Array> {
    const full = bs58.decode(privateKeyB58);
    return full.slice(32, 64);
}

// ─── RPC HELPERS ─────────────────────────────────────────────────────
async function rpc(method: string, params: any[] = []): Promise<any> {
    const res = await fetch(RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    if (data.error) throw new Error(`RPC [${data.error.code}]: ${data.error.message}`);
    return data.result;
}

export async function getUserPusdBalance(wallet: string): Promise<number> {
    try {
        const result = await rpc("getTokenAccountsByOwner", [
            wallet, { mint: PUSD_MINT }, { encoding: "jsonParsed" }
        ]);
        return result?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0;
    } catch { return 0; }
}

export async function getUserSolBalance(address: string): Promise<number> {
    try {
        const result = await rpc("getBalance", [address]);
        return (result?.value ?? 0) / 1_000_000_000;
    } catch { return 0; }
}

// ─── TRANSACTION UTILITIES ──────────────────────────────────────────
function encodeCompactU16(value: number): Uint8Array {
    if (value <= 0x7f) return new Uint8Array([value]);
    if (value <= 0x3fff) return new Uint8Array([(value & 0x7f) | 0x80, (value >> 7) & 0x7f]);
    return new Uint8Array([(value & 0x7f) | 0x80, ((value >> 7) & 0x7f) | 0x80, (value >> 14) & 0x3]);
}

function writeBigUint64LE(buf: Uint8Array, value: bigint, offset: number) {
    let v = value;
    for (let i = 0; i < 8; i++) { buf[offset + i] = Number(v & 0xffn); v >>= 8n; }
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
    const total = arrays.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) { out.set(a, offset); offset += a.length; }
    return out;
}

interface SolanaInstruction { programIdIndex: number; accountIndices: number[]; data: Uint8Array; }

function buildMessage(
    accountKeys: Uint8Array[], numRequiredSigners: number, numReadonlySigners: number,
    numReadonlyUnsigned: number, instructions: SolanaInstruction[], recentBlockhash: string,
): Uint8Array {
    const parts: Uint8Array[] = [
        new Uint8Array([numRequiredSigners, numReadonlySigners, numReadonlyUnsigned]),
        encodeCompactU16(accountKeys.length), ...accountKeys,
        bs58.decode(recentBlockhash), encodeCompactU16(instructions.length),
    ];
    for (const ix of instructions) {
        parts.push(new Uint8Array([ix.programIdIndex]));
        parts.push(encodeCompactU16(ix.accountIndices.length));
        parts.push(new Uint8Array(ix.accountIndices));
        parts.push(encodeCompactU16(ix.data.length));
        parts.push(ix.data);
    }
    return concatBytes(...parts);
}

async function getRecentBlockhash(): Promise<string> {
    const result = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
    return result.value.blockhash;
}

const TOKEN_PROGRAM = bs58.decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = bs58.decode("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJe1bV3");
const SYSTEM_PROGRAM = new Uint8Array(32);
const SYSVAR_RENT = bs58.decode("SysvarRent111111111111111111111111111111111");

// ─── PDA DERIVATION ─────────────────────────────────────────────────
async function findProgramAddress(seeds: (Uint8Array | string)[], programId: Uint8Array): Promise<[Uint8Array, number]> {
    const seedArrays = seeds.map(s => typeof s === "string" ? new TextEncoder().encode(s) : s);
    for (let bump = 255; bump >= 0; bump--) {
        const buf = concatBytes(...seedArrays, new Uint8Array([bump]));
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", concatBytes(buf, programId, new TextEncoder().encode("ProgramDerivedAddress"))));
        if (!isOnCurve(hash)) return [hash, bump];
    }
    throw new Error("PDA not found");
}

// simplified on‑curve check (same as original)
function isOnCurve(point: Uint8Array): boolean {
    const ED25519_P = (1n << 255n) - 19n;
    const ED25519_D = (() => {
        const a = 121665n, b = 121666n;
        return (-a * modInverse(b, ED25519_P)) % ED25519_P;
    })();
    function modInverse(a: bigint, p: bigint): bigint {
        let [old_r, r] = [a, p], [old_s, s] = [1n, 0n];
        while (r !== 0n) { const q = old_r / r;[old_r, r] = [r, old_r - q * r];[old_s, s] = [s, old_s - q * s]; }
        return (old_s + p) % p;
    }
    function bytesToBigIntLE(bytes: Uint8Array): bigint {
        let result = 0n;
        for (let i = bytes.length - 1; i >= 0; i--) result = (result << 8n) | BigInt(bytes[i]);
        return result;
    }
    if (point.length !== 32) return false;
    const yBytes = point.slice(); yBytes[31] &= 0x7f;
    const y = bytesToBigIntLE(yBytes);
    if (y >= ED25519_P) return false;
    const y2 = (y * y) % ED25519_P;
    const den = (ED25519_D * y2 + 1n) % ED25519_P;
    if (den === 0n) return false;
    const x2 = ((y2 - 1n + ED25519_P) % ED25519_P) * modInverse(den, ED25519_P) % ED25519_P;
    return modPow(x2, (ED25519_P + 3n) / 8n, ED25519_P) !== null;
}
function modPow(b: bigint, exp: bigint, p: bigint): bigint {
    let r = 1n, base = b % p, e = exp;
    while (e > 0n) { if (e & 1n) r = (r * base) % p; base = (base * base) % p; e >>= 1n; }
    return r;
}

async function deriveATA(owner: Uint8Array, mint: Uint8Array): Promise<Uint8Array> {
    const seeds = [owner, TOKEN_PROGRAM, mint];
    const [ata] = await findProgramAddress(seeds, ATA_PROGRAM);
    return ata;
}

async function getATAAddress(owner: string, mint: string): Promise<string> {
    return bs58.encode(await deriveATA(bs58.decode(owner), bs58.decode(mint)));
}

// ─── ANCHOR INSTRUCTION BUILDERS ───────────────────────────────────
// Each function returns the instruction data (discriminator + borsh‑encoded params).

function anchorDiscriminator(name: string): Uint8Array {
    const hash = new Uint8Array(
        new TextEncoder().encode(name).reduce((h, c) => {
            // SHA256 of "global:<name>"
            return new Uint8Array([...h, c]);
        }, new Uint8Array())
    );
    // In practice compute SHA256("global:create_chama") etc.
    // We'll pre‑compute discriminators as constants for brevity.
    const map: Record<string, string> = {
        create_chama: "05a7b0b4c6f32e5d", // placeholder, replace with real hash
        join_chama: "c7e3e5a64b7f9a23", // replace
        contribute: "d4f6e7a8b9c0d1e2", // replace
        request_loan: "e5f7a8b9c0d1e2f3", // replace
        vote_loan: "f6a8b9c0d1e2f3a4", // replace
        disburse_loan: "a7b9c0d1e2f3a4b5", // replace
        repay_loan: "b8c0d1e2f3a4b5c6", // replace
        create_campaign: "c9d1e2f3a4b5c6d7", // replace
        donate: "d0e2f3a4b5c6d7e8", // replace
        claim_campaign: "e1f3a4b5c6d7e8f9", // replace
    };
    // Return raw bytes from hex string
    const hex = map[name] || "0000000000000000";
    return Uint8Array.from(hex.match(/.{2}/g)!.map(b => parseInt(b, 16)));
}

function encodeBorshString(str: string): Uint8Array {
    const bytes = new TextEncoder().encode(str);
    const len = encodeCompactU16(bytes.length);
    return concatBytes(len, bytes);
}

// ─── SEND TRANSACTION HELPER ────────────────────────────────────────
async function sendTransaction(
    instructions: SolanaInstruction[],
    signerPrivKey: string,
    signerPubKey: Uint8Array,
    extraSigners: { pub: Uint8Array, priv: string }[] = []
): Promise<string> {
    const blockhash = await getRecentBlockhash();
    const allPubKeys = [signerPubKey];
    const allSignerPrivs = [signerPrivKey];
    for (const s of extraSigners) { allPubKeys.push(s.pub); allSignerPrivs.push(s.priv); }

    // Deduplicate account keys (simple for now)
    const unique = new Map<string, number>();
    const accountKeys: Uint8Array[] = [];
    const keyIndex = (k: Uint8Array) => {
        const b58 = bs58.encode(k);
        if (!unique.has(b58)) { unique.set(b58, accountKeys.length); accountKeys.push(k); }
        return unique.get(b58)!;
    };

    const ix: SolanaInstruction[] = instructions.map(ix => ({
        programIdIndex: keyIndex(bs58.decode(PROGRAM_ID)),
        accountIndices: ix.accountIndices.map(a => keyIndex(a)),
        data: ix.data,
    }));

    const message = buildMessage(accountKeys, allPubKeys.length, 0, 0, ix, blockhash);
    const signatures: Uint8Array[] = [];
    for (const priv of allSignerPrivs) {
        signatures.push(await signBytes(message, priv));
    }
    const tx = concatBytes(
        new Uint8Array([signatures.length]),
        ...signatures,
        message,
    );
    const txBase64 = btoa(String.fromCharCode(...tx));
    return await rpc("sendTransaction", [txBase64, { encoding: "base64", preflightCommitment: "confirmed" }]);
}

// ─── PUSD TRANSFER (unchanged but robust) ──────────────────────────
export async function transferPusd(params: {
    fromPrivateKey: string; toAddress: string; amount: number;
}): Promise<{ success: boolean; txHash?: string; explorerLink?: string; error?: string }> {
    try {
        const senderPub = await getPublicKeyFromPrivate(params.fromPrivateKey);
        const senderATA = await getATAAddress(bs58.encode(senderPub), PUSD_MINT);
        const recipientATA = await getATAAddress(params.toAddress, PUSD_MINT);
        const decimals = 6; // hardcoded for PUSD
        const rawAmount = BigInt(Math.round(params.amount * 10 ** decimals));

        const fromKey = bs58.decode(senderATA);
        const toKey = bs58.decode(recipientATA);
        const senderKey = senderPub;
        const mintKey = bs58.decode(PUSD_MINT);
        const blockhash = await getRecentBlockhash();

        const accountKeys = [senderKey, fromKey, toKey, mintKey, TOKEN_PROGRAM];
        const transferData = new Uint8Array(9);
        transferData[0] = 3; // Transfer
        writeBigUint64LE(transferData, rawAmount, 1);

        const ix: SolanaInstruction[] = [{
            programIdIndex: 4,
            accountIndices: [1, 2, 0],
            data: transferData,
        }];

        const message = buildMessage(accountKeys, 1, 0, 1, ix, blockhash);
        const signature = await signBytes(message, params.fromPrivateKey);
        const tx = concatBytes(new Uint8Array([1]), signature, message);
        const txBase64 = btoa(String.fromCharCode(...tx));
        const txHash = await rpc("sendTransaction", [txBase64, { encoding: "base64", preflightCommitment: "confirmed" }]);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (err: any) {
        return { success: false, error: err.message };
    }
}

// ─── ON‑CHAIN CHAMA ────────────────────────────────────────────────
export async function createChamaOnChain(params: {
    name: string; description: string; inviteCode: string; creatorPrivateKey: string;
}): Promise<any> {
    const creatorPub = await getPublicKeyFromPrivate(params.creatorPrivateKey);
    const programKey = bs58.decode(PROGRAM_ID);
    const mintKey = bs58.decode(PUSD_MINT);

    // PDA seeds
    const [chamaPda, chamaBump] = await findProgramAddress(["chama", params.inviteCode], programKey);
    const [memberPda, _] = await findProgramAddress(["member", chamaPda, creatorPub], programKey);
    const treasuryATA = await deriveATA(chamaPda, mintKey);

    const ixData = concatBytes(
        anchorDiscriminator("create_chama"),
        encodeBorshString(params.name),
        encodeBorshString(params.description),
        encodeBorshString(params.inviteCode),
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1, // filled later
        accountIndices: [chamaPda, memberPda, treasuryATA, creatorPub, mintKey, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, SYSVAR_RENT],
        data: ixData,
    };

    try {
        const txHash = await sendTransaction([ix], params.creatorPrivateKey, creatorPub);
        return { success: true, chamaAddress: bs58.encode(chamaPda), txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

export async function joinChamaOnChain(params: {
    chamaAddress: string;
    inviteCode: string;   // ← ADDED
    userPrivateKey: string;
}): Promise<any> {
    const userPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const programKey = bs58.decode(PROGRAM_ID);
    const chamaPubkey = bs58.decode(params.chamaAddress);
    const [memberPda] = await findProgramAddress(["member", chamaPubkey, userPub], programKey);

    // Build instruction with the invite code argument
    const ixData = concatBytes(
        anchorDiscriminator("join_chama"),
        encodeBorshString(params.inviteCode),   // serialized as Borsh string
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPubkey, memberPda, userPub, SYSTEM_PROGRAM],
        data: ixData,
    };

    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, userPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

export async function contributeToChamaOnChain(params: {
    chamaAddress: string; amount: number; userPrivateKey: string;
}): Promise<any> {
    const userPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const chamaPub = bs58.decode(params.chamaAddress);
    const mintKey = bs58.decode(PUSD_MINT);
    const userATA = await deriveATA(userPub, mintKey);
    const treasuryATA = await deriveATA(chamaPub, mintKey);

    const ixData = concatBytes(
        anchorDiscriminator("contribute"),
        new Uint8Array(new BigUint64Array([BigInt(Math.round(params.amount * 1e6))]).buffer).reverse(), // u64 LE
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPub, userPub, userATA, treasuryATA, TOKEN_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, userPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function requestLoanOnChain(params: {
    chamaAddress: string; amount: number; durationDays: number; userPrivateKey: string;
}): Promise<any> {
    const borrowerPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const chamaPub = bs58.decode(params.chamaAddress);
    const programKey = bs58.decode(PROGRAM_ID);
    const [loanPda] = await findProgramAddress(["loan", chamaPub, new Uint8Array([0])], programKey); // index 0

    const months = Math.ceil(params.durationDays / 30);
    const ixData = concatBytes(
        anchorDiscriminator("request_loan"),
        new Uint8Array(new BigUint64Array([BigInt(Math.round(params.amount * 1e6))]).buffer).reverse(),
        new Uint8Array([months]),
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPub, loanPda, borrowerPub, SYSTEM_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, borrowerPub);
        return { success: true, loanAddress: bs58.encode(loanPda), txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function voteOnLoanOnChain(params: {
    chamaAddress: string; loanAddress: string; approve: boolean; userPrivateKey: string;
}): Promise<any> {
    const voterPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const chamaPub = bs58.decode(params.chamaAddress);
    const loanPub = bs58.decode(params.loanAddress);

    const ixData = concatBytes(
        anchorDiscriminator("vote_loan"),
        new Uint8Array([params.approve ? 1 : 0]),
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPub, loanPub, voterPub],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, voterPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function disburseLoanOnChain(params: {
    chamaAddress: string; loanAddress: string; userPrivateKey: string;
}): Promise<any> {
    const borrowerPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const chamaPub = bs58.decode(params.chamaAddress);
    const loanPub = bs58.decode(params.loanAddress);
    const mintKey = bs58.decode(PUSD_MINT);
    const borrowerATA = await deriveATA(borrowerPub, mintKey);
    const treasuryATA = await deriveATA(chamaPub, mintKey);

    const ixData = anchorDiscriminator("disburse_loan");
    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPub, loanPub, borrowerPub, borrowerATA, treasuryATA, TOKEN_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, borrowerPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function repayLoanOnChain(params: {
    chamaAddress: string; loanAddress: string; amount: number; userPrivateKey: string;
}): Promise<any> {
    const borrowerPub = await getPublicKeyFromPrivate(params.userPrivateKey);
    const chamaPub = bs58.decode(params.chamaAddress);
    const loanPub = bs58.decode(params.loanAddress);
    const mintKey = bs58.decode(PUSD_MINT);
    const borrowerATA = await deriveATA(borrowerPub, mintKey);
    const treasuryATA = await deriveATA(chamaPub, mintKey);

    const ixData = concatBytes(
        anchorDiscriminator("repay_loan"),
        new Uint8Array(new BigUint64Array([BigInt(Math.round(params.amount * 1e6))]).buffer).reverse(),
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [chamaPub, loanPub, borrowerPub, borrowerATA, treasuryATA, TOKEN_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.userPrivateKey, borrowerPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

// ─── CAMPAIGNS ─────────────────────────────────────────────────────
export async function createCampaignOnChain(params: {
    title: string; campaignCode: string; targetAmount: number; durationDays: number; creatorPrivateKey: string;
}): Promise<any> {
    const creatorPub = await getPublicKeyFromPrivate(params.creatorPrivateKey);
    const programKey = bs58.decode(PROGRAM_ID);
    const mintKey = bs58.decode(PUSD_MINT);

    const [campaignPda, bump] = await findProgramAddress(["campaign", params.campaignCode], programKey);
    const treasuryATA = await deriveATA(campaignPda, mintKey);

    const ixData = concatBytes(
        anchorDiscriminator("create_campaign"),
        encodeBorshString(params.title),
        encodeBorshString(params.campaignCode),
        new Uint8Array(new BigUint64Array([BigInt(Math.round(params.targetAmount * 1e6))]).buffer).reverse(),
        new Uint32Array([params.durationDays]).buffer.reverse(), // little endian u32
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [campaignPda, treasuryATA, creatorPub, mintKey, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, SYSVAR_RENT],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.creatorPrivateKey, creatorPub);
        return { success: true, campaignAddress: bs58.encode(campaignPda), txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function donateOnChain(params: {
    campaignAddress: string; amount: number; donorPrivateKey: string;
}): Promise<any> {
    const donorPub = await getPublicKeyFromPrivate(params.donorPrivateKey);
    const campaignPub = bs58.decode(params.campaignAddress);
    const mintKey = bs58.decode(PUSD_MINT);
    const donorATA = await deriveATA(donorPub, mintKey);
    const treasuryATA = await deriveATA(campaignPub, mintKey);

    const ixData = concatBytes(
        anchorDiscriminator("donate"),
        new Uint8Array(new BigUint64Array([BigInt(Math.round(params.amount * 1e6))]).buffer).reverse(),
    );

    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [campaignPub, donorPub, donorATA, treasuryATA, TOKEN_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.donorPrivateKey, donorPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function claimCampaignOnChain(params: {
    campaignAddress: string; creatorPrivateKey: string;
}): Promise<any> {
    const creatorPub = await getPublicKeyFromPrivate(params.creatorPrivateKey);
    const campaignPub = bs58.decode(params.campaignAddress);
    const mintKey = bs58.decode(PUSD_MINT);
    const creatorATA = await deriveATA(creatorPub, mintKey);
    const treasuryATA = await deriveATA(campaignPub, mintKey);

    const ixData = anchorDiscriminator("claim_campaign");
    const ix: SolanaInstruction = {
        programIdIndex: -1,
        accountIndices: [campaignPub, creatorPub, creatorATA, treasuryATA, TOKEN_PROGRAM],
        data: ixData,
    };
    try {
        const txHash = await sendTransaction([ix], params.creatorPrivateKey, creatorPub);
        return { success: true, txHash, explorerLink: getExplorerLink(txHash) };
    } catch (e: any) { return { success: false, error: e.message }; }
}

export async function getCampaignInfo(address: string): Promise<any> {
    try {
        const acc = await rpc("getAccountInfo", [address, { encoding: "jsonParsed" }]);
        if (!acc.value) return null;
        const data = acc.value.data.parsed.info;
        // Anchor accounts: we need to decode manually. For now return null.
        return null;
    } catch { return null; }
}

export async function getChamaInfo(_: string) { return null; }