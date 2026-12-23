// Local SenseVoice settings and Silero segmentation adapted from DeepSeek Harness
// dsh-experimental-speech-to-text-sensevoice (MIT, copyright 2026 DeepSeek).
// Run from the bundled runtime. No HTTP listener, downloads or recording files.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const assets = require('./node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/runtime/assets.json');

async function verified(asset) {
  const file = path.join(process.argv[1], asset.name);
  if (fs.statSync(file).size !== asset.bytes) throw Error('size');
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== asset.sha256) throw Error('checksum');
  return file;
}

async function main() {
  const pcm = fs.readFileSync(0);
  const samples = Float32Array.from(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2), x => x / 32768);
  const [model, tokens, vad] = await Promise.all([assets.models.int8, assets.tokens, assets.vad].map(verified))
    .catch(() => process.exit(2));
  const sherpa = require('./node_modules/sherpa-onnx-node');
  const cpu = {numThreads: 2, provider: 'cpu', debug: 0};
  const sampleRate = 16000;
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: {sampleRate, featureDim: 80},
    modelConfig: {...cpu, tokens, senseVoice: {model, language: 'auto', useInverseTextNormalization: 1}},
  });
  const detector = new sherpa.Vad({
    ...cpu, sampleRate,
    sileroVad: {model: vad, threshold: 0.5, minSilenceDuration: 0.5, minSpeechDuration: 0.25,
      maxSpeechDuration: 30, windowSize: 512},
  }, 32);
  const texts = [];
  const drain = () => {
    while (!detector.isEmpty()) {
      const segment = detector.front(false);
      const start = Math.max(0, segment.start - (texts.length ? 0 : 4800));
      const stream = recognizer.createStream();
      stream.acceptWaveform({sampleRate, samples: samples.subarray(start, segment.start + segment.samples.length)});
      recognizer.decode(stream);
      texts.push(recognizer.getResult(stream).text.trim());
      detector.pop();
    }
  };
  for (let i = 0; i < samples.length; i += 512) {
    detector.acceptWaveform(samples.subarray(i, i + 512));
    drain();
  }
  detector.flush();
  drain();
  process.stdout.write(texts.filter(Boolean).join(' '));
}
main().catch(() => process.exit(1));
