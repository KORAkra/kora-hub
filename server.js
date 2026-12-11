const http = require("http"), https = require("https"), fs = require("fs"), crypto = require("crypto"), WS = require("ws");
function makeZip(files) {
  const crcT = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); crcT[i] = c; }
  const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const parts = [], dirs = []; let off = 0;
  for (const [name, data] of files) {
    const nb = Buffer.from(name, "utf8"), cr = crc32(data);
    const lh = Buffer.alloc(30 + nb.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(cr, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26); nb.copy(lh, 30);
    parts.push(lh, data);
    const dh = Buffer.alloc(46 + nb.length);
    dh.writeUInt32LE(0x02014b50, 0); dh.writeUInt16LE(20, 4); dh.writeUInt16LE(20, 6); dh.writeUInt32LE(cr, 16);
    dh.writeUInt32LE(data.length, 20); dh.writeUInt32LE(data.length, 24); dh.writeUInt16LE(nb.length, 28);
    dh.writeUInt32LE(off, 42); nb.copy(dh, 46); dirs.push(dh);
    off += lh.length + data.length;
  }
  const cd = Buffer.concat(dirs), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, eocd]);
}
const DB = "./ecosystem.json", TREASURY = "KORA_009CE827116456ABC48792DFCD5129C799728F";
const KORA_NODE = process.env.KORA_NODE_URL || "http://localhost:3000";
const MONEDAS = ["SOL", "USDC", "USDT", "ETH", "BNB", "POL", "BTC", "LTC"];
const EVM_RPC = { ETH: "https://cloudflare-eth.com", BNB: "https://binance.org", POL: "https://polygon-rpc.com", USDT: "https://polygon-rpc.com" };
let db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, "utf8")) : { users: {}, usedKoraTxs: [], withdrawals: [], escrows: [], trades: [], chains: [] };
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2));
const uGet = u => (db.users[u] = db.users[u] || { bal: 0 });

function fetchJson(url, opts) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.request(url, opts || { method: "GET", headers: { "User-Agent": "KoraHub/1.0" } }, res => {
      let d = ""; res.on("data", c => d += c);
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.setTimeout(7000, () => { req.destroy(); reject(new Error("TIMEOUT")); });
    if (opts && opts.body) req.write(opts.body);
    req.end();
  });
}

async function verificarPagoExterno(moneda, txId) {
  const id = String(txId || "").trim();
  if (id.length < 32) return false;
  try {
    if (moneda === "SOL" || moneda === "USDC") {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [id, { encoding: "json", maxSupportedTransactionVersion: 0 }] });
      const j = await fetchJson("https://solana.com", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, body });
      return Boolean(j.result && j.result.meta && j.result.meta.err === null);
    }
    if (EVM_RPC[moneda]) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [id] });
      const j = await fetchJson(EVM_RPC[moneda], { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, body });
      return Boolean(j.result && j.result.status === "0x1");
    }
    if (moneda === "BTC") { const j = await fetchJson("https://mempool.space" + id); return Boolean(j && j.txid === id); }
    if (moneda === "LTC") { const j = await fetchJson("https://litecoinspace.org" + id); return Boolean(j && j.txid === id); }
  } catch (e) { return false; }
  return false;
}

