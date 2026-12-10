const crypto = require("crypto");
const NODE = (process.env.KORA_NODE || "http://localhost:3000").replace(/\/$/, "");
const DIR = process.argv[2] || process.env.KORA_MINER_ADDR || "";
const CID = "KORA-MAINNET-V4", UNIT = 100000000n, MAX = 10500000n * UNIT;

if (!/^KORA_[0-9A-F]{38}$/.test(DIR)) {
  console.error("Uso: node bin/miner.js KORA_TU_DIRECCION");
  process.exit(1);
}

const hsh = x => crypto.createHash("sha256").update(String(x)).digest("hex");
const txId = t => hsh(`${CID}|TX|${t.e}|${t.r}|${t.c}|${t.f}|${t.nonce}|${t.sig}`);

async function minar() {
  console.log(`⛏️  KORA Headless Miner iniciado -> ${DIR} en ${NODE}`);
  while (true) {
    try {
      const st = await fetch(`${NODE}/api/estado`).then(r => r.json());
      const blq = st.bloques, idx = blq + 1, ts = Date.now(), txs = (st.mempool || []).slice(0, 200);
      const prevH = st.prevHash || "0".repeat(64);
      const target = BigInt(st.target);
      const mrk = txs.length ? hsh(`${CID}|MRK|` + txs.map(txId).join("|")) : hsh(`${CID}|EMPTY`);
      const hv = Math.floor(blq / 105000), em = BigInt(Math.round((st.emitidas || 0) * 1e8));
      let p = (hv >= 64 || em >= MAX) ? 0n : ((50n * UNIT) >> BigInt(hv));
      if (em + p > MAX) p = MAX - em;
      const fees = txs.reduce((a, x) => a + BigInt(x.f || 0), 0n);
      const cStr = (p + fees).toString();
      let n = 0, h = "", t0 = Date.now();
      while (true) {
        n++;
        h = hsh(`${CID}|BLK|${idx}|${prevH}|${mrk}|${DIR}|${cStr}|${ts}|${n}`);
        if (BigInt("0x" + h) <= target) break;
        if (n % 50000 === 0) {
          const hps = Math.round(n / ((Date.now() - t0) / 1000 || 1));
          process.stdout.write(`\rBloque #${idx} | Dif: ${st.dif}x | Intentos: ${n.toLocaleString()} (${hps.toLocaleString()} H/s)   `);
          await new Promise(r => setImmediate(r));
          if (n % 200000 === 0) {
            const chk = await fetch(`${NODE}/api/estado`).then(r => r.json());
            if (chk.bloques !== blq) { process.stdout.write("\n↻ Nuevo bloque detectado en red, reiniciando ronda...\n"); break; }
          }
        }
      }
      if (BigInt("0x" + h) <= target) {
        const res = await fetch(`${NODE}/api/bloque`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ r: DIR, nonce: n, txs, ts })
        }).then(r => r.json());
        if (res.ok) console.log(`\n✔ Bloque #${res.bloque.i} minado (+${res.bloque.c.toFixed(4)} KRA) en ${n.toLocaleString()} intentos`);
      }
    } catch (e) {
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}
minar();
