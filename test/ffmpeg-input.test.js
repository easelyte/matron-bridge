import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  AUDIO_CODECS, VIDEO_CODECS, PROBE_ONLY_CODECS,
  AUDIO_INPUT_OPTIONS, VIDEO_INPUT_OPTIONS, VIDEO_PROBE_OPTIONS,
} from '../lib/ffmpeg-input.js';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');

describe('ffmpeg input allowlists', () => {
  it('are ffmpeg -format_whitelist / -codec_whitelist pairs of exact names', () => {
    for (const options of [AUDIO_INPUT_OPTIONS, VIDEO_INPUT_OPTIONS, VIDEO_PROBE_OPTIONS]) {
      expect(options).toHaveLength(4);
      expect(options[0]).toBe('-format_whitelist');
      expect(options[2]).toBe('-codec_whitelist');
      expect(options[1]).toMatch(/^[a-z0-9_]+(,[a-z0-9_]+)*$/);
      expect(options[3]).toMatch(/^[a-z0-9_-]+(,[a-z0-9_-]+)*$/);
      expect(options[3].split(',')).not.toContain('magicyuv');
    }
  });

  it('never let a voice note open a picture decoder', () => {
    const codecs = AUDIO_INPUT_OPTIONS[3].split(',');
    expect(codecs.filter((c) => VIDEO_CODECS.includes(c))).toEqual([]);
    expect(codecs).toEqual(expect.arrayContaining(['aac', 'opus', 'vorbis', 'mp3']));
    expect(AUDIO_INPUT_OPTIONS[1].split(',')).toEqual(expect.arrayContaining(['mov', 'matroska', 'ogg', 'mp3', 'wav', 'caf']));
  });

  it('decode only what ffmpeg needs, and let ffprobe open subtitle and extra sound tracks', () => {
    expect(VIDEO_INPUT_OPTIONS[3].split(',')).toEqual([...VIDEO_CODECS, ...AUDIO_CODECS]);
    expect(VIDEO_PROBE_OPTIONS[3].split(',')).toEqual([...VIDEO_CODECS, ...AUDIO_CODECS, ...PROBE_ONLY_CODECS]);
    for (const extra of ['dca', 'mov_text', 'subrip']) expect(VIDEO_INPUT_OPTIONS[3].split(',')).not.toContain(extra);
  });

  // The unit tests check the arguments of today's callers. This catches a new
  // file that starts running ffmpeg or ffprobe without the lists.
  it('are imported by every file under lib/ that runs ffmpeg or ffprobe', () => {
    const spawners = [];
    const missing = [];
    for (const name of fs.readdirSync(LIB, { recursive: true })) {
      if (!String(name).endsWith('.js') || String(name) === 'ffmpeg-input.js') continue;
      const code = fs.readFileSync(path.join(LIB, String(name)), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      if (!/\(\s*['"](ffmpeg|ffprobe)['"]\s*,/.test(code)) continue;
      spawners.push(String(name));
      if (!/from '\.\/ffmpeg-input\.js'/.test(code)) missing.push(String(name));
    }
    expect(spawners).toEqual(expect.arrayContaining(['transcribe.js', 'video-frames.js']));
    expect(missing).toEqual([]);
  });
});
