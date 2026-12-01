import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { ensureVendor } from './vendor.js';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CORE_FILES = [
  'manifest.json',
  'sw.js',
  'offscreen.html',
  'offscreen.js',
  'worklet.js',
  'skipper.js',
  'content.js',
  'popup.html',
  'popup.js',
];

const VENDOR_FILES = [
  'vendor/transformers.min.js',
  'vendor/ort-wasm-simd-threaded.asyncify.mjs',
  'vendor/ort-wasm-simd-threaded.asyncify.wasm',
];

// Deterministic DOS timestamp: 1980-01-01 00:00:00
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;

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

function normalizeRelPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function collectManifestIcons(manifest) {
  const icons = new Set();
  const addIconMap = (entry) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      icons.add(normalizeRelPath(entry));
    } else if (typeof entry === 'object') {
      for (const value of Object.values(entry)) {
        if (typeof value === 'string' && value.trim()) {
          icons.add(normalizeRelPath(value));
        }
      }
    }
  };
  addIconMap(manifest.icons);
  addIconMap(manifest.action?.default_icon);
  for (const iconPath of icons) {
    if (!iconPath.toLowerCase().endsWith('.png')) {
      throw new Error(`Manifest icon must be a PNG file: ${iconPath}`);
    }
  }
  return [...icons];
}

function collectLocaleFiles(rootDir) {
  const localesDir = join(rootDir, '_locales');
  const entries = readdirSync(localesDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      files.push(`_locales/${entry.name}/messages.json`);
    }
  }
  if (files.length === 0) {
    throw new Error('No locale messages.json files found in _locales/');
  }
  return files;
}

function readAndValidateManifest(rootDir) {
  const manifestPath = join(rootDir, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid manifest.json at ${manifestPath}: ${err.message}`);
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('manifest.json must be a JSON object');
  }
  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error('manifest.json is missing a valid "version" string');
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    throw new Error('manifest.json is missing a valid "name" string');
  }
  return manifest;
}

function buildZip(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8)
    lfh.writeUInt16LE(method, 8); // compression method
    lfh.writeUInt16LE(DOS_TIME, 10);
    lfh.writeUInt16LE(DOS_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra field length

    localChunks.push(lfh, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0); // signature
    cdfh.writeUInt16LE(20, 4); // version made by
    cdfh.writeUInt16LE(20, 6); // version needed to extract
    cdfh.writeUInt16LE(0x0800, 8); // general purpose bit flag (UTF-8)
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt16LE(DOS_TIME, 12);
    cdfh.writeUInt16LE(DOS_DATE, 14);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(payload.length, 20);
    cdfh.writeUInt32LE(data.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30); // extra field length
    cdfh.writeUInt16LE(0, 32); // file comment length
    cdfh.writeUInt16LE(0, 34); // disk number start
    cdfh.writeUInt16LE(0, 36); // internal file attributes
    cdfh.writeUInt32LE(0, 38); // external file attributes
    cdfh.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(cdfh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuffer = Buffer.concat(centralChunks);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, cdBuffer, eocd]);
}

export function packExtension(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = resolve(rootDir);
  ensureVendor(resolvedRoot);

  const manifest = readAndValidateManifest(resolvedRoot);
  const iconFiles = collectManifestIcons(manifest);
  const localeFiles = collectLocaleFiles(resolvedRoot);

  const files = [...new Set([...CORE_FILES, ...iconFiles, ...localeFiles, ...VENDOR_FILES])].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  );

  const entries = files.map((relPath) => {
    const absPath = join(resolvedRoot, ...relPath.split('/'));
    let st;
    try {
      st = statSync(absPath);
    } catch {
      throw new Error(`Missing required extension file: ${relPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Expected file for extension allowlist entry: ${relPath}`);
    }
    return { name: relPath, data: readFileSync(absPath) };
  });

  const zipBuffer = buildZip(entries);
  const outPath = join(resolvedRoot, 'dist', `hush-skip-v${manifest.version}.zip`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, zipBuffer);

  return {
    outPath,
    files,
    bytes: zipBuffer.length,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = packExtension();
  const sizeMb = (result.bytes / (1024 * 1024)).toFixed(2);
  console.log(`Packed ${result.files.length} files (${sizeMb} MB) -> ${result.outPath}`);
}
