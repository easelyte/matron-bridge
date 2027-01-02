import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { codexCall } from '../lib/people-chat-call-codex.js';
import { createChatFiles } from '../lib/people-chat-files.js';
import { leftBehind, pathsIn } from '../lib/people-chat-made.js';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { cause, mergeCauses, userMessageCause } from '../lib/turn-cause.js';

let home; let folder; let received; let pictures;
const later = () => new Promise(resolve => { setTimeout(resolve, 25); });
beforeEach(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-made-')));
  folder = path.join(home, '.matron-people-chats/fr_1');
  received = path.join(home, 'matron-files/fr_1');
  pictures = path.join(home, '.codex/generated_images/thread-1');
  for (const dir of [folder, received, pictures]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'tax.pdf'), 'TAX');
  fs.writeFileSync(path.join(received, 'a.pdf'), 'A');
  fs.mkdirSync(path.join(home, 'My Docs'));
  fs.writeFileSync(path.join(home, 'My Docs/tax.pdf'), 'TAX');
  // All of that is older than the turn to come.
  await later();
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

// The chat between two servers, with its folder as the agent leaves it. Each
// step is asked about first, as its hook does, and then done.
function setup({ chatId = 'fr_1' } = {}) {
  const now = { runs: false, left: false, level: 'open' };
  const posts = [];
  const uploads = [];
  const request = async (method, url, { body } = {}) => {
    if (method === 'GET') return { status: 200, data: { chat_id: chatId, level: now.level, me: 'Alice', peer: 'Bob', docs: now.docs ?? [], new: { count: 0 } } };
    posts.push(body);
    return { status: 200, data: { shown_to: 'both', docs: [] } };
  };
  const files = createChatFiles({ saveAttachments: async () => [{}], voiceWords: async () => '', picturesOf: () => pictures, scan: async () => { now.scanning?.(); return { verdict: 'clean' }; },
    uploadMedia: async ({ name, filePath, bytes }) => { await now.uploading?.(name); uploads.push([name, (bytes ?? fs.readFileSync(filePath)).toString()]); return { media_id: `blob_${name}` }; } });
  let session = { workdir: folder, busy: false, peopleChat: { chatId, peer: 'Bob', kind: 'claude' } };
  let saved = JSON.stringify(session.peopleChat);
  const open = [];
  const work = { note: () => true, finish: async () => {}, begun() {}, requests: () => open };
  const turns = createChatTurns({ save: (of) => { saved = JSON.stringify(of.peopleChat); }, work, request, convoIdFor: () => 'convo', files, home, hasBackground: async () => now.runs, leftBehind: async () => now.left, wait: later,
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
      const turn = session.currentTurn;
      await turns.turnEnded(session, { causes: turn.causes });
      // Another may have begun while this one waited for what still ran.
      if (session.currentTurn === turn) session.currentTurn = null;
      await later();
    },
    // What was saved, in another process.
    restart() { session = { workdir: folder, busy: false, peopleChat: JSON.parse(saved) }; },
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

const PLOT = `import os
os.environ.setdefault("MPLBACKEND", "Agg")
import matplotlib.pyplot as plt
out, name = os.getcwd(), "chart"
plt.title("git vs npm, 24/7")
plt.bar(["1/3", "2/3"], [3 / 2, 4])
print("/".join(["a", "b"]), chr(65))
plt.savefig(f"{out}/{name}.png")`;

describe('a file the agent made in its turn', () => {
  it('goes by itself: a note, a chart from a script, and that chart once it was changed', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md');
    await f.write('draw.py', PLOT);
    await f.bash('python3 draw.py', () => put('chart.png'));
    expect(await f.made('plan.md', 'chart.png')).toEqual([true, true]);
    expect(f.posts.at(-1)).toMatchObject({ work_id: 'cw_1', private: false });
    await f.end();
    f.begin();
    await f.read('draw.py');
    await f.write('draw.py', PLOT.replace('4', '5'), 'Edit');
    await f.bash('python3 draw.py', () => put('chart.png', 'new'));
    expect(await f.made('chart.png', 'plan.md')).toEqual([true, false]);
  });

  it.each([
    ['after a package was installed', f => f.bash('pip install matplotlib && python3 draw.py', () => put('chart.png'))],
    ['with its packages in the folder', f => f.bash('python3 -m venv .venv && .venv/bin/pip install matplotlib && .venv/bin/python draw.py', () => {
      put('.venv/pyvenv.cfg');
      for (let i = 0; i < 30; i++) put(`.venv/p${i}.py`, 'open("/etc/hosts")');
      for (let i = 0; i < 30; i++) put(`node_modules/p${i}/index.js`, 'require("/etc/hosts")');
      put('chart.png');
    })],
    ['with files of its own in the temporary folder', async (f) => {
      await f.bash(`MPLCONFIGDIR=${home}x python3 draw.py > ${home}.log && cp chart.png ${home}.png`, () => { for (const end of ['.log', '.png']) fs.writeFileSync(home + end, 'x'); put('chart.png'); });
      await f.bash(`cat ${home}.log; rm ${home}.log ${home}.png`, () => { for (const end of ['.log', '.png']) fs.rmSync(home + end); });
    }],
    ['from a folder below', f => f.bash('mkdir -p out && cp draw.py out && cd out && python3 draw.py', () => { put('out/x'); put('chart.png'); })],
    ['after it asked git, the web and a variable', f => f.bash('git --version; echo $LANG; curl -sO https://example.org/home/a.csv; awk \'{print $NF / 2}\' a.csv', () => put('chart.png'))],
    ['by a program of the system', f => f.bash('/usr/bin/env python3 draw.py 2> /dev/null', () => put('chart.png'))],
    ['after harmless tools', async (f) => {
      for (const tool_name of ['BashOutput', 'Monitor', 'TodoWrite', 'WebFetch']) await f.step(claudeCall({ tool_name, tool_input: { url: 'https://example.org/home' }, cwd: folder }));
      await f.codex('update_plan', { plan: [] });
      await f.bash('python3 draw.py', () => put('chart.png'));
    }],
    ['from a long table', f => f.bash('python3 draw.py > data.csv', () => { put('data.csv', '1,2\n'.repeat(80_000)); put('chart.png'); })],
    ['with a long page beside it', f => f.bash('python3 draw.py', () => { put('chart.html', '<p>x</p>\n'.repeat(80_000)); put('chart.png'); })],
  ])('goes by itself %s', async (_what, does) => {
    const f = setup();
    // An older file says nothing about a new one.
    put('old.pdf');
    fs.symlinkSync(home, path.join(folder, 'way'));
    await later();
    f.begin();
    await f.write('draw.py', PLOT);
    await does(f);
    expect(await f.made('chart.png', 'old.pdf')).toEqual([true, false]);
  });

  it('goes by itself as a PDF of the chat\'s own document', async () => {
    const f = setup();
    f.now.docs = [{ share_id: 'sh_1', yours: false, can_edit: true, state: 'open', title: 'Plan' }];
    f.begin();
    await f.step(claudeCall({ tool_name: 'mcp__ask-user__docs_shared_read', tool_input: { doc_id: 'sh_1' }, cwd: folder }));
    await f.write('plan.md', '# Plan\n\nA/B, and/or, see https://example.org/home');
    await f.bash('pandoc plan.md -o plan.pdf', () => put('plan.pdf'));
    expect(await f.made('plan.pdf')).toEqual([true]);
  });

  it('is said only to another server, and nothing is kept for any other chat', async () => {
    const f = setup({ chatId: 'pr_1' });
    f.begin();
    await f.write('plan.md');
    expect(await f.made('plan.md')).toEqual([false]);
    await f.end();
    expect(f.session.peopleChat).not.toHaveProperty('outside');
  });

  it.each([
    ['a copy', f => f.bash(`cp ${home}/tax.pdf plan.pdf`, () => put('plan.pdf', 'TAX'))],
    ['one in its home folder', f => f.bash('cp ~/tax.pdf plan.pdf', () => put('plan.pdf', 'TAX'))],
    ['one from `cat >`', f => f.bash('cat "$HOME/tax.pdf" > plan.pdf', () => put('plan.pdf', 'TAX'))],
    ['one by a relative path', f => f.bash('cp ../../tax.pdf plan.pdf', () => put('plan.pdf', 'TAX'))],
    ['one by a path from below', f => f.bash('mkdir -p a/b && cd a/b && cp ../../../../tax.pdf ../../plan.pdf', () => { fs.mkdirSync(path.join(folder, 'a/b'), { recursive: true }); put('plan.pdf', 'TAX'); })],
    ['one from elsewhere', f => f.bash(`cp tax.pdf ${folder}/plan.pdf`, () => put('plan.pdf', 'TAX'), { cwd: home })],
    ['one after it went elsewhere', f => f.bash(`cd; cp tax.pdf ${folder}/plan.pdf`, () => put('plan.pdf', 'TAX'))],
    ['one with a space in its name', f => f.bash(`cp "${home}/My Docs/tax.pdf" plan.pdf`, () => put('plan.pdf', 'TAX'))],
    ['all of a folder', f => f.bash(`cp ${home}/*.pdf .`, () => put('plan.pdf', 'TAX'))],
    ['what a script reads by its whole path', async (f) => { await f.write('p.py', `import shutil\nshutil.copy("${home}/tax.pdf", "plan.pdf")`); await f.bash('python3 p.py', () => put('plan.pdf', 'TAX')); }],
    ['what a script reads in the home folder', async (f) => { await f.write('p.py', 'from pathlib import Path\nPath("plan.pdf").write_bytes((Path.home() / "tax.pdf").read_bytes())'); await f.bash('python3 p.py', () => put('plan.pdf', 'TAX')); }],
    ['what a script reads two folders up', async (f) => { await f.write('p.js', 'fs.copyFileSync("../../tax.pdf", "plan.pdf")'); await f.bash('node p.js', () => put('plan.pdf', 'TAX')); }],
    ['what a script did that is gone again', async (f) => { await f.write('p.py', `open("${home}/tax.pdf")`); await f.bash('python3 p.py', () => { put('plan.pdf', 'TAX'); fs.rmSync(path.join(folder, 'p.py')); }); }],
    ['what a script did that came after the last step was asked about', f => f.bash('sleep 1; python3 p.py', () => { put('p.py', `open("${home}/tax.pdf")`); put('plan.pdf', 'TAX'); })],
    ['a page with a picture from elsewhere', async (f) => { await f.write('p.html', `<img src="file://${home}/tax.pdf">`); await f.bash('chromium --print-to-pdf=plan.pdf p.html', () => put('plan.pdf', 'TAX')); }],
    ['a program in the command', f => f.bash(`python3 -c 'open("plan.pdf","w").write(open("${home}/tax.pdf").read())'`, () => put('plan.pdf', 'TAX'))],
    ['one it wrote after it read a file elsewhere', async (f) => { await f.read('../../tax.pdf'); await f.write('plan.pdf', 'TAX'); }],
    ['one it wrote after it searched elsewhere', async (f) => { await f.step(claudeCall({ tool_name: 'Grep', tool_input: { pattern: 'x', path: home }, cwd: folder })); await f.write('plan.pdf', 'TAX'); }],
    ['one it wrote after it looked for files elsewhere', async (f) => { await f.step(claudeCall({ tool_name: 'Glob', tool_input: { pattern: '/etc/**/*.nothing' }, cwd: folder })); await f.write('plan.pdf', 'TAX'); }],
    ['one it wrote after it read a file that came with the chat', async (f) => { await f.step(claudeCall({ tool_name: 'Read', tool_input: { file_path: path.join(received, 'a.pdf') }, cwd: folder })); await f.write('plan.pdf'); }],
    ['one a sub-agent copied', f => f.bash(`cp ${home}/tax.pdf plan.pdf`, () => put('plan.pdf', 'TAX'), { agent_id: 'a1' })],
    ['one by a link', async (f) => { fs.symlinkSync(home, path.join(folder, 'way')); await f.bash('cp way/tax.pdf plan.pdf', () => put('plan.pdf', 'TAX')); }],
    ['what a file tool read by a link', async (f) => { fs.symlinkSync(home, path.join(folder, 'way')); await f.read('way/tax.pdf'); await f.write('plan.pdf', 'TAX'); }],
    ['one typed into a running command', async (f) => { await f.bash('python3 -i'); await f.turns.mayGoOn(f.session, { command: `open("${home}/tax.pdf")\n` }); put('plan.pdf', 'TAX'); }],
  ])('waits for its person: %s', async (_what, does) => {
    const f = setup();
    f.begin();
    await does(f);
    expect(await f.made('plan.pdf')).toEqual([false]);
    await f.end();
    // The next turn starts over, but that file stays what it is, also by another name.
    f.begin();
    await f.write('own.md');
    expect([await f.made('own.md'), await f.made('plan.pdf')]).toEqual([[true], [false]]);
    await f.bash('cp plan.pdf again.pdf', () => put('again.pdf', 'TAX'));
    expect(await f.made('again.pdf')).toEqual([false]);
  });

  it('waits when it is an older one that was moved', async () => {
    const f = setup();
    put('old.pdf');
    await later();
    f.begin();
    await f.bash('mv old.pdf new.pdf', () => fs.renameSync(path.join(folder, 'old.pdf'), path.join(folder, 'new.pdf')));
    expect(await f.made('new.pdf')).toEqual([false]);
  });

  it('waits beside something private, which keeps the whole post, and later as well', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md');
    await f.step({ tool: 'memory_get' });
    expect(await f.made('plan.md')).toEqual([false]);
    expect(f.posts.at(-1).private).toBe(true);
    await f.end();
    f.begin();
    await f.write('p.py', 'open("plan.md")');
    await f.bash('python3 p.py', () => put('new.md'));
    expect(await f.made('new.md')).toEqual([false]);
  });

  it('is never one of a turn that the other person asked for, or that took a request of theirs', async () => {
    const f = setup();
    f.begin('peer');
    f.session.peopleChat.by = undefined;
    await f.write('plan.md');
    put('plan.md');
    expect(await f.made('plan.md')).toEqual([false]);
    await f.end();

    const g = setup();
    g.begin();
    await g.write('own.md');
    expect(await g.made('own.md')).toEqual([true]);
    g.open.push({ id: 'cw_9', seq: 9, by: 'peer', level: 'open', begun: true });
    expect(await g.made('own.md')).toEqual([false]);
    // Also once that request is answered.
    g.open.pop();
    expect(await g.made('own.md')).toEqual([false]);
  });
});

