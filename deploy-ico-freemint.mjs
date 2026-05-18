// deploy-ico-freemint.mjs — ATOMIC deploy + Initialize for the ico_freemint contract.
//
// What this does
// ──────────────
// Spawns a brand-new ico_freemint contract at the next free [2, N] slot and
// initializes it in a single Bitcoin transaction (commit + reveal pattern).
//
// The contract does NOT mint its own token — instead it sells from a deposited
// inventory of an *external* free-mint token (deployed beforehand with
// deploy-free-mint.mjs).  After this deploy script finishes, you still need
// to call `deposit-ico-freemint.mjs` to load tokens into the contract before
// the public sale can begin.
//
// Two-step launch
// ───────────────
//   1. Deploy your free-mint token (separate script).  Note its [block, tx] id.
//      The whole premine lands at your Taproot address.
//   2. Run THIS script with SALE_TOKEN_BLOCK + SALE_TOKEN_TX set.  This deploys
//      the ico_freemint contract with empty inventory and prints its [2, N] id.
//   3. Run deposit-ico-freemint.mjs to send sale tokens INTO the new contract.
//      That populates K_INVENTORY; Buy will start working once inventory > 0.
//
// Usage
// ─────
//   MNEMONIC="word1 … word12" \
//   TREASURY_ADDR="bc1p…" \
//   SALE_TOKEN_BLOCK=2 SALE_TOKEN_TX=77595 \
//   PRICE_BTC=1240 PRICE_DIESEL=2500000 \
//   CAP_SALE=0 END_BLOCK=0 \
//   FEE_RATE=3 \
//   node deploy-ico-freemint.mjs
//
//   # Re-run with CONFIRM=yes prepended to actually broadcast.

import { createRequire } from 'module'
import { readFileSync }  from 'fs'

const require = createRequire(import.meta.url)

const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'

let sdk
try {
  sdk = require(`${OYL_SDK_PATH}/lib/index.js`)
} catch (e) {
  console.error(`ERROR: Failed to load oyl-sdk from ${OYL_SDK_PATH}`)
  console.error(`  git clone https://github.com/oyl-wallet/oyl-sdk.git ${OYL_SDK_PATH}`)
  console.error(`  cd ${OYL_SDK_PATH} && npm install && npm run build`)
  console.error(`  Or set OYL_SDK_PATH env var.`)
  console.error(`  Original error: ${e.message}`)
  process.exit(1)
}

const alkanes = require(`${OYL_SDK_PATH}/lib/alkanes/alkanes.js`)

const { mnemonicToAccount, Provider, Signer, getWalletPrivateKeys, tweakSigner } = sdk
const { encodeProtostone, deployCommit, deployReveal, p2tr_ord_reveal } = alkanes

if (!encodeProtostone || !deployCommit || !deployReveal) {
  console.error('ERROR: oyl-sdk missing expected alkanes exports.')
  console.error('  Found:', Object.keys(alkanes).filter(k =>
    k.includes('deploy') || k === 'encodeProtostone'))
  process.exit(1)
}

const bitcoin = require(`${OYL_SDK_PATH}/node_modules/bitcoinjs-lib`)
const ecc     = require(`${OYL_SDK_PATH}/node_modules/@bitcoinerlab/secp256k1`)
bitcoin.initEccLib(ecc)

const { promisify } = require('util')
const { gzip: _gzip } = require('zlib')
const gzip = promisify(_gzip)

// ═══════════════════════════════════════════════════════════════════════════
//  CONFIG
// ═══════════════════════════════════════════════════════════════════════════

const MNEMONIC = process.env.MNEMONIC
if (!MNEMONIC) {
  console.error('ERROR: MNEMONIC environment variable is not set.')
  process.exit(1)
}

const TREASURY_ADDR = process.env.TREASURY_ADDR || ''

const TOKEN_NAME   = process.env.TOKEN_NAME   || 'AlkaneScan ICO'
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || 'SCAN-ICO'

// External free-mint token to be sold by this ICO.
const SALE_TOKEN_BLOCK = BigInt(process.env.SALE_TOKEN_BLOCK || '0')
const SALE_TOKEN_TX    = BigInt(process.env.SALE_TOKEN_TX    || '0')

// Pricing (base units / sats per token base unit).
const PRICE_BTC    = BigInt(process.env.PRICE_BTC    || '1240')
const PRICE_DIESEL = BigInt(process.env.PRICE_DIESEL || '2500000')

// Optional soft cap on total tokens this ICO will ever sell.  0 = no cap,
// only K_INVENTORY limits sales.  If set, Buy reverts when sold+amount > cap.
const CAP_SALE     = BigInt(process.env.CAP_SALE     || '0')