const srv = http.createServer((q, r) => {
  r.setHeader("Access-Control-Allow-Origin", "*");
  if (q.method === "GET" && q.url === "/") { r.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }); return r.end(fs.readFileSync("./index.html", "utf8")); }
  if (q.method === "GET" && q.url === "/api/state") { r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ...db, treasury: TREASURY, monedas: MONEDAS })); }
  if (q.method === "GET" && q.url.startsWith("/api/download/")) {
    const id = q.url.split("/").pop(), ch = db.chains.find(c => c.id === id);
    if (!ch) { r.writeHead(404); return r.end("Not found"); }
    const pers = txt => txt
      .replace(/KORA-MAINNET-V4/g, ch.id)
      .replace(/KORA_/g, ch.ticker + "_")
      .replace(/KORA v4\.0/g, ch.name + " (" + ch.ticker + ") v1.0")
      .replace(/KRA/g, ch.ticker)
      .replace(/>KORA</g, ">" + ch.name + "<")
      .replace(/KoraScan/g, ch.name + "Scan");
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
        if (q.url === "/api/withdraw/request") {
          const user = String(d.user || "").trim(), amt = Number(d.amt);
          if (!user.startsWith("KORA_") || user.length !== 43 || !(amt >= 1)) throw new Error("INVALID_ADDRESS_OR_MIN_1_KRA");
          const u = uGet(user); if (u.bal < amt) throw new Error("INSUFFICIENT_KRA_BALANCE");
          u.bal -= amt; db.withdrawals = db.withdrawals || [];
          db.withdrawals.unshift({ id: crypto.randomUUID().slice(0, 8), to: user, amt, status: "PENDING_PAYOUT", ts: Date.now() });
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/deposit/verify") {
          const user = String(d.user || "").trim(), txHash = String(d.txHash || "").trim().toLowerCase();
          if (!user || txHash.length !== 64) throw new Error("HASH_KORA_INVALIDO");
          if (db.usedKoraTxs.includes(txHash)) throw new Error("TX_YA_ACREDITADA");
          const st = await fetchJson(KORA_NODE + "/api/estado");
          const tx = (st.cadena || []).find(x => x.t === "E" && x.h === txHash && x.r === TREASURY);
          if (!tx) throw new Error("TX_NO_CONFIRMADA_AUN_MINA_1_BLOQUE");
          db.usedKoraTxs.push(txHash); uGet(user).bal += Number(tx.c);
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true, credited: Number(tx.c) }));
        }
        if (q.url === "/api/escrow/create") {
          const seller = String(d.seller || "").trim(), payAddr = String(d.payAddr || "").trim();
          const kraQty = Number(d.kraQty), askQty = Number(d.askQty), askToken = String(d.askToken || "SOL").toUpperCase();
          if (!seller || !MONEDAS.includes(askToken) || payAddr.length < 20 || !(kraQty > 0) || !(askQty > 0)) throw new Error("DATOS_INVALIDOS");
          const u = uGet(seller); if (u.bal < kraQty) throw new Error("SALDO_KRA_INSUFICIENTE");
          u.bal -= kraQty;
          db.escrows.unshift({ id: crypto.randomUUID().slice(0, 8), seller, payAddr, kraQty, askQty, askToken, status: "LOCKED", ts: Date.now() });
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/escrow/fill") {
          const buyer = String(d.buyer || "").trim(), txSig = String(d.txSig || "").trim();
          const idx = db.escrows.findIndex(e => e.id === d.id && e.status === "LOCKED");
          if (!buyer || idx === -1) throw new Error("ORDEN_NO_DISPONIBLE");
          const esc = db.escrows[idx]; if (esc.seller === buyer) throw new Error("NO_AUTOCOMPRA");
          if (db.trades.some(t => t.txSig === txSig)) throw new Error("HASH_DE_PAGO_YA_USADO");
          if (!(await verificarPagoExterno(esc.askToken, txSig))) throw new Error("PAGO_NO_CONFIRMADO_EN_" + esc.askToken);
          uGet(buyer).bal += esc.kraQty; db.escrows.splice(idx, 1);
          db.trades.unshift({ kraQty: esc.kraQty, askQty: esc.askQty, askToken: esc.askToken, unitPrice: esc.askQty / esc.kraQty, seller: esc.seller, buyer, txSig, ts: Date.now() });
          db.trades = db.trades.slice(0, 50); save(); bc();
          r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/chain/launch") {
          const creator = String(d.creator || "").trim(), name = String(d.name || "").trim().slice(0, 20), ticker = String(d.ticker || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6), logo = typeof d.logo === "string" && d.logo.startsWith("data:image/") && d.logo.length < 35000 ? d.logo : "";
          if (!creator || !name || !ticker) throw new Error("CAMPOS_REQUERIDOS");
          const u = uGet(creator); if (u.bal < 100) throw new Error("REQUIERE_100_KRA_REALES");
          u.bal -= 100; uGet(TREASURY).bal += 100;
          const vKra = 500, vTok = 10500000;
          db.chains.unshift({ id: ticker + "-MAINNET-" + crypto.randomUUID().slice(0, 4).toUpperCase(), name, ticker, logo, creator, vKra, vTok, realKra: 0, k: vKra * vTok, holders: {}, history: [vKra / vTok], tape: [], ts: Date.now() });
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
        if (q.url === "/api/chain/swap") {
          const user = String(d.user || "").trim(), ch = db.chains.find(c => c.id === d.id), side = d.side, amt = Number(d.amt);
          if (!user || !ch || !(amt > 0)) throw new Error("SWAP_INVALIDO");
          const u = uGet(user); ch.holders[user] = ch.holders[user] || 0;
          let txKra = 0, txTok = 0;
          if (side === "BUY") {
            if (u.bal < amt) throw new Error("KRA_INSUFICIENTE");
            const fee = amt * 0.01, netKra = amt - fee, newVKra = ch.vKra + netKra, newVTok = ch.k / newVKra, outTok = ch.vTok - newVTok;
            u.bal -= amt; uGet(TREASURY).bal += fee; ch.vKra = newVKra; ch.vTok = newVTok; ch.realKra += netKra; ch.holders[user] += outTok;
            txKra = amt; txTok = outTok;
          } else {
            if (ch.holders[user] < amt) throw new Error("TOKENS_INSUFICIENTES");
            const newVTok = ch.vTok + amt, newVKra = ch.k / newVTok, grossKra = ch.vKra - newVKra;
            if (grossKra > ch.realKra) throw new Error("RESERVA_INSUFICIENTE");
            const fee = grossKra * 0.01, netKra = grossKra - fee;
            ch.holders[user] -= amt; ch.vTok = newVTok; ch.vKra = newVKra; ch.realKra -= grossKra; u.bal += netKra; uGet(TREASURY).bal += fee;
            txKra = netKra; txTok = amt;
          }
          const pNow = ch.vKra / ch.vTok;
          ch.history.push(pNow); ch.history = ch.history.slice(-40);
          ch.tape = ch.tape || [];
          ch.tape.unshift({ side, user, kra: txKra, tok: txTok, price: pNow, ts: Date.now() });
          ch.tape = ch.tape.slice(0, 20);
          save(); bc(); r.writeHead(200, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: true }));
        }
      } catch (e) { r.writeHead(400, { "Content-Type": "application/json" }); return r.end(JSON.stringify({ ok: false, error: e.message })); }
    });
  }
});
const wss = new WS.Server({ server: srv });
const bc = () => wss.clients.forEach(c => { if (c.readyState === 1) c.send("SYNC"); });
srv.listen(process.env.PORT || 3001, "0.0.0.0", () => console.log("KORA HUB 8-CHAIN ESCROW ACTIVE ON 3001"));
