const DEFAULT_FRAME_SIZE = 256;
const MAX_FRAME_SIZE = 16384;

function resolveFrameSize(raw) {
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_FRAME_SIZE
  ) {
    return raw;
  }
  return DEFAULT_FRAME_SIZE;
}

class LivaMicCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.frameSize = resolveFrameSize(options?.processorOptions?.frameSize);
    this.frame = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  process(inputs, outputs) {
    const input = inputs?.[0]?.[0];

    // Keep the node connected so WebView continues invoking process(), but never
    // route microphone samples to the speakers across any output bus or channel.
    if (outputs) {
      for (let o = 0; o < outputs.length; o += 1) {
        const channels = outputs[o];
        if (!channels) continue;
        for (let ch = 0; ch < channels.length; ch += 1) {
          channels[ch]?.fill(0);
        }
      }
    }

    if (!input) {
      return true;
    }

    let inputOffset = 0;
    while (inputOffset < input.length) {
      const available = this.frameSize - this.offset;
      const count = Math.min(available, input.length - inputOffset);
      this.frame.set(input.subarray(inputOffset, inputOffset + count), this.offset);
      this.offset += count;
      inputOffset += count;

      if (this.offset === this.frameSize) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(this.frameSize);
        this.offset = 0;
      }
    }

    return true;
  }
}

registerProcessor("liva-mic-capture", LivaMicCaptureProcessor);