const END_BLOCK    = BigInt(process.env.END_BLOCK    || '0')

const WASM_PATH = process.env.WASM_PATH || './ico_freemint_opt.wasm'
const RPC_URL   = process.env.RPC_URL   || 'https://mainnet.sandshrew.io/v2/lasereyes'
const FEE_RATE  = Number(process.env.FEE_RATE || 3)
const DRY_RUN   = process.env.DRY_RUN === '1'

// ═══════════════════════════════════════════════════════════════════════════

if (!TREASURY_ADDR) {
  console.error('ERROR: TREASURY_ADDR is empty.  Set TREASURY_ADDR="bc1p..."')
  process.exit(1)
}
if (PRICE_BTC === 0n && PRICE_DIESEL === 0n) {
  console.error('ERROR: Both PRICE_BTC and PRICE_DIESEL are 0.')
  process.exit(1)
}
if (SALE_TOKEN_BLOCK === 0n) {
  console.error('ERROR: SALE_TOKEN_BLOCK is 0.')
  console.error('  Pass the block of the free-mint token this ICO will sell.')
  console.error('  Example: SALE_TOKEN_BLOCK=2 SALE_TOKEN_TX=77595')
  process.exit(1)
}
if (SALE_TOKEN_BLOCK === 2n && SALE_TOKEN_TX === 0n) {
  console.error('ERROR: sale token cannot be DIESEL (2:0).')
  process.exit(1)
}

const nameBytes   = Buffer.from(TOKEN_NAME,   'utf-8')
const symbolBytes = Buffer.from(TOKEN_SYMBOL, 'utf-8')
if (nameBytes.length < 1 || nameBytes.length > 64) {
  console.error(`ERROR: TOKEN_NAME byte-length is ${nameBytes.length} — must be 1..64.`)
  process.exit(1)
}
if (symbolBytes.length < 1 || symbolBytes.length > 16) {
  console.error(`ERROR: TOKEN_SYMBOL byte-length is ${symbolBytes.length} — must be 1..16.`)
  process.exit(1)
}

const NETWORK = bitcoin.networks.bitcoin

const provider = new Provider({
  url: RPC_URL,
  projectId: '',
  network: NETWORK,
  networkType: 'mainnet',
  version: ''
})

const account = mnemonicToAccount({ mnemonic: MNEMONIC, provider, opts: { network: NETWORK } })
const keys    = getWalletPrivateKeys({ mnemonic: MNEMONIC, opts: { network: NETWORK } })
const signer  = new Signer(NETWORK, {
  taprootPrivateKey:      keys.taproot.privateKey,
  segwitPrivateKey:       keys.nativeSegwit.privateKey,
  nestedSegwitPrivateKey: keys.nestedSegwit.privateKey,
  legacyPrivateKey:       keys.legacy.privateKey,
})

const ADDRESS = account.taproot.address

const privKeyBuf  = Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')
const fullPubKey  = ecc.pointFromScalar(privKeyBuf)
const ownerPubkey = Buffer.from(fullPubKey.slice(1))   // x-only

let treasuryScript
try {
  treasuryScript = bitcoin.address.toOutputScript(TREASURY_ADDR, NETWORK)
} catch (e) {
  console.error('ERROR: Invalid TREASURY_ADDR:', TREASURY_ADDR)
  console.error(e.message)
  process.exit(1)
}
if (treasuryScript.length < 22 || treasuryScript.length > 34) {
  console.error(`ERROR: treasury scriptPubKey is ${treasuryScript.length} bytes (must be 22..34).`)
  process.exit(1)
}

// ── Build Initialize calldata bytes ────────────────────────────────────────
// Layout (after dispatcher strips opcode):
//   [  0.. 32] owner            (32 B)
//   [ 32.. 48] sale_token_block (u128 LE)
//   [ 48.. 64] sale_token_tx    (u128 LE)
//   [ 64.. 72] price_btc        (u64  LE)
//   [ 72.. 88] price_diesel     (u128 LE)
//   [ 88.. 96] end_block        (u64  LE)
//   [ 96..112] cap_sale         (u128 LE)
//   [112..]    treasury_len(1) ‖ treasury(22..=34)
//             ‖ name_len(1) ‖ name(1..=64)
//             ‖ symbol_len(1) ‖ symbol(1..=16)

function writeU64LE(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(n)
  return b
}
function writeU128LE(n) {
  const b = Buffer.alloc(16)
  b.writeBigUInt64LE(n & 0xFFFFFFFFFFFFFFFFn, 0)
  b.writeBigUInt64LE(n >> 64n, 8)
  return b
}
function bytesToU128LE(chunk) {
  let v = 0n
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(chunk[i])
  return v
}

