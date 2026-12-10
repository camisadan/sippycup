'use strict';

function clamp16(value) {
  return Math.max(-32768, Math.min(32767, value | 0));
}

function decodeMuLaw(value) {
  const sample = (~value) & 0xff;
  let magnitude = ((sample & 0x0f) << 3) + 0x84;
  magnitude <<= (sample & 0x70) >> 4;
  return (sample & 0x80) ? 0x84 - magnitude : magnitude - 0x84;
}

function encodeMuLaw(sample) {
  let pcm = clamp16(sample);
  const sign = pcm < 0 ? 0x80 : 0;
  if (pcm < 0) pcm = -pcm;
  pcm = Math.min(pcm, 32635) + 0x84;

  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && (pcm & mask) === 0; exponent -= 1, mask >>= 1) {
    // Find the segment containing the sample magnitude.
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function decodeALaw(value) {
  const sample = value ^ 0x55;
  let magnitude = (sample & 0x0f) << 4;
  const segment = (sample & 0x70) >> 4;
  if (segment === 0) magnitude += 8;
  else if (segment === 1) magnitude += 0x108;
  else {
    magnitude += 0x108;
    magnitude <<= segment - 1;
  }
  return (sample & 0x80) ? magnitude : -magnitude;
}

function encodeALaw(sample) {
  let pcm = clamp16(sample);
  let mask;
  if (pcm >= 0) mask = 0xd5;
  else {
    mask = 0x55;
    pcm = -pcm - 1;
  }

  pcm >>= 3;
  const segmentEnds = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];
  let segment = segmentEnds.findIndex((limit) => pcm <= limit);
  if (segment < 0) return (0x7f ^ mask) & 0xff;

  let encoded = segment << 4;
  encoded |= segment < 2 ? (pcm >> 1) & 0x0f : (pcm >> segment) & 0x0f;
  return (encoded ^ mask) & 0xff;
}

function decodeG711(payload, codec) {
  const output = Buffer.allocUnsafe(payload.length * 2);
  for (let index = 0; index < payload.length; index += 1) {
    const sample = codec === 'PCMA' ? decodeALaw(payload[index]) : decodeMuLaw(payload[index]);
    output.writeInt16LE(sample, index * 2);
  }
  return output;
}

function encodeG711(pcm8k, codec) {
  const length = Math.floor(pcm8k.length / 2);
  const output = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    const sample = pcm8k.readInt16LE(index * 2);
    output[index] = codec === 'PCMA' ? encodeALaw(sample) : encodeMuLaw(sample);
  }
  return output;
}

// Convert 8 kHz mono signed PCM to Discord's 48 kHz stereo raw PCM format.
function upsample8kMonoTo48kStereo(pcm8k) {
  const samples = Math.floor(pcm8k.length / 2);
  const output = Buffer.allocUnsafe(samples * 6 * 4);
  let offset = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = pcm8k.readInt16LE(index * 2);
    for (let repeat = 0; repeat < 6; repeat += 1) {
      output.writeInt16LE(sample, offset);
      output.writeInt16LE(sample, offset + 2);
      offset += 4;
    }
  }
  return output;
}

// Convert 48 kHz stereo signed PCM to 8 kHz mono signed PCM using a simple
// six-sample box filter. This is intentionally small and dependency-free.
function downsample48kStereoTo8kMono(pcm48k) {
  const bytesPerFrame = 4;
  const frames = Math.floor(pcm48k.length / bytesPerFrame);
  const samples = Math.floor(frames / 6);
  const output = Buffer.allocUnsafe(samples * 2);

  for (let index = 0; index < samples; index += 1) {
    let total = 0;
    for (let repeat = 0; repeat < 6; repeat += 1) {
      const frame = (index * 6 + repeat) * bytesPerFrame;
      total += (pcm48k.readInt16LE(frame) + pcm48k.readInt16LE(frame + 2)) / 2;
    }
    output.writeInt16LE(clamp16(Math.round(total / 6)), index * 2);
  }
  return output;
}

module.exports = {
  decodeMuLaw,
  encodeMuLaw,
  decodeALaw,
  encodeALaw,
  decodeG711,
  encodeG711,
  upsample8kMonoTo48kStereo,
  downsample48kStereoTo8kMono,
};
