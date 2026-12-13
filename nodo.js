const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), WS = require("ws");
process.on("uncaughtException", e => console.error("[GUARD]", e.message));
process.on("unhandledRejection", e => console.error("[GUARD]", e));

const CHAIN_ID = "KORA-MAINNET-V4", UNIT = 100000000n, MAX = 10500000n * UNIT, MIN_FEE = 1000n;
const HALV = 105000, EPOCH = 1008, OBJ = 300000, DB = "./blocks.ndjson", PEERS_DB = "./peers.json";
const TBASE = BigInt("0x000000a600000000000000000000000000000000000000000000000000000000"), MAX256 = 1n << 256n;
const RE_DIR = /^KORA_[0-9A-F]{38}$/, RE_HEX64 = /^[0-9a-f]{64}$/, RE_UINT = /^(0|[1-9]\d*)$/;
const MAX_TXS = 2000, MAX_POOL = 5000, MAX_PEERS = 25, MAX_INBOUND = 50, MAX_BODY = 2097152, MAX_WS = 16 * 1024 * 1024;
const ALLOW_LAN = process.env.KORA_ALLOW_PRIVATE_PEERS === "1";

let cadena = fs.existsSync(DB) ? fs.readFileSync(DB, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
let mempool = [], peers = new Set(), cacheEst = null, rateMap = new Map(), ipWs = new Map();

const hsh = x => crypto.createHash("sha256").update(String(x)).digest("hex");
const txId = tx => hsh(`${CHAIN_ID}|TX|${tx.e}|${tx.r}|${tx.c}|${tx.f}|${tx.nonce}|${tx.sig}`);
const merkle = txs => txs.length ? hsh(`${CHAIN_ID}|MRK|` + txs.map(txId).join("|")) : hsh(`${CHAIN_ID}|EMPTY`);
const hashBloque = (i, prev, mrk, r, c, ts, nonce) => hsh(`${CHAIN_ID}|BLK|${i}|${prev}|${mrk}|${r}|${c}|${ts}|${nonce}`);

function appendBloque(nb) {
  fs.appendFileSync(DB, JSON.stringify(nb) + "\n");
  try {
    const bdir = process.env.KORA_BACKUP_DIR || path.join(__dirname, "backups");
    fs.mkdirSync(bdir, { recursive: true });
    fs.appendFileSync(path.join(bdir, "blocks_v4_respaldo.ndjson"), JSON.stringify(nb) + "\n");
  } catch (e) {}
}

function reescribirDB() {
  const tmp = DB + ".tmp";
  fs.writeFileSync(tmp, cadena.map(b => JSON.stringify(b)).join("\n") + (cadena.length ? "\n" : ""));
  fs.renameSync(tmp, DB);
}

function guardarPeers() { try { fs.writeFileSync(PEERS_DB, JSON.stringify([...peers])); } catch (e) {} }

function verSig(pub, msg, sig) {
  try {
    if (typeof pub !== "string" || typeof sig !== "string" || pub.length > 300 || sig.length > 200) return false;
    const key = crypto.createPublicKey({ key: Buffer.from(pub, "hex"), format: "der", type: "spki" });
    return crypto.verify("sha256", Buffer.from(msg), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "hex"));
  } catch (e) { return false; }
}

