# ico_freemint — Alkanes ICO Contract

An open-source, on-chain ICO smart contract built on the **Alkanes** metaprotocol (Bitcoin L1).

- Sells an **externally-deployed free-mint token** for **BTC** and/or **DIESEL**.
- **Automatically refunds excess DIESEL** to the buyer in the same transaction — you never lose over-sent tokens.
- Owner-signed admin operations (pause, close, withdraw) verified on-chain with BIP-340 Schnorr signatures.
- No trusted third party — every state change is a Bitcoin transaction verifiable by anyone.

---

## Architecture

```
                        ┌─────────────────────────────────┐
  Buyer                 │         ico_freemint             │
  ──────────────────────►  opcode 1 — Buy(amount)          │
  sends BTC to treasury │  • checks paused / closed        │
  sends DIESEL inline   │  • checks inventory ≥ amount     │
                        │  • checks cap_sale               │
                        │  • transfers DIESEL to K_BAL     │
                        │  • refunds excess DIESEL          │
                        │  • transfers sale token to buyer  │
                        │  • routes BTC to treasury script  │
                        └─────────────────────────────────┘
```

**Key design decisions:**
- The contract **does not mint** its own token. You deploy any free-mint token separately, then deposit it into this ICO contract as "inventory".
- If a buyer sends 0.10 DIESEL but the price is 0.02 DIESEL, the contract keeps 0.02 and returns 0.08 in the **same tx**. No trust required.
- BTC payments go to a treasury address stored on-chain at deploy time. The contract verifies the payment by checking `sum_of_outputs_to_treasury_script ≥ price_btc * amount`.

---

## Contract Opcodes

| # | Name | Access | Description |
|---|------|--------|-------------|
| 0 | Initialize | factory | Deploy-time setup (owner, prices, treasury, token id) |
| 1 | Buy | public | Purchase `amount` sale tokens |
| 2 | SetPaused | owner | Pause or unpause the sale |
| 3 | CloseSale | owner | Permanently close (irreversible) |
| 4 | WithdrawDiesel | owner | Withdraw all accumulated DIESEL |
| 5 | EmergencyMigrate | owner | Move inventory to a new contract |
| 6 | Deposit | public | Deposit sale tokens into inventory |
| 7 | WithdrawInventory | owner | Withdraw `amount` sale tokens from inventory |
| 10 | GetSold | view | Total sale-token units sold |
| 11 | GetCapSale | view | Soft cap (0 = unlimited) |
| 12 | GetPriceBtc | view | Sats per sale-token base unit |
| 13 | GetEndBlock | view | On-chain deadline (0 = none) |
| 14 | GetOwner | view | Owner x-only pubkey (32 B) |
| 15 | GetPaused | view | 1 if paused, 0 if live |
| 16 | GetState | view | Full packed state (195 B) |
| 20 | GetDieselBalance | view | DIESEL base units held by contract |
| 21 | GetNonce | view | Current admin nonce |
| 22 | GetClosed | view | 1 if permanently closed |
| 27 | GetInventory | view | Sale-token base units remaining |

---

## Getting started

### 1. Build the WASM binary

```bash
# Install Rust + wasm32 target
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
rustup target add wasm32-unknown-unknown

# Build
cargo build --release --target wasm32-unknown-unknown

# Optimise (optional but recommended — saves ~30% gas)
wasm-opt -Oz \
  target/wasm32-unknown-unknown/release/ico_freemint.wasm \
  -o ico_freemint_opt.wasm
```

### 2. Deploy the contract

```bash
# Clone & build oyl-sdk
git clone https://github.com/oyl-wallet/oyl-sdk.git /tmp/oyl-sdk
cd /tmp/oyl-sdk && npm install && npm run build

# Deploy (dry-run — no broadcast)
MNEMONIC="word1 word2 … word12" \
TREASURY_ADDR="bc1p…your_treasury…" \
SALE_TOKEN_BLOCK=4 SALE_TOKEN_TX=797 \
PRICE_BTC=1282 PRICE_DIESEL=2000000 \
FEE_RATE=2 \
node deploy-ico-freemint.mjs

# Broadcast
CONFIRM=yes \
MNEMONIC="word1 word2 … word12" \
TREASURY_ADDR="bc1p…" \
SALE_TOKEN_BLOCK=4 SALE_TOKEN_TX=797 \
PRICE_BTC=1282 PRICE_DIESEL=2000000 \
FEE_RATE=2 \
node deploy-ico-freemint.mjs
```