const initDataRaw = Buffer.concat([
  ownerPubkey,                            // 32 B
  writeU128LE(SALE_TOKEN_BLOCK),          // 16 B
  writeU128LE(SALE_TOKEN_TX),             // 16 B
  writeU64LE(PRICE_BTC),                  //  8 B
  writeU128LE(PRICE_DIESEL),              // 16 B
  writeU64LE(END_BLOCK),                  //  8 B
  writeU128LE(CAP_SALE),                  // 16 B
  Buffer.from([treasuryScript.length]),   //  1 B
  treasuryScript,                         // 22–34 B
  Buffer.from([nameBytes.length]),        //  1 B
  nameBytes,                              // 1–64 B
  Buffer.from([symbolBytes.length]),      //  1 B
  symbolBytes,                            // 1–16 B
])

const padLen    = (16 - (initDataRaw.length % 16)) % 16
const initData  = Buffer.concat([initDataRaw, Buffer.alloc(padLen)])
const initU128s = []
for (let i = 0; i < initData.length; i += 16) {
  initU128s.push(bytesToU128LE(initData.slice(i, i + 16)))
}

// Atomic factory call: [1, 0, opcode=0, ...initArgs]
const CELLPACK = [1n, 0n, 0n, ...initU128s]

console.log('━━━ ico_freemint Atomic Deploy + Initialize ━━━━━━━━━━━━━━━━━━━')
console.log('Network        : MAINNET')
console.log('SDK path       :', OYL_SDK_PATH)
console.log('RPC            :', RPC_URL)
console.log('Deployer       :', ADDRESS)
console.log('Owner pubkey   :', ownerPubkey.toString('hex'))
console.log('WASM path      :', WASM_PATH)
console.log('Sale label     :', TOKEN_NAME, '(' + TOKEN_SYMBOL + ')')
console.log('Sale token id  :', SALE_TOKEN_BLOCK + ':' + SALE_TOKEN_TX)
console.log('Treasury       :', TREASURY_ADDR, `(${treasuryScript.length}B script)`)
console.log('Price BTC      :', PRICE_BTC === 0n ? 'DISABLED' : PRICE_BTC + ' sats / token base unit')
console.log('Price DIESEL   :', PRICE_DIESEL === 0n ? 'DISABLED' : PRICE_DIESEL + ' DIESEL base units / token base unit')
console.log('Soft cap       :', CAP_SALE === 0n ? 'none (inventory-limited)' : CAP_SALE.toString() + ' token base units')
console.log('End block      :', END_BLOCK === 0n ? 'none (manual pause/close)' : END_BLOCK.toString())
console.log('Fee rate       :', FEE_RATE, 'sat/vbyte')
console.log('Mode           :', DRY_RUN ? 'DRY-RUN (no broadcast)' : 'LIVE BROADCAST')
console.log('Init args      :', initU128s.length, 'u128s (' + initDataRaw.length + ' B raw, padded to', initData.length + ' B)')
console.log('Total cellpack :', CELLPACK.length, 'u128s')
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')

const protostone = encodeProtostone({
  calldata: CELLPACK,
  protocolTag: 1n,
  pointer: 0,
  refundPointer: 0,
})

console.log('\nProtostone bytes (' + protostone.length + ' B):')
console.log('  hex:', protostone.toString('hex'))

if (DRY_RUN) {
  console.log('\nDRY-RUN complete. Nothing broadcast. Re-run without DRY_RUN=1 to deploy.')
  process.exit(0)
}

const wasm   = readFileSync(WASM_PATH)
console.log('\nWASM size      :', wasm.length, 'bytes')
const wasmGz = await gzip(wasm, { level: 9 })
console.log('WASM gzipped   :', wasmGz.length, 'bytes')

const payload = { body: wasmGz, cursed: false, tags: { contentType: '' } }

