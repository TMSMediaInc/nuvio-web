// Cryptography for plugins, which call it synchronously; the browser's own is asynchronous only.
// Everything goes in and out as hex. Matches the Java algorithms Desktop uses.
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { cbc, ecb, gcm } from '@noble/ciphers/aes.js';
import { p256, p384, p521 } from '@noble/curves/nist.js';

const token = (name) => name.toUpperCase().replace(/[-_/ ]/g, '');
const hashes = { MD5: md5, SHA1: sha1, SHA256: sha256, SHA384: sha384, SHA512: sha512 };
const hash = (name) => {
  const found = hashes[token(name).replace(/^HMAC/, '')];
  if (!found) throw new Error('Unsupported digest algorithm: ' + name);
  return found;
};

function cipher(mode, key, iv) {
  const name = token(mode);
  if (![16, 24, 32].includes(key.length)) throw new Error('AES key must be 16, 24, or 32 bytes');
  const options = { disablePadding: name.includes('NOPADDING') };
  if (name.includes('ECB') && !name.includes('GCM')) return ecb(key, options);
  if (!iv.length) throw new Error(`AES mode ${mode} requires an IV`);
  return name.includes('GCM') ? gcm(key, iv) : cbc(key, iv, options);
}

// Just enough DER to read PKCS#8 and X.509 keys.
function der(bytes) {
  const items = [];
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    let size = bytes[at++];
    if (size & 0x80) { let n = size & 0x7f; size = 0; while (n--) size = size * 256 + bytes[at++]; }
    if (!(at + size <= bytes.length)) throw new Error('Invalid key');
    items.push({ tag, body: bytes.subarray(at, at + size) });
    at += size;
  }
  return items;
}
const sequence = (bytes) => der(der(bytes)[0].body);
const integer = (bytes) => BigInt('0x' + (bytesToHex(bytes) || '0'));
const curves = { '2a8648ce3d030107': p256, '2b81040022': p384, '2b81040023': p521 };
const curveOf = (algorithm) => {
  const curve = curves[bytesToHex(der(algorithm.body)[1].body)];
  if (!curve) throw new Error('Unsupported curve');
  return curve;
};

function power(base, exponent, modulus) {
  let result = 1n;
  for (base %= modulus; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
  }
  return result;
}
const byteLength = (n) => Math.ceil(n.toString(16).length / 2);
const pkcs1 = (data, size) => {
  const digest = '3031300d060960864801650304020105000420' + bytesToHex(sha256(data));
  return '0001' + 'ff'.repeat(size - 3 - digest.length / 2) + '00' + digest;
};
const isEc = (algorithm) => ['ECDSA', 'ECDSASHA256'].includes(token(algorithm));

function sign(algorithm, privateKey, data) {
  const [, kind, key] = sequence(privateKey);
  if (isEc(algorithm)) {
    return bytesToHex(curveOf(kind).sign(sha256(data), sequence(key.body)[1].body, { prehash: false, format: 'der', lowS: false }));
  }
  const [, n, , d] = sequence(key.body).map((item) => integer(item.body));
  const size = byteLength(n);
  return power(BigInt('0x' + pkcs1(data, size)), d, n).toString(16).padStart(size * 2, '0');
}

function verify(algorithm, publicKey, signature, data) {
  const [kind, key] = sequence(publicKey);
  const bits = key.body.subarray(1);
  if (isEc(algorithm)) {
    try { return curveOf(kind).verify(signature, sha256(data), bits, { prehash: false, format: 'der', lowS: false }); } catch (e) { return false; }
  }
  const [n, e] = sequence(bits).map((item) => integer(item.body));
  const size = byteLength(n);
  return signature.length === size && power(integer(signature), e, n).toString(16).padStart(size * 2, '0') === pkcs1(data, size);
}

const h = hexToBytes;
const operations = {
  digest: (name, data) => bytesToHex(hash(name)(h(data))),
  hmac: (name, key, data) => bytesToHex(hmac(hash(name), h(key), h(data))),
  pbkdf2: (name, password, salt, iterations, bits) => bytesToHex(pbkdf2(hash(name), h(password), h(salt), { c: Number(iterations), dkLen: Number(bits) / 8 })),
  encrypt: (mode, key, iv, data) => bytesToHex(cipher(mode, h(key), h(iv)).encrypt(h(data))),
  decrypt: (mode, key, iv, data) => bytesToHex(cipher(mode, h(key), h(iv)).decrypt(h(data))),
  sign: (algorithm, key, data) => sign(algorithm, h(key), h(data)),
  verify: (algorithm, key, signature, data) => String(verify(algorithm, h(key), h(signature), h(data))),
};

// Returns the result, or "!" and the reason: Kotlin reads that more reliably than an exception.
globalThis.nuvioCrypto = (operation, ...args) => {
  try { return operations[operation](...args); } catch (error) { return '!' + (error && error.message); }
};
