import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const target = join(root, '.build-portable');
const built = join(target, 'release', 'costhub.exe');
const output = join(root, 'release', 'costhub.exe');
const staged = join(root, 'release', 'costhub.pending');
const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

const result = spawnSync(process.execPath, [cli, 'build', '--no-bundle'], {
  cwd: root,
  env: { ...process.env, CARGO_TARGET_DIR: target },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);

mkdirSync(dirname(output), { recursive: true });
try {
  copyFileSync(built, staged);
  renameSync(staged, output);
  unlinkSync(built);
  console.log(`Portable build: ${output}`);
} finally {
  rmSync(staged, { force: true });
}
