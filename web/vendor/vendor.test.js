import test from 'node:test';
import assert from 'node:assert/strict';
import * as node from 'node:crypto';
import './crypto.js';
import { createEngine } from './quickjs.js';

const run = globalThis.nuvioCrypto;
const hex = (text) => Buffer.from(text).toString('hex');
const data = hex('The quick brown fox jumps over the lazy dog');

test('digests and HMACs match Node', () => {
  for (const [name, id] of [['MD5', 'md5'], ['SHA-1', 'sha1'], ['SHA256', 'sha256'], ['sha-384', 'sha384'], ['SHA512', 'sha512']]) {
    assert.equal(run('digest', name, data), node.createHash(id).update(data, 'hex').digest('hex'));
    assert.equal(run('hmac', 'Hmac' + name, 'abcd', data), node.createHmac(id, Buffer.from('abcd', 'hex')).update(data, 'hex').digest('hex'));
    assert.equal(run('pbkdf2', name, 'abcd', '0102', 50, 384), node.pbkdf2Sync(Buffer.from('abcd', 'hex'), Buffer.from('0102', 'hex'), 50, 48, id).toString('hex'));
  }
  assert.match(run('digest', 'SHA3', data), /^!Unsupported/);
});

test('AES matches Node', () => {
  const iv = '000102030405060708090a0b0c0d0e0f';
  for (const size of [16, 24, 32]) {
    const key = Buffer.alloc(size, 7);
    for (const [mode, id, vector] of [['AES-CBC', 'cbc', iv], ['AES/ECB/PKCS5Padding', 'ecb', ''], ['AES-GCM', 'gcm', iv.slice(0, 24)]]) {
      const c = node.createCipheriv(`aes-${size * 8}-${id}`, key, vector ? Buffer.from(vector, 'hex') : null);
      const expected = c.update(data, 'hex', 'hex') + c.final('hex') + (id === 'gcm' ? c.getAuthTag().toString('hex') : '');
      assert.equal(run('encrypt', mode, key.toString('hex'), vector, data), expected);
      assert.equal(run('decrypt', mode, key.toString('hex'), vector, expected), data);
    }
  }
  const block = '00'.repeat(16);
  assert.equal(run('encrypt', 'AES/CBC/NoPadding', block, iv, block).length, 32);
  assert.match(run('encrypt', 'AES-CBC', 'ab', iv, data), /^!AES key/);
});

test('signatures work both ways with Node', () => {
  const pairs = [['RSASSA-PKCS1-v1_5', node.generateKeyPairSync('rsa', { modulusLength: 2048 })],
    ...['P-256', 'P-384', 'P-521'].map((namedCurve) => ['ECDSA', node.generateKeyPairSync('ec', { namedCurve })])];
  for (const [name, { privateKey, publicKey }] of pairs) {
    const secret = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex');
    const open = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
    const mine = run('sign', name, secret, data);
    assert.ok(node.verify('sha256', Buffer.from(data, 'hex'), publicKey, Buffer.from(mine, 'hex')), name);
    const theirs = node.sign('sha256', Buffer.from(data, 'hex'), privateKey).toString('hex');
    assert.equal(run('verify', name, open, theirs, data), 'true', name);
    assert.equal(run('verify', name, open, theirs, data + '00'), 'false', name);
  }
});

test('plugins call the host, wait for it, and are contained', async () => {
  const engine = await createEngine({});
  const seen = [];
  engine.defineObject('console');
  engine.defineFunction('console', 'log', (args) => { seen.push(args.join(' ')); });
  engine.defineFunction(null, 'join', (args) => args.map(String).join('|'));
  engine.defineFunction(null, 'broken', () => new Error('no'));
  engine.defineAsync('later', (args, settle) => setTimeout(() => settle(args[0] === 'bad' ? new Error('bad') : args[0] + '!'), 5));
  engine.defineAsync('never', () => {});
  engine.evaluate(`
    console.log(join('a', 1, true, null, undefined), typeof fetch, typeof document);
    try { broken(); } catch (e) { console.log(e.message); }
    never();
    (async () => { console.log(await later('ok')); try { await later('bad'); } catch (e) { console.log(e); } })();
  `, 'test.js');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(seen, ['a|1|true|null|null undefined undefined', 'no', 'ok!', 'Error: bad']);
  assert.throws(() => engine.evaluate('throw new TypeError("x")', 'x.js'), /TypeError: x/);
  engine.close();
  engine.close();
  const next = await createEngine({});
  next.evaluate('1 + 1', 'y.js');
  next.close();
});
