// withdraw-ico-freemint.mjs — Owner-signed call to opcode 7 (WithdrawInventory).
//
// Pulls `WITHDRAW_AMOUNT` of the sale token out of the contract's K_INVENTORY
// and sends it to the owner's pointer output (i.e. your signing wallet's vout 0).
//
// Use case: the deposit script over-deposited because alkane forwarding to a
// contract call is all-or-nothing per UTXO (protostone edicts route OUTGOING
// transfers, not incoming).  If you spent a 1,000,000-SCAN UTXO meaning to
// deposit only 700,000, this script gets the extra 300,000 back.
//
// IMPORTANT — use the DEPLOYER mnemonic.  Only the address that called
// Initialize is the owner; the SCAN-holder wallet you used for the deposit is
// NOT the owner and will get "not owner" if you sign with it.
//
// Usage:
//   CONFIRM=yes \
//   MNEMONIC="<deployer 12-word mnemonic>" \
//   ICO_BLOCK=2 \
//   ICO_TX=77596 \
//   WITHDRAW_AMOUNT=300000 \
//   FEE_RATE=2 \
//   node withdraw-ico-freemint.mjs
//
// Re-run with CONFIRM=yes to actually broadcast (defaults to dry-run).

import { createRequire } from 'module'
const require = createRequire(import.meta.url)
import crypto from 'crypto'

const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'

let sdk, alkanesSdk
try {
  sdk        = require(`${OYL_SDK_PATH}/lib/index.js`)
  alkanesSdk = require(`${OYL_SDK_PATH}/lib/alkanes/alkanes.js`)
} catch (e) {
  console.error(`ERROR: oyl-sdk not found at ${OYL_SDK_PATH}.  Set OYL_SDK_PATH.`)
  console.error(e.message)
  process.exit(1)
}

const { mnemonicToAccount, Provider, Signer, getWalletPrivateKeys } = sdk
const { encodeProtostone, execute } = alkanesSdk

if (!execute || !encodeProtostone) {
  console.error('ERROR: oyl-sdk missing `execute` / `encodeProtostone` exports.')
  process.exit(1)
}

const bitcoin = require(`${OYL_SDK_PATH}/node_modules/bitcoinjs-lib`)
const ecc     = require(`${OYL_SDK_PATH}/node_modules/@bitcoinerlab/secp256k1`)
bitcoin.initEccLib(ecc)

// ── CONFIG ────────────────────────────────────────────────────────────────
const MNEMONIC = process.env.MNEMONIC
if (!MNEMONIC) { console.error('ERROR: MNEMONIC missing (use the DEPLOYER mnemonic).'); process.exit(1) }

const ICO_BLOCK        = BigInt(process.env.ICO_BLOCK        || '0')
const ICO_TX           = BigInt(process.env.ICO_TX           || '0')
const WITHDRAW_AMOUNT  = BigInt(process.env.WITHDRAW_AMOUNT  || '0')
const FEE_RATE         = Number(process.env.FEE_RATE || 3)
const RPC_URL          = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const DRY_RUN          = process.env.CONFIRM !== 'yes'

if (ICO_BLOCK === 0n || ICO_TX === 0n || WITHDRAW_AMOUNT === 0n) {
  console.error('ERROR: set ICO_BLOCK, ICO_TX, WITHDRAW_AMOUNT (in base units).')
  process.exit(1)
}
if (WITHDRAW_AMOUNT > 0xFFFFFFFFFFFFFFFFn) {
  console.error('ERROR: WITHDRAW_AMOUNT > u64 max.  The contract reads amount as u64 LE.')
  process.exit(1)
}

const NETWORK  = bitcoin.networks.bitcoin
const provider = new Provider({ url: RPC_URL, projectId: '', network: NETWORK, networkType: 'mainnet', version: '' })
const account  = mnemonicToAccount({ mnemonic: MNEMONIC, provider, opts: { network: NETWORK } })
const keys     = getWalletPrivateKeys({ mnemonic: MNEMONIC, opts: { network: NETWORK } })
const signer   = new Signer(NETWORK, {
  taprootPrivateKey:      keys.taproot.privateKey,
  segwitPrivateKey:       keys.nativeSegwit.privateKey,
  nestedSegwitPrivateKey: keys.nestedSegwit.privateKey,
  legacyPrivateKey:       keys.legacy.privateKey,
})
const ADDRESS  = account.taproot.address
const scriptPk = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')

