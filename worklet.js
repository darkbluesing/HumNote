// HumNote 녹음 캡처용 AudioWorklet — PCM 청크를 프레임 번호와 함께 보낸다.
class HumNoteCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      this.port.postMessage({ frame: currentFrame, samples: Float32Array.from(ch) });
    }
    return true;
  }
}
registerProcessor('humnote-capture', HumNoteCapture);
