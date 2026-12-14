KORA Hub — Non-Custodial P2P Escrow & Layer-1 Factory

A decentralized peer-to-peer exchange interface and custom Layer-1 blockchain generator built in zero-dependency Node.js for the KORA ecosystem.

Key Features

• Multi-Chain P2P Escrow: Trustless KRA swaps verified directly against live public RPCs and block explorers for Bitcoin (BTC), Ethereum (ETH), Solana (SOL), BNB Smart Chain (BNB), and USDT (TRC-20) with strict recipient/amount verification and transaction-hash replay protection.
• Cryptographic Account Ownership: Account unlocking, escrow actions, and KRA withdrawals require a valid ECDSA P-256 signature verified against the user's public key.
• Automated On-Chain Settlement: Verified KRA withdrawals are automatically signed and broadcast directly to the KORA Layer-1 network.
• 1-Click Layer-1 Factory: Generate and download a standalone, ready-to-run custom PoW Layer-1 blockchain node configured with your own genesis supply, block reward, and network parameters.
• Persistent State: Supports automatic state backup via Supabase REST API (SUPABASE_URL / SUPABASE_KEY) in addition to local JSON storage.

Self-Host Your Own Hub

Requirements: Node.js v18+ (zero external dependencies).
bash
git clone https://github.com/KORAkra/kora-hub.git
cd kora-hub
node server.js
Usa el código con precaución.
Open http://localhost:3001 in your browser.

Environment Variables (Production)

Configure these variables in your hosting environment (e.g., Render, Railway, VPS):
• PORT — HTTP server port (default: 3001).
• KORA_NODE_URL — URL of your connected KORA Layer-1 node (e.g., https://kora-node.onrender.com).
• TREASURY_PRIV_KEY — 12-word mnemonic or private key for the hot escrow settlement wallet.
• SUPABASE_URL (Optional) — Supabase project URL for persistent database backups.
• SUPABASE_KEY (Optional) — Supabase service_role secret key.
