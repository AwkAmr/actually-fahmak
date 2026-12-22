/**
 * Audio helpers for Discord 48 kHz stereo 16-bit signed PCM -> standard WAV.
 */

export const DISCORD_SAMPLE_RATE = 48_000;
export const DISCORD_CHANNELS = 2;
export const DISCORD_BITS_PER_SAMPLE = 16;
export const DISCORD_BYTES_PER_SEC =
  DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * (DISCORD_BITS_PER_SAMPLE / 8);

/**
 * Wrap raw 48 kHz stereo 16-bit PCM bytes in a standard RIFF WAV header.
 * @param {Buffer} pcm
 * @returns {Buffer}
 */
export function pcmToWav(pcm) {
  const frameAlign = DISCORD_CHANNELS * (DISCORD_BITS_PER_SAMPLE / 8);
  const dataSize = pcm.length - (pcm.length % frameAlign);
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(DISCORD_CHANNELS, 22);
  header.writeUInt32LE(DISCORD_SAMPLE_RATE, 24);
  header.writeUInt32LE(DISCORD_BYTES_PER_SEC, 28);
  header.writeUInt16LE(frameAlign, 32);
  header.writeUInt16LE(DISCORD_BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcm.subarray(0, dataSize)]);
}

/**
 * Compute duration in seconds for raw Discord 48 kHz stereo 16-bit PCM.
 * @param {number} byteLength
 * @returns {number}
 */
export function pcmDurationSec(byteLength) {
  return byteLength / DISCORD_BYTES_PER_SEC;
}

/**
 * Downsample Discord 48 kHz stereo 16-bit PCM to 16 kHz mono Float32Array [-1, 1].
 * Uses a 3-sample box filter (48 kHz / 3 = 16 kHz) so the built-in public Whisper
 * backend works without requiring FFmpeg.
 * @param {Buffer} pcm
 * @returns {Float32Array}
 */
export function pcm48kStereoToFloat3216k(pcm) {
  const frameBytes = 4; // 2 channels * 2 bytes
  const totalFrames = Math.floor(pcm.length / frameBytes);
  const outSamples = Math.floor(totalFrames / 3);
  const out = new Float32Array(outSamples);

  for (let i = 0; i < outSamples; i += 1) {
    let acc = 0;
    const baseFrame = i * 3;
    for (let k = 0; k < 3; k += 1) {
      const offset = (baseFrame + k) * frameBytes;
      const left = pcm.readInt16LE(offset);
      const right = pcm.readInt16LE(offset + 2);
      acc += (left + right) * 0.5;
    }
    out[i] = acc / (3 * 32768);
  }
  return out;
}

/**
 * Extract 16 kHz mono Float32Array from a 48 kHz stereo 16-bit WAV buffer.
 * @param {Buffer} wavBuffer
 * @returns {Float32Array}
 */
export function wavToFloat3216k(wavBuffer) {
  const pcm = wavBuffer.length > 44 && wavBuffer.toString("ascii", 0, 4) === "RIFF"
    ? wavBuffer.subarray(44)
    : wavBuffer;
  return pcm48kStereoToFloat3216k(pcm);
}
