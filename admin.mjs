// admin.mjs — owner-signed admin operations for an ico_freemint contract.
//
// Subcommands:
//   pause      — pause the sale          (opcode 2, SetPaused flag=1)
//   unpause    — resume the sale         (opcode 2, SetPaused flag=0)
//   close      — permanently close       (opcode 3, CloseSale)
//
// All commands require the DEPLOYER mnemonic — the one used with deploy-ico-freemint.mjs.
//
// Required env vars:
//   MNEMONIC        — 12/24 word BIP-39 seed phrase of the deployer wallet
//   ICO_BLOCK       — Alkane block of the deployed contract (e.g. 2)
//   ICO_TX          — Alkane tx    of the deployed contract (e.g. 12345)
//
// Optional:
//   FEE_RATE        — sat/vbyte (default 3)
//   OYL_SDK_PATH    — path to oyl-sdk checkout (default /tmp/oyl-sdk)
//   CONFIRM=yes     — actually broadcast (omit for dry-run)
//
// Usage:
//   MNEMONIC="word1 … word12" ICO_BLOCK=2 ICO_TX=12345 \
//   node admin.mjs pause
//
//   CONFIRM=yes MNEMONIC="word1 … word12" ICO_BLOCK=2 ICO_TX=12345 \
//   node admin.mjs pause

import { createRequire } from 'module'
const require = createRequire(import.meta.url)
import crypto from 'crypto'

const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'
let sdk, alkanesSdk
try {
  sdk        = require(`${OYL_SDK_PATH}/lib/index.js`)
  alkanesSdk = require(`${OYL_SDK_PATH}/lib/alkanes/alkanes.js`)
} catch (e) {
  console.error(`ERROR: oyl-sdk not found at ${OYL_SDK_PATH}.`)
  process.exit(1)
}
const { mnemonicToAccount, Provider, Signer, getWalletPrivateKeys } = sdk
const { encodeProtostone, execute } = alkanesSdk
const bitcoin = require(`${OYL_SDK_PATH}/node_modules/bitcoinjs-lib`)
const ecc     = require(`${OYL_SDK_PATH}/node_modules/@bitcoinerlab/secp256k1`)
bitcoin.initEccLib(ecc)

// ── CONFIG ────────────────────────────────────────────────────────────────
const MNEMONIC  = process.env.MNEMONIC
const ICO_BLOCK = BigInt(process.env.ICO_BLOCK || '0')
const ICO_TX    = BigInt(process.env.ICO_TX    || '0')
const FEE_RATE  = Number(process.env.FEE_RATE  || 3)
const RPC_URL   = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const DRY_RUN   = process.env.CONFIRM !== 'yes'
const SUBCMD    = process.argv[2]

if (!MNEMONIC)  { console.error('ERROR: MNEMONIC env var required.'); process.exit(1) }
if (!ICO_BLOCK || !ICO_TX) { console.error('ERROR: ICO_BLOCK and ICO_TX env vars required.'); process.exit(1) }
if (!SUBCMD || !['pause','unpause','close'].includes(SUBCMD)) {
  console.error('Usage: node admin.mjs <pause|unpause|close>')
  process.exit(1)
}
// ─────────────────────────────────────────────────────────────────────────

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
const ADDRESS    = account.taproot.address
const scriptPk   = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')
const privKeyBuf = Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')
const ownerFull  = ecc.pointFromScalar(privKeyBuf, true)
if (!ownerFull || ownerFull.length !== 33) { console.error('ERROR: cannot derive pubkey.'); process.exit(1) }
const ownerPubX  = Buffer.from(ownerFull.slice(1))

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

async function rpc(body, label) {
  for (let i = 1; i <= 4; i++) {
    try {
      const ctrl  = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12000)
      const r = await fetch(RPC_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: ctrl.signal,
      }).finally(() => clearTimeout(timer))
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = JSON.parse(await r.text())
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error))
      return j
    } catch (e) {
      if (i === 4) throw e
      await new Promise(r => setTimeout(r, 400 * i))
    }
  }
}

