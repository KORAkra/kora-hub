const http = require("http"), https = require("https"), fs = require("fs"), crypto = require("crypto"), WS = require("ws");
const DB = "./ecosystem.json", TREASURY = "KORA_6160066FC411A1E9D20CB4D423C107A1325D6F";
const KORA_NODE = process.env.KORA_KORA_NODE || "http://localhost:3000";
const MONEDAS = ["SOL", "USDC", "USDT", "ETH", "BNB", "POL", "BTC", "LTC"];
const EVM_RPC = { ETH: "https://" + "ethereum-rpc." + "publicnode.com", BNB: "https://binance.org", POL: "https://" + "polygon-bor-rpc." + "publicnode.com", USDT: "https://" + "polygon-bor-rpc." + "publicnode.com" };
let db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, "utf8")) : { users: {}, usedKoraTxs: [], withdrawals: [], escrows: [], trades: [], chains: [] };
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2));
const uGet = u => (db.users[u] = db.users[u] || { bal: 0 });

function makeZip(files) {
  const crcT = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); crcT[i] = c; }
  const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const parts = [], dirs = []; let off = 0;
  for (const [name, data] of files) {
    const nb = Buffer.from(name, "utf8"), cr = crc32(data), lh = Buffer.alloc(30 + nb.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(cr, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26); nb.copy(lh, 30);
    parts.push(lh, data);
    const dh = Buffer.alloc(46 + nb.length);
    dh.writeUInt32LE(0x02014b50, 0); dh.writeUInt16LE(20, 4); dh.writeUInt16LE(20, 6); dh.writeUInt32LE(cr, 16);
    dh.writeUInt32LE(data.length, 20); dh.writeUInt32LE(data.length, 24); dh.writeUInt16LE(nb.length, 28);
    dh.writeUInt32LE(off, 42); nb.copy(dh, 46); dirs.push(dh); off += lh.length + data.length;
  }
  const cd = Buffer.concat(dirs), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, eocd]);
}
function fetchJson(url, opts, depth = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const baseH = { "User-Agent": "Mozilla/5.0", "Accept": "application/json" };
    const reqOpts = opts ? { ...opts, headers: { ...baseH, ...(opts.headers || {}) } } : { method: "GET", headers: baseH };
    const req = lib.request(url, reqOpts, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 3) {
        return resolve(fetchJson(res.headers.location, opts, depth + 1));
      }
      let d = ""; res.on("data", c => d += c);
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.setTimeout(8000, () => { req.destroy(); reject(new Error("TIMEOUT")); });
    if (opts && opts.body) req.write(opts.body);
    req.end();
  });
}

let usdCache = { ts: 0, p: { USDC: 1, USDT: 1, SOL: 150, ETH: 3000, BNB: 600, POL: 0.5, BTC: 95000, LTC: 100 } };
async function getUsdPrice(tok) {
  if (tok === "USDC" || tok === "USDT") return 1;
  if (Date.now() - usdCache.ts > 60000) {
    try {
      const url = "https://" + "api." + "coingecko.com" + "/api/v3/simple/price?ids=solana,ethereum,binancecoin,polygon-ecosystem-token,bitcoin,litecoin&vs_currencies=usd";
      const j = await fetchJson(url);
      if (j) {
        usdCache = { ts: Date.now(), p: {
          USDC: 1, USDT: 1,
          SOL: j.solana?.usd || usdCache.p.SOL,
          ETH: j.ethereum?.usd || usdCache.p.ETH,
          BNB: j.binancecoin?.usd || usdCache.p.BNB,
          POL: j["polygon-ecosystem-token"]?.usd || usdCache.p.POL,
          BTC: j.bitcoin?.usd || usdCache.p.BTC,
          LTC: j.litecoin?.usd || usdCache.p.LTC
        }};
      }
    } catch (e) {}
  }
  return usdCache.p[tok] || 1;
}