// Owner pubkey = BIP-340 x-only (32 B) from taproot private key.
// ecc.pointFromScalar returns the 33-byte compressed pubkey; strip the parity byte.
const privKeyBuf = Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')
const ownerPubFull = ecc.pointFromScalar(privKeyBuf, true)
if (!ownerPubFull || ownerPubFull.length !== 33) {
  console.error('ERROR: could not derive taproot pubkey from mnemonic.')
  process.exit(1)
}
const ownerPubX = Buffer.from(ownerPubFull.slice(1))   // x-only 32 B

// ── LE encoders ───────────────────────────────────────────────────────────
function writeU64LE(n)  { const b = Buffer.alloc(8);  b.writeBigUInt64LE(BigInt(n));  return b }
function writeU128LE(n) {
  const b = Buffer.alloc(16)
  b.writeBigUInt64LE(BigInt(n) & 0xFFFFFFFFFFFFFFFFn, 0)
  b.writeBigUInt64LE(BigInt(n) >> 64n, 8)
  return b
}
function bytesToU128LE(chunk) {
  let v = 0n
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(chunk[i])
  return v
}

// ── Read current admin nonce via GetNonce (opcode 21) ─────────────────────
async function readNonce() {
  const body = {
    jsonrpc: '2.0', id: 1, method: 'alkanes_simulate',
    params: [{
      alkaneId:      { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      inputs:        ['21'],     // decimal string — sandshrew rejects "0x15"
      target:        { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      pointer: 0, refundPointer: 0, vout: 0, data: '0x',
    }],
  }
  const r = await fetch(RPC_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error('sandshrew HTTP ' + r.status)
  const j = await r.json()
  if (j.error) throw new Error('GetNonce failed: ' + JSON.stringify(j.error))
  let hex = j.result?.execution?.data || j.result?.data || j.result || ''
  if (typeof hex !== 'string') hex = ''
  hex = hex.replace(/^0x/i, '')
  if (hex.length < 16) {
    console.warn('GetNonce returned unexpected shape; assuming nonce=0:', j.result)
    return 0n
  }
  return Buffer.from(hex.slice(0, 16), 'hex').readBigUInt64LE(0)
}

// ── Build the message digest the contract verifies ────────────────────────
//
// From src/lib.rs `assert_is_owner_signed`:
//   sha256( domain_tag || self.block(u128 LE) || self.tx(u128 LE) ||
//           nonce(u64 LE)                    || action )
// For WithdrawInventory:
//   domain_tag = b"ALKANES_ICOFM_WITHDRAWINV"
//   action     = amount as u64 LE (8 B)
const DOMAIN_TAG = Buffer.from('ALKANES_ICOFM_WITHDRAWINV')

// NOTE: the contract calls `k256::schnorr::VerifyingKey::verify(&digest, &s)`.
// k256's `Verifier::verify` is NOT plain BIP-340 — it wraps the message in an
// EXTRA SHA-256 before calling BIP-340's verify_raw. So what gets signed is:
//   outer_digest = SHA-256( SHA-256(domain || block || tx || nonce || amount) )
// Hence the double hash below.
function buildDigest(nonce, amountBytes) {
  const inner = crypto.createHash('sha256').update(Buffer.concat([
    DOMAIN_TAG,
    writeU128LE(ICO_BLOCK),
    writeU128LE(ICO_TX),
    writeU64LE(nonce),
    amountBytes,
  ])).digest()
  return crypto.createHash('sha256').update(inner).digest()
}

// ── Carrier-UTXO filter so we don't spend an alkane-bearing UTXO for fees ─
async function fetchCarrierKeys(address) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params: [{ address, protocolTag: '1' }],
  })
  const r = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  if (!r.ok) throw new Error('sandshrew HTTP ' + r.status)
  const j = await r.json()
  if (j.error) throw new Error('sandshrew RPC: ' + (j.error.message || JSON.stringify(j.error)))
  const outpoints = j.result?.outpoints || []
  const carriers = new Set()
  for (const op of outpoints) {
    const txid = op.outpoint?.txid
    const vout = op.outpoint?.vout
    const balances = op.balance_sheet?.cached?.balances || []
    for (const b of balances) {
      if (BigInt(b.amount || 0) !== 0n) {
        carriers.add(`${txid}:${vout}`)
        break
      }
    }
  }
  return carriers
}

