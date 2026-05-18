// withdraw-diesel.mjs — Owner-signed call to opcode 4 (WithdrawDiesel).
//
// Pulls ALL DIESEL out of the contract's K_DIESEL_BAL and sends it to the
// owner's pointer output (your signing wallet's vout 0).
//
// Important differences vs withdraw-ico-freemint.mjs (opcode 7):
//   • opcode    = 4
//   • amount    = NOT in calldata — the contract drains 100% of the DIESEL
//                 balance.  K_DIESEL_BAL is reset to 0.
//   • domain    = b"ALKANES_ICOFM_WITHDRAWDIESEL"
//   • digest    = SHA-256( SHA-256(domain ‖ block ‖ tx ‖ nonce(u64 LE) ‖ "") )
//                 — k256::schnorr::Verifier::verify wraps the message in an
//                 extra SHA-256, so we double-hash to match.
//
// Usage:
//   MNEMONIC="<deployer 12-word mnemonic>" \
//   ICO_BLOCK=2 ICO_TX=77596 FEE_RATE=2 \
//   node withdraw-diesel.mjs              # dry-run (no broadcast)
//
//   CONFIRM=yes MNEMONIC="…" \
//   ICO_BLOCK=2 ICO_TX=77596 FEE_RATE=2 \
//   node withdraw-diesel.mjs              # broadcast
//
// Use the DEPLOYER mnemonic — only the address that called Initialize is the
// owner.  The script self-verifies the signature locally AND cross-checks the
// derived owner pubkey against the on-chain K_OWNER before broadcasting, so a
// wrong mnemonic fails BEFORE any fees are spent.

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

const ICO_BLOCK = BigInt(process.env.ICO_BLOCK || '0')
const ICO_TX    = BigInt(process.env.ICO_TX    || '0')
const FEE_RATE  = Number(process.env.FEE_RATE  || 3)
const RPC_URL   = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const DRY_RUN   = process.env.CONFIRM !== 'yes'

if (ICO_BLOCK === 0n || ICO_TX === 0n) {
  console.error('ERROR: set ICO_BLOCK and ICO_TX.')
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

// Owner pubkey = BIP-340 x-only (32 B)
const privKeyBuf = Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')
const ownerPubFull = ecc.pointFromScalar(privKeyBuf, true)
if (!ownerPubFull || ownerPubFull.length !== 33) {
  console.error('ERROR: could not derive taproot pubkey from mnemonic.')
  process.exit(1)
}
const ownerPubX = Buffer.from(ownerPubFull.slice(1))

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

// ── RPC with retry ────────────────────────────────────────────────────────
async function rpcWithRetry(body, label, attempts = 4) {
  let lastErr = null
  for (let i = 1; i <= attempts; i++) {
    try {
      const ctrl  = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12000)
      const r = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
        signal:  ctrl.signal,
      }).finally(() => clearTimeout(timer))
      if (!r.ok) throw new Error(`${label} HTTP ${r.status}`)
      const txt = await r.text()
      if (!txt) throw new Error(`${label} empty body`)
      const j = JSON.parse(txt)
      if (j.error) throw new Error(`${label} RPC error: ${j.error.message || JSON.stringify(j.error)}`)
      return j
    } catch (e) {
      lastErr = e
      if (i < attempts) {
        const ms = 400 * i
        console.warn(`  ${label} attempt ${i}/${attempts} failed: ${e.message} — retry in ${ms}ms`)
        await new Promise(r => setTimeout(r, ms))
      }
    }
  }
  throw lastErr
}