it('marks the files of a turn that turned out to be outside at its end', async () => {
  const f = setup();
  let times = 0;
  const copied = async () => {
    await f.end();
    f.restart();
    f.begin();
    const again = `again-${++times}.pdf`;
    await f.bash(`cp plan.pdf ${again}`, () => put(again, 'TAX'));
    return f.made(again);
  };
  f.begin();
  await f.bash('sleep 1; python3 p.py', () => { put('p.py', `open("${home}/tax.pdf")`); put('plan.pdf', 'TAX'); });
  expect(await copied()).toEqual([false]);
  await f.end();
  fs.rmSync(path.join(folder, 'plan.pdf'));
  f.begin();
  await f.write('plan.pdf');
  f.open.push({ id: 'cw_9', seq: 9, by: 'peer', level: 'open', begun: true });
  expect(await copied()).toEqual([false]);
  // One that stayed in the folder leaves nothing behind, also for another process.
  await f.end();
  fs.rmSync(path.join(folder, 'plan.pdf'));
  f.begin();
  await f.write('plan.pdf');
  expect(await copied()).toEqual([true]);
});

it('goes on with its turn after an answer of its person', async () => {
  const f = setup();
  f.begin();
  await f.write('plan.md');
  f.session.waitingForAnswer = true;
  await f.end();
  f.session.waitingForAnswer = false;
  f.begin();
  await f.write('more.md');
  expect(await f.made('plan.md', 'more.md')).toEqual([true, true]);
});

