// Forwards mono 16 kHz chunks (~128 ms) to offscreen.js.
const CHUNK = 2048;

registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(CHUNK);
    this.offset = 0;
  }

  process([input]) {
    const src = input?.[0];
    if (!src || !src.length) return true;
    let i = 0;
    while (i < src.length) {
      const take = Math.min(CHUNK - this.offset, src.length - i);
      this.buf.set(src.subarray ? src.subarray(i, i + take) : src.slice(i, i + take), this.offset);
      this.offset += take;
      i += take;
      if (this.offset === CHUNK) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(CHUNK);
        this.offset = 0;
      }
    }
    return true;
  }
});
