// MV3 blocks remote code, so ship transformers.js and the ORT wasm inside the extension.
import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const VENDOR_SOURCES = [
  '@huggingface/transformers/dist/transformers.min.js',
  'onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs',
  'onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm',
];

function findNodeModules(startDirs) {
  const visited = new Set();
  for (const start of startDirs) {
    let dir = resolve(start);
    while (!visited.has(dir)) {
      visited.add(dir);
      const candidate = join(dir, 'node_modules');
      if (existsSync(join(candidate, '@huggingface', 'transformers'))) {
        return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(
    `Could not locate node_modules/@huggingface/transformers from: ${startDirs.join(', ')}`
  );
}

export function ensureVendor(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = resolve(rootDir);
  const nodeModulesDir = findNodeModules([
    resolvedRoot,
    dirname(fileURLToPath(import.meta.url)),
    process.cwd(),
  ]);

  const vendorDir = join(resolvedRoot, 'vendor');
  mkdirSync(vendorDir, { recursive: true });

  const copied = [];
  for (const rel of VENDOR_SOURCES) {
    const src = join(nodeModulesDir, ...rel.split('/'));
    if (!existsSync(src)) {
      throw new Error(`Missing vendor source file: ${src}`);
    }
    const name = rel.split('/').pop();
    const dest = join(vendorDir, name);
    const unchanged =
      existsSync(dest) &&
      statSync(dest).size === statSync(src).size &&
      readFileSync(dest).equals(readFileSync(src));
    if (!unchanged) {
      cpSync(src, dest);
    }
    copied.push(dest);
  }
  return { vendorDir, files: copied };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  ensureVendor();
}
