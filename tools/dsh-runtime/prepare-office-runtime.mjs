import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Repackage only CPython/stdlib and the named open-source Office distributions.
// No dependency on the build machine, user site, credentials or private packages.
const source = process.argv[2];
if (!source || !existsSync(join(source, 'python.exe'))) throw new Error('Pass the prepared CPython directory as the only argument');
const root = resolve('.build-portable/office-python'); mkdirSync(root, { recursive: true });
const packages = ['openpyxl','python-pptx','python-docx','Pillow','lxml','XlsxWriter','numpy','pandas','et_xmlfile','typing_extensions','python-dateutil','tzdata','six'];
const metadata = JSON.parse(execFileSync(join(source, 'python.exe'), ['-I', '-c', `import sys,json,importlib.metadata as m; from pathlib import Path; names=${JSON.stringify(packages)}; ds=[m.distribution(n) for n in names]; print(json.dumps(dict(python=sys.version.split()[0],pythonPackages={d.metadata['Name']:d.version for d in ds},files=[str(Path(d.locate_file(f)).resolve()) for d in ds for f in d.files])))`], { encoding:'utf8', windowsHide:true, maxBuffer:16*1024*1024 }));
const safeSource = resolve(source);
const copy = (from, path) => {
  const local = relative(safeSource, from);
  if (local.startsWith('..') || isAbsolute(local)) throw new Error('Office dependency leaves the selected interpreter');
  cpSync(from, join(root, path || local), { recursive:true, filter: value => !value.includes('__pycache__') && !/\.pyc$/.test(value) });
};
for (const entry of readdirSync(source)) if (/^python(?:\d+)?\.(?:exe|dll)$|^vcruntime.*\.dll$|^LICENSE/i.test(entry)) copy(join(source, entry));
copy(join(source, 'DLLs'));
for (const entry of readdirSync(join(source, 'Lib'))) if (!['site-packages','__pycache__','test','ensurepip','idlelib','tkinter','turtledemo'].includes(entry) && entry !== 'sitecustomize.py') copy(join(source, 'Lib', entry));
for (const file of new Set(metadata.files)) {
  const local = relative(join(safeSource, 'Lib', 'site-packages'), file);
  if (local.startsWith('..') || isAbsolute(local)) continue; // CLI entry points are not needed by library workflows.
  if (!file.endsWith('.pyc') && !file.includes('__pycache__')) copy(file);
}
const tag = metadata.python.split('.').slice(0,2).join('');
writeFileSync(join(root, `python${tag}._pth`), '.\nLib\nLib/site-packages\nDLLs\nimport site\n');
writeFileSync(join(root, 'runtime.json'), JSON.stringify({ python:metadata.python, pythonPackages:metadata.pythonPackages }, null, 2));
mkdirSync(resolve('.build-portable/office-node'), { recursive:true });
cpSync(process.execPath, resolve('.build-portable/office-node/node.exe'));
const hashes = {};
function hash(folder) { for (const entry of readdirSync(folder, { withFileTypes:true })) { const path=join(folder,entry.name); if(entry.isDirectory()) hash(path); else hashes[relative(root,path).replaceAll('\\','/')]=createHash('sha256').update(readFileSync(path)).digest('hex'); } }
hash(root);
writeFileSync(resolve('tools/dsh-runtime/office-runtime-lock.json'), JSON.stringify({ python:metadata.python, pythonPackages:metadata.pythonPackages, files:hashes }, null, 2));
process.stdout.write(`Prepared independent CPython ${metadata.python} and ${packages.length} public distributions; licenses included.\n`);