async function verificarPagoExterno(moneda, txId, payAddr, askQty) {
  const id = String(txId || "").trim();
  const dest = String(payAddr || "").trim();
  const minAmt = Number(askQty || 0);
  if (id.length < 20 || !dest || minAmt <= 0) return false;
  try {
    if (moneda === "SOL" || moneda === "USDC") {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [id, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }] });
      const rpcs = ["https://" + "api.mainnet-beta." + "solana.com", "https://" + "solana-rpc." + "publicnode.com"];
      for (const rpc of rpcs) {
        try {
          const j = await fetchJson(rpc, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0", "Content-Length": Buffer.byteLength(body) }, body });
          const res = j && j.result;
          if (!res || !res.meta || res.meta.err !== null) continue;
          if (moneda === "SOL") {
            const keys = (res.transaction?.message?.accountKeys || []).map(k => typeof k === "string" ? k : k.pubkey);
            const idx = keys.indexOf(dest);
            if (idx !== -1) {
              const diff = ((res.meta.postBalances[idx] || 0) - (res.meta.preBalances[idx] || 0)) / 1e9;
              if (diff >= minAmt * 0.99) return true;
            }
          } else {
            const post = res.meta.postTokenBalances || [], pre = res.meta.preTokenBalances || [];
            for (const p of post) {
              if (p.owner === dest) {
                const prev = pre.find(x => x.accountIndex === p.accountIndex);
                const diff = (Number(p.uiTokenAmount?.uiAmount || 0)) - (Number(prev?.uiTokenAmount?.uiAmount || 0));
                if (diff >= minAmt * 0.99) return true;
              }
            }
          }
        } catch (e) {}
      }
      return false;
    }
    if (moneda === "ETH" || moneda === "POL") {
      const rpc = moneda === "ETH" ? ("https://" + "ethereum-rpc." + "publicnode.com") : ("https://" + "polygon-bor-rpc." + "publicnode.com");
      const b1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [id] });
      const rec = await fetchJson(rpc, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(b1) }, body: b1 });
      if (!rec || !rec.result || rec.result.status !== "0x1") return false;
      const b2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_getTransactionByHash", params: [id] });
      const tx = await fetchJson(rpc, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(b2) }, body: b2 });
      const t = tx && tx.result;
      if (!t || String(t.to || "").toLowerCase() !== dest.toLowerCase()) return false;
      const valEth = Number(BigInt(t.value || "0x0")) / 1e18;
      return valEth >= minAmt * 0.99;
    }
    if (moneda === "BTC") {
      const h = id.toLowerCase();
      for (const u of ["https://" + "mempool.space" + "/api/tx/" + h, "https://" + "blockstream.info" + "/api/tx/" + h]) {
        try {
          const j = await fetchJson(u);
          if (j && j.txid === h && Array.isArray(j.vout)) {
            const sats = j.vout.filter(v => v.scriptpubkey_address === dest).reduce((a, v) => a + (v.value || 0), 0);
            if ((sats / 1e8) >= minAmt * 0.99) return true;
          }
        } catch (e) {}
      }
      return false;
    }
    return false;
  } catch (e) { return false; }
}

function checkOwner(addr, privSeed) {
  try {
    const clean = String(privSeed || "").trim();
    if (!clean) return false;
    const N = BigInt("0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551");
    const sb = crypto.createHash("sha256").update("KORA_ECDSA_" + clean).digest("hex");
    const d = (BigInt("0x" + sb) % (N - 1n)) + 1n;
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(d.toString(16).padStart(64, "0"), "hex"));
    const spkiHex = "3059301306072a8648ce3d020106082a8648ce3d030107034200" + ecdh.getPublicKey("hex", "uncompressed");
    return ("KORA_" + crypto.createHash("sha256").update(spkiHex).digest("hex").toUpperCase().slice(0, 38)) === String(addr || "").trim();
  } catch (e) { return false; }
}