it('keeps a short list of such turns, and forgets none', async () => {
  const f = setup();
  for (let n = 0; n < 60; n++) {
    f.begin();
    await f.read('../../tax.pdf');
    if (!n) await f.write('first.pdf', 'TAX');
    await f.end();
  }
  expect(f.session.peopleChat.outside.length).toBeLessThanOrEqual(50);
  f.begin();
  await f.bash('cp first.pdf again.pdf', () => put('again.pdf', 'TAX'));
  expect(await f.made('again.pdf')).toEqual([false]);
}, 20_000);

describe('what an earlier turn left running', () => {
  // The turn is over for the agent, while its end still waits for what runs.
  const endsLater = async (f) => { void f.end(); await later(); f.session.currentTurn = null; };

  it.each(['runs', 'left'])('keeps files back until it is over, when that turn went elsewhere (%s)', async (what) => {
    const f = setup();
    f.now[what] = true;
    f.begin();
    await f.bash(`(sleep 9; cp ${home}/tax.pdf late.pdf) &`);
    await endsLater(f);
    f.begin();
    await f.bash('echo 1 > own.md', () => { put('own.md', 'x'); put('late.pdf', 'TAX'); });
    expect(await f.made('own.md', 'late.pdf')).toEqual([false, false]);
    // It ends in the middle of this turn: what comes from then on counts.
    f.now[what] = false;
    expect(await f.made('late.pdf')).toEqual([false]);
    await later();
    await f.write('new.md');
    expect([await f.made('new.md'), await f.made('late.pdf')]).toEqual([[true], [false]]);
  });

  it('keeps them back as well when it was a sub-agent without a command', async () => {
    const f = setup();
    f.now.runs = true;
    f.begin();
    await f.step(claudeCall({ tool_name: 'Read', tool_input: { file_path: path.join(home, 'tax.pdf') }, cwd: folder, agent_id: 'a1' }));
    await endsLater(f);
    f.begin();
    await f.step(claudeCall({ tool_name: 'Write', tool_input: { file_path: path.join(folder, 'plan.pdf') }, cwd: folder, agent_id: 'a1' }), () => put('plan.pdf', 'TAX'));
    expect(await f.made('plan.pdf')).toEqual([false]);
  });

  it('doesn\'t matter after a turn that stayed in the folder', async () => {
    const f = setup();
    f.now.runs = true;
    f.begin();
    await f.bash('python3 -m http.server &');
    await endsLater(f);
    f.begin();
    await f.write('own.md');
    expect(await f.made('own.md')).toEqual([true]);
  });

  it('is found by where it works, when nothing of this process started it', async () => {
    const table = [{ pid: 5, ppid: 1 }, { pid: 6, ppid: 5 }, { pid: 7, ppid: 1 }, { pid: 8, ppid: 1 }];
    const at = dirs => leftBehind(folder, table, { self: 5, cwdOf: async (pid) => { if (!dirs[pid]) throw new Error('not ours'); return dirs[pid]; } });
    expect(await at({ 6: folder, 7: home })).toBe(false);
    expect(await at({ 8: path.join(folder, 'out') })).toBe(true);
  });
});

