// Real-time audio thread. Chromium downmixes all sources to mono on this input.
// Send 100 ms of signed 16-bit samples at a time. Stop flushes the short tail.
class Recorder extends globalThis.AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(Math.round(globalThis.sampleRate / 10));
    this.at = 0;
    this.done = false;
    this.port.onmessage = ({ data }) => {
      if (data !== 'finish' || this.done) {return;}
      this.done = true;
      if (this.at) {this.flush();}
      this.port.postMessage('finished');
    };
  }
  flush() {
    const pcm = this.block.buffer.slice(0, this.at * 2);
    this.port.postMessage(pcm, [pcm]);
    this.at = 0;
  }
  process(inputs) {
    if (this.done) {return false;}
    const channel = inputs[0][0];
    if (channel) {
      for (let i=0; i<channel.length; i++) {
        const sample = Math.max(-1,Math.min(1,channel[i]));
        this.block[this.at++] = Math.round(sample * (sample < 0 ? 32_768 : 32_767));
        if (this.at === this.block.length) {this.flush();}
      }
    }
    return true;
  }
}
globalThis.registerProcessor('paper-capture', Recorder);
