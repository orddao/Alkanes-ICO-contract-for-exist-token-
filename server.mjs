/**
 * server.mjs — ico_freemint PSBT-builder microservice
 *
 * Exposes a tiny HTTP API that the dApp frontend calls to build Buy PSBTs.
 * The user signs the PSBT in their browser wallet (UniSat / LaserEyes);
 * this server never holds any private keys.
 *
 * Required environment variables:
 *   CONTRACT_BLOCK   Alkane block of your deployed ico_freemint instance (e.g. 2)
 *   CONTRACT_TX      Alkane tx    of your deployed ico_freemint instance (e.g. 12345)
 *   TREASURY_ADDR    Bitcoin address that receives BTC purchases
 *   PRICE_BTC        Sats per sale-token base unit  (e.g. 1282)
 *   PRICE_DIESEL     DIESEL base units per sale-token base unit (e.g. 2000000)
 *
 * Optional:
 *   PORT             HTTP port (default 3017)
 *
 * Start:
 *   CONTRACT_BLOCK=2 CONTRACT_TX=12345 \
 *   TREASURY_ADDR="bc1p…" \
 *   PRICE_BTC=1282 PRICE_DIESEL=2000000 \
 *   node server.mjs
 *
 * Endpoints:
 *   GET  /health
 *   GET  /diesel-balance?address=bc1p…
 *   POST /build-buy-psbt  { address, pubkey, utxos, amount, feeRate, payMode, btcSats? }
 */
import http from 'http'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { Provider, alkanes } = require('@oyl/sdk')
const bitcoin = require('bitcoinjs-lib')
const ecc     = require('tiny-secp256k1')

// ── CONFIG (all from environment) ────────────────────────────────────────
if (!process.env.CONTRACT_BLOCK || !process.env.CONTRACT_TX) {
  console.error('ERROR: CONTRACT_BLOCK and CONTRACT_TX env vars are required.')
  console.error('  Example: CONTRACT_BLOCK=2 CONTRACT_TX=12345 node server.mjs')
  process.exit(1)
}
if (!process.env.TREASURY_ADDR) {
  console.error('ERROR: TREASURY_ADDR env var is required.')
  process.exit(1)
}

const CONTRACT_BLOCK = BigInt(process.env.CONTRACT_BLOCK)
const CONTRACT_TX    = BigInt(process.env.CONTRACT_TX)
const TREASURY_ADDR  = process.env.TREASURY_ADDR
const PRICE_BTC      = BigInt(process.env.PRICE_BTC    || '0')
const PRICE_DIESEL   = BigInt(process.env.PRICE_DIESEL || '0')
const PORT           = Number(process.env.PORT || 3017)

const SANDSHREW_RPC  = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const DIESEL_BLOCK   = '2'
const DIESEL_TX      = '0'
// ─────────────────────────────────────────────────────────────────────────

bitcoin.initEccLib(ecc)
try { require('@oyl/sdk/node_modules/bitcoinjs-lib').initEccLib(ecc) } catch (_) {}

const NETWORK = bitcoin.networks.bitcoin
const provider = new Provider({
  url: SANDSHREW_RPC, projectId: '', network: NETWORK, networkType: 'mainnet', version: ''
})

// ── helpers ───────────────────────────────────────────────────────────────
function writeU64LE(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
function bytesToU128LE(chunk) {
  let v = 0n
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(chunk[i])
  return v
}
function hexLEToBigInt(hex, bytes) {
  const padded = hex.padEnd(bytes * 2, '0').slice(0, bytes * 2)
  let v = 0n
  for (let i = bytes - 1; i >= 0; i--) {
    v = (v << 8n) | BigInt(parseInt(padded.slice(i * 2, i * 2 + 2), 16))
  }
  return v
}

/**
 * Fetch alkane UTXOs at an address via alkanes_protorunesbyaddress.
 * Returns [{ txid, vout, value, balanceBu (bigint), block, tx }]
 * Filters to alkaneId if provided.
 */
async function fetchAlkaneUtxos(address, alkaneId) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress',
    params: [{ address, protocolTag: '1' }],
  })
  const res = await fetch(SANDSHREW_RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  })
  if (!res.ok) throw new Error('sandshrew HTTP ' + res.status)
  const j = await res.json()
  if (j.error) throw new Error('sandshrew RPC: ' + (j.error.message || JSON.stringify(j.error)))

  const utxos = []
  for (const op of (j.result?.outpoints || [])) {
    const txid  = op.outpoint?.txid
    const vout  = op.outpoint?.vout
    const value = Number(op.output?.value || 0)
    for (const b of (op.balance_sheet?.cached?.balances || [])) {
      const bal = BigInt(b.amount || 0)
      if (bal === 0n) continue
      const matches = !alkaneId ||
        (Number(b.block) === Number(alkaneId.block) && Number(b.tx) === Number(alkaneId.tx))
      if (matches) utxos.push({ txid, vout, value, balanceBu: bal, block: Number(b.block), tx: Number(b.tx) })
    }
  }
  return utxos
}