async function simulate(opcodeStr) {
  const body = {
    jsonrpc: '2.0', id: 1, method: 'alkanes_simulate',
    params: [{
      alkaneId:      { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      inputs:        [opcodeStr],
      target:        { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      pointer: 0, refundPointer: 0, vout: 0, data: '0x',
    }],
  }
  const j = await rpcWithRetry(body, `simulate(${opcodeStr})`)
  let hex = j.result?.execution?.data || j.result?.data || j.result || ''
  if (typeof hex !== 'string') hex = ''
  return hex.replace(/^0x/i, '')
}

async function readNonce() {
  const hex = await simulate('21')   // GetNonce
  if (hex.length < 16) {
    console.warn('GetNonce returned unexpected shape; assuming nonce=0')
    return 0n
  }
  return Buffer.from(hex.slice(0, 16), 'hex').readBigUInt64LE(0)
}

async function readDieselBalance() {
  const hex = await simulate('20')   // GetDieselBalance
  if (hex.length < 32) return 0n
  return Buffer.from(hex.slice(0, 32), 'hex').readBigUInt64LE(0)
}

async function readOnChainOwner() {
  const hex = await simulate('14')   // GetOwner
  return hex.toLowerCase()
}

// ── Build the message digest ─────────────────────────────────────────────
// Contract: assert_is_owner_signed(&myself, key, sig, nonce,
//                                  b"ALKANES_ICOFM_WITHDRAWDIESEL", &[])
//
//   digest = SHA-256( SHA-256(domain ‖ block(u128 LE) ‖ tx(u128 LE)
//                              ‖ nonce(u64 LE) ‖ "") )
//
// (k256::schnorr::Verifier::verify wraps the message in an extra SHA-256
//  before BIP-340 verify_raw, so we double-hash.)
const DOMAIN_TAG = Buffer.from('ALKANES_ICOFM_WITHDRAWDIESEL')

function buildDigest(nonce) {
  const inner = crypto.createHash('sha256').update(Buffer.concat([
    DOMAIN_TAG,
    writeU128LE(ICO_BLOCK),
    writeU128LE(ICO_TX),
    writeU64LE(nonce),
    // action bytes are empty for WithdrawDiesel
  ])).digest()
  return crypto.createHash('sha256').update(inner).digest()
}

// ── MAIN ──────────────────────────────────────────────────────────────────
console.log('━━━ ico_freemint Withdraw DIESEL ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
console.log('Signer addr   :', ADDRESS)
console.log('Owner pubkey  :', ownerPubX.toString('hex'))
console.log('Contract      :', ICO_BLOCK + ':' + ICO_TX)
console.log('Fee rate      :', FEE_RATE, 'sat/vbyte')
console.log('Mode          :', DRY_RUN ? 'DRY-RUN' : 'LIVE')

const dieselBal = await readDieselBalance()
const dieselWhole = Number(dieselBal) / 1e8
console.log('Contract DIESEL bal:', dieselBal.toString(), 'base units  (=', dieselWhole, 'DIESEL)')
if (dieselBal === 0n) {
  console.log('\nNothing to withdraw — K_DIESEL_BAL is already 0.')
  process.exit(0)
}

const nonce = await readNonce()
console.log('Admin nonce   :', nonce.toString())

const digest = buildDigest(nonce)
console.log('Digest        :', digest.toString('hex'))

const sigBytes = Buffer.from(ecc.signSchnorr(digest, privKeyBuf))
if (sigBytes.length !== 64) {
  console.error('ERROR: schnorr signature wrong length:', sigBytes.length)
  process.exit(1)
}
console.log('Signature     :', sigBytes.toString('hex'))

// ── Self-verify + on-chain owner cross-check ─────────────────────────────
const selfVerifies = ecc.verifySchnorr(digest, ownerPubX, sigBytes)
console.log('Self-verify   :', selfVerifies ? '✓ valid' : '✗ INVALID')
if (!selfVerifies) {
  console.error('\nERROR: signature does not verify locally. Refusing to broadcast.')
  process.exit(1)
}

const chainOwnerHex = await readOnChainOwner()
const myOwnerHex    = ownerPubX.toString('hex').toLowerCase()
console.log('On-chain owner:', chainOwnerHex || '(GetOwner returned empty)')
if (chainOwnerHex && chainOwnerHex.slice(0, 64) !== myOwnerHex) {
  console.error('\nERROR: derived owner pubkey does NOT match on-chain K_OWNER.')
  console.error('  Derived (this mnemonic):', myOwnerHex)
  console.error('  On chain (K_OWNER)     :', chainOwnerHex.slice(0, 64))
  console.error('  → Use the deployer mnemonic.')
  process.exit(1)
}

// ── Compose calldata ─────────────────────────────────────────────────────
// Contract reads:
//   [  0.. 32] key
//   [ 32.. 96] sig
//   [ 96..104] nonce (u64 LE)
// Pad to 112 bytes so the protostone packs as 7 u128 LE chunks.
const flat = Buffer.concat([
  ownerPubX,
  sigBytes,
  writeU64LE(nonce),
  Buffer.alloc(8),   // padding — contract ignores
])
if (flat.length !== 112) {
  console.error('ERROR: flat calldata length is', flat.length, 'expected 112')
  process.exit(1)
}

const calldata = [ICO_BLOCK, ICO_TX, 4n]   // routing + opcode 4
for (let i = 0; i < flat.length; i += 16) {
  calldata.push(bytesToU128LE(flat.slice(i, i + 16)))
}
console.log('Calldata chunks:', calldata.length, '(routing 3 + 7 data)')

const protostone = encodeProtostone({
  calldata,
  protocolTag:   1n,
  pointer:       0,    // withdrawn DIESEL lands at signer's vout 0
  refundPointer: 0,
})
console.log('Protostone    :', protostone.length, 'B  hex:', protostone.toString('hex').slice(0, 80) + '…')

// ── Carrier-UTXO filter ──────────────────────────────────────────────────
async function fetchCarrierKeys(address) {
  const body = {
    jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params: [{ address, protocolTag: '1' }],
  }
  const j = await rpcWithRetry(body, 'protorunesbyaddress')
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

// ── Fetch BTC UTXOs (exclude alkane carriers) ─────────────────────────────
console.log('\nQuerying plain BTC UTXOs at', ADDRESS, '…')
const btcRes  = await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)
const btcList = await btcRes.json()
if (!Array.isArray(btcList)) {
  console.error('blockstream returned non-array:', btcList); process.exit(1)
}
const carriers   = await fetchCarrierKeys(ADDRESS)
const confirmed  = btcList.filter(u => u.status?.confirmed)
const cleanBtc   = confirmed.filter(u => !carriers.has(`${u.txid}:${u.vout}`))
const spendable  = cleanBtc.filter(u => u.value !== 546 && u.value !== 330)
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
  console.log('You will receive ~' + dieselWhole + ' DIESEL at', ADDRESS)
  process.exit(0)
}

// ── Broadcast ─────────────────────────────────────────────────────────────
console.log('\nBroadcasting WithdrawDiesel tx…')
let result
try {
  result = await execute({
    alkanesUtxos: [],          // WithdrawDiesel rejects incoming alkanes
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

console.log('\n✅ WithdrawDiesel broadcast.')
console.log('Result:', JSON.stringify(result, null, 2))
console.log('')
console.log('Once this confirms (~10 min):')
console.log('  • Contract K_DIESEL_BAL drops from', dieselBal.toString(), 'to 0')
console.log('  • Signer wallet receives', dieselWhole, 'DIESEL at vout 0')
console.log('  • Admin nonce advances to', (nonce + 1n).toString())
console.log('')
console.log('Verify:')
console.log('  curl https://espo.sh/alkane/' + ICO_BLOCK.toString() + ':' + ICO_TX.toString())
