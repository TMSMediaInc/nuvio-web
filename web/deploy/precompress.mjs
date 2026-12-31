// Writes .br and .gz next to every large text or wasm file, so the server never compresses them itself.
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const root = process.argv[2];
const files = fs.readdirSync(root, { recursive: true }).map(String).filter((file) => /\.(wasm|js|css|html|json|svg|cvr|xml|ttf|otf)$/.test(file));

await Promise.all(files.map(async (file) => {
  const target = path.join(root, file);
  const data = fs.readFileSync(target);
  if (data.length < 1024) return;
  const { constants } = zlib;
  const [br, gz] = await Promise.all([
    brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
    gzip(data, { level: 9 }),
  ]);
  fs.writeFileSync(`${target}.br`, br);
  fs.writeFileSync(`${target}.gz`, gz);
  if (data.length > 1e6) console.log(`${file}: ${(data.length / 1e6).toFixed(1)} MB, sent as ${(br.length / 1e6).toFixed(1)} MB`);
}));
