import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { packExtension } from '../scripts/pack.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseZip(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'EOCD record not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, `Invalid CDFH signature at entry ${i}`);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `Invalid LFH signature for ${name}`);
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      assert.fail(`Unsupported compression method ${method} for ${name}`);
    }

    assert.equal(data.length, uncompressedSize, `Size mismatch for ${name}`);
    assert.equal(crc32(data), crc, `CRC32 mismatch for ${name}`);
    entries.set(name, data);
  }
  return entries;
}

const diskManifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));

let packRoot = ROOT;
let tempDir = null;
let usedDefaultRoot = false;
let result;

try {
  try {
    result = packExtension();
    usedDefaultRoot = true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EROFS')) {
      tempDir = mkdtempSync(join(tmpdir(), 'hush-skip-pack-'));
      packRoot = tempDir;
      for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
        if (['node_modules', '.git', '.worktrees', 'dist', 'vendor'].includes(entry.name)) {
          continue;
        }
        cpSync(join(ROOT, entry.name), join(packRoot, entry.name), { recursive: true });
      }
      result = packExtension(packRoot);
    } else {
      throw err;
    }
  }

  assert.equal(existsSync(result.outPath), true, 'Output zip should exist');
  assert.ok(
    result.outPath.replace(/\\/g, '/').endsWith(`dist/hush-skip-v${diskManifest.version}.zip`),
    `Unexpected output path: ${result.outPath}`
  );

  const firstZipBytes = readFileSync(result.outPath);
  assert.equal(firstZipBytes.length, result.bytes);

  // Deterministic output check
  const secondResult = usedDefaultRoot ? packExtension() : packExtension(packRoot);
  const secondZipBytes = readFileSync(secondResult.outPath);
  assert.equal(Buffer.compare(firstZipBytes, secondZipBytes), 0, 'Zip output must be deterministic');

  const entries = parseZip(firstZipBytes);
  const names = [...entries.keys()];

  const required = [
    'manifest.json',
    'vendor/transformers.min.js',
    'vendor/ort-wasm-simd-threaded.asyncify.mjs',
    'vendor/ort-wasm-simd-threaded.asyncify.wasm',
    '_locales/en/messages.json',
    'sw.js',
    'content.js',
    'popup.js',
    'popup.html',
    'offscreen.html',
    'offscreen.js',
    'worklet.js',
    'skipper.js',
  ];

  for (const req of required) {
    assert.ok(entries.has(req), `Missing required entry: ${req}`);
    const extracted = entries.get(req);
    assert.ok(extracted.length > 0, `Entry is empty: ${req}`);
    const onDisk = readFileSync(join(packRoot, ...req.split('/')));
    assert.equal(Buffer.compare(extracted, onDisk), 0, `Content mismatch for ${req}`);
  }

  const parsedManifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  assert.equal(parsedManifest.manifest_version, 3);
  assert.equal(parsedManifest.version, diskManifest.version);

  const parsedEnLocale = JSON.parse(entries.get('_locales/en/messages.json').toString('utf8'));
  assert.ok(parsedEnLocale.extName?.message, 'en messages.json should have extName');

  const forbiddenPrefixes = ['node_modules/', 'test/', 'scripts/', '.git/', '.worktrees/', 'dist/'];
  const forbiddenExact = new Set([
    'CHROMEWEBSTORE.md',
    'README.md',
    'icons/icon.svg',
    'package.json',
    'package-lock.json',
  ]);

  for (const name of names) {
    for (const prefix of forbiddenPrefixes) {
      assert.ok(!name.startsWith(prefix), `Forbidden prefix "${prefix}" found in archive: ${name}`);
    }
    assert.ok(!forbiddenExact.has(name), `Forbidden file found in archive: ${name}`);
  }

  // Cross-check with adm-zip when available
  const admZipMod = await import('adm-zip').catch(() => null);
  if (admZipMod) {
    const AdmZip = admZipMod.default;
    const zip = new AdmZip(result.outPath);
    const admNames = zip.getEntries().map((e) => e.entryName);
    assert.deepEqual(admNames, names);
    const admManifest = JSON.parse(zip.readAsText('manifest.json'));
    assert.equal(admManifest.version, diskManifest.version);
  }

  console.log('pack test ok');
} finally {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