function validarTxDetallada(tx, s, nonces) {
  if (!tx || typeof tx !== "object") return { err: "INVALID_FORMAT" };
  if (!RE_DIR.test(tx.e) || !RE_DIR.test(tx.r) || tx.e === tx.r) return { err: "INVALID_ADDRESS" };
  if (!RE_UINT.test(String(tx.c)) || !RE_UINT.test(String(tx.f)) || !Number.isInteger(tx.nonce) || tx.nonce < 0) return { err: "INVALID_AMOUNT" };
  const c = BigInt(tx.c), f = BigInt(tx.f), nc = tx.nonce, dir = "KORA_" + hsh(tx.pub).toUpperCase().slice(0, 38);
  const fCalc = (c * 5n) / 1000n, fMin = fCalc > MIN_FEE ? fCalc : MIN_FEE;
  if (tx.e !== dir) return { err: "SENDER_MISMATCH" };
  if (c <= 0n || f !== fMin) return { err: "INVALID_FEE" };
  if (nc !== (nonces[tx.e] || 0)) return { err: "STALE_NONCE" };
  if ((s[tx.e] || 0n) < c + f) return { err: "INSUFFICIENT_FUNDS" };
  if (!verSig(tx.pub, `${CHAIN_ID}:${tx.e}:${tx.r}:${c}:${f}:${nc}`, tx.sig)) return { err: "INVALID_SIGNATURE" };
  const id = txId(tx);
  if (tx.id && tx.id !== id) return { err: "ID_MISMATCH" };
  return { ok: { id, e: tx.e, pub: tx.pub, r: tx.r, c, f, nonce: nc, sig: tx.sig } };
}
function validar(cad) {
  if (!Array.isArray(cad)) return null;
  let t = TBASE, work = 0n, tm = [], em = 0n, s = {}, nonces = {}, prev = "0".repeat(64);
  for (let i = 0; i < cad.length; i++) {
    const b = cad[i], txs = b && Array.isArray(b.txs) ? b.txs : null;
    if (!txs || b.i !== i + 1 || !RE_DIR.test(b.r) || txs.length > MAX_TXS || b.prev !== prev) return null;
    if (!Number.isSafeInteger(b.nonce) || b.nonce < 0) return null;
    const med = tm.length ? [...tm.slice(-11)].sort((a, z) => a - z)[Math.floor(Math.min(tm.length, 11) / 2)] : 0;
    if (typeof b.ts !== "number" || !Number.isInteger(b.ts) || b.ts <= med || b.ts > Date.now() + 120000) return null;
    if (!RE_HEX64.test(b.mrk) || b.mrk !== merkle(txs) || !RE_HEX64.test(b.h)) return null;
    let fees = 0n; const vistos = new Set();
    for (const rawTx of txs) {
      const res = validarTxDetallada(rawTx, s, nonces);
      if (!res.ok || vistos.has(res.ok.id)) return null;
      const vt = res.ok; vistos.add(vt.id);
      s[vt.e] -= (vt.c + vt.f); s[vt.r] = (s[vt.r] || 0n) + vt.c; nonces[vt.e] = vt.nonce + 1; fees += vt.f;
    }
    const hv = Math.floor(i / HALV);
    let p = (hv >= 64 || em >= MAX) ? 0n : ((50n * UNIT) >> BigInt(hv));
    if (em + p > MAX) p = MAX - em;
    if (!RE_UINT.test(String(b.c)) || BigInt(b.c) !== p + fees) return null;
    const h = hashBloque(b.i, prev, b.mrk, b.r, b.c, b.ts, b.nonce);
    if (BigInt("0x" + h) > t || h !== b.h) return null;
    s[b.r] = (s[b.r] || 0n) + p + fees; em += p; prev = b.h; work += MAX256 / (t + 1n); tm.push(b.ts);
    if (tm.length >= EPOCH && tm.length % EPOCH === 0) {
      const ini = tm.length - EPOCH, fin = tm.length - 1;
      let r = BigInt(Math.max(60000, tm[fin] - tm[ini])), esp = BigInt(OBJ * (EPOCH - 1));
      if (r < (esp * 500n) / 1000n) r = (esp * 500n) / 1000n;
      if (r > (esp * 1527n) / 1000n) r = (esp * 1527n) / 1000n;
      t = (t * r) / esp; if (t > TBASE) t = TBASE;
    }
  }
  const sNum = {}, sBig = {}, txFlat = [];
  for (const k in s) { sBig[k] = s[k]; sNum[k] = Number(s[k]) / 1e8; }
  cad.slice(-100).forEach(b => {
    txFlat.push({ i: b.i, t: "M", r: b.r, c: Number(b.c) / 1e8, h: b.h, mrk: b.mrk, ts: b.ts });
    b.txs.forEach(tx => txFlat.push({ i: b.i, t: "E", e: tx.e, r: tx.r, c: Number(tx.c) / 1e8, h: tx.id, mrk: b.mrk, ts: b.ts }));
  });
  return { chainId: CHAIN_ID, bloques: cad.length, prevHash: prev, target: "0x" + t.toString(16), dif: (Number((TBASE * 100n) / t) / 100).toFixed(2), bote: 0, emitidas: Number(em) / 1e8, emitidasBig: em, saldos: sNum, saldosBig: sBig, nonces, mempool: [], peersCount: peers.size, work: work.toString(), cadena: txFlat.slice(-100) };
}
function validarBloqueNuevo(nb) {
  const st = estado();
  if (!RE_DIR.test(nb.r) || nb.i !== st.bloques + 1 || nb.prev !== st.prevHash) return null;
  if (!Number.isSafeInteger(nb.nonce) || nb.nonce < 0 || !Array.isArray(nb.txs) || nb.txs.length > MAX_TXS) return null;
  const ult = cadena.slice(-11).map(x => x.ts).sort((a, z) => a - z);
  const med = ult.length ? ult[Math.floor(ult.length / 2)] : 0;
  if (!Number.isInteger(nb.ts) || nb.ts <= med || nb.ts > Date.now() + 120000) return null;
  if (nb.mrk !== merkle(nb.txs)) return null;
  const s = { ...cacheEst.saldosBig }, nonces = { ...cacheEst.nonces }, vistos = new Set();
  let fees = 0n;
  for (const rawTx of nb.txs) {
    const res = validarTxDetallada(rawTx, s, nonces);
    if (!res.ok || vistos.has(res.ok.id)) return null;
    const vt = res.ok; vistos.add(vt.id);
    s[vt.e] -= (vt.c + vt.f); s[vt.r] = (s[vt.r] || 0n) + vt.c; nonces[vt.e] = vt.nonce + 1; fees += vt.f;
  }
  const hv = Math.floor(st.bloques / HALV), em = cacheEst.emitidasBig || 0n;
  let p = (hv >= 64 || em >= MAX) ? 0n : ((50n * UNIT) >> BigInt(hv)); if (em + p > MAX) p = MAX - em;
  if (!RE_UINT.test(String(nb.c)) || BigInt(nb.c) !== p + fees) return null;
  const h = hashBloque(nb.i, nb.prev, nb.mrk, nb.r, nb.c, nb.ts, nb.nonce);
  let t = BigInt(st.target);
  if (BigInt("0x" + h) > t || h !== nb.h) return null;
  s[nb.r] = (s[nb.r] || 0n) + p + fees;
  const newEm = em + p, newWork = BigInt(st.work) + MAX256 / (t + 1n), nextLen = st.bloques + 1;
  if (nextLen >= EPOCH && nextLen % EPOCH === 0) {
    const iniTs = cadena[nextLen - EPOCH].ts, finTs = nb.ts;
    let r = BigInt(Math.max(60000, finTs - iniTs)), esp = BigInt(OBJ * (EPOCH - 1));
    if (r < (esp * 500n) / 1000n) r = (esp * 500n) / 1000n;
    if (r > (esp * 1527n) / 1000n) r = (esp * 1527n) / 1000n;
    t = (t * r) / esp; if (t > TBASE) t = TBASE;
  }
  const sNum = {}, txFlat = [...st.cadena];
  for (const k in s) sNum[k] = Number(s[k]) / 1e8;
  txFlat.push({ i: nb.i, t: "M", r: nb.r, c: Number(nb.c) / 1e8, h: nb.h, mrk: nb.mrk, ts: nb.ts });
  nb.txs.forEach(tx => txFlat.push({ i: nb.i, t: "E", e: tx.e, r: tx.r, c: Number(tx.c) / 1e8, h: tx.id, mrk: nb.mrk, ts: tx.ts }));
  return { chainId: CHAIN_ID, bloques: nextLen, prevHash: nb.h, target: "0x" + t.toString(16), dif: (Number((TBASE * 100n) / t) / 100).toFixed(2), bote: 0, emitidas: Number(newEm) / 1e8, emitidasBig: newEm, saldos: sNum, saldosBig: s, nonces, mempool: [], peersCount: peers.size, work: newWork.toString(), cadena: txFlat.slice(-100) };
}
const reconciliar = () => { const c = new Set(); cadena.slice(-50).forEach(b => b.txs.forEach(t => c.add(t.id))); const sTemp = { ...cacheEst.saldosBig }, nTemp = { ...cacheEst.nonces }; mempool = mempool.filter(m => { if (c.has(m.id)) return false; const res = validarTxDetallada(m, sTemp, nTemp); if (!res.ok) return false; sTemp[m.e] -= (BigInt(m.c) + BigInt(m.f)); nTemp[m.e] = m.nonce + 1; return true; }); };
const estado = () => { if (cadena.length && !cacheEst) { const chk = validar(cadena); if (!chk) { console.error("[FATAL] blocks.ndjson corrupto."); process.exit(1); } cacheEst = chk; } if (!cacheEst) cacheEst = { chainId: CHAIN_ID, bloques: 0, prevHash: "0".repeat(64), target: "0x" + TBASE.toString(16), dif: "1.00", bote: 0, emitidas: 0, emitidasBig: 0n, saldos: {}, saldosBig: {}, nonces: {}, mempool: [], peersCount: peers.size, work: "0", cadena: [] }; const pub = { ...cacheEst, peersCount: peers.size, mempool, bote: Number(mempool.reduce((a, x) => a + BigInt(x.f), 0n)) / 1e8, emitidasRaw: (cacheEst.emitidasBig || 0n).toString() }; delete pub.saldosBig; delete pub.emitidasBig; return pub; };
const jsonRes = (r, code, obj) => { r.writeHead(code, { "Content-Type": "application/json" }); r.end(JSON.stringify(obj)); };
const leerBody = (req, cb) => { let bd = "", len = 0; req.on("data", c => { len += c.length; if (len > MAX_BODY) return req.destroy(); bd += c; }); req.on("end", () => { try { cb(JSON.parse(bd)); } catch (e) { cb(null); } }); };

