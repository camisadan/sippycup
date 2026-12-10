'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  encodeMuLaw,
  decodeMuLaw,
  encodeALaw,
  decodeALaw,
  upsample8kMonoTo48kStereo,
  downsample48kStereoTo8kMono,
} = require('../src/audio');
const { parseRemoteSdp } = require('../src/rtp');

test('G.711 mu-law encodes silence to the standard zero code', () => {
  assert.equal(encodeMuLaw(0), 0xff);
  assert.equal(decodeMuLaw(0xff), 0);
});

test('G.711 A-law encodes silence to the standard zero code', () => {
  assert.equal(encodeALaw(0), 0xd5);
  assert.equal(decodeALaw(0xd5), 8);
  assert.equal(encodeALaw(32767), 0xaa);
});

test('8 kHz mono PCM converts to and from 48 kHz stereo frame sizes', () => {
  const input = Buffer.alloc(160 * 2);
  for (let i = 0; i < 160; i += 1) input.writeInt16LE((i % 40) * 400 - 8000, i * 2);
  const upsampled = upsample8kMonoTo48kStereo(input);
  assert.equal(upsampled.length, 960 * 4);
  const downsampled = downsample48kStereoTo8kMono(upsampled);
  assert.equal(downsampled.length, input.length);
});

test('SDP parser negotiates PCMU and respects media-level connection addresses', () => {
  const sdp = [
    'v=0',
    'o=asterisk 1 1 IN IP4 192.0.2.10',
    's=Asterisk',
    'c=IN IP4 192.0.2.10',
    't=0 0',
    'm=audio 18000 RTP/AVP 8 0 101',
    'c=IN IP4 192.0.2.11',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
  ].join('\r\n');
  assert.deepEqual(parseRemoteSdp(sdp), {
    address: '192.0.2.11',
    port: 18000,
    payloadType: 0,
    codec: 'PCMU',
  });
});

test('SDP parser falls back to PCMA and rejects unsupported codecs', () => {
  const sdp = 'v=0\r\nc=IN IP4 192.0.2.10\r\nm=audio 18000 RTP/AVP 8\r\n';
  assert.equal(parseRemoteSdp(sdp).codec, 'PCMA');
  assert.throws(() => parseRemoteSdp('v=0\r\nc=IN IP4 192.0.2.10\r\nm=audio 18000 RTP/AVP 111\r\n'), /PCMU.*PCMA/);
});