// ── Carrier-UTXO safety filter ─────────────────────────────────────────────
// Query alkanes_protorunesbyaddress to find which UTXOs carry any alkane
// balance (sale token, DIESEL, other tokens).  We EXCLUDE those from the
// deploy tx so we never accidentally:
//   a) burn an alkane balance into a deploy output,
//   b) trigger Initialize's "unexpected alkane" revert path.
async function fetchCarrierKeys(address) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params:  [{ address, protocolTag: '1' }],
  })
  try {
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    if (!r.ok) {
      console.warn('⚠️  carrier-UTXO RPC HTTP', r.status, '— skipping filter (UNSAFE)')
      return new Set()
    }
    const j = await r.json()
    if (j.error) {
      console.warn('⚠️  carrier-UTXO RPC error:', j.error.message, '— skipping filter (UNSAFE)')
      return new Set()
    }
    const outpoints = j.result?.outpoints || []
    const keys = new Set()
    for (const op of outpoints) {
      const txid = op.outpoint?.txid
      const vout = op.outpoint?.vout
      const balances = op.balance_sheet?.cached?.balances || []
      const hasAny = balances.some(b => BigInt(b.amount || 0) > 0n)
      if (hasAny && txid !== undefined && vout !== undefined) {
        keys.add(`${txid}:${vout}`)
      }
    }
    return keys
  } catch (e) {
    console.warn('⚠️  carrier-UTXO query failed:', e.message, '— skipping filter (UNSAFE)')
    return new Set()
  }
}

const utxoRes  = await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)
const utxoList = await utxoRes.json()
console.log('UTXOs found    :', utxoList.length)
if (!utxoList.length) {
  console.error('No UTXOs at', ADDRESS, '— send BTC there first.')
  process.exit(1)
}

console.log('Querying alkane carriers via sandshrew…')
const carrierKeys = await fetchCarrierKeys(ADDRESS)
console.log('Carrier UTXOs  :', carrierKeys.size, '(will be EXCLUDED from deploy)')
if (carrierKeys.size > 0) {
  console.log('  Excluded outpoints:')
  for (const k of carrierKeys) console.log('   -', k)
}

const cleanUtxos = utxoList.filter(u => !carrierKeys.has(`${u.txid}:${u.vout}`))
console.log('Spendable UTXOs:', cleanUtxos.length, '(after carrier filter)')
if (cleanUtxos.length === 0) {
  console.error('\nERROR: All UTXOs at this address carry alkane balances.')
  console.error('  Send a plain BTC UTXO (e.g. 10000 sats from a clean wallet) to:')
  console.error('  ', ADDRESS)
  process.exit(1)
}

const scriptPk = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')
const utxos = cleanUtxos.map(u => ({
  txId:         u.txid,
  outputIndex:  u.vout,
  satoshis:     u.value,
  value:        u.value,
  address:      ADDRESS,
  scriptPk,
  indexed:      true,
  inscriptions: [],
  runes:        {},
  alkanes:      {},
  confirmations: 1,
}))
const totalSats = cleanUtxos.reduce((s, u) => s + u.value, 0)
console.log('Spendable BTC  :', totalSats, 'sats')

const estimatedRevealVbytes = Math.ceil((wasmGz.length + 1000) / 4)
const estimatedTotalFee     = estimatedRevealVbytes * FEE_RATE + 150 * FEE_RATE + 1000
console.log('Est. reveal    : ~' + estimatedRevealVbytes + ' vbytes  →  ~' +
            (estimatedRevealVbytes * FEE_RATE) + ' sats @ ' + FEE_RATE + ' sat/vB')
console.log('Est. total fee : ~' + estimatedTotalFee + ' sats (commit+reveal+dust)')

if (totalSats < estimatedTotalFee) {
  console.error('\nERROR: Insufficient balance.')
  process.exit(1)
}

if (process.env.CONFIRM !== 'yes') {
  console.log('\n━━━ Ready to broadcast (ATOMIC deploy + Initialize) ━━━━━━━━━━━━')
  console.log('  Sale label    :', TOKEN_NAME, '(' + TOKEN_SYMBOL + ')')
  console.log('  Sale token    :', SALE_TOKEN_BLOCK + ':' + SALE_TOKEN_TX)
  console.log('  Treasury      :', TREASURY_ADDR)
  console.log('  Owner pubkey  :', ownerPubkey.toString('hex'))
  console.log('  Price BTC     :', PRICE_BTC === 0n ? 'DISABLED' : PRICE_BTC + ' sats/token')
  console.log('  Price DIESEL  :', PRICE_DIESEL === 0n ? 'DISABLED' : PRICE_DIESEL + ' base units/token')
  console.log('  Soft cap      :', CAP_SALE === 0n ? 'none' : CAP_SALE.toString())
  console.log('  End block     :', END_BLOCK === 0n ? 'none' : END_BLOCK.toString())
  console.log('  Estimated fee : ~' + estimatedTotalFee + ' sats at ' + FEE_RATE + ' sat/vB')
  console.log('')
  console.log('To proceed, re-run with CONFIRM=yes prepended.')
  console.log('After deploy: call Deposit (see deposit-ico-freemint.mjs) to fund inventory.')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  process.exit(0)
}