Note the `[block, tx]` id printed after deploy — you'll need it for all subsequent commands.

### 3. Deposit sale tokens

```bash
CONFIRM=yes \
MNEMONIC="word1 word2 … word12" \
ICO_BLOCK=2 ICO_TX=12345 \
SALE_TOKEN_BLOCK=4 SALE_TOKEN_TX=797 \
DEPOSIT_AMOUNT=700000 \
FEE_RATE=2 \
node deposit-ico-freemint.mjs
```

The sale opens automatically once `inventory > 0`.

### 4. Run the PSBT-builder server

The frontend needs a Node.js microservice to build unsigned PSBTs. The user signs in their browser wallet — this server never holds private keys.

```bash
npm install

CONTRACT_BLOCK=2 CONTRACT_TX=12345 \
TREASURY_ADDR="bc1p…" \
PRICE_BTC=1282 PRICE_DIESEL=2000000 \
PORT=3017 \
node server.mjs
```

Expose it with a Cloudflare Tunnel or nginx reverse proxy.

---

## Admin operations

All admin ops require the **deployer mnemonic** and consume one admin nonce (replay protection).

```bash
# Check paused status
curl -s -X POST https://mainnet.sandshrew.io/v2/lasereyes \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"alkanes_simulate","params":[{
    "alkaneId":{"block":"2","tx":"12345"},
    "inputs":["15"],
    "target":{"block":"2","tx":"12345"},
    "pointer":0,"refundPointer":0,"vout":0,"data":"0x"}]}'
# 0x01 = paused, 0x00 = live

# Pause the sale
CONFIRM=yes MNEMONIC="…" ICO_BLOCK=2 ICO_TX=12345 node admin.mjs pause

# Unpause
CONFIRM=yes MNEMONIC="…" ICO_BLOCK=2 ICO_TX=12345 node admin.mjs unpause

# Permanently close (irreversible!)
CONFIRM=yes MNEMONIC="…" ICO_BLOCK=2 ICO_TX=12345 node admin.mjs close

# Withdraw accumulated DIESEL
CONFIRM=yes MNEMONIC="…" ICO_BLOCK=2 ICO_TX=12345 FEE_RATE=2 node withdraw-diesel.mjs

# Withdraw sale tokens back from inventory
CONFIRM=yes MNEMONIC="…" ICO_BLOCK=2 ICO_TX=12345 WITHDRAW_AMOUNT=300000 FEE_RATE=2 \
node withdraw-inventory.mjs
```

---

## Security notes

- **Owner key**: the BIP-340 x-only pubkey derived from the deployer mnemonic at `mnemonicToAccount(...).taproot`. Keep the mnemonic safe — there is no key rotation.
- **Admin nonce**: every signed admin call increments a monotonic on-chain counter, preventing replay attacks.
- **Double SHA-256**: the contract uses `k256::schnorr::Verifier::verify`, which wraps the message in an extra SHA-256 before BIP-340 verification. The signing scripts account for this.
- **No sudo / upgrade path**: the WASM is immutable once deployed. `EmergencyMigrate` (opcode 5) lets the owner move inventory to a new contract address if a bug is found.
- **Treasury is on-chain**: the treasury address is encoded in the contract storage at deploy time. The PSBT server uses it as the payment destination; the contract independently verifies it by reading its own storage.
- **Audited externally?**: not yet — this is experimental software. Review `src/lib.rs` carefully before deploying on mainnet.

---

## Repository structure

```
ico_freemint/
├── src/
│   └── lib.rs                  Rust smart contract (compile to WASM)
├── Cargo.toml                  Rust manifest
├── package.json                Node.js manifest for server scripts
├── deploy-ico-freemint.mjs     Atomic deploy + initialize
├── deposit-ico-freemint.mjs    Deposit sale tokens into inventory
├── server.mjs                  PSBT-builder HTTP microservice
├── admin.mjs                   Pause / unpause / close
├── withdraw-inventory.mjs      Owner: withdraw sale tokens
├── withdraw-diesel.mjs         Owner: withdraw accumulated DIESEL
└── .gitignore
```

---

## License

MIT. See [LICENSE](LICENSE).

> **Disclaimer**: This is experimental software on an evolving metaprotocol. Use at your own risk. Nothing in this repository constitutes financial or legal advice.
