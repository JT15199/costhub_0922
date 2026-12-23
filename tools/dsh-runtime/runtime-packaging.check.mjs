import assert from 'node:assert/strict';
import {openSync,readSync,closeSync,readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {includeRuntimeFile as keep} from './runtime-packaging.mjs';

for(const path of ['node_modules/restructure/src/EncodeStream.js','node_modules/@deepseek-ai/dsh/lib/bin.js','python/python.exe','python/Lib/site-packages/pandas/core/frame.py','node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/libreoffice-kit.exe','node_modules/@img/sharp-win32-x64/lib/libvips-42.dll','node_modules/node-pty/prebuilds/win32-x64/pty.node','node_modules/sherpa-onnx-win-x64/LICENSE','node_modules/sherpa-onnx-win-x64/onnxruntime.dll','node_modules/sherpa-onnx-win-x64/sherpa-onnx.node'])assert(keep(path),path);
for(const path of ['node_modules/node-pty/prebuilds/win32-arm64/pty.node','node_modules/node-pty/prebuilds/win32-x64/conpty.pdb','node_modules/@deepseek-ai/dsh-experimental-inspector/lib/devtools/app.js','node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html','node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.pdf.js','node_modules/@img/sharp-wasm32/lib/sharp.node.wasm','node_modules/pkg/lib/code.js.map','python/Lib/__pycache__/x.pyc'])assert(!keep(path),path);
console.log('Runtime packaging: executable SDK, Office, Windows image processing and notices retained; unused assets excluded.');
assert(keep('node_modules/node-pty/prebuilds/win32-x64'));
assert(!keep('node_modules/node-pty/prebuilds/win32-arm64'));

// Optional real-package check catches Rust const promotion duplicating the archive.
if(process.argv[2]){
  const archive=resolve(import.meta.dirname,'../../.build-portable/dsh-runtime.bin.gz');
  const prefix=Buffer.alloc(64),fd=openSync(archive,'r');
  try{assert.equal(readSync(fd,prefix,0,prefix.length,0),prefix.length);}finally{closeSync(fd);}
  const executable=readFileSync(resolve(process.argv[2]));let count=0,offset=-1;
  while((offset=executable.indexOf(prefix,offset+1))!==-1)count++;
  assert.equal(count,1,'the embedded runtime must occur once in the actual EXE');
  assert(executable.length<statSync(archive).size+64*1024*1024,'EXE overhead exceeds the portable package guard');
  console.log(`Actual EXE: ${executable.length} bytes; runtime archive occurs once.`);
}
