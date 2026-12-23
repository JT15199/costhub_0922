// The AudioContext delivers 16 kHz mono. No audio is copied to the output.
class VoiceCapture extends AudioWorkletProcessor {
  buffer = new Int16Array(320)
  used = 0
  process(inputs) {
    const input = inputs[0]?.[0]
    if (input) for (const sample of input) {
      this.buffer[this.used++] = Math.max(-32768,Math.min(32767,Math.round(sample*32768)))
      if (this.used === this.buffer.length) {
        this.port.postMessage(this.buffer)
        this.used = 0
      }
    }
    return true
  }
}
registerProcessor('voice-capture', VoiceCapture)
