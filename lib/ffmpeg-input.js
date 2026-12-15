// What ffmpeg and ffprobe may open when they read a file a client sent: the
// options every such run puts in front of `-i` (or, for ffprobe, the input).
//
// They are ffmpeg's own allowlists. `-format_whitelist` names the demuxers it
// may use; `-codec_whitelist` names the decoders it may open, while probing as
// well as while decoding (finding a stream's parameters already decodes
// frames). A full ffmpeg build carries hundreds of decoders that nobody sends,
// and a crafted file can name any of them from inside an MP4, MOV or MKV:
// CVE-2026-8461, a heap overflow in the MagicYUV video decoder, was one. These
// lists keep such a decoder from ever being opened, whichever ffmpeg the box
// has (Homebrew's, a distribution's, or a cut-down build).
//
// What a caller sees: a file in a container off the list fails with "Format
// not on whitelist"; a stream ffmpeg has to decode, in a codec off the list,
// fails with "Error while opening decoder". A stream the run does not use (a
// picture track in a voice note read for its sound) is only reported, and the
// run goes on without it.
//
// ffprobe is different: it opens a decoder for EVERY stream and exits 1 when
// the list refuses one. So its list is wider: it also lets ffprobe open the
// sound codecs films and editors add that we never decode (DTS, TrueHD, WMA)
// and text subtitles and captions, so a screen recording or phone video with
// such a track is not refused for it. Bitmap subtitles (DVD and Blu-ray rips:
// pgssub, dvdsub, dvbsub, xsub) are left out of both lists on purpose: their
// decoders have a history of memory-safety bugs, and a video carrying one
// fails extraction and is delivered as the raw file instead.
//
// Names are ffmpeg's demuxer and decoder names (`ffmpeg -formats`,
// `ffmpeg -decoders`). A name the build lacks is ignored.

// MP4, MOV, M4V, M4A, 3GP (mov); MKV, WebM (matroska); MPEG program streams
// (mpeg): VIDEO_MIME_TO_EXT's containers.
export const VIDEO_FORMATS = Object.freeze(['mov', 'matroska', 'mpeg']);

// The video containers, then the plain sound files voice notes come in
// (transcribe.js's MIME_TO_EXT and a little more).
export const AUDIO_FORMATS = Object.freeze([
  ...VIDEO_FORMATS, 'ogg', 'wav', 'mp3', 'flac', 'aac', 'caf', 'amr', 'aiff',
]);

export const VIDEO_CODECS = Object.freeze([
  'h264', 'hevc', 'vp8', 'vp9', 'av1', 'libdav1d', 'libaom-av1',
  'mpeg4', 'msmpeg4v2', 'h263', 'h263p', 'mpeg1video', 'mpeg2video',
  'mjpeg', 'png', 'prores', 'dvvideo',
]);

export const AUDIO_CODECS = Object.freeze([
  'aac', 'aac_fixed', 'aac_latm', 'mp3', 'mp3float', 'mp2', 'mp2float',
  'opus', 'libopus', 'vorbis', 'libvorbis', 'flac', 'alac', 'ac3', 'ac3_fixed',
  'eac3', 'amrnb', 'amrwb', 'libopencore_amrnb', 'libopencore_amrwb', 'gsm',
  'gsm_ms', 'adpcm_ima_qt', 'adpcm_ima_wav', 'adpcm_ms', 'pcm_s8', 'pcm_u8',
  'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_s32be',
  'pcm_f32le', 'pcm_f32be', 'pcm_f64le', 'pcm_f64be', 'pcm_mulaw', 'pcm_alaw',
  'pcm_bluray', 'pcm_dvd',
]);

// ffprobe only: opened to read a stream's parameters, never decoded in full.
export const PROBE_ONLY_CODECS = Object.freeze([
  'dca', 'truehd', 'mlp', 'wmav1', 'wmav2', 'wmapro',
  'mov_text', 'srt', 'subrip', 'ass', 'ssa', 'webvtt', 'text', 'cc_dec',
]);

function options(formats, codecs) {
  return Object.freeze(['-format_whitelist', formats.join(','), '-codec_whitelist', codecs.join(',')]);
}

// A voice note, or a video read for its sound (-vn): sound decoders only, so a
// picture track is never decoded, not even while probing.
export const AUDIO_INPUT_OPTIONS = options(AUDIO_FORMATS, AUDIO_CODECS);

// A video read with ffmpeg for its frames.
export const VIDEO_INPUT_OPTIONS = options(VIDEO_FORMATS, [...VIDEO_CODECS, ...AUDIO_CODECS]);

// A video read with ffprobe.
export const VIDEO_PROBE_OPTIONS = options(VIDEO_FORMATS, [...VIDEO_CODECS, ...AUDIO_CODECS, ...PROBE_ONLY_CODECS]);
