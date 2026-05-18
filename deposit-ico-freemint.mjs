// deposit-ico-freemint.mjs — Send sale tokens INTO the ico_freemint contract.
//
// After deploying ico_freemint, K_INVENTORY starts at 0.  Buy() reverts with
// "exceeds inventory" until someone deposits the sale token.  This script:
//
//   1. Queries sandshrew for the sale-token (e.g. 4:797 SCAN) UTXOs at your
//      address — these carry the alkane balance.
//   2. Queries blockstream for plain BTC UTXOs at your address — for fees.
//   3. Builds a tx that spends a SCAN UTXO + a plain BTC UTXO, calls opcode 6
//      (Deposit) on the ico_freemint contract, and forwards SCAN into the call.
//   4. Any leftover SCAN balance is automatically returned to you as change.
//
// Usage:
//   MNEMONIC="word1 … word12" \
//   ICO_BLOCK=2 ICO_TX=<your-new-ico-freemint-id> \
//   SALE_TOKEN_BLOCK=4 SALE_TOKEN_TX=797 \
//   DEPOSIT_AMOUNT=700000 \
//   FEE_RATE=3 \
//   node deposit-ico-freemint.mjs
//
//   # Re-run with CONFIRM=yes prepended to actually broadcast.

import { createRequire } from 'module'
const require = createRequire(import.meta.url)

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
if (!MNEMONIC) { console.error('ERROR: MNEMONIC missing.'); process.exit(1) }

const ICO_BLOCK         = BigInt(process.env.ICO_BLOCK         || '0')
const ICO_TX            = BigInt(process.env.ICO_TX            || '0')
const SALE_TOKEN_BLOCK  = BigInt(process.env.SALE_TOKEN_BLOCK  || '0')
const SALE_TOKEN_TX     = BigInt(process.env.SALE_TOKEN_TX     || '0')
const DEPOSIT_AMOUNT    = BigInt(process.env.DEPOSIT_AMOUNT    || '0')

const FEE_RATE = Number(process.env.FEE_RATE || 3)
const RPC_URL  = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const DRY_RUN  = process.env.DRY_RUN === '1'

if (ICO_BLOCK === 0n || SALE_TOKEN_BLOCK === 0n || DEPOSIT_AMOUNT === 0n) {
  console.error('ERROR: set ICO_BLOCK, ICO_TX, SALE_TOKEN_BLOCK, SALE_TOKEN_TX, DEPOSIT_AMOUNT.')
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
const ADDRESS = account.taproot.address
const scriptPk = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')

// ── Fetch alkane-carrying UTXOs via sandshrew ──────────────────────────────
//
// alkanes_protorunesbyaddress returns every UTXO at `address` that carries any
// protorune/alkane balance.  We filter for the configured sale-token id and
// also collect the set of "carrier" outpoints so we can exclude them from the
// plain-BTC pool used for fees.
async function fetchAlkaneUtxos(address, alkaneId /* {block, tx} | null */) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params:  [{ address, protocolTag: '1' }],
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
  const matched   = []
  const carriers  = new Set()  // every outpoint that carries any alkane
  for (const op of outpoints) {
    const txid     = op.outpoint?.txid
    const vout     = op.outpoint?.vout
    const value    = Number(op.output?.value || 0)
    const balances = op.balance_sheet?.cached?.balances || []
    let hasAny = false
    for (const b of balances) {
      const bal = BigInt(b.amount || 0)
      if (bal === 0n) continue
      hasAny = true
      const block = Number(b.block)
      const tx    = Number(b.tx)
      const matches = !alkaneId ||
        (block === Number(alkaneId.block) && tx === Number(alkaneId.tx))
      if (matches) {
        matched.push({ txid, vout, value, balanceBu: bal, block, tx })
      }
    }
    if (hasAny) carriers.add(`${txid}:${vout}`)
  }
  return { matched, carriers }
}

// ── Cellpack: [ico_block, ico_tx, opcode_6_deposit] ────────────────────────
const CELLPACK = [ICO_BLOCK, ICO_TX, 6n]