async function simulate(opcode) {
  const j = await rpc({
    jsonrpc: '2.0', id: 1, method: 'alkanes_simulate',
    params: [{
      alkaneId: { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      inputs:   [String(opcode)],
      target:   { block: ICO_BLOCK.toString(), tx: ICO_TX.toString() },
      pointer: 0, refundPointer: 0, vout: 0, data: '0x',
    }],
  }, `simulate(${opcode})`)
  let hex = j.result?.execution?.data || j.result?.data || j.result || ''
  return typeof hex === 'string' ? hex.replace(/^0x/i, '') : ''
}

async function readNonce() {
  const hex = await simulate(21)
  if (hex.length < 16) { console.warn('GetNonce empty — assuming 0'); return 0n }
  return Buffer.from(hex.slice(0, 16), 'hex').readBigUInt64LE(0)
}

// ── Choose opcode / domain / action ──────────────────────────────────────
let opcode, domainTag, actionBytes, extraBytes
switch (SUBCMD) {
  case 'pause':
    opcode = 2n; domainTag = 'ALKANES_ICOFM_SETPAUSED'
    actionBytes = Buffer.from([1]); extraBytes = Buffer.from([1]); break
  case 'unpause':
    opcode = 2n; domainTag = 'ALKANES_ICOFM_SETPAUSED'
    actionBytes = Buffer.from([0]); extraBytes = Buffer.from([0]); break
  case 'close':
    opcode = 3n; domainTag = 'ALKANES_ICOFM_CLOSESALE'
    actionBytes = Buffer.alloc(0); extraBytes = Buffer.alloc(0); break
}

// ── Build double-SHA256 digest ────────────────────────────────────────────
// k256::schnorr::Verifier::verify wraps msg in extra SHA-256 before BIP-340,
// so the contract verifies SHA-256(SHA-256(data)).
function buildDigest(nonce) {
  const inner = crypto.createHash('sha256').update(Buffer.concat([
    Buffer.from(domainTag),
    writeU128LE(ICO_BLOCK),
    writeU128LE(ICO_TX),
    writeU64LE(nonce),
    actionBytes,
  ])).digest()
  return crypto.createHash('sha256').update(inner).digest()
}

// ── MAIN ──────────────────────────────────────────────────────────────────
console.log(`━━━ ico_freemint admin: ${SUBCMD.toUpperCase()} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
console.log('Signer addr   :', ADDRESS)
console.log('Owner pubkey  :', ownerPubX.toString('hex'))
console.log('Contract      :', ICO_BLOCK + ':' + ICO_TX)
console.log('Mode          :', DRY_RUN ? 'DRY-RUN' : 'LIVE')

// Verify on-chain owner matches this mnemonic
const chainOwner = (await simulate(14)).toLowerCase()
const myPub      = ownerPubX.toString('hex').toLowerCase()
console.log('On-chain owner:', chainOwner || '(empty)')
if (chainOwner && chainOwner.slice(0, 64) !== myPub) {
  console.error('\nERROR: mnemonic does NOT match on-chain owner!')
  console.error('  This mnemonic:', myPub)
  console.error('  On chain     :', chainOwner.slice(0, 64))
  process.exit(1)
}

const nonce  = await readNonce()
console.log('Admin nonce   :', nonce.toString())

const digest   = buildDigest(nonce)
const sigBytes = Buffer.from(ecc.signSchnorr(digest, privKeyBuf))
console.log('Digest        :', digest.toString('hex'))
console.log('Signature     :', sigBytes.toString('hex'))

const selfOk = ecc.verifySchnorr(digest, ownerPubX, sigBytes)
console.log('Self-verify   :', selfOk ? '✓ valid' : '✗ INVALID')
if (!selfOk) { console.error('Signature invalid — refusing.'); process.exit(1) }

// ── Build calldata ────────────────────────────────────────────────────────
const dataRaw = Buffer.concat([ownerPubX, sigBytes, writeU64LE(nonce), extraBytes])
const padLen  = (16 - (dataRaw.length % 16)) % 16
const data    = Buffer.concat([dataRaw, Buffer.alloc(padLen)])
const calldata = [ICO_BLOCK, ICO_TX, opcode]
for (let i = 0; i < data.length; i += 16) calldata.push(bytesToU128LE(data.slice(i, i + 16)))

const protostone = encodeProtostone({ calldata, protocolTag: 1n, pointer: 0, refundPointer: 0 })
console.log('Protostone    :', protostone.length, 'B')

// ── Fetch spendable BTC UTXOs ─────────────────────────────────────────────
console.log('\nQuerying UTXOs at', ADDRESS, '…')
const btcList = await (await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)).json()

let carrierSet = new Set()
try {
  const cj = await rpc({ jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params: [{ address: ADDRESS, protocolTag: '1' }] }, 'carriers')
  for (const op of (cj.result?.outpoints || []))
    if (op.outpoint?.txid != null) carrierSet.add(`${op.outpoint.txid}:${op.outpoint.vout}`)
} catch (e) { console.warn('carrier fetch skipped:', e.message) }

const spendable = btcList
  .filter(u => u.status?.confirmed)
  .filter(u => !carrierSet.has(`${u.txid}:${u.vout}`))
  .filter(u => u.value !== 546 && u.value !== 330)

console.log('Spendable UTXOs:', spendable.length, '(' + spendable.reduce((s,u)=>s+u.value,0) + ' sats)')
if (!spendable.length) {
  console.error('No spendable BTC UTXOs — send ~10,000 sats and retry.'); process.exit(1)
}

if (DRY_RUN) {
  console.log('\nDRY-RUN complete. Re-run with CONFIRM=yes to broadcast.')
  process.exit(0)
}

const utxos = spendable.map(u => ({
  txId: u.txid, outputIndex: u.vout, satoshis: u.value, value: u.value,
  address: ADDRESS, scriptPk, indexed: true,
  inscriptions: [], runes: {}, alkanes: {}, confirmations: 1,
}))

console.log('\nBroadcasting', SUBCMD, '…')
let result
try {
  result = await execute({
    alkanesUtxos: [], utxos, account, protostone, provider,
    feeRate: FEE_RATE, signer, frontendFee: 0, feeAddress: ADDRESS,
  })
} catch (e) {
  console.error('\n✗ Execute failed:', e.message); process.exit(1)
}

console.log('\n✅ Done!', JSON.stringify(result, null, 2))
console.log('\nVerify (opcode 15 = GetPaused, 22 = GetClosed):')
console.log(`  curl -s -X POST ${RPC_URL} \\`)
console.log(`    -H 'Content-Type: application/json' \\`)
console.log(`    -d '{"jsonrpc":"2.0","id":1,"method":"alkanes_simulate","params":[{"alkaneId":{"block":"${ICO_BLOCK}","tx":"${ICO_TX}"},"inputs":["15"],"target":{"block":"${ICO_BLOCK}","tx":"${ICO_TX}"},"pointer":0,"refundPointer":0,"vout":0,"data":"0x"}]}'`)
