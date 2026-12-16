// SPDX-License-Identifier: MIT
// Offline protocol test: feeds synthetic hello/batches to `node main.ts` and checks the
// reply shape, the staged entry, and determinism (same input -> byte-identical output).
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const hello = {
  type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
  symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
  capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
  bar_interval: '1h', first_close_ms: 0,
  caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
  fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
  latency_bars: 1,
};

function run(batches) {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += ''; process.stderr.write(d); });
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, out }));
    proc.stdin.write(JSON.stringify(hello) + '\n');
    for (const b of batches) proc.stdin.write(JSON.stringify(b) + '\n');
    proc.stdin.write(JSON.stringify({
      type: 'done', seq: batches.length, reason: 'end_of_data',
      account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
    }) + '\n');
    proc.stdin.end();
  });
}

// 40 bars: WIF trends up hardest, FARTCOIN falls, the rest drift. No fills are simulated
// (account stays all-cash), so the bot keeps owing its target buys - enough to check the
// schedule: nothing before bar 6, a 3-symbol probe at bar 6, sleeve buy at bar 8.
const batches = [];
for (let seq = 0; seq < 40; seq++) {
  const bars = SYMBOLS.map((symbol, i) => {
    const drift = symbol === 'WIF' ? 0.01 : symbol === 'FARTCOIN' ? -0.01 : 0.001 * (i - 3);
    const c = BigInt(Math.round(100_000_000 * Math.exp(drift * seq)));
    return {
      symbol, t: seq * 3600000, o: c.toString(), h: c.toString(), l: c.toString(), c: c.toString(),
      v: null, o_depth: ['3000000000000'], c_depth: ['3000000000000'],
    };
  });
  batches.push({
    type: 'batch', seq, t: seq * 3600000, bars, fills: [],
    account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
  });
}

const a = await run(batches);
const b = await run(batches);
assert.equal(a.code, 0, 'bot exits cleanly');
assert.equal(a.out, b.out, 'deterministic: identical input, byte-identical replies');
const replies = a.out.trim().split('\n').map((l) => JSON.parse(l));
assert.equal(replies.length, 40, 'one reply per batch');
replies.forEach((r, i) => assert.equal(r.seq, i, 'reply echoes seq'));
for (let i = 0; i < 6; i++) assert.equal(replies[i].orders.length, 0, `no orders before bar 6 (bar ${i})`);
const probe = replies[6].orders;
assert.equal(probe.length, 3, 'probe buys 3 symbols');
assert.ok(probe.every((o) => o.side === 'buy'), 'probe is all buys');
assert.ok(probe.some((o) => o.symbol === 'WIF'), 'strongest symbol is in the probe');
assert.ok(!probe.some((o) => o.symbol === 'FARTCOIN'), 'weakest symbol is not in the probe');
for (const o of probe) {
  const notional = BigInt(o.notional_quote_units);
  assert.ok(notional > 1_100_000_000n && notional < 1_300_000_000n, 'probe size is ~12% of equity');
}
assert.equal(replies[8].orders.length, 1, 'sleeve buy at bar 8');
assert.equal(replies[8].orders[0].notional_quote_units, '150000000', 'sleeve is a $150 buy'); assert.ok(!probe.some((o) => o.symbol === replies[8].orders[0].symbol), 'sleeve avoids held symbols');
console.log('test.mjs: all checks passed');