// ── MAIN ──────────────────────────────────────────────────────────────────
console.log('━━━ ico_freemint Withdraw Inventory ━━━━━━━━━━━━━━━━━━━━━━━━━━')
console.log('Signer addr    :', ADDRESS)
console.log('Owner pubkey   :', ownerPubX.toString('hex'))
console.log('Contract       :', ICO_BLOCK + ':' + ICO_TX)
console.log('Withdraw amount:', WITHDRAW_AMOUNT.toString(), 'base units')
console.log('Fee rate       :', FEE_RATE, 'sat/vbyte')
console.log('Mode           :', DRY_RUN ? 'DRY-RUN' : 'LIVE')

const nonce = await readNonce()
console.log('Admin nonce    :', nonce.toString())

const amountBytes = writeU64LE(WITHDRAW_AMOUNT)
const digest      = buildDigest(nonce, amountBytes)
console.log('Digest         :', digest.toString('hex'))

const sigBytes = Buffer.from(ecc.signSchnorr(digest, privKeyBuf))
if (sigBytes.length !== 64) {
  console.error('ERROR: schnorr signature wrong length:', sigBytes.length)
  process.exit(1)
}
console.log('Signature      :', sigBytes.toString('hex'))

// ── Self-verify ──────────────────────────────────────────────────────────
// Catch any signing bug before we burn a tx fee broadcasting a sig the
// contract won't accept.  Uses the SAME bytes the contract would read.
const selfVerifies = ecc.verifySchnorr(digest, ownerPubX, sigBytes)
console.log('Self-verify    :', selfVerifies ? '✓ valid' : '✗ INVALID')
if (!selfVerifies) {
  console.error('\nERROR: signature does not verify against the derived owner pubkey.')
  console.error('  This means either signSchnorr/verifySchnorr in the loaded SDK disagree,')
  console.error('  or the privKey/pubKey relationship is broken.  Refusing to broadcast.')
  process.exit(1)
}

