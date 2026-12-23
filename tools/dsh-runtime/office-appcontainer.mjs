import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// LibreOffice Kit creates anonymous pipes with Everyone-only access.
// A restricted AppContainer also needs its exact restricting SID in the DACL.
// Preserve the upstream MPL-2.0 code; this compatibility patch is shipped.
const root = new URL('./node_modules/@deepseek-ai/libreoffice-kit/', import.meta.url);
const metadata = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const files = { '0.1.5':['lib/index.js','lib/cli.js'], '0.2.3':['lib/index.js','lib/cli.js','lib/editor.js'] }[metadata.version];
if (!files) throw new Error('Revalidate the Office AppContainer patch for the new engine');
for (const name of files) {
  const path = fileURLToPath(new URL(name, root));
  let code = readFileSync(path, 'utf8');
  if (code.includes('CostHub exact AppContainer pipe SID')) continue;
  const before = 'Buffer.from("D:(A;;GRGW;;;WD)\\0", "utf16le")';
  if (code.split(before).length !== 2) throw new Error('Unexpected upstream Office pipe implementation');
  const after = 'Buffer.from("D:(A;;GRGW;;;WD)" + (/^S-1-15-2-\\d+(?:-\\d+){6}$/.test(process.env.COSTHUB_EXECUTION_SID || "") ? "(A;;GRGW;;;" + process.env.COSTHUB_EXECUTION_SID + ")" : "") + "\\0", "utf16le") /* CostHub exact AppContainer pipe SID */';
  code = code.replace(before, after); writeFileSync(path, code);
}
