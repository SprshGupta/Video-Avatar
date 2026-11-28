// AudioWorklet: convert the mic's Float32 frames to 16-bit PCM and post them to
// the main thread, which streams them to the Voice Live relay as binary frames.
//
// The AudioContext is created at 24 kHz (Azure Voice Live's input rate), so no
// resampling is normally needed — we clamp Float32 [-1,1] to Int16 LE. If the
// browser ignores the requested rate, we linear-resample to 24 kHz so the
// server still hears correctly-pitched audio.
class PcmDownsampler extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = (options.processorOptions || {}).targetRate || 24000;
    this._carry = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0]; // mono
    if (!channel || channel.length === 0) return true;

    let samples = channel;
    if (sampleRate !== this.targetRate) {
      samples = this._resample(channel, sampleRate, this.targetRate);
    }

    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
    return true;
  }

  _resample(input, fromRate, toRate) {
    const ratio = fromRate / toRate;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    let pos = this._carry;
    for (let i = 0; i < outLen; i++) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] || 0;
      const b = input[idx + 1] !== undefined ? input[idx + 1] : a;
      out[i] = a + (b - a) * frac;
      pos += ratio;
    }
    this._carry = pos - input.length;
    if (this._carry < 0) this._carry = 0;
    return out;
  }
}

registerProcessor("pcm-downsampler", PcmDownsampler);