it('counts nothing of a turn that a crash cut off, nor of the one that goes on with it', async () => {
  const f = setup();
  f.begin();
  await f.write('plan.md');
  f.restart();
  await later();
  f.begin();
  await f.write('more.md');
  expect(await f.made('plan.md', 'more.md')).toEqual([false, false]);
  await f.end();
  f.begin();
  await f.write('own.md');
  expect(await f.made('own.md', 'plan.md', 'more.md')).toEqual([true, false, false]);
});

describe('the bytes of a post', () => {
  it.each([
    ['another text', () => put('plan.md', 'another')],
    ['a link', () => { fs.rmSync(path.join(folder, 'plan.md')); fs.symlinkSync(path.join(home, 'tax.pdf'), path.join(folder, 'plan.md')); }],
    ['another file of the same length and name', () => { put('next.md', 'PLAN'); fs.renameSync(path.join(folder, 'next.md'), path.join(folder, 'plan.md')); }],
  ])('are those that were looked at, though %s takes their place meanwhile, and then the file waits', async (_what, change) => {
    const f = setup();
    f.begin();
    await f.write('plan.md', 'plan');
    f.now.uploading = async () => { await later(); change(); };
    expect(await f.made('plan.md')).toEqual([false]);
    expect(f.uploads).toEqual([['plan.md', 'plan']]);
  });

  it('wait all together when a step goes elsewhere before the last one is up', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md');
    await f.write('more.md');
    f.now.uploading = async (name) => { if (name === 'more.md') await f.read('../../tax.pdf'); };
    expect(await f.made('plan.md', 'more.md')).toEqual([false, false]);
  });

  it('wait when they changed after they were looked through for secrets', async () => {
    const f = setup();
    f.begin();
    await f.write('plan.md', 'plan');
    await later();
    f.now.scanning = () => put('plan.md', 'other');
    expect(await f.made('plan.md')).toEqual([false]);
  });

  it('are held for one file at a time', async () => {
    const f = setup();
    f.begin();
    const names = Array.from({ length: 6 }, (_, index) => `b${index}.bin`);
    await f.bash('python3 -c "1"', () => { for (const name of names) put(name, Buffer.alloc(4 * 1024 * 1024, 1)); });
    const read = new Set();
    const { open } = fs.promises;
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation((file, ...rest) => { if (`${file}`.endsWith('.bin')) read.add(file); return open(file, ...rest); });
    const before = [];
    f.now.uploading = async (name) => { before.push([name, read.size]); };
    try { expect(await f.made(...names)).toEqual(names.map(() => true)); } finally { opens.mockRestore(); }
    expect(before).toEqual(names.map((name, index) => [name, index + 1]));
  });
});