// ── Cross-check against on-chain K_OWNER (opcode 14: GetOwner) ───────────
// If this fails, the mnemonic does NOT match the deployer — using a different
// wallet here is the most common cause of "signature invalid" on chain.
async function readOnChainOwner() {
  const body = {
    jsonrpc: '2.0', id: 1, method: 'alkanes_simulate',
    params: [{
      alkaneId:      { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      inputs:        ['14'],
      target:        { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      pointer: 0, refundPointer: 0, vout: 0, data: '0x',
    }],
  }
  const r = await fetch(RPC_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json()
  let hex = j.result?.execution?.data || j.result?.data || j.result || ''
  if (typeof hex !== 'string') hex = ''
  return hex.replace(/^0x/i, '')
}
const chainOwnerHex = (await readOnChainOwner()).toLowerCase()
const myOwnerHex    = ownerPubX.toString('hex').toLowerCase()
console.log('On-chain owner :', chainOwnerHex || '(GetOwner returned empty)')
if (chainOwnerHex && chainOwnerHex.slice(0, 64) !== myOwnerHex) {
  console.error('\nERROR: derived owner pubkey does NOT match on-chain K_OWNER.')
  console.error('  Derived (this mnemonic):', myOwnerHex)
  console.error('  On chain (K_OWNER)     :', chainOwnerHex.slice(0, 64))
  console.error('')
  console.error('  → You are NOT signing with the deployer\'s mnemonic.')
  console.error('  → Use the mnemonic that was passed to deploy-ico-freemint.mjs.')
  process.exit(1)
}

// ── Compose calldata ─────────────────────────────────────────────────────
//
// Contract reads from a flat byte buffer:
//   [  0.. 32] key (BIP-340 x-only pubkey)
//   [ 32.. 96] sig (BIP-340 Schnorr)
//   [ 96..104] nonce (u64 LE)
//   [104..112] amount (u64 LE)
//
// The protostone packs the buffer as a sequence of u128 LE chunks AFTER
// the routing prefix [block, tx, opcode].  112 / 16 = 7 chunks exactly.
const flat = Buffer.concat([ownerPubX, sigBytes, writeU64LE(nonce), amountBytes])
if (flat.length !== 112) {
  console.error('ERROR: flat calldata length is', flat.length, 'expected 112')
  process.exit(1)
}

const calldata = [ICO_BLOCK, ICO_TX, 7n]      // routing + opcode 7
for (let i = 0; i < flat.length; i += 16) {
  calldata.push(bytesToU128LE(flat.slice(i, i + 16)))
}

console.log('Calldata chunks:', calldata.length, '(routing 3 + 7 data)')

const protostone = encodeProtostone({
  calldata,
  protocolTag:   1n,
  pointer:       0,    // withdrawn SCAN lands at signer's vout 0
  refundPointer: 0,
})
console.log('Protostone     :', protostone.length, 'B  hex:', protostone.toString('hex').slice(0, 80) + '…')

// ── Fetch BTC UTXOs (exclude alkane carriers) ─────────────────────────────
console.log('\nQuerying plain BTC UTXOs at', ADDRESS, '…')
const btcRes  = await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)
const btcList = await btcRes.json()
if (!Array.isArray(btcList)) {
  console.error('blockstream returned non-array:', btcList); process.exit(1)
}

const carriers = await fetchCarrierKeys(ADDRESS)
const confirmed = btcList.filter(u => u.status?.confirmed)
const cleanBtc  = confirmed.filter(u => !carriers.has(`${u.txid}:${u.vout}`))
const spendable = cleanBtc.filter(u => u.value !== 546 && u.value !== 330)
const sumSpendable = spendable.reduce((s, u) => s + u.value, 0)

console.log('Confirmed UTXOs       :', confirmed.length)
console.log('Plain (non-alkane)    :', cleanBtc.length, '(' + cleanBtc.reduce((s,u)=>s+u.value,0) + ' sats)')
console.log('After 546/330 filter  :', spendable.length, '(' + sumSpendable + ' sats)')
if (spendable.length === 0 || sumSpendable < 2000) {
  console.error('\nERROR: not enough non-dust plain BTC at', ADDRESS)
  console.error('  Send ~10,000 sats to this address and retry.')
  process.exit(1)
}

function shapeUtxo(u) {
  return {
    txId: u.txid, outputIndex: u.vout, satoshis: u.value, value: u.value,
    address: ADDRESS, scriptPk, indexed: true,
    inscriptions: [], runes: {}, alkanes: {}, confirmations: 1,
  }
}
const utxos = spendable.map(shapeUtxo)

if (DRY_RUN) {
  console.log('\nDRY-RUN complete.  Re-run with CONFIRM=yes prepended to broadcast.')
  process.exit(0)
}

// ── Broadcast ─────────────────────────────────────────────────────────────
console.log('\nBroadcasting withdraw tx…')
let result
try {
  result = await execute({
    alkanesUtxos: [],     // no alkanes spent — WithdrawInventory rejects incoming
    utxos,
    account,
    protostone,
    provider,
    feeRate:     FEE_RATE,
    signer,
    frontendFee: 0,
    feeAddress:  ADDRESS,
  })
} catch (e) {
  console.error('\n✗ Execute failed:', e.message)
  if (e.stack) console.error(e.stack)
  process.exit(1)
}

console.log('\n✅ Withdraw broadcast.')
console.log('Result:', JSON.stringify(result, null, 2))
console.log('')
console.log('Once this confirms (~10 min):')
console.log('  • Contract K_INVENTORY decreases by', WITHDRAW_AMOUNT.toString(), 'base units')
console.log('  • Signer wallet receives', WITHDRAW_AMOUNT.toString(), 'sale-token base units at vout 0')
console.log('  • Admin nonce advances to', (nonce + 1n).toString())
console.log('')
console.log('Verify with:')
console.log('  curl https://espo.sh/alkane/2:' + ICO_TX.toString() + '   # contract page')
console.log('  curl https://espo.sh/alkane/4:797              # SCAN token holders')