async function enviarKoraReal(toAddr, amountKra) {
  const seed = String(process.env.TREASURY_PRIV_KEY || "").trim();
  if (!seed) return { ok: false, error: "TREASURY_PRIV_KEY_NOT_SET" };
  const N = BigInt("0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551");
  const sb = crypto.createHash("sha256").update("KORA_ECDSA_" + seed).digest("hex");
  const dHex = ((BigInt("0x" + sb) % (N - 1n)) + 1n).toString(16).padStart(64, "0");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(dHex, "hex"));
  const pubUncomp = ecdh.getPublicKey("hex", "uncompressed");
  const spkiHex = "3059301306072a8648ce3d020106082a8648ce3d030107034200" + pubUncomp;
  const fromAddr = "KORA_" + crypto.createHash("sha256").update(spkiHex).digest("hex").toUpperCase().slice(0, 38);
  const pkcs8Hex = "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420" + dHex;
  const privObj = crypto.createPrivateKey({ key: Buffer.from(pkcs8Hex, "hex"), format: "der", type: "pkcs8" });

  const st = await fetchJson(KORA_NODE + "/api/estado");
  if (!st || !st.chainId) return { ok: false, error: "NODE_UNREACHABLE" };
  const nc = Number(st.nonces?.[fromAddr] || 0);
  const c = BigInt(Math.round(amountKra * 1e8));
  const minFee = BigInt(st.minFee || "100000");
  const fCalc = (c * 5n) / 1000n;
  const f = fCalc > minFee ? fCalc : minFee;
  const msg = st.chainId + ":" + fromAddr + ":" + toAddr + ":" + c.toString() + ":" + f.toString() + ":" + nc;
  const sig = crypto.sign("sha256", Buffer.from(msg), { key: privObj, dsaEncoding: "ieee-p1363" }).toString("hex");
  const tx = { e: fromAddr, pub: spkiHex, r: toAddr, c: c.toString(), f: f.toString(), nonce: nc, sig };
  const body = JSON.stringify(tx);
  const res = await fetchJson(KORA_NODE + "/api/tx", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, body });
  return res && res.ok ? { ok: true, txId: res.id } : { ok: false, error: res?.code || "TX_REJECTED" };
}


const SB_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_KEY = String(process.env.SUPABASE_KEY || "").trim();
let sbTimer = null;
function sbHeaders() {
  return { "apikey": SB_KEY, "Authorization": "Bearer " + SB_KEY, "Content-Type": "application/json", "Prefer": "resolution=merge-duplicates" };
}
function pushHubToSupabase() {
  if (!SB_URL || !SB_KEY) return;
  clearTimeout(sbTimer);
  sbTimer = setTimeout(() => {
    fetch(SB_URL + "/rest/v1/kora_store", {
      method: "POST",
      headers: sbHeaders(),
      body: JSON.stringify([{ id: "kora_hub", data: db, updated_at: new Date().toISOString() }])
    }).catch(() => {});
  }, 800);
}
async function pullHubFromSupabase() {
  if (!SB_URL || !SB_KEY) return;
  try {
    const r = await fetch(SB_URL + "/rest/v1/kora_store?id=eq.kora_hub&select=data", { headers: sbHeaders() });
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0] && rows[0].data) {
      Object.assign(db, rows[0].data);
      fs.writeFileSync("ecosystem.json", JSON.stringify(db, null, 2));
      console.log("SUPABASE HUB SYNCED ✔");
    } else {
      pushHubToSupabase();
      console.log("SUPABASE HUB SEEDED ✔");
    }
  } catch (e) { console.log("SUPABASE HUB ERR:", e.message); }
}

