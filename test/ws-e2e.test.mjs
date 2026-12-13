// Run with: npm test   (node --test test/)
import test from 'node:test';
import assert from 'node:assert';
import {readFileSync} from 'node:fs';

// Load the browser script exactly as the browser does (a plain global class)
const source = readFileSync(new URL('../public/scripts/ws-e2e.js', import.meta.url), 'utf8');
const WsE2E = new Function(`${source}\nreturn WsE2E;`)();

async function pair() {
    const a = new WsE2E();
    const b = new WsE2E();
    const [pubA, pubB] = await Promise.all([a.getPublicKey(), b.getPublicKey()]);
    await Promise.all([a.setPeerPublicKey(pubB), b.setPeerPublicKey(pubA)]);
    return {a, b};
}

function send(from, payload) {
    return new Promise((resolve, reject) => {
        from.encryptAndSend(payload, resolve).catch(reject);
    });
}

function receive(to, data) {
    return new Promise((resolve, reject) => {
        to.decryptAndReceive(data, resolve).catch(reject);
    });
}

test('both sides derive the same 16-digit connection hash', async () => {
    const {a, b} = await pair();
    assert.match(a.connectionHash, /^\d{16}$/);
    assert.strictEqual(a.connectionHash, b.connectionHash);
});

test('text and binary payloads round-trip in both directions', async () => {
    const {a, b} = await pair();
    const json = JSON.stringify({type: 'text', text: 'olá, 🌍'});
    assert.strictEqual(await receive(b, await send(a, json)), json);

    const bytes = new Uint8Array(64000).map((_, i) => i % 251);
    const back = await receive(a, await send(b, bytes.buffer));
    assert.ok(back instanceof ArrayBuffer);
    assert.deepStrictEqual(new Uint8Array(back), bytes);
});

test('ciphertext does not contain the plain text', async () => {
    const {a} = await pair();
    const secret = 'segredo-nome-do-arquivo.pdf';
    const data = await send(a, secret);
    assert.ok(!Buffer.from(data, 'base64').toString('latin1').includes(secret));
});

test('messages keep their order', async () => {
    const {a, b} = await pair();
    const sent = await Promise.all([...Array(20).keys()].map(i => send(a, `m${i}`)));
    const got = [];
    await Promise.all(sent.map(d => b.decryptAndReceive(d, p => got.push(p))));
    assert.deepStrictEqual(got, [...Array(20).keys()].map(i => `m${i}`));
});

test('tampered, replayed and reordered messages are rejected', async () => {
    const {a, b} = await pair();
    const m1 = await send(a, 'one');
    const m2 = await send(a, 'two');

    const raw = Buffer.from(m1, 'base64');
    raw[3] ^= 0x01;
    await assert.rejects(receive(b, raw.toString('base64')));       // tampered

    await assert.rejects(receive(b, m2));                            // out of order
    assert.strictEqual(await receive(b, m1), 'one');
    await assert.rejects(receive(b, m1));                            // replay
    assert.strictEqual(await receive(b, m2), 'two');
});

test('a message reflected back to its sender is rejected', async () => {
    const {a} = await pair();
    const m = await send(a, 'hello');
    await assert.rejects(receive(a, m));
});

test('a relay that swaps the public keys is visible in the connection hash', async () => {
    const a = new WsE2E();
    const b = new WsE2E();
    const mitm1 = new WsE2E();
    const mitm2 = new WsE2E();
    // a <-> mitm1 ... mitm2 <-> b
    await a.setPeerPublicKey(await mitm1.getPublicKey());
    await mitm1.setPeerPublicKey(await a.getPublicKey());
    await b.setPeerPublicKey(await mitm2.getPublicKey());
    await mitm2.setPeerPublicKey(await b.getPublicKey());
    assert.notStrictEqual(a.connectionHash, b.connectionHash);

    // and the attacker's own key cannot read a's message meant for b
    const m = await send(a, 'for b only');
    await assert.rejects(receive(b, m));
});

test('sending before the key exchange fails instead of leaking plain text', async () => {
    const a = new WsE2E();
    let delivered = false;
    await assert.rejects(a.encryptAndSend('x', () => { delivered = true; }));
    assert.strictEqual(delivered, false);
});