/** Call alkanes_simulate with retries. Returns hex result or null. */
async function simulateView(opcode) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'alkanes_simulate',
    params: [{
      alkaneId: { block: CONTRACT_BLOCK.toString(), tx: CONTRACT_TX.toString() },
      inputs: [String(opcode)],
      target: { block: CONTRACT_BLOCK.toString(), tx: CONTRACT_TX.toString() },
      pointer: 0, refundPointer: 0, vout: 0, data: '0x',
    }],
  })
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const ctrl  = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 15000)
      const r = await fetch(SANDSHREW_RPC, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctrl.signal,
      }).finally(() => clearTimeout(timer))
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const txt = await r.text()
      if (!txt) throw new Error('empty body')
      const j = JSON.parse(txt)
      if (j.error) throw new Error('rpc: ' + JSON.stringify(j.error))
      let hex = (typeof j.result === 'string' ? j.result : j.result?.execution?.data || j.result?.data || '')
      if (hex.startsWith('0x') || hex.startsWith('0X')) hex = hex.slice(2)
      return hex || null
    } catch (e) {
      console.warn(`[server] simulateView(${opcode}) attempt ${attempt}/5: ${e.message}`)
      if (attempt < 5) await new Promise(r => setTimeout(r, 500 * attempt))
    }
  }
  return null
}

async function fetchTipHeight() {
  try {
    const r = await fetch('https://blockstream.info/api/blocks/tip/height')
    return r.ok ? parseInt(await r.text()) : null
  } catch (_) { return null }
}

/** Pre-flight check — ensures the buy won't revert on-chain. */
async function preflightBuy(amount) {
  const pausedHex = await simulateView(15)
  if (pausedHex && parseInt(pausedHex.slice(0, 2), 16) === 1)
    return { ok: false, reason: 'sale paused' }

  const closedHex = await simulateView(22)
  if (closedHex && parseInt(closedHex.slice(0, 2), 16) === 1)
    return { ok: false, reason: 'sale closed' }

  const endHex = await simulateView(13)
  if (endHex && endHex.length >= 16) {
    const endBlock = hexLEToBigInt(endHex, 8)
    if (endBlock !== 0n) {
      const tip = await fetchTipHeight()
      if (tip !== null && BigInt(tip) > endBlock)
        return { ok: false, reason: `sale ended at block ${endBlock} (now ${tip})` }
    }
  }

  const soldHex = await simulateView(10)
  if (!soldHex) return { ok: false, reason: 'GetSold returned no data (RPC down?)' }
  const sold    = hexLEToBigInt(soldHex, 16)
  const capSale = hexLEToBigInt((await simulateView(11)) || '', 16)
  const want    = BigInt(amount)
  if (capSale > 0n && sold + want > capSale) {
    const remaining = capSale > sold ? capSale - sold : 0n
    return { ok: false, reason: `exceeds sale cap: want ${want}, ${remaining} remaining` }
  }

  const invHex = await simulateView(27)
  if (!invHex || invHex.length < 32)
    return { ok: false, reason: 'GetInventory returned no data — contract may not be initialized' }
  const inv = hexLEToBigInt(invHex, 16)
  if (inv === 0n) return { ok: false, reason: 'contract inventory is empty' }
  if (want > inv) return { ok: false, reason: `exceeds inventory: want ${want}, only ${inv} available` }

  return { ok: true, sold: sold.toString(), cap_sale: capSale.toString() }
}