// ── Protostone routing ────────────────────────────────────────────────────
//
// Outputs laid out by the SDK (after inputs):
//   vout 0 : sender (taproot)            ← pointer target
//   vout 1 : protostone OP_RETURN        ← the contract call
//   vout 2 : btc change                  ← refundPointer target
//
// `pointer: 0`         — any unedicted alkane balance lands at vout 0 (sender)
// `refundPointer: 0`   — if the call reverts, alkanes refund to vout 0
//
// Edict: forward exactly DEPOSIT_AMOUNT of the sale-token to the call (vout 1).
// Whatever you do NOT edict stays under the pointer (returned to you).
const protostone = encodeProtostone({
  calldata:      CELLPACK,
  protocolTag:   1n,
  pointer:       0,
  refundPointer: 0,
  edicts: [
    {
      id:     { block: SALE_TOKEN_BLOCK, tx: SALE_TOKEN_TX },
      amount: DEPOSIT_AMOUNT,
      output: 1,
    },
  ],
})

console.log('━━━ ico_freemint Deposit ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
console.log('From           :', ADDRESS)
console.log('ICO contract   :', ICO_BLOCK + ':' + ICO_TX)
console.log('Sale token     :', SALE_TOKEN_BLOCK + ':' + SALE_TOKEN_TX)
console.log('Amount         :', DEPOSIT_AMOUNT.toString(), 'base units')
console.log('Fee rate       :', FEE_RATE, 'sat/vbyte')
console.log('Mode           :', DRY_RUN ? 'DRY-RUN' : 'LIVE')
console.log('Cellpack       :', JSON.stringify(CELLPACK.map(String)))
console.log('Protostone     :', protostone.length, 'B  hex:', protostone.toString('hex').slice(0, 80) + '…')
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')

// ── Fetch the sale token's carrier UTXOs and plain BTC UTXOs ──────────────
console.log('\nQuerying sale-token UTXOs at', ADDRESS, '…')
const { matched: scanCarriers, carriers: alkaneOutpoints } = await fetchAlkaneUtxos(
  ADDRESS,
  { block: SALE_TOKEN_BLOCK, tx: SALE_TOKEN_TX },
)
const totalScan = scanCarriers.reduce((s, u) => s + u.balanceBu, 0n)
console.log('Sale-token carrier UTXOs:', scanCarriers.length)
for (const u of scanCarriers) {
  console.log('  -', `${u.txid}:${u.vout}`, '→', u.balanceBu.toString(), 'base units (' + u.value + ' sats)')
}
console.log('Total sale-token balance:', totalScan.toString(), 'base units')

if (totalScan < DEPOSIT_AMOUNT) {
  console.error('\nERROR: insufficient sale-token balance.')
  console.error('  Have:', totalScan.toString())
  console.error('  Want:', DEPOSIT_AMOUNT.toString())
  process.exit(1)
}

console.log('\nQuerying plain BTC UTXOs at', ADDRESS, '…')
const btcRes  = await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)
const btcList = await btcRes.json()
if (!Array.isArray(btcList)) {
  console.error('blockstream returned non-array:', btcList)
  process.exit(1)
}
const allBtcConfirmed = btcList.filter(u => u.status?.confirmed)
const plainBtc = allBtcConfirmed.filter(u => !alkaneOutpoints.has(`${u.txid}:${u.vout}`))
console.log('Plain BTC UTXOs (any size):', plainBtc.length, '(' + plainBtc.reduce((s,u)=>s+u.value,0) + ' sats)')

// The oyl-sdk filters out 546-sat and 330-sat UTXOs as dust — these are
// reserved for alkane/rune outputs and never used to pay fees.  Filter
// them ourselves so we report what the SDK can actually spend.
const spendableBtc = plainBtc.filter(u => u.value !== 546 && u.value !== 330)
const dustSkipped  = plainBtc.length - spendableBtc.length
const spendableSats = spendableBtc.reduce((s, u) => s + u.value, 0)
console.log('After 546/330 dust filter :', spendableBtc.length, '(' + spendableSats + ' sats)')
console.log('Dust UTXOs ignored by SDK :', dustSkipped)