const srv = http.createServer((q, r) => {
  r.setHeader("Access-Control-Allow-Origin", "*");
  if (q.method === "GET" && q.url === "/") { r.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }); return r.end(fs.readFileSync("./index.html", "utf8")); }
  if (q.method === "GET" && q.url === "/api/state") { r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ...db, treasury: TREASURY, monedas: MONEDAS })); }
  if (q.method === "GET" && q.url.startsWith("/api/download/")) {
    const id = q.url.split("/").pop(), ch = db.chains.find(c => c.id === id);
    if (!ch) { r.writeHead(404); return r.end("Not found"); }
    const pers = txt => txt.replace(/KORA-MAINNET-V4/g, ch.id).replace(/KORA_/g, ch.ticker + "_").replace(/KORA v4\.0/g, ch.name + " (" + ch.ticker + ") v1.0").replace(/KRA/g, ch.ticker).replace(/>KORA</g, ">" + ch.name + "<").replace(/KoraScan/g, ch.name + "Scan");
    const pkg = JSON.stringify({ name: ch.ticker.toLowerCase() + "-node", version: "1.0.0", main: "nodo.js", scripts: { start: "node nodo.js" }, dependencies: { bip39: "^3.1.0", ws: "^8.19.0" } }, null, 2);
    const rdm = "# " + ch.name + " (" + ch.ticker + ") — Sovereign Layer-1\n\nNetwork ID: `" + ch.id + "`\n\n## Quick Start\n1. `npm install`\n2. `node nodo.js`\n3. Open `http://localhost:3000`\n4. Terminal miner: `node bin/miner.js YOUR_" + ch.ticker + "_ADDRESS`\n";
    const buf = makeZip([
      ["nodo.js", Buffer.from(pers(fs.readFileSync("./templates/nodo.js", "utf8")), "utf8")],
      ["index.html", Buffer.from(pers(fs.readFileSync("./templates/index.html", "utf8")), "utf8")],
      ["bin/miner.js", Buffer.from(pers(fs.readFileSync("./templates/bin/miner.js", "utf8")), "utf8")],
      ["package.json", Buffer.from(pkg, "utf8")],
      ["README.md", Buffer.from(rdm, "utf8")]
    ]);
    r.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${ch.ticker.toLowerCase()}-layer1-package.zip"`, "Content-Length": buf.length });
    return r.end(buf);
  }
  if (q.method === "POST") {
    let bd = ""; q.on("data", c => bd += c);
    q.on("end", async () => {
      try {
        const d = JSON.parse(bd);
        if (q.url === "/api/auth/verify") { const ok = checkOwner(d.user, d.privKey); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok, error: ok ? null : "INVALID_PRIVATE_KEY_FOR_ADDRESS" })); }
        if (q.url === "/api/withdraw/request") {
          const user = String(d.user || "").trim();
          if (!checkOwner(user, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS");
          const amt = Number(d.amount ?? d.amt ?? d.qty ?? 0);
          const u = uGet(user);
          if (amt < 1 || u.bal < amt) throw new Error("INSUFFICIENT_KRA");
          const fee = amt * 0.01, netAmt = amt - fee;
          const sent = await enviarKoraReal(user, netAmt);
          if (!sent.ok) throw new Error("ONCHAIN_PAYOUT_FAILED: " + sent.error);
          u.bal -= amt;
          uGet(TREASURY).bal += fee;
          db.withdrawals.unshift({ id: crypto.randomUUID().slice(0, 8), user, amount: amt, fee, netAmount: netAmt, txId: sent.txId, status: "SENT_ONCHAIN", ts: Date.now() });
          save();
          r.writeHead(200, { "Content-Type": "application/json" });
          return r.end(JSON.stringify({ ok: true, txId: sent.txId, netAmount: netAmt, fee }));
        }
        if (q.url === "/api/escrow/create") { if (!checkOwner(d.seller, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS"); if (!checkOwner(d.seller, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS");
          const seller = String(d.seller || "").trim(), payAddr = String(d.payAddr || "").trim();
          const sellAsset = String(d.sellAsset || "KRA").trim();
          const kraQty = Number(d.kraQty), askQty = Number(d.askQty), askToken = String(d.askToken || "SOL").toUpperCase();
          if (!seller || !MONEDAS.includes(askToken) || payAddr.length < 20 || !(kraQty > 0) || !(askQty > 0)) throw new Error("INVALID_DATA");
          let sellTicker = "KRA";
          if (sellAsset === "KRA") { const u = uGet(seller); if (u.bal < kraQty) throw new Error("INSUFFICIENT_KRA"); u.bal -= kraQty; }
          else {
            const ch = db.chains.find(c => c.id === sellAsset);
            if (!ch) throw new Error("CHAIN_NOT_FOUND");
            const feeKra = kraQty * 0.01, u = uGet(seller);
            if (u.bal < feeKra) throw new Error("INSUFFICIENT_KRA_FOR_1PCT_FEE");
            u.bal -= feeKra; uGet(TREASURY).bal += feeKra;
            sellTicker = ch.ticker;
          }
          db.escrows.unshift({ id: crypto.randomUUID().slice(0, 8), seller, payAddr, sellAsset, sellTicker, kraQty, askQty, askToken, status: "LOCKED", ts: Date.now() });
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/escrow/lock") {
          const buyer = String(d.buyer || "").trim(), esc = db.escrows.find(e => e.id === d.id && e.status === "LOCKED");
          if (!buyer || !esc) throw new Error("OFFER_NOT_AVAILABLE");
          if (esc.seller === buyer) throw new Error("NO_SELF_BUY");
          const active = esc.lockUntil && Date.now() < esc.lockUntil;
          if (active && esc.lockedBy !== buyer) throw new Error("OFFER_RESERVED_BY_ANOTHER_BUYER");
          esc.lockedBy = buyer; esc.lockUntil = Date.now() + 30 * 60 * 1000;
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/escrow/relist") { if (!checkOwner(d.user, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS"); if (!checkOwner(d.user, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS");
          const user = String(d.user || "").trim(), esc = db.escrows.find(e => e.id === d.id && e.status === "LOCKED");
          if (!esc || esc.seller !== user) throw new Error("NOT_YOUR_OFFER");
          delete esc.lockedBy; delete esc.lockUntil; save(); bc();
          r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/escrow/cancel") { if (!checkOwner(d.user, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS"); if (!checkOwner(d.user, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS");
          const user = String(d.user || "").trim(), idx = db.escrows.findIndex(e => e.id === d.id && e.status === "LOCKED");
          if (idx === -1) throw new Error("OFFER_NOT_FOUND");
          const esc = db.escrows[idx]; if (esc.seller !== user) throw new Error("NOT_YOUR_OFFER");
          if (!esc.sellAsset || esc.sellAsset === "KRA") uGet(user).bal += esc.kraQty;
          db.escrows.splice(idx, 1); save(); bc();
          r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/escrow/fill") {
          const buyer = String(d.buyer || "").trim(), txSig = String(d.txSig || "").trim();
          const idx = db.escrows.findIndex(e => e.id === d.id && e.status === "LOCKED");
          if (!buyer || idx === -1) throw new Error("OFFER_NOT_AVAILABLE");
          const esc = db.escrows[idx]; if (esc.seller === buyer) throw new Error("NO_SELF_BUY");
          if (db.trades.some(t => t.txSig === txSig)) throw new Error("PAYMENT_HASH_ALREADY_USED");
          if (!(await verificarPagoExterno(esc.askToken, txSig, esc.payAddr, esc.askQty))) throw new Error("PAYMENT_NOT_CONFIRMED_ON_" + esc.askToken);
          if (!esc.sellAsset || esc.sellAsset === "KRA") {
            const fee = esc.kraQty * 0.01, netKra = esc.kraQty - fee;
            uGet(buyer).bal += netKra; uGet(TREASURY).bal += fee;
          }
          db.escrows.splice(idx, 1);
          db.trades.unshift({ sellAsset: esc.sellAsset || "KRA", sellTicker: esc.sellTicker || "KRA", kraQty: esc.kraQty, askQty: esc.askQty, askToken: esc.askToken, unitPrice: esc.askQty / esc.kraQty, seller: esc.seller, buyer, txSig, ts: Date.now() });
          db.trades = db.trades.slice(0, 80); save(); bc();
          r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/chain/launch") { if (!checkOwner(d.creator, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS"); if (!checkOwner(d.creator, d.privKey)) throw new Error("INVALID_PRIVATE_KEY_FOR_ADDRESS");
          const creator = String(d.creator || "").trim(), name = String(d.name || "").trim().slice(0, 20), ticker = String(d.ticker || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
          const logo = typeof d.logo === "string" && d.logo.startsWith("data:image/") && d.logo.length < 35000 ? d.logo : "";
          if (!creator || !name || !ticker) throw new Error("FIELDS_REQUIRED");
          const u = uGet(creator); if (u.bal < 100) throw new Error("REQUIRES_100_REAL_KRA");
          u.bal -= 100; uGet(TREASURY).bal += 100;
          db.chains.unshift({ id: ticker + "-MAINNET-" + crypto.randomUUID().slice(0, 4).toUpperCase(), name, ticker, logo, creator, ts: Date.now() });
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
      } catch (e) { r.writeHead(400, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: false, error: e.message })); }
    });
  }
});
const wss = new WS.Server({ server: srv });
const bc = () => wss.clients.forEach(c => { if (c.readyState === 1) c.send("SYNC"); });
pullHubFromSupabase().finally(() => srv.listen(process.env.PORT || 3001, "0.0.0.0", () => console.log("KORA HUB PURE P2P & LAYER-1 FACTORY ACTIVE ON 3001")));