/** Build an unsigned Buy PSBT. */
async function buildBuyPsbt({ address, pubkey, utxos, amount, feeRate = 3, payMode = 'btc', btcSats = 0 }) {
  const scriptPk    = Buffer.from(bitcoin.address.toOutputScript(address, NETWORK)).toString('hex')
  const pubKeyXOnly = pubkey.length === 66 ? pubkey.slice(2) : pubkey

  const gatheredUtxos = {
    utxos: utxos.map(u => ({ txId: u.txid, outputIndex: u.vout, satoshis: u.value, address, scriptPk })),
    totalAmount: utxos.reduce((s, u) => s + u.value, 0),
  }

  const account = {
    taproot:      { address, pubkey, pubKeyXOnly },
    nativeSegwit: { address, pubkey, pubKeyXOnly: '' },
    nestedSegwit: { address, pubkey, pubKeyXOnly: '' },
    legacy:       { address, pubkey: '', pubKeyXOnly: '' },
    spendStrategy: { changeAddress: 'taproot', addressOrder: ['taproot'], utxoSortGreatestToLeast: true },
  }

  const amountBuf  = Buffer.concat([writeU64LE(amount), Buffer.alloc(8)])
  const calldata   = [CONTRACT_BLOCK, CONTRACT_TX, 1n, bytesToU128LE(amountBuf)]
  const protostone = alkanes.encodeProtostone({
    protocolTag: 1n, calldata, pointer: 0, refundPointer: 0, edicts: [],
  })

  // Remove alkane-carrier UTXOs from the fee-input pool to avoid:
  //   (a) accidentally burning token balances for fees
  //   (b) "Duplicate input" error when the same UTXO is in both alkaneUtxos and gatheredUtxos
  try {
    const carriers  = await fetchAlkaneUtxos(address, null)
    const alkaneSet = new Set(carriers.map(u => `${u.txid}:${u.vout}`))
    const before    = gatheredUtxos.utxos.length
    gatheredUtxos.utxos = gatheredUtxos.utxos.filter(u => !alkaneSet.has(`${u.txId}:${u.outputIndex}`))
    gatheredUtxos.totalAmount = gatheredUtxos.utxos.reduce((s, u) => s + u.satoshis, 0)
    const filtered = before - gatheredUtxos.utxos.length
    if (filtered > 0) console.log(`[server] filtered ${filtered} alkane-carrier UTXO(s) from fee inputs`)
    if (!gatheredUtxos.utxos.length)
      throw new Error('All UTXOs carry alkane tokens — send plain BTC (≥10,000 sats) and retry.')
  } catch (e) {
    if (e.message.includes('All UTXOs') || e.message.includes('plain BTC')) throw e
    console.warn('[server] carrier filter skipped:', e.message)
  }

  let alkaneUtxosWrapper = { alkaneUtxos: [], totalSatoshis: 0 }
  if (payMode === 'diesel' || payMode === 'both') {
    const requiredDieselBu = BigInt(amount) * PRICE_DIESEL
    const DIESEL_DECIMALS  = 8
    const requiredWhole    = Number(requiredDieselBu) / 10 ** DIESEL_DECIMALS

    const all = await fetchAlkaneUtxos(address, { block: DIESEL_BLOCK, tx: DIESEL_TX })
    if (!all.length)
      throw new Error(`No DIESEL UTXOs at ${address}.`)

    all.sort((a, b) => (b.balanceBu > a.balanceBu ? 1 : -1))
    const picked = []
    let gathered = 0n
    for (const u of all) {
      if (gathered >= requiredDieselBu) break
      picked.push(u); gathered += u.balanceBu
    }
    if (gathered < requiredDieselBu) {
      const have = Number(all.reduce((s,u)=>s+u.balanceBu,0n)) / 10**DIESEL_DECIMALS
      throw new Error(`Insufficient DIESEL: need ${requiredWhole}, have ${have}.`)
    }

    const scriptPkHex = scriptPk
    alkaneUtxosWrapper = {
      alkaneUtxos: picked.map(u => ({
        txId: u.txid, txIndex: u.vout, script: scriptPkHex, address,
        amountOfAlkanes: u.balanceBu.toString(),
        satoshis: u.value,
        id: { block: String(u.block), tx: String(u.tx) },
        block: String(u.block), tx: String(u.tx),
        divisibility: DIESEL_DECIMALS,
      })),
      totalSatoshis: picked.reduce((s,u)=>s+u.value, 0),
      totalBalanceBeingSent: Number(gathered) / 10 ** DIESEL_DECIMALS,
    }
  }

  let frontendFee = 0, feeAddress = address
  if ((payMode === 'btc' || payMode === 'both') && btcSats > 0) {
    if (btcSats < 546) throw new Error(`btcSats=${btcSats} is below dust limit (546).`)
    frontendFee = Number(btcSats)
    feeAddress  = TREASURY_ADDR
    console.log(`[server] BTC payment: ${frontendFee} sats → ${TREASURY_ADDR}`)
  }

  const { psbt } = await alkanes.createExecutePsbt({
    alkaneUtxos: alkaneUtxosWrapper, gatheredUtxos, protostone,
    account, provider, feeRate, frontendFee, feeAddress, fee: 0,
  })
  return psbt
}