if (spendableBtc.length === 0 || spendableSats < 1500) {
  console.error('\nERROR: not enough non-dust BTC at', ADDRESS)
  console.error('  The oyl-sdk filters out any UTXO of exactly 546 or 330 sats.')
  console.error('  Send ~10,000 sats as a single UTXO to this address and retry.')
  process.exit(1)
}

// ── Shape UTXOs for the source SDK ────────────────────────────────────────
//
// The SDK expects each UTXO to have `txId / outputIndex / satoshis / value`,
// plus an `alkanes` object containing every alkane balance the UTXO carries
// (keyed by "block:tx").  Plain BTC UTXOs use an empty `alkanes: {}`.
function shapeUtxo(u, alkanes = {}) {
  return {
    txId:         u.txid,
    outputIndex:  u.vout,
    satoshis:     u.value,
    value:        u.value,
    address:      ADDRESS,
    scriptPk,
    indexed:      true,
    inscriptions: [],
    runes:        {},
    alkanes,
    confirmations: 1,
  }
}

// Reuse the BTC UTXO field on each SCAN-carrying outpoint so the SDK can
// spend it.  The `alkanes` field on the UTXO is what tells the SDK this
// input carries SCAN balance.
const scanUtxoObjs = scanCarriers.map(u =>
  shapeUtxo(
    { txid: u.txid, vout: u.vout, value: u.value },
    { [`${u.block}:${u.tx}`]: { value: u.balanceBu.toString() } },
  )
)
const plainUtxoObjs = spendableBtc.map(u => shapeUtxo(u))

const totalSatsScan  = scanUtxoObjs.reduce((s, u) => s + u.value, 0)
const totalSatsPlain = plainUtxoObjs.reduce((s, u) => s + u.value, 0)

console.log('\nReady to broadcast:')
console.log('  alkane carrier UTXOs:', scanUtxoObjs.length, '(' + totalSatsScan + ' sats, ' + totalScan.toString() + ' SCAN base units)')
console.log('  plain BTC UTXOs     :', plainUtxoObjs.length, '(' + totalSatsPlain + ' sats)')

if (DRY_RUN) {
  console.log('\nDRY-RUN complete.  Re-run without DRY_RUN=1 to broadcast.')
  process.exit(0)
}

if (process.env.CONFIRM !== 'yes') {
  console.log('\nRe-run with CONFIRM=yes prepended to broadcast.')
  process.exit(0)
}

// ── Execute ───────────────────────────────────────────────────────────────
//
// Param names confirmed from /tmp/oyl-sdk/lib/alkanes/alkanes.js
// `createExecutePsbt`:
//   - `alkanesUtxos` (plural with `s`) is a FLAT ARRAY of UTXOs to forward
//   - `utxos`        is a FLAT ARRAY of plain BTC UTXOs to pay fees from
//
// `execute()` runs PSBT building twice: first to estimate fees, then to
// build the real tx with the computed fee — that's why fee=0 → "actualExecuteFee".
console.log('\nBroadcasting deposit tx…')
let result
try {
  result = await execute({
    alkanesUtxos: scanUtxoObjs,
    utxos:        plainUtxoObjs,
    account,
    protostone,
    provider,
    feeRate:      FEE_RATE,
    signer,
    frontendFee:  0,
    feeAddress:   ADDRESS,
  })
} catch (e) {
  console.error('\n✗ Execute failed:', e.message)
  if (e.stack) console.error(e.stack)
  process.exit(1)
}

console.log('\n✅ Deposit broadcast.')
console.log('Result:', JSON.stringify(result, null, 2))
console.log('')
console.log('Inventory will increment by', DEPOSIT_AMOUNT.toString(),
            'once this tx confirms (~10 min).  Verify with GetInventory (opcode 27).')
