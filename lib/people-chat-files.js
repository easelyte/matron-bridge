// Files in a people chat, for the session behind it: those that come with a
// request or that the agent fetches, and those it posts. A name the other
// person chose never decides what a file is called here.
import { VOICE_NOTE_PREFIX } from './journal-media.js';
import { quotedTitle, quoteLines, visibleText } from './people-chat-text.js';
import { scanFile } from './secret-scan.js';
import { checkLocalUpload, classifyContentType } from './send-attachment.js';

const FILES_MAX = 10;
const NAME_MAX = 100;
// Names an agent, or a tool of one, could take for instructions.
const INSTRUCTIONS = /^(?:claude|agents?|gemini|matron|memory|skill|copilot-instructions)\b/i;
const isAudio = ({ mime }) => typeof mime === 'string' && mime.startsWith('audio/');
const refused = (status, error) => ({ refused: { status, body: { error } } });

export function safeFileName(name) {
  const last = visibleText(name).normalize('NFC').split(/[\\/]/).at(-1);
  const plain = last.replace(/[^\p{L}\p{M}\p{N}._()-]+/gu, '_').replace(/^[._]+/, '');
  const [, stem, ext] = /^(.*?)(\.[A-Za-z0-9]{1,10})?$/su.exec(plain);
  const short = `${[...stem].slice(0, NAME_MAX).join('') || 'file'}${ext ?? ''}`;
  return INSTRUCTIONS.test(short) ? `file-${short}` : short;
}

// `saveAttachments` and `voiceWords` are the ways of any chat; `uploadMedia`
// is the publisher's.
export function createChatFiles({ saveAttachments, voiceWords, uploadMedia, check = checkLocalUpload, scan = scanFile }) {
  let noteSaved = () => {};
  // The path a file of the chat was saved at, or null.
  async function save(session, { blob_ref, name }) {
    const [saved] = await saveAttachments(session, [{ blob_ref, name: safeFileName(name) }]);
    if (saved.path) noteSaved(session, saved.path);
    return saved.path ?? null;
  }
  const words = async (file) => { try { return isAudio(file) ? await voiceWords(file.blob_ref, file.mime) : ''; } catch { return ''; } };

  async function describe(session, file, quoted) {
    const said = await words(file);
    if (said) return quoted ? `${VOICE_NOTE_PREFIX}\n${quoteLines(said)}` : `${VOICE_NOTE_PREFIX} ${said}`;
    const path = await save(session, file);
    return `File ${quotedTitle(file.name)}: ${path ? `saved as ${path}` : 'could not be fetched'}${isAudio(file) ? ' (a recording without words that could be read)' : ''}`;
  }

  return {
    save, words,
    // `note(session, path)` hears of every file the bridge wrote.
    onSaved(note) { noteSaved = note; },
    // What the turn says about the files that came with a request. `quoted`
    // when the other person sent them.
    async receive(session, files, { quoted = false } = {}) {
      const list = (Array.isArray(files) ? files : []).filter(file => typeof file?.blob_ref === 'string').slice(0, FILES_MAX);
      return Promise.all(list.map(file => describe(session, file, quoted)));
    },
    // The files of a post: only from the chat's folder or its downloads.
    async find(session, paths) {
      if (!Array.isArray(paths) || paths.length > FILES_MAX || !paths.every(path => typeof path === 'string' && path)) return refused(400, `files takes up to ${FILES_MAX} paths.`);
      const found = await Promise.all(paths.map(reqPath => check({ session, reqPath })));
      const bad = found.find(file => !file.ok);
      if (bad) return refused(bad.status, `Nothing was posted. ${bad.body.error} Only files in your folder or this chat's downloads can go in the chat: put a copy there.`);
      return { files: found };
    },
    // The name of the first one that looks like it holds a secret, or null.
    async withSecret(files) {
      for (const { realTarget, name } of files) if ((await scan(realTarget)).verdict === 'flagged') return name;
      return null;
    },
    async upload(files, nameOf) {
      const sent = [];
      for (const { realTarget, name } of files) {
        const shown = nameOf(name);
        const media = await uploadMedia({ filePath: realTarget, contentType: classifyContentType(name).contentType, name: shown });
        if (!media) return refused(502, `Nothing was posted: ${quotedTitle(shown)} could not be uploaded. Try again.`);
        sent.push({ blob_ref: media.media_id, name: shown });
      }
      return { files: sent };
    },
  };
}