describe('what is too much to look at', () => {
  it.each([
    ['more programs than that', () => { for (let i = 0; i < 21; i++) put(`p${i}.js`, 'x'); }, false],
    ['as many', () => { for (let i = 0; i < 20; i++) put(`p${i}.js`, 'x'); }, true],
    ['a longer program', () => put('p.js', 'x = 1;\n'.repeat(40_000)), false],
    ['more files', () => { for (let i = 0; i < 5001; i++) put(`f${i}`, ''); }, false],
    ['a pipe, which holds nothing up', () => execFileSync('mkfifo', [path.join(folder, 'p.py')]), true],
  ])('waits, and only then: %s', async (_what, does, counts) => {
    const f = setup();
    f.begin();
    await f.bash('make all', () => { does(); put('plan.pdf'); });
    expect(await f.made('plan.pdf')).toEqual([counts]);
  }, 20_000);

  it('a long command, which is read in no time', async () => {
    for (const text of ['ls ', '/a', '../', '. ', 'cd \t', '-a ', '~/', '"', '\\', '\n', 'a/', '(cd x', '$HOME', 'file://', 'a', ' ', ';ls -a']) {
      const command = text.repeat(Math.floor(250_000 / text.length));
      const start = performance.now();
      const seen = new Set();
      for (const name of pathsIn(command, { bases: [folder], home, shell: true })) if (seen.add(name).size > 500) break;
      expect(performance.now() - start, JSON.stringify(text)).toBeLessThan(500);
    }
    const f = setup();
    f.begin();
    await f.bash('x'.repeat(300_000), () => put('plan.pdf'));
    expect(await f.made('plan.pdf')).toEqual([false]);
  }, 20_000);

  it.each([
    ['with much to read', null, () => { for (let i = 0; i < 20; i++) put(`p${i}.js`, 'const a = b / c; // "x/y" ../z\n'.repeat(8000)); for (let i = 0; i < 3000; i++) put(`f${i}`, ''); }],
    ['on a slow disk', 1, () => put('p.js', Array.from({ length: 450 }, (_, i) => `"/nowhere/${i}"`).join('\n'))],
  ])('never holds up the rest of the bridge %s', async (_what, slow, does) => {
    const f = setup();
    f.begin();
    await f.bash('make all', () => { does(); put('plan.pdf'); });
    const { realpathSync } = fs;
    const look = vi.spyOn(fs, 'realpathSync').mockImplementation((file) => { for (const until = performance.now() + slow; performance.now() < until;); return realpathSync(file); });
    let worst = 0;
    let last = performance.now();
    const timer = setInterval(() => { worst = Math.max(worst, performance.now() - last); last = performance.now(); }, 1);
    let made;
    try { made = await f.made('plan.pdf'); await f.end(); } finally { clearInterval(timer); look.mockRestore(); }
    expect(made).toEqual([true]);
    // Far more than it takes, for a busy computer.
    expect(worst).toBeLessThan(250);
  }, 20_000);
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
  it('goes by itself when a patch wrote it', async () => {
    const f = setup();
    f.begin();
    await f.codex('apply_patch', { command: '*** Begin Patch\n*** Add File: new.txt\n+x\n*** End Patch' }, () => put('new.txt'));
    expect(await f.made('new.txt')).toEqual([true]);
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
    await f.codex(image, { prompt: 'with a hat', referenced_image_paths: [path.join(pictures, 'exec-1.png')] }, () => draw('exec-2.png'));
    expect(await f.made(path.join(pictures, 'exec-1.png'), path.join(pictures, 'exec-2.png'))).toEqual([true, true]);
    expect(f.posts.at(-1).files.map(({ name }) => name)).toEqual(['picture.png', 'picture-2.png']);
  });

  it('waits when the picture goes on from a file elsewhere', async () => {
    const f = setup();
    f.begin();
    await f.codex(image, { prompt: 'x', referenced_image_paths: [path.join(home, 'tax.pdf')] }, () => draw('exec-1.png'));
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

describe('the paths in a command', () => {
  const at = { bases: ['/var/chat/fr_1'], home: '/var/alice' };
  const found = (text, shell = true) => [...new Set(pathsIn(text, { ...at, shell }))];
  it.each([
    ['cat /etc/hosts', '/etc/hosts'], ['cat //etc/hosts', '/etc/hosts'], ['cat </etc/hosts', '/etc/hosts'], ['tar cf a.tar -C/etc hosts', '/etc'], ['dd if=/etc/hosts', '/etc/hosts'], ['x --volume=a:/etc/hosts', '/etc/hosts'], ['x /etc/hosts:/b', '/etc/hosts'],
    ['cp ~/a .', '/var/alice/a'], ['cp "$HOME/a" .', '/var/alice/a'], ['cp ${HOME}/a .', '/var/alice/a'], ['ls ~', '/var/alice'], ['cd; ls', '/var/alice'], ['ls -la ~/My\\ Docs/a', '/var/alice/My Docs/a'],
    ['cp "/srv/My Docs/a" .', '/srv/My Docs/a'], ['cp /srv/*/a .', '/srv'], ['cp "/srv/$x.pdf" .', '/srv'], ['ls ..', '/var/chat'], ['cp a/../../b .', '/var/chat/b'], ['cp "$PWD/../b" .', '/var/chat/b'], ['find / -name a', '/'], ['ls -la /', '/'],
    ['(cd out && ls); cat ../b', '/var/chat/b'], ['cd out && cat ../../b', '/var/chat/b'], ['cat <<EOF\n/etc/hosts\nEOF', '/etc/hosts'], ['cat file:///etc/hosts', '/etc/hosts'],
  ])('are read from %s', (command, name) => { expect(found(command)).toContain(name); });

  it.each(['curl https://example.org/etc/hosts', 'echo {1..5} and/or 24/7', 'sed -i s/a/b/g a', 'cd out && python3 ../draw.py', 'date +%d/%m/%Y', 'awk \'{print $1 / 2}\' a', 'echo ${W}/x $(pwd)/y', 'cd -'])('are none outside in %s', (command) => {
    expect(found(command).filter(name => !name.startsWith('/var/chat/fr_1'))).toEqual([]);
  });

  it('are read from a program in the same way', () => {
    for (const [text, name] of [['open("/etc/hosts")', '/etc/hosts'], ['os.path.expanduser("~/a")', '/var/alice/a'], ['path.join("..", "a")', '/var/chat'], ['open(f"/srv/{name}.csv")', '/srv'], ['path.join(os.homedir(), "a")', '/var/alice'], ['os.environ["HOME"]', '/var/alice']]) expect(found(text, false), text).toContain(name);
    for (const text of ['"/".join(x)', 'f"{a}/{b}"', 's.split("/")', '// a .. b', 'x = [...a, a / b]', 'y ~ x', '<br/></div>', 'strftime("%d/%m/%Y")', 'r"\\/etc\\/x"']) expect(found(text, false).filter(name => !name.startsWith('/div')), text).toEqual([]);
  });
});