// ── HTTP server ───────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin',  '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200)
    res.end(JSON.stringify({
      ok: true, network: 'mainnet',
      contract: `${CONTRACT_BLOCK}:${CONTRACT_TX}`,
      treasury: TREASURY_ADDR,
      price_btc: PRICE_BTC.toString(),
      price_diesel: PRICE_DIESEL.toString(),
    }))
    return
  }

  if (req.method === 'GET' && req.url.startsWith('/diesel-balance')) {
    try {
      const address = new URL(req.url, 'http://x').searchParams.get('address')
      if (!address) { res.writeHead(400); res.end(JSON.stringify({ error: 'address required' })); return }
      const all     = await fetchAlkaneUtxos(address, null)
      const diesel  = all.filter(u => u.block === Number(DIESEL_BLOCK) && u.tx === Number(DIESEL_TX))
      const totalBu = diesel.reduce((s,u)=>s+u.balanceBu, 0n)
      res.writeHead(200)
      res.end(JSON.stringify({
        address, diesel_utxo_count: diesel.length,
        total_base_units: totalBu.toString(),
        total_diesel: (Number(totalBu)/1e8).toString(),
      }))
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })) }
    return
  }

  if (req.method === 'POST' && req.url === '/build-buy-psbt') {
    let body = ''
    req.on('data', d => body += d)
    req.on('end', async () => {
      try {
        const input   = JSON.parse(body)
        const payMode = input.payMode || 'btc'
        if (!input.address)       throw new Error('address required')
        if (!input.pubkey)        throw new Error('pubkey required')
        if (!input.utxos?.length) throw new Error('utxos required')
        if (!input.amount || input.amount < 1) throw new Error('amount must be ≥ 1')
        if (!['btc','diesel','both'].includes(payMode)) throw new Error('payMode must be btc|diesel|both')

        if (!input.skipPreflight) {
          const pf = await preflightBuy(input.amount)
          if (!pf.ok) {
            console.warn('[server] preflight REJECT:', pf.reason)
            res.writeHead(400)
            res.end(JSON.stringify({ error: 'Buy would revert: ' + pf.reason, preflight: pf }))
            return
          }
        }

        let btcSats = 0
        if (payMode === 'btc') btcSats = Number(BigInt(input.amount) * PRICE_BTC)
        else if (payMode === 'both' && input.btcSats) btcSats = input.btcSats

        const psbt = await buildBuyPsbt({
          address: input.address, pubkey: input.pubkey, utxos: input.utxos,
          amount: input.amount, feeRate: input.feeRate || 3, payMode, btcSats,
        })
        res.writeHead(200)
        res.end(JSON.stringify({ psbt, btcSats }))
      } catch (e) {
        console.error('[server]', e.message)
        res.writeHead(500)
        res.end(JSON.stringify({ error: e.message }))
      }
    })
    return
  }

  res.writeHead(404)
  res.end(JSON.stringify({ error: 'Not found' }))
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ico_freemint server  http://0.0.0.0:${PORT}  (mainnet)`)
  console.log(`  contract    : ${CONTRACT_BLOCK}:${CONTRACT_TX}`)
  console.log(`  treasury    : ${TREASURY_ADDR}`)
  console.log(`  price_btc   : ${PRICE_BTC} sats/unit`)
  console.log(`  price_diesel: ${PRICE_DIESEL} DIESEL-units/unit`)
})
