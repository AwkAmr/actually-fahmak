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
