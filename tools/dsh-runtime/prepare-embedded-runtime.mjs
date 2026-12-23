import './office-appcontainer.mjs';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import {includeRuntimeFile} from './runtime-packaging.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Portable CostHub build requires Windows x64 Node.js');
}

const projectRoot = resolve(import.meta.dirname, '../..');
const runtimeVersion = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).dependencies['@deepseek-ai/dsh'];
const bin = process.env.COSTHUB_DSH_BIN || join(import.meta.dirname, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const packageRoot = dirname(dirname(realpathSync(bin)));
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
if (packageJson.name !== '@deepseek-ai/dsh' || packageJson.version !== runtimeVersion) {
  throw new Error(`Expected @deepseek-ai/dsh ${runtimeVersion}, found ${packageJson.name} ${packageJson.version}; run npm --prefix tools/dsh-runtime ci`);
}

const nodeModules = dirname(dirname(packageRoot));
if (basename(nodeModules) !== 'node_modules' || !existsSync(join(nodeModules, '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) {
  throw new Error('DSH must be installed inside a complete node_modules directory');
}

const nodeExe = realpathSync(process.execPath);
if (basename(nodeExe).toLowerCase() !== 'node.exe' || !statSync(nodeExe).isFile()) {
  throw new Error('Cannot locate the Windows Node.js executable');
}

const outputDir = join(projectRoot, '.build-portable');
mkdirSync(outputDir, { recursive: true });
const tempDir = mkdtempSync(join(outputDir, 'runtime-'));
const archive = join(outputDir, 'dsh-runtime.bin.gz');

function* files(folder, prefix) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const absolute = join(folder, entry.name);
    const name = `${prefix}/${entry.name}`;
    // Some dependencies execute JavaScript directly from src (e.g. restructure).
    // Keep those runtime files while excluding TypeScript and developer caches.
    if (!includeRuntimeFile(name)) continue;
    if (entry.isDirectory()) yield* files(absolute, name);
    else if (entry.isFile()) yield [absolute, name.replaceAll('\\', '/')];
    else throw new Error(`Unsupported link or special file in DSH runtime: ${absolute}`);
  }
}

const pythonRoot = join(projectRoot, '.build-portable', 'office-python');
if (!existsSync(join(pythonRoot, 'python.exe'))) throw new Error('Prepare Office Python with prepare-office-runtime.mjs first');
const entries = [[nodeExe, 'node.exe'], ...files(nodeModules, 'node_modules'), ...files(pythonRoot, 'python')];
const expandedBytes = entries.reduce((total, [absolute]) => total + statSync(absolute).size, 0);
if (entries.length >= 50_000 || expandedBytes > 768 * 1024 * 1024) {
  throw new Error(`DSH runtime exceeds the existing extraction guard: ${entries.length} files, ${expandedBytes} bytes`);
}

async function* payload() {
  yield Buffer.from('CHRT1');
  for (const [absolute, name] of entries) {
    const pathBytes = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(12);
    header.writeUInt32LE(pathBytes.length, 0);
    header.writeBigUInt64LE(BigInt(statSync(absolute).size), 4);
    yield header;
    yield pathBytes;
    for await (const chunk of createReadStream(absolute)) yield chunk;
  }
  yield Buffer.alloc(4);
}

try {
  const temporaryArchive = join(tempDir, 'dsh-runtime.bin.gz');
  await pipeline(Readable.from(payload(), { objectMode: false }), createGzip(), createWriteStream(temporaryArchive));
  renameSync(temporaryArchive, archive);
  console.log(`Embedded Node.js and DSH ${packageJson.version}: ${archive}`);
  console.log(`Verified extraction limits: ${entries.length} files, ${expandedBytes} bytes; includes Office engine and pinned Python`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