const tweakedTaprootKeyPair = tweakSigner(signer.taprootKeyPair, { network: NETWORK })
const tweakedPublicKey      = tweakedTaprootKeyPair.publicKey.toString('hex')
function toXOnly(pubkey) { return pubkey.length === 32 ? pubkey : pubkey.slice(1, 33) }
const revealScript = Buffer.from(
  p2tr_ord_reveal(toXOnly(Buffer.from(tweakedPublicKey, 'hex')), [payload]).script
)

let commitResult
if (process.env.RESUME_COMMIT_TXID) {
  const commitTxId = process.env.RESUME_COMMIT_TXID
  console.log('\n[1/2] Resuming from existing commit tx…')
  const commitTxRes = await fetch(`https://blockstream.info/api/tx/${commitTxId}`)
  const commitTxJson = await commitTxRes.json()
  commitResult = {
    txId:      commitTxId,
    script:    revealScript.toString('hex'),
    commitPsbt: { txOutputs: [{ value: commitTxJson.vout[0].value, script: Buffer.alloc(0) }] },
    _isResumed: true,
  }
} else {
  console.log('\n[1/2] Broadcasting commit tx…')
  commitResult = await deployCommit({
    payload, utxos, account, provider,
    feeRate: FEE_RATE, signer, protostone,
  })
  console.log('Commit txId    :', commitResult.txId)
  console.log('Track at       : https://mempool.space/tx/' + commitResult.txId)
  console.log('')
  console.log('⚠️  If the reveal fails, resume without re-broadcasting:')
  console.log('   RESUME_COMMIT_TXID=' + commitResult.txId + ' \\')
  console.log('     CONFIRM=yes FEE_RATE=' + FEE_RATE + ' \\')
  console.log('     TREASURY_ADDR="' + TREASURY_ADDR + '" \\')
  console.log('     SALE_TOKEN_BLOCK=' + SALE_TOKEN_BLOCK + ' SALE_TOKEN_TX=' + SALE_TOKEN_TX + ' \\')
  console.log('     MNEMONIC="..." node deploy-ico-freemint.mjs')
}

console.log('\n[2/2] Broadcasting reveal tx…')
const refreshedUtxoRes  = await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)
const refreshedUtxoList = await refreshedUtxoRes.json()
// Re-fetch carriers so any newly-confirmed alkane UTXOs are also excluded.
const refreshedCarriers = await fetchCarrierKeys(ADDRESS)
const refreshedClean    = refreshedUtxoList.filter(u => !refreshedCarriers.has(`${u.txid}:${u.vout}`))
console.log('Refreshed UTXOs:', refreshedUtxoList.length, '→', refreshedClean.length, 'after carrier filter')
const refreshedUtxos    = refreshedClean.map(u => ({
  txId: u.txid, outputIndex: u.vout, satoshis: u.value, value: u.value,
  address: ADDRESS, scriptPk, indexed: true,
  inscriptions: [], runes: {}, alkanes: {}, confirmations: 1,
}))

const commitPsbtForReveal = commitResult._isResumed
  ? commitResult.commitPsbt
  : bitcoin.Psbt.fromBase64(commitResult.commitPsbt, { network: NETWORK })

const revealResult = await deployReveal({
  payload, utxos: refreshedUtxos, protostone,
  commitTxId: commitResult.txId, script: commitResult.script,
  account, provider, feeRate: FEE_RATE, signer,
  commitPsbt: commitPsbtForReveal,
})

console.log('Reveal txId    :', revealResult.txId)
console.log('Track at       : https://mempool.space/tx/' + revealResult.txId)

console.log('\n━━━ Done ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
console.log('Commit tx      :', commitResult.txId)
console.log('Reveal tx      :', revealResult.txId)
console.log('')
console.log('Sale token     :', SALE_TOKEN_BLOCK + ':' + SALE_TOKEN_TX)
console.log('Owner pubkey   :', ownerPubkey.toString('hex'))
console.log('Treasury       :', TREASURY_ADDR)
console.log('')
console.log('After ~10 min, find the new contract id with:')
console.log('  for V in 0 1 2 3 4; do')
console.log('    alkanes-cli -p mainnet --jsonrpc-url ' + RPC_URL + ' \\')
console.log('      alkanes trace ' + revealResult.txId + ':$V')
console.log('  done')
console.log('')
console.log('NEXT STEP: fund inventory with the sale token.')
console.log('  Run deposit-ico-freemint.mjs with ICO_BLOCK / ICO_TX = the new id,')
console.log('  and DEPOSIT_AMOUNT = how many base units of the sale token to send.')
console.log('  The contract will only allow Buy() after inventory > 0.')
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
