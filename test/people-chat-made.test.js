import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { codexCall } from '../lib/people-chat-call-codex.js';
import { createChatFiles } from '../lib/people-chat-files.js';
import { reachesOut } from '../lib/people-chat-made.js';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { cause, mergeCauses, userMessageCause } from '../lib/turn-cause.js';

let home; let folder; let received; let pictures;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-made-')));
  folder = path.join(home, '.matron-people-chats/fr_1');
  received = path.join(home, 'matron-files/fr_1');
  pictures = path.join(home, '.codex/generated_images/thread-1');
  for (const dir of [folder, received, pictures]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'tax.pdf'), 'TAX');
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

// The chat between two servers, with its folder as the agent leaves it. Each
// step is asked about first, as its hook does, and then done.
function setup({ chatId = 'fr_1', runs = false } = {}) {
  const now = { runs, level: 'open' };
  const posts = [];
  const uploads = [];
  const request = async (method, url, { body } = {}) => {
    if (method === 'GET') return { status: 200, data: { chat_id: chatId, level: now.level, me: 'Alice', peer: 'Bob', docs: [], new: { count: 0 } } };
    posts.push(body);
    return { status: 200, data: { shown_to: 'both', docs: [] } };
  };
  const files = createChatFiles({ saveAttachments: async () => [{}], voiceWords: async () => '', picturesOf: () => pictures, scan: async () => { now.scanning?.(); return { verdict: 'clean' }; },
    uploadMedia: async ({ name, filePath, bytes }) => { await now.uploading?.(); uploads.push([name, (bytes ?? fs.readFileSync(filePath)).toString()]); return { media_id: `blob_${name}` }; } });
  let session = { workdir: folder, busy: false, peopleChat: { chatId, peer: 'Bob', kind: 'claude' } };
  const open = [];
  const work = { note: () => true, finish: async () => {}, begun() {}, requests: () => open };
  const turns = createChatTurns({ work, request, convoIdFor: () => 'convo', files, home, hasBackground: async () => now.runs, wait: async () => {},
    ownFolders: () => [folder, received, pictures], placeOf: () => ({ folder, received, pictures }) });
  let seq = 0;
  const f = {
    now, posts, uploads, turns, open,
    get session() { return session; },
    begin(by = 'me') {
      const causes = mergeCauses([by === 'me' ? userMessageCause('convo', ++seq) : cause('other', `convo:${++seq}`)]);
      open.splice(0, open.length, { id: `cw_${seq}`, seq, by, level: now.level, begun: true });
      turns.turnBegins(session, [causes]);
      Object.assign(session, { busy: true, currentTurn: { causes } });
    },
    async end() {
      session.busy = false;
      await turns.turnEnded(session, { causes: session.currentTurn.causes });
      session.currentTurn = null;
      await new Promise(resolve => { setTimeout(resolve, 5); });
    },
    // What was saved, in another process.
    restart() { session = { workdir: folder, busy: false, peopleChat: JSON.parse(JSON.stringify(session.peopleChat)) }; },
    async step(call, does = () => {}) { const { decision } = await turns.check(session, call); if (decision !== 'deny') does(); return decision; },
    bash: (command, does, more = {}) => f.step(claudeCall({ tool_name: 'Bash', tool_input: { command }, cwd: folder, ...more }), does),
    read: (name, tool_name = 'Read') => f.step(claudeCall({ tool_name, tool_input: { file_path: path.resolve(folder, name) }, cwd: folder })),
    write: (name, text = name, tool_name = 'Write') => f.step(claudeCall({ tool_name, tool_input: { file_path: path.resolve(folder, name) }, cwd: folder }), () => put(name, text)),
    codex: (tool_name, tool_input, does) => f.step(codexCall({ tool_name, tool_input, cwd: folder }), does),
    // Whether each of these went as made in this turn.
    async made(...names) {
      const { status, body } = await turns.tool(session, '/chat-post', { text: 'Here.', files: names });
      expect(body).toMatchObject({ message: expect.any(String) });
      expect(status).toBe(200);
      return posts.at(-1).files.map(file => file.made === true);
    },
  };
  return f;
}
const put = (name, text = name) => { const file = path.resolve(folder, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

describe('a file the agent made in its turn', () => {
  it('goes as one when a file tool wrote it, and when a command did that reached for nothing else', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md');
    expect(await f.made('plan.md')).toEqual([true]);
    expect(f.posts.at(-1)).toMatchObject({ work_id: 'cw_1', private: false });
    await f.write('draw.py', 'from PIL import Image\nImage.new("RGB", (8, 8)).save("cat.png")');
    await f.bash('python3 draw.py && mkdir -p out && convert cat.png out/cat.jpg', () => { put('cat.png'); put('out/cat.jpg'); });
    expect(await f.made('cat.png', 'out/cat.jpg', 'plan.md')).toEqual([true, true, true]);
  });

  it('may hold what it found on the web, as the words of a post may', async () => {
    const f = setup();
    f.begin();
    await f.step(claudeCall({ tool_name: 'WebSearch', tool_input: { query: 'cats' }, cwd: folder }));
    await f.step(claudeCall({ tool_name: 'WebFetch', tool_input: { url: 'https://example.org/cats' }, cwd: folder }));
    await f.write('cats.md');
    expect(await f.made('cats.md')).toEqual([true]);
  });

  it('is said only to another server', async () => {
    const f = setup({ chatId: 'pr_1' });
    f.begin();
    await f.write('plan.md');
    expect(await f.made('plan.md')).toEqual([false]);
  });

  it('is none that was there before, that nobody was asked about, or that came with the chat', async () => {
    const f = setup();
    put('old.pdf');
    fs.writeFileSync(path.join(received, 'photo.jpg'), 'PHOTO');
    f.begin();
    await f.write('new.md');
    put('from-nowhere.txt');
    expect(await f.made('old.pdf', 'from-nowhere.txt', 'new.md')).toEqual([false, false, true]);
  });

  it.each([
    ['a copy of a file from elsewhere', f => f.bash(`cp ${home}/tax.pdf plan.pdf`, () => put('plan.pdf', 'TAX'))],
    ['one in its home folder', f => f.bash('cp ~/tax.pdf plan.pdf', () => put('plan.pdf', 'TAX'))],
    ['one by a relative path', f => f.bash('cp ../../tax.pdf plan.pdf', () => put('plan.pdf', 'TAX'))],
    ['one from a command that ran elsewhere', f => f.bash(`cp tax.pdf ${folder}/plan.pdf`, () => put('plan.pdf', 'TAX'), { cwd: home })],
    ['what a program in the folder reads there', async (f) => { await f.write('p.py', `import shutil\nshutil.copy("${home}/tax.pdf", "plan.pdf")`); await f.bash('python3 p.py', () => put('plan.pdf', 'TAX')); }],
    ['what a program does that was written only afterwards', async (f) => { await f.bash('sleep 1; python3 p.py', () => put('plan.pdf', 'TAX')); await f.write('p.py', `open("${home}/tax.pdf")`); }],
    ['one from `cat >`', f => f.bash('cat ~/.ssh/id_ed25519 > plan.pdf', () => put('plan.pdf', 'KEY'))],
    ['what a program writes that reads a key at home', async (f) => { await f.write('r.py', 'from pathlib import Path\nkey = (Path.home() / ".ssh" / "id_ed25519").read_text()\nopen("plan.pdf", "w").write(key)'); await f.bash('python3 r.py', () => put('plan.pdf', 'KEY')); }],
    ['what a program writes that reads it by a whole path', async (f) => { await f.write('r.js', `const fs = require('fs'); fs.writeFileSync('plan.pdf', fs.readFileSync('${home}/.ssh/id_ed25519'));`); await f.bash('node r.js', () => put('plan.pdf', 'KEY')); }],
    ['what a program did that is gone again', async (f) => { await f.write('p.py', `open("${home}/tax.pdf")`); await f.bash('python3 p.py', () => { put('plan.pdf', 'TAX'); fs.rmSync(path.join(folder, 'p.py')); }); }],
    ['what a program did that is too long to read', async (f) => { await f.write('p.py', `${'#\n'.repeat(200_000)}open("x")`); await f.bash('python3 p.py', () => put('plan.pdf')); fs.rmSync(path.join(folder, 'p.py')); }],
    ['what a program did that was a link', async (f) => { fs.writeFileSync(path.join(home, 'p.py'), 'x'); await f.bash('python3 p.py', () => put('plan.pdf')); fs.symlinkSync(path.join(home, 'p.py'), path.join(folder, 'p.py')); }],
    ['one from a program in the command', f => f.bash(`python3 -c 'open("plan.pdf","w").write(open("${home}/tax.pdf").read())'`, () => put('plan.pdf', 'TAX'))],
    ['a copy of a link the turn made', async (f) => { await f.bash(`ln -s ${home}/tax.pdf way.pdf`, () => fs.symlinkSync(path.join(home, 'tax.pdf'), path.join(folder, 'way.pdf'))); await f.bash('cp way.pdf plan.pdf', () => put('plan.pdf', 'TAX')); }],
    ['a download', f => f.bash('curl -o plan.pdf https://example.org/plan.pdf', () => put('plan.pdf'))],
    ['one it wrote after it read a file from elsewhere', async (f) => { await f.read('../../tax.pdf'); await f.write('plan.pdf', 'TAX'); }],
    ['one it wrote after a command read one', async (f) => { await f.bash(`cat ${home}/tax.pdf`); await f.write('plan.pdf', 'TAX'); }],
    ['one it wrote after it read a file that came with the chat', async (f) => { await f.step(claudeCall({ tool_name: 'Read', tool_input: { file_path: path.join(received, 'a.pdf') }, cwd: folder })); await f.write('plan.pdf'); }],
    ['one it wrote after a tool the bridge doesn\'t know', async (f) => { await f.step(claudeCall({ tool_name: 'NewTool', tool_input: {}, cwd: folder })); await f.write('plan.pdf'); }],
    ['one a sub-agent copied', f => f.bash(`cp ${home}/tax.pdf plan.pdf`, () => put('plan.pdf', 'TAX'), { agent_id: 'a1' })],
    ['one that a link leads to', async (f) => { fs.symlinkSync(home, path.join(folder, 'way')); await f.bash('cp way/tax.pdf plan.pdf', () => put('plan.pdf', 'TAX')); }],
  ])('is not %s', async (_what, does) => {
    const f = setup();
    f.begin();
    await does(f);
    expect(await f.made('plan.pdf')).toEqual([false]);
    // The next turn starts over, but can't pass that file on as its own.
    await f.end();
    f.begin();
    await f.write('own.md');
    expect(await f.made('own.md', 'plan.pdf')).toEqual([true, false]);
    await f.bash('cp plan.pdf again.pdf', () => put('again.pdf', 'TAX'));
    expect(await f.made('again.pdf')).toEqual([false]);
  });

  it('doesn\'t count beside something private, which keeps the whole post', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md');
    await f.step({ tool: 'memory_get' });
    expect(await f.made('plan.md')).toEqual([false]);
    expect(f.posts.at(-1).private).toBe(true);
    await f.end();
    f.begin();
    await f.write('plan.md', 'more', 'Edit');
    expect(await f.made('plan.md')).toEqual([false]);
  });

  it('may go on from what an earlier turn made, also after a restart, but is not that one itself', async () => {
    const f = setup();
    f.begin();
    await f.write('draw.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await f.end();
    f.restart();
    f.begin();
    expect(await f.made('draw.svg')).toEqual([false]);
    await f.read('draw.svg');
    await f.bash('rsvg-convert draw.svg -o draw.png', () => put('draw.png'));
    expect(await f.made('draw.png', 'draw.svg')).toEqual([true, false]);
    await f.write('draw.svg', '<svg/>', 'Edit');
    expect(await f.made('draw.png', 'draw.svg')).toEqual([true, true]);
  });

  it('is none while a turn that read something elsewhere may still write here', async () => {
    const f = setup({ runs: true });
    f.begin();
    await f.bash(`sleep 9; cp ${home}/tax.pdf plan.pdf &`);
    await f.end();
    f.begin();
    await f.bash('echo hello > own.md', () => { put('own.md'); put('plan.pdf', 'TAX'); });
    expect(await f.made('own.md', 'plan.pdf')).toEqual([false, false]);
    await f.end();
    f.now.runs = false;
    f.begin();
    await f.bash(`ls ${home}`);
    await f.end();
    f.begin();
    await f.write('new.md');
    expect(await f.made('new.md')).toEqual([true]);
    // What came while that ran stays unknown, also when it is written anew.
    await f.write('own.md', 'again');
    expect(await f.made('own.md')).toEqual([false]);
  });

  it.each([
    ['another text', () => put('plan.md', 'another')],
    ['a link', () => { fs.rmSync(path.join(folder, 'plan.md')); fs.symlinkSync(path.join(home, 'tax.pdf'), path.join(folder, 'plan.md')); }],
    ['another file of the same length and name', () => { put('next.md', 'PLAN'); fs.renameSync(path.join(folder, 'next.md'), path.join(folder, 'plan.md')); }],
  ])('is what was looked at, which goes up though %s takes its place meanwhile, and then isn\'t made', async (_what, change) => {
    const f = setup();
    f.begin();
    await f.write('plan.md', 'plan');
    f.now.uploading = async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); change(); };
    expect(await f.made('plan.md')).toEqual([false]);
    expect(f.uploads).toEqual([['plan.md', 'plan']]);
  });

  it('isn\'t held up by a pipe among the programs', async () => {
    const f = setup();
    f.begin();
    await f.bash('echo x > plan.md', () => { put('plan.md'); execFileSync('mkfifo', [path.join(folder, 'p.py')]); });
    expect(await f.made('plan.md')).toEqual([true]);
  });

  it('goes up as it was before it was looked through for secrets', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md', 'plan');
    f.now.scanning = () => put('plan.md', 'other');
    expect(await f.made('plan.md')).toEqual([false]);
    expect(f.uploads).toEqual([['plan.md', 'plan']]);
  });

  it('is never one of a turn that the other person asked for, or that took a request of theirs', async () => {
    const f = setup();
    f.begin('peer');
    // Nothing that such a turn may do writes one. This stands for a way around that.
    await f.bash('echo x > plan.md');
    f.session.peopleChat.by = undefined;
    await f.turns.check(f.session, claudeCall({ tool_name: 'Write', tool_input: { file_path: path.join(folder, 'plan.md') }, cwd: folder }));
    put('plan.md');
    expect(await f.made('plan.md')).toEqual([false]);
    await f.end();

    const g = setup();
    g.begin();
    await g.write('own.md');
    expect(await g.made('own.md')).toEqual([true]);
    g.open.push({ id: 'cw_9', seq: 9, by: 'peer', level: 'open', begun: true });
    await g.write('next.md');
    expect(await g.made('own.md', 'next.md')).toEqual([false, false]);
    // Also once that request is answered.
    g.open.pop();
    expect(await g.made('own.md', 'next.md')).toEqual([false, false]);
  });
});