const srv = http.createServer((q, r) => {
  const ip = q.socket.remoteAddress || "x", now = Date.now(), rl = rateMap.get(ip) || { c: 0, t: now };
  if (now - rl.t > 10000) { rl.c = 0; rl.t = now; } if (++rl.c > 150) { r.writeHead(429); return r.end("Rate limit"); } rateMap.set(ip, rl);
  r.setHeader("Access-Control-Allow-Origin", "*");
  if (q.method === "GET" && q.url === "/") { r.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }); return r.end(fs.readFileSync("./index.html", "utf8")); }
  if (q.method === "GET" && q.url === "/bip39.json") return jsonRes(r, 200, require("bip39").wordlists.english);
  if (q.method === "GET" && q.url === "/health") return jsonRes(r, 200, { ok: true, chainId: CHAIN_ID, bloques: estado().bloques, peers: peers.size, mempool: mempool.length });
  if (q.method === "GET" && q.url === "/api/peers") return jsonRes(r, 200, { count: peers.size, peers: [...peers] });
  if (q.method === "GET" && q.url === "/api/estado") return jsonRes(r, 200, estado());
  if (q.method === "POST" && q.url === "/api/tx") return leerBody(q, tx => { estado(); if (!tx) return jsonRes(r, 400, { ok: false, code: "BAD_JSON" }); if (mempool.length >= MAX_POOL) return jsonRes(r, 400, { ok: false, code: "MEMPOOL_FULL" }); const pend = mempool.filter(x => x.e === tx.e); if (pend.length >= 10) return jsonRes(r, 400, { ok: false, code: "MAX_PENDING_TX" }); const sTemp = { ...cacheEst.saldosBig }, nTemp = { ...cacheEst.nonces }; pend.forEach(p => { sTemp[p.e] = (sTemp[p.e] || 0n) - (BigInt(p.c) + BigInt(p.f)); nTemp[p.e] = p.nonce + 1; }); const res = validarTxDetallada(tx, sTemp, nTemp); if (!res.ok) return jsonRes(r, 400, { ok: false, code: res.err }); const vt = res.ok, clean = { id: vt.id, e: vt.e, pub: vt.pub, r: vt.r, c: vt.c.toString(), f: vt.f.toString(), nonce: vt.nonce, sig: vt.sig }; mempool.push(clean); bc({ tipo: "TX", chainId: CHAIN_ID, tx: clean }); return jsonRes(r, 200, { ok: true, id: clean.id }); });
  if (q.method === "POST" && q.url === "/api/bloque") return leerBody(q, b => { if (!b || !RE_DIR.test(b.r) || !Number.isInteger(b.ts)) return jsonRes(r, 400, { ok: false, code: "INVALID_BLOCK_FIELDS" }); const st = estado(), idx = st.bloques + 1, prev = st.prevHash, txs = Array.isArray(b.txs) ? b.txs.slice(0, MAX_TXS) : [], mrk = merkle(txs), hv = Math.floor(st.bloques / HALV), em = cacheEst.emitidasBig || 0n; let p = (hv >= 64 || em >= MAX) ? 0n : ((50n * UNIT) >> BigInt(hv)); if (em + p > MAX) p = MAX - em; const fees = txs.reduce((a, x) => a + (RE_UINT.test(String(x.f)) ? BigInt(x.f) : 0n), 0n), cStr = (p + fees).toString(), h = hashBloque(idx, prev, mrk, b.r, cStr, b.ts, b.nonce), nb = { i: idx, r: b.r, c: cStr, nonce: b.nonce, prev, mrk, txs, ts: b.ts, h }, v = validarBloqueNuevo(nb); if (v) { cadena.push(nb); cacheEst = v; reconciliar(); appendBloque(nb); bc({ tipo: "HEAD", chainId: CHAIN_ID, bloques: v.bloques, work: v.work, tip: nb.h, peers: [...peers] }); return jsonRes(r, 200, { ok: true, bloque: { i: nb.i, c: Number(nb.c) / 1e8 } }); } return jsonRes(r, 400, { ok: false, code: "BLOCK_REJECTED" }); });
  r.writeHead(404); r.end("Not found");
});
const wss = new WS.Server({ server: srv, maxPayload: MAX_WS }), bc = m => { const s = JSON.stringify(m); wss.clients.forEach(c => { if (c.readyState === 1) c.send(s); }); };
function peerSeguro(u) { try { if (typeof u !== "string" || peers.size >= MAX_PEERS) return false; const p = new URL(u); if (p.protocol !== "ws:" && p.protocol !== "wss:") return false; const h = p.hostname.replace(/^\[|\]$/g, "").toLowerCase(); if (/^\d+$/.test(h)) return false; const esPriv = h === "localhost" || h === "::1" || h.startsWith("fe80:") || h.startsWith("127.") || h.startsWith("10.") || h.startsWith("192.168.") || h.startsWith("169.254.") || h === "0.0.0.0" || /^172\.(1[6-9]|2\d|3[0-1])\./.test(h); return ALLOW_LAN ? true : !esPriv; } catch (e) { return false; } }
function syncRemoto(d, ws) {
  if (!d || typeof d !== "object" || (d.chainId && d.chainId !== CHAIN_ID)) return;
  if (Array.isArray(d.peers)) d.peers.slice(0, 10).forEach(u => { if (peerSeguro(u)) conectarPeer(u); });
  const st = estado();
  if (d.tipo === "TX" && d.tx) { if (mempool.length >= MAX_POOL || mempool.some(x => x.id === d.tx.id)) return; const pend = mempool.filter(x => x.e === d.tx.e); if (pend.length >= 10) return; const sTemp = { ...cacheEst.saldosBig }, nTemp = { ...cacheEst.nonces }; pend.forEach(p => { sTemp[p.e] = (sTemp[p.e] || 0n) - (BigInt(p.c) + BigInt(p.f)); nTemp[p.e] = p.nonce + 1; }); const res = validarTxDetallada(d.tx, sTemp, nTemp); if (res.ok) { const vt = res.ok, clean = { id: vt.id, e: vt.e, pub: vt.pub, r: vt.r, c: vt.c.toString(), f: vt.f.toString(), nonce: vt.nonce, sig: vt.sig }; mempool.push(clean); bc({ tipo: "TX", chainId: CHAIN_ID, tx: clean }); } }
  if (d.tipo === "HEAD" && RE_UINT.test(String(d.work)) && BigInt(d.work) > BigInt(st.work)) { const desde = Math.max(1, cadena.length - 10); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ tipo: "GET_BLOCKS", chainId: CHAIN_ID, from: desde })); }
  if (d.tipo === "GET_BLOCKS" && Number.isInteger(d.from) && d.from >= 1) { const lote = cadena.slice(d.from - 1, d.from - 1 + 250); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ tipo: "BLOCKS", chainId: CHAIN_ID, from: d.from, blocks: lote, total: cadena.length })); }
  if (d.tipo === "BLOCKS" && Array.isArray(d.blocks) && d.blocks.length && d.blocks.length <= 250 && Number.isInteger(d.from)) {
    const base = cadena.slice(0, d.from - 1), huerfanos = cadena.slice(d.from - 1), candidata = [...base, ...d.blocks], esAppend = d.from === cadena.length + 1 && d.blocks.length === 1;
    const v = esAppend ? validarBloqueNuevo(d.blocks[0]) : validar(candidata);
    if (v && BigInt(v.work) > BigInt(st.work)) { if (ws) ws._reorgTries = 0; const idsNuevos = new Set(d.blocks.flatMap(b => b.txs.map(t => t.id))); huerfanos.forEach(b => b.txs.forEach(t => { if (!idsNuevos.has(t.id) && !mempool.some(m => m.id === t.id) && mempool.length < MAX_POOL) mempool.push(t); })); cadena = candidata; cacheEst = v; reconciliar(); if (esAppend) appendBloque(d.blocks[0]); else reescribirDB(); if (cadena.length < (d.total || 0) && ws && ws.readyState === 1) ws.send(JSON.stringify({ tipo: "GET_BLOCKS", chainId: CHAIN_ID, from: cadena.length + 1 })); else bc({ tipo: "HEAD", chainId: CHAIN_ID, bloques: v.bloques, work: v.work, tip: v.prevHash, peers: [...peers] }); }
    else if (!v && d.from === 1 && ws) { try { ws.close(1008, "Invalid chain"); } catch (e) {} } else if (!v && d.from > 1 && ws && ws.readyState === 1 && (ws._reorgTries = (ws._reorgTries || 0) + 1) <= 10) { ws.send(JSON.stringify({ tipo: "GET_BLOCKS", chainId: CHAIN_ID, from: Math.max(1, d.from - 50) })); }
  }
}
function conectarPeer(u, f = false) { if (!u || peers.has(u) || (!f && !peerSeguro(u))) return; peers.add(u); guardarPeers(); let intentos = 0; const c = () => { const p = new WS(u, { maxPayload: MAX_WS }); p.on("open", () => { intentos = 0; const st = estado(); p.send(JSON.stringify({ tipo: "HEAD", chainId: CHAIN_ID, bloques: st.bloques, work: st.work, tip: st.prevHash, peers: [...peers] })); }); p.on("message", m => { try { syncRemoto(JSON.parse(m), p); } catch (e) {} }); p.on("close", () => { if (intentos++ < 20) setTimeout(c, Math.min(30000, 3000 * intentos)); }); p.on("error", () => {}); }; c(); }
wss.on("connection", w => { if (wss.clients.size > MAX_INBOUND) return w.close(1013, "Busy"); const st = estado(); w.send(JSON.stringify({ tipo: "HEAD", chainId: CHAIN_ID, bloques: st.bloques, work: st.work, tip: st.prevHash, peers: [...peers] })); w.on("message", m => { try { syncRemoto(JSON.parse(m), w); } catch (e) {} }); });
const savedPeers = fs.existsSync(PEERS_DB) ? JSON.parse(fs.readFileSync(PEERS_DB, "utf8")) : [], envPeers = (process.env.KORA_PEERS || "").split(",").map(x => x.trim()).filter(Boolean);
["wss://kora-node." + "onrender." + "com", ...savedPeers, ...envPeers, ...process.argv.slice(2)].forEach(u => conectarPeer(u, true));
process.on("SIGINT", () => { reescribirDB(); process.exit(0); }); process.on("SIGTERM", () => { reescribirDB(); process.exit(0); });
srv.listen(process.env.PORT || 3000, "0.0.0.0", () => console.log("KORA v4.0 LAYER-1 PRODUCTION NODE ACTIVE"));
