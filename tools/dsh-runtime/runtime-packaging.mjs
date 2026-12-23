// This portable target is Windows x64 and uses the SDK profile, with local dictation, without DSH's browser UI.
export function includeRuntimeFile(name) {
  const path=name.replaceAll('\\','/');
  if(path.split('/').some(part=>['test','tests','__tests__','__pycache__','.git'].includes(part)))return false;
  if(/\.map$|\.d\.[cm]?ts$|\.[cm]?ts$|\.pyc$|\.pdb$/i.test(path))return false;
  // Preserve notices and package metadata even for unused optional platform assets.
  if(/\/(?:package\.json|[^/]*(?:license|notice|copying)[^/]*)$/i.test(path))return true;
  if(path.startsWith('node_modules/node-pty/prebuilds/') && !/^node_modules\/node-pty\/prebuilds\/win32-x64(?:\/|$)/.test(path))return false;
  if(path.startsWith('node_modules/@deepseek-ai/dsh-experimental-inspector/lib/devtools/'))return false;
  if(path.startsWith('node_modules/@deepseek-ai/dsh-web-frontend/dist/'))return false;
  if(/^node_modules\/@deepseek-ai\/dsh-client-ui[^/]*\/lib\/client[^/]*\.(?:js|css)$/.test(path))return false;
  // Windows x64 SenseVoice loads sherpa-onnx.node and the ONNX runtime DLLs.
  if(path.startsWith('node_modules/@img/sharp-wasm32/lib/'))return false;
  if(path.startsWith('node_modules/@deepseek-ai/libreoffice-kit-wasm/'))return false;
  return true;
}