describe('a link', () => {
  it.each([['a symbolic one', fs.symlinkSync], ['a second name', fs.linkSync]])('never goes into the chat as a file: %s', async (_what, link) => {
    const f = setup();
    f.begin();
    await f.bash(`ln ${home}/tax.pdf plan.pdf`, () => link(path.join(home, 'tax.pdf'), path.join(folder, 'plan.pdf')));
    const { body } = await f.turns.tool(f.session, '/chat-post', { text: 'Here.', files: ['plan.pdf'] });
    expect(body.error).toContain('Nothing was posted');
    expect(f.uploads).toEqual([]);
  });
});

describe('a file of Codex', () => {
  const image = 'image_genimagegen';
  const draw = (name) => fs.writeFileSync(path.join(pictures, name), 'PNG');
  it('counts when a patch wrote it, and not when that changed one from elsewhere', async () => {
    const f = setup();
    put('old.txt');
    f.begin();
    await f.codex('apply_patch', { command: '*** Begin Patch\n*** Add File: new.txt\n+x\n*** End Patch' }, () => put('new.txt'));
    expect(await f.made('new.txt')).toEqual([true]);
    await f.codex('apply_patch', { command: '*** Begin Patch\n*** Update File: old.txt\n@@\n+x\n*** End Patch' }, () => put('old.txt', 'x'));
    expect(await f.made('old.txt')).toEqual([false]);
  });

  it('may be a picture it drew, from where that was saved, under a name for people', async () => {
    const f = setup();
    // Codex makes that folder with the first one.
    fs.rmdirSync(pictures);
    f.begin();
    await f.codex(image, { prompt: 'a cat' }, () => { fs.mkdirSync(pictures); draw('exec-1.png'); });
    expect(await f.made(path.join(pictures, 'exec-1.png'))).toEqual([true]);
    expect(f.posts.at(-1)).toMatchObject({ private: false, files: [{ name: 'picture.png' }] });
    await f.bash(`cp ${pictures}/exec-1.png cat.png`, () => put('cat.png'));
    expect(await f.made('cat.png')).toEqual([true]);
    expect(f.posts.at(-1).private).toBe(false);
    await f.codex(image, { prompt: 'with a hat', referenced_image_paths: [path.join(pictures, 'exec-1.png')] }, () => draw('exec-2.png'));
    expect(await f.made(path.join(pictures, 'exec-1.png'), path.join(pictures, 'exec-2.png'))).toEqual([true, true]);
    expect(f.posts.at(-1).files.map(({ name }) => name)).toEqual(['picture.png', 'picture-2.png']);
  });

  it.each([
    ['a file from elsewhere', () => ({ referenced_image_paths: [path.join(home, 'tax.pdf')] })],
    ['a picture of the chat it doesn\'t name', () => ({ num_last_images_to_include: 1 })],
  ])('is not made when the picture goes on from %s', async (_what, more) => {
    const f = setup();
    f.begin();
    await f.codex(image, { prompt: 'x', ...more() }, () => draw('exec-1.png'));
    expect(await f.made(path.join(pictures, 'exec-1.png'))).toEqual([false]);
  });

  it('is no other file of Codex\'s own folder', async () => {
    const f = setup();
    fs.writeFileSync(path.join(home, '.codex/notes.png'), 'x');
    fs.symlinkSync(path.join(home, 'tax.pdf'), path.join(pictures, 'way.png'));
    f.begin();
    for (const name of [path.join(home, '.codex/notes.png'), path.join(pictures, 'way.png')]) await expect(f.made(name)).rejects.toThrow();
    expect(f.uploads).toEqual([]);
  });
});

describe('what a command reaches for', () => {
  const at = { roots: ['/srv-chat/fr_1'], home: '/var/alice' };
  it.each([
    'python3 draw.py', 'pandoc plan.md -o plan.docx 2>/dev/null', '/usr/bin/env python3 draw.py', 'cd /srv-chat/fr_1 && ls', 'for i in 1 2; do echo $i >> a.txt; done', 'NAME=cat; echo "$NAME" > cat.txt',
    'cat > a.html <<EOF\n<div style="width: 1px"></div>\n<a href="https://example.org/home">x</a>\nEOF', 'python3 - <<EOF\nw = 10 / 2\nprint(f"{w}/cat.png")\nEOF',
  ])('is nothing outside the folder: %s', (command) => { expect(reachesOut(command, { ...at, shell: true })).toBe(false); });

  it.each([
    'cat /etc/hosts', 'cp ~/a .', 'cp "$HOME/a" .', 'cp ${HOME}/a .', 'cp $OTHER/a .', 'cd; cp a b', 'cd - && ls', 'ls ..', 'cp ../a .', 'cp a/../../b .', 'find / -name a', 'cat //etc/hosts', 'cat </etc/hosts', 'cat /et*/hosts', 'cat /*/hosts',
    'tar cf a.tar -C/etc hosts', 'curl https://example.org', 'echo a | ssh box', 'git show HEAD:a > b', 'echo L2V0Yw== | base64 -d', 'eval "$a"', 'printf "\\x2fetc"', 'node -e "fetch(u)"', 'python3 -c "import os; os.environ"', 'pip install x',
  ])('may be something: %s', (command) => { expect(reachesOut(command, { ...at, shell: true })).toBe(true); });

  it('is nothing for a script that draws', () => {
    for (const text of [
      '#!/usr/bin/env python3\nimport matplotlib\nmatplotlib.use("Agg")\nimport matplotlib.pyplot as plt\nfrom datetime import date\n# sales / month\nfig, ax = plt.subplots(figsize=(8, 4.5))\nax.bar(["1/3", "2/3"], [3 / 2, 4])\nax.set_ylabel("km/h")\nax.set_title(date.today().strftime("%d/%m/%Y"))\nfig.savefig("chart.png", dpi=150)',
      'from PIL import Image, ImageDraw, ImageFont\nfont = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 24)\nimg = Image.new("RGB", (400, 200), "white")\nImageDraw.Draw(img).text((10, 10), "Hi!", font=font)\nimg.save("out/card.png")',
      'import { writeFileSync } from "node:fs";\nconst bars = [1, 2].map((v, i) => `<rect x="${i * 20}" height="${v}"/>`).join("");\nwriteFileSync("chart.svg", `<svg xmlns="http://www.w3.org/2000/svg">${bars}</svg>`);',
    ]) expect(reachesOut(text, at), text).toBe(false);
  });

  it('is read from a program in the same way', () => {
    for (const text of ['#!/usr/bin/env python3\n// a comment\nopen("a.txt")', '/* a note */\nconst part = a / b;', 'os.path.join("out", "a.png")']) expect(reachesOut(text, at), text).toBe(false);
    for (const text of ['open("/etc/hosts")', 'open("/" + "etc")', 'os.path.expanduser("x")', 'subprocess.run(["curl", u])', 'import requests', 'b64decode(x)', 'require("os").homedir()', '<image href="file:///etc/hosts"/>']) expect(reachesOut(text, at), text).toBe(true);
  });
});
