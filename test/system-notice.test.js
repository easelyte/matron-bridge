import { describe, it, expect } from 'vitest';
import {
  noticeMeta, consentNoticeMeta, unseenNoticeMeta, roomNoticeMeta, controlNoticeKind, splitLeadingIcon, NOTICE_SUMMARY_MAX,
  QUEUE_EVENTS, RESUME_EVENTS, RESUME_CAUSES, COMPACT_EVENTS, RESTART_EVENTS, NOTICE_KINDS, NEVER_SILENT_BY_ALL, parseSilentNoticeKinds, isSilentNotice,
  DISPLAY_MODES, DISPLAY_MODE_SILENT_KINDS, displayModeOf, silentKindsForMode, createSilentNotices, displayModeNoticesEnabled,
} from '../lib/system-notice.js';
import { readFileSync } from 'node:fs';
import { formatConsentNudge } from '../lib/consent-tools.js';

describe('splitLeadingIcon', () => {
  it('lifts a leading emoji off the first line', () => {
    expect(splitLeadingIcon('🔔 Routine sweep: morning check')).toEqual({ icon: '🔔', rest: 'Routine sweep: morning check' });
    expect(splitLeadingIcon('🗜️ Compacting this session now')).toEqual({ icon: '🗜️', rest: 'Compacting this session now' });
  });
  it('leaves plain text alone and reads only the first non-empty line', () => {
    expect(splitLeadingIcon('\nplain words\nmore')).toEqual({ icon: null, rest: 'plain words' });
  });
});

describe('noticeMeta', () => {
  it('tags a one-line notice with its own icon', () => {
    expect(noticeMeta('routine', '🔔 Routine sweep: morning check once this turn finishes'))
      .toEqual({ kind: 'routine', icon: '🔔', summary: 'Routine sweep: morning check once this turn finishes' });
  });
  it('falls back to the kind icon and caps the summary to one line', () => {
    const m = noticeMeta('spawn', `Spawn started ${'x'.repeat(300)}\nsecond line`);
    expect(m.icon).toBe('🚀');
    expect(m.summary.length).toBeLessThanOrEqual(NOTICE_SUMMARY_MAX);
    expect(m.summary).not.toContain('\n');
  });
  it('returns null for an empty notice', () => {
    expect(noticeMeta('control', '   ')).toBeNull();
  });
});

describe('queue and resume notice fields', () => {
  it('accepts each frozen queue event and a positive safe count on queue notices', () => {
    expect(Object.isFrozen(QUEUE_EVENTS)).toBe(true);
    expect(QUEUE_EVENTS).toEqual(['queued', 'sending', 'delivered']);
    for (const queueEvent of QUEUE_EVENTS) {
      expect(noticeMeta('queue', 'x', { queueEvent, queueCount: Number.MAX_SAFE_INTEGER }))
        .toMatchObject({ queue_event: queueEvent, queue_count: Number.MAX_SAFE_INTEGER });
    }
  });

  it('validates queue events and counts independently', () => {
    for (const queueEvent of ['failed', 'Queued', null, ['queued']]) {
      const m = noticeMeta('queue', 'x', { queueEvent, queueCount: 2 });
      expect(m).not.toHaveProperty('queue_event');
      expect(m.queue_count).toBe(2);
    }
    for (const queueCount of [0, -1, 1.5, '2', true, null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const m = noticeMeta('queue', 'x', { queueEvent: 'sending', queueCount });
      expect(m).not.toHaveProperty('queue_count');
      expect(m.queue_event).toBe('sending');
    }
  });

  it('accepts each frozen resume event and provides the resume icon', () => {
    expect(Object.isFrozen(RESUME_EVENTS)).toBe(true);
    expect(RESUME_EVENTS).toEqual(['resuming', 'resumed', 'failed']);
    for (const resumeEvent of RESUME_EVENTS) {
      expect(noticeMeta('resume', 'x', { resumeEvent })).toEqual({
        kind: 'resume', summary: 'x', icon: '⏳', resume_event: resumeEvent,
      });
    }
    for (const resumeEvent of ['sending', 'Resumed', null, ['failed']]) {
      expect(noticeMeta('resume', 'x', { resumeEvent })).not.toHaveProperty('resume_event');
    }
  });

  it('omits queue and resume fields on other kinds', () => {
    for (const kind of NOTICE_KINDS) {
      const m = noticeMeta(kind, 'x', { queueEvent: 'queued', queueCount: 2, resumeEvent: 'resuming' });
      if (kind !== 'queue') {
        expect(m).not.toHaveProperty('queue_event');
        expect(m).not.toHaveProperty('queue_count');
      }
      if (kind !== 'resume') expect(m).not.toHaveProperty('resume_event');
    }
  });

  it('emits failed on any notice kind only for the boolean true', () => {
    for (const kind of [...NOTICE_KINDS, 'error']) {
      expect(noticeMeta(kind, 'x', { failed: true }).failed).toBe(true);
      for (const failed of [undefined, false, null, 0, 1, 'true', [], {}]) {
        expect(noticeMeta(kind, 'x', { failed })).not.toHaveProperty('failed');
      }
    }
  });
});

describe('wake, compaction, restart, and recovery notice fields', () => {
  it.each([
    ['resume', 'resumeCause', 'resume_cause', RESUME_CAUSES, ['message', 'room', 'invite']],
    ['compact', 'compactEvent', 'compact_event', COMPACT_EVENTS, ['compacting', 'compacted']],
    ['restart', 'restartEvent', 'restart_event', RESTART_EVENTS, ['resumed']],
  ])('validates %s fields and omits them on other kinds', (kind, option, field, values, expected) => {
    expect(Object.isFrozen(values)).toBe(true);
    expect(values).toEqual(expected);
    for (const value of values) {
      expect(noticeMeta(kind, 'Headline', { [option]: value })[field]).toBe(value);
      for (const otherKind of NOTICE_KINDS.filter(other => other !== kind)) {
        expect(noticeMeta(otherKind, 'Headline', { [option]: value })).not.toHaveProperty(field);
      }
    }
    for (const value of ['invalid', values[0].toUpperCase(), null, values, 1]) {
      expect(noticeMeta(kind, 'Headline', { [option]: value })).not.toHaveProperty(field);
    }
  });

  it('sets the default compaction icon', () => {
    expect(noticeMeta('compact', 'Headline').icon).toBe('🗜️');
  });

  it('emits recovered on any kind only for the boolean true', () => {
    for (const kind of [...NOTICE_KINDS, 'error']) {
      expect(noticeMeta(kind, 'Headline', { recovered: true }).recovered).toBe(true);
      for (const recovered of [undefined, false, null, 0, 1, 'true', [], {}]) {
        expect(noticeMeta(kind, 'Headline', { recovered })).not.toHaveProperty('recovered');
      }
    }
  });
});

describe('consentNoticeMeta', () => {
  const chat = {
    ask: {
      kind: 'chat', id: 'ch_1', from_name: 'box-a', to_name: 'box-b', topic: 'artwork render',
      justification: 'needs the render', item_num: 42, target_state: 'awake', created_at: 0,
    },
  };
  it('summarises a chat ask without the agent-only lines', () => {
    const m = consentNoticeMeta(chat);
    expect(m).toEqual({ kind: 'consent', icon: '🤝', summary: 'box-a → box-b chat · artwork render · #42' });
    // The full nudge still carries them, for the expanded row and the agent.
    expect(formatConsentNudge(chat)).toContain('consent_decide(');
    expect(m.summary).not.toContain('consent_decide');
  });
  it('summarises spawn and join asks', () => {
    expect(consentNoticeMeta({ ask: { kind: 'spawn', from_name: 'box-a', target_name: 'box-c', task: 'Fix the build' } }).summary)
      .toBe('box-a → spawn on box-c · Fix the build');
    expect(consentNoticeMeta({ ask: { kind: 'chat', request: 'join', from_name: 'box-a', room_title: 'release' } }).summary)
      .toBe('box-a → join release');
  });
  it('flattens peer text to one line', () => {
    const m = consentNoticeMeta({ ask: { kind: 'chat', from_name: 'evil\nline', to_name: 'b', topic: 't\r\nopic' } });
    expect(m.summary).not.toMatch(/[\r\n]/);
  });
  it('is null without an ask', () => {
    expect(consentNoticeMeta({})).toBeNull();
  });
});

describe('unseenNoticeMeta / roomNoticeMeta / controlNoticeKind', () => {
  it('counts unseen entries', () => {
    expect(unseenNoticeMeta({ entries: [{}], count: 3 }).summary).toBe('3 important things unseen for over 2 hours');
    expect(unseenNoticeMeta({ entries: [{}] }).summary).toBe('1 important thing unseen for over 2 hours');
    expect(unseenNoticeMeta({ entries: [] })).toBeNull();
  });
  it('names the room sender and the first line', () => {
    expect(roomNoticeMeta({ from: 'box-b', body: '\nDisk clean-up done\nDetails…' }))
      .toEqual({ kind: 'room', icon: '💬', summary: 'box-b: Disk clean-up done' });
  });
  it('maps control actions to kinds', () => {
    expect(controlNoticeKind('routine')).toBe('routine');
    expect(controlNoticeKind('alert')).toBe('alert');
    expect(controlNoticeKind('compact')).toBe('control');
  });
});

describe('restart and slow-tool kinds', () => {
  it('tags a restart line with its first line as the summary', () => {
    expect(noticeMeta('restart', 'Claude Code session restarted.\nSession: abcd1234...\nWorkdir: /w'))
      .toEqual({ kind: 'restart', icon: '🔄', summary: 'Claude Code session restarted.' });
  });
  it('lifts the leading icon off a slow-tool line, else uses the kind icon', () => {
    expect(noticeMeta('slow_tool', '⏳ Still working', { summary: 'Bash still running (5m)' }))
      .toEqual({ kind: 'slow_tool', icon: '⏳', summary: 'Bash still running (5m)' });
    expect(noticeMeta('slow_tool', 'no emoji here').icon).toBe('⏳');
  });
});

describe('noticeMeta description', () => {
  it('adds a one-line, capped description only when given', () => {
    const plain = noticeMeta('slow_tool', '⏳ Still working', { summary: 'Bash still running (5m)' });
    expect(plain).not.toHaveProperty('description');
    const meta = noticeMeta('slow_tool', '⏳ Still working', {
      summary: 'Bash still running (5m)',
      description: 'Build the app\nand run\tthe tests ' + 'x'.repeat(200),
      descriptionMax: 80,
    });
    expect(meta.summary).toBe('Bash still running (5m)');
    expect(meta.description).not.toMatch(/\n/);
    expect(meta.description.startsWith('Build the app and run')).toBe(true);
    expect(meta.description.length).toBeLessThanOrEqual(80);
    expect(meta.description.endsWith('…')).toBe(true);
    expect(noticeMeta('slow_tool', 'x', { summary: 'y', description: '   ' })).not.toHaveProperty('description');
  });
});

describe('noticeMeta tool_use_id', () => {
  it('correlates slow-tool notices without changing their summary or description', () => {
    const options = { description: 'Build the app', toolUseId: 'toolu_example' };
    for (const summary of ['Bash still running (5m)', 'Bash is STILL running (10m)']) {
      expect(noticeMeta('slow_tool', '⏳ Still working', { ...options, summary })).toEqual({
        kind: 'slow_tool', icon: '⏳', summary, description: 'Build the app', tool_use_id: 'toolu_example',
      });
    }
  });
  it('omits the id unless it is a non-empty string on a slow-tool notice', () => {
    expect(noticeMeta('slow_tool', 'Still working')).not.toHaveProperty('tool_use_id');
    for (const toolUseId of [undefined, null, '', ' \t\n', 42, true, {}, ['toolu_example']]) {
      expect(noticeMeta('slow_tool', 'Still working', { toolUseId })).not.toHaveProperty('tool_use_id');
    }
    expect(noticeMeta('routine', 'Routine fired', { toolUseId: 'toolu_example' })).not.toHaveProperty('tool_use_id');
  });
  it('flattens and caps the id like other peer fields', () => {
    const meta = noticeMeta('slow_tool', 'Still working', { toolUseId: `toolu_\n${'x'.repeat(200)}` });
    expect(meta.tool_use_id).toBe(`toolu_ ⏎ ${'x'.repeat(118)}…`);
    expect(meta.tool_use_id.length).toBe(128);
  });
});

describe('noticeMeta file', () => {
  it.each([
    ['/example/project/report.txt', 'report.txt'],
    ['relative/report.txt', 'report.txt'],
    ['report.txt', 'report.txt'],
    ['C:\\example\\project\\report.txt', 'report.txt'],
    ['C:\\example/project\\report.txt', 'report.txt'],
    ['\\\\box-a\\share\\report.txt', 'report.txt'],
    ['C:report.txt', 'report.txt'],
    ['/example/report\u0085draft\u2028final.txt', 'report draft final.txt'],
  ])('extracts only the basename of %s', (file, basename) => {
    expect(noticeMeta('slow_tool', 'Still working', { file }).file).toBe(basename);
  });
  it('extracts before applying the one-line peer field cap, preserving other metadata', () => {
    const options = {
      summary: 'Edit still running (5m)',
      description: 'Update the file',
      toolUseId: 'toolu_example',
      file: `/example/${'d'.repeat(200)}\nother/report\r\n${'x'.repeat(100)}.txt`,
    };
    expect(noticeMeta('slow_tool', '⏳ Still working', options)).toEqual({
      kind: 'slow_tool', icon: '⏳', summary: options.summary,
      description: options.description, tool_use_id: options.toolUseId,
      file: `report ${'x'.repeat(72)}…`,
    });
  });
  it('omits the file for empty basenames, unusable paths and other notice kinds', () => {
    for (const file of [undefined, null, '', ' \t\n', 42, true, {}, ['report.txt'],
      '/', '/example/project/', 'C:\\example\\project\\', 'C:', '/example/   ',
      '/example/\u0085', '/example/\u0000\n', '/example/\u2028']) {
      expect(noticeMeta('slow_tool', 'Still working', { file })).not.toHaveProperty('file');
    }
    expect(noticeMeta('routine', 'Routine fired', { file: '/example/report.txt' })).not.toHaveProperty('file');
  });
});

describe('Coordinator switch and active-writer notices', () => {
  it('lifts the icon and keeps a one-line summary', () => {
    expect(noticeMeta('control', '🧭 This chat is now the Coordinator — applying it now (history preserved).'))
      .toEqual({ kind: 'control', icon: '🧭', summary: 'This chat is now the Coordinator — applying it now (history preserved).' });
    expect(noticeMeta('error', '⚠️ thread 0199-abcd already has an active writer'))
      .toEqual({ kind: 'error', icon: '⚠️', summary: 'thread 0199-abcd already has an active writer' });
  });
});

describe('MATRON_SILENT_NOTICE_KINDS', () => {
  it('lists every kind the icons know, by the same names', () => {
    expect(NOTICE_KINDS).toEqual(['consent', 'unseen', 'routine', 'alert', 'control', 'room', 'invite', 'spawn', 'reminder', 'handoff', 'queue', 'resume', 'restart', 'compact', 'slow_tool']);
  });

  it('unset or empty quiets nothing', () => {
    for (const v of [undefined, null, '', ' , ']) {
      const s = parseSilentNoticeKinds(v);
      expect(s.all).toBe(false);
      expect(s.kinds.size).toBe(0);
      expect(isSilentNotice(noticeMeta('queue', '⏳ queued'), s)).toBe(false);
    }
  });

  it('quiets only the kinds listed, trimmed and case-blind', () => {
    const s = parseSilentNoticeKinds(' Queue, routine ,room');
    expect([...s.kinds].sort()).toEqual(['queue', 'room', 'routine']);
    expect(isSilentNotice(noticeMeta('queue', '⏳ queued'), s)).toBe(true);
    expect(isSilentNotice(roomNoticeMeta({ from: 'a', body: 'hi' }), s)).toBe(true);
    expect(isSilentNotice(noticeMeta('consent', '🤝 ask'), s)).toBe(false);
  });

  it('"all" quiets every tagged notice but the ones that exist to interrupt, never an untagged line', () => {
    const s = parseSilentNoticeKinds('all');
    expect(NEVER_SILENT_BY_ALL).toEqual(['unseen', 'alert']);
    for (const kind of NOTICE_KINDS) expect(isSilentNotice({ kind }, s)).toBe(!NEVER_SILENT_BY_ALL.includes(kind));
    expect(isSilentNotice(null, s)).toBe(false);
    expect(isSilentNotice({}, s)).toBe(false);
  });

  it('unseen and alert are quieted when listed by name, with or without all', () => {
    for (const v of ['unseen,alert', 'all,unseen,alert']) {
      const s = parseSilentNoticeKinds(v);
      expect(isSilentNotice({ kind: 'unseen' }, s)).toBe(true);
      expect(isSilentNotice({ kind: 'alert' }, s)).toBe(true);
    }
    expect(isSilentNotice({ kind: 'alert' }, parseSilentNoticeKinds('all,unseen'))).toBe(false);
  });

  it('"none" quiets nothing and is no typo', () => {
    const warned = [];
    const s = parseSilentNoticeKinds('none', { warn: (m) => warned.push(m) });
    expect(s.all).toBe(false);
    expect(s.kinds.size).toBe(0);
    expect(warned).toEqual([]);
  });

  it('a name that is no kind is reported and quiets nothing', () => {
    const warned = [];
    const s = parseSilentNoticeKinds('queu,queue', { warn: (m) => warned.push(m) });
    expect([...s.kinds]).toEqual(['queue']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/"queu" is not a notice kind/);
  });

  it('index.js decides in one place, for both paths a tagged notice is published through', () => {
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(index).toMatch(/const silentNotices = createSilentNotices\(\{\n\s*envValue: process\.env\.MATRON_SILENT_NOTICE_KINDS/);
    expect(index).toMatch(/function noticeSilent\(kind, \{ failed = false \} = \{\}\) \{\n\s*return silentNotices\.isSilent\(\{ kind \}, \{ failed \}\);/);
    const publish = index.slice(index.indexOf('function journalPublishNotice('), index.indexOf('function noticeSilent('));
    expect(publish).toMatch(/\.\.\.\(silent \|\| noticeSilent\(silenceKind, \{ failed \}\) \? \{ silent: true \} : \{\}\)/);
    const toRoom = index.slice(index.indexOf('async function sendToRoom('), index.indexOf('async function sendLiveOutputEvent('));
    expect(toRoom).toMatch(/\.\.\.\(noticeSilent\(silenceKind, \{ failed \}\) \? \{ silent: true \} : \{\}\)/);
    expect(index).not.toMatch(/isSilentNotice\(|parseSilentNoticeKinds\(/);
    expect(index.match(/silentNotices\.isSilent\(/g)).toHaveLength(1);
  });
});

const ON = { displayModeNotices: true };
const silentKinds = (silent) => NOTICE_KINDS.filter((kind) => silent.isSilent({ kind })).sort();
const QUIET = ['control', 'invite', 'queue', 'room', 'routine', 'spawn'];

describe('MATRON_DISPLAY_MODE_NOTICES', () => {
  it('is on for 1 or true only', () => {
    for (const v of ['1', 'true', 'TRUE', ' true ']) expect(displayModeNoticesEnabled(v)).toBe(true);
    for (const v of [undefined, null, '', '0', 'false', 'yes', 'on', 'all']) expect(displayModeNoticesEnabled(v)).toBe(false);
  });

  it('flag off: unchanged. Nothing silent, whatever the settings say', () => {
    const silent = createSilentNotices({});
    expect(silent.mode()).toBeNull();
    expect(silentKinds(silent)).toEqual([]);
    for (const mode of DISPLAY_MODES) {
      expect(silent.onSettings({ display_mode: mode }, { hello: true })).toBe(false);
      expect(silent.onSettings({ display_mode: mode }, { hello: false })).toBe(false);
      expect(silentKinds(silent)).toEqual([]);
    }
    expect(silent.onSettings(null, { hello: true })).toBe(false);
    expect(silentKinds(silent)).toEqual([]);
    expect(createSilentNotices({ displayModeNotices: false, envValue: '' }).isSilent({ kind: 'queue' })).toBe(false);
  });

  it('the unseen nudge interrupts in every mode', () => {
    for (const mode of DISPLAY_MODES) {
      const silent = createSilentNotices(ON);
      silent.onSettings({ display_mode: mode }, { hello: true });
      expect(silent.isSilent({ kind: 'unseen' })).toBe(false);
    }
  });

  it('flag off: the env list alone decides, as it does without the flag', () => {
    const silent = createSilentNotices({ envValue: 'slow_tool' });
    silent.onSettings({ display_mode: 'quiet' }, { hello: true });
    expect(silentKinds(silent)).toEqual(['slow_tool']);
  });

  it('maps each mode to its kinds', () => {
    expect(DISPLAY_MODES).toEqual(['quiet', 'standard', 'developer']);
    expect([...DISPLAY_MODE_SILENT_KINDS.quiet].sort()).toEqual(QUIET);
    expect([...DISPLAY_MODE_SILENT_KINDS.standard].sort()).toEqual(['queue', 'routine']);
    expect(DISPLAY_MODE_SILENT_KINDS.developer).toEqual([]);
    for (const mode of DISPLAY_MODES) {
      for (const kind of DISPLAY_MODE_SILENT_KINDS[mode]) expect(NOTICE_KINDS).toContain(kind);
      expect(silentKindsForMode(mode).all).toBe(false);
    }
    for (const kind of ['consent', 'alert', 'reminder']) expect(DISPLAY_MODE_SILENT_KINDS.quiet).not.toContain(kind);
  });

  it('flag on x each mode, from hello_ok', () => {
    const expected = { quiet: QUIET, standard: ['queue', 'routine'], developer: [] };
    for (const mode of DISPLAY_MODES) {
      const silent = createSilentNotices(ON);
      silent.onSettings({ notices: true, display_mode: mode }, { hello: true });
      expect(silent.mode()).toBe(mode);
      expect(silentKinds(silent)).toEqual(expected[mode]);
      // Untagged text is never quieted, whatever the mode.
      expect(silent.isSilent(null)).toBe(false);
    }
  });

  it('flag on: quiet before any hello_ok', () => {
    const silent = createSilentNotices(ON);
    expect(silent.mode()).toBe('quiet');
    expect(silentKinds(silent)).toEqual(QUIET);
  });

  it('a settings frame updates the mode live; the same mode is no change', () => {
    const silent = createSilentNotices(ON);
    expect(silent.onSettings({ display_mode: 'developer' }, { hello: true })).toBe(true);
    expect(silentKinds(silent)).toEqual([]);
    expect(silent.onSettings({ display_mode: 'standard' }, { hello: false })).toBe(true);
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);
    expect(silent.onSettings({ display_mode: 'quiet' }, { hello: false })).toBe(true);
    expect(silentKinds(silent)).toEqual(QUIET);
    expect(silent.onSettings({ display_mode: 'quiet' }, { hello: false })).toBe(false);
  });

  it('missing or unknown display_mode reads as quiet', () => {
    expect(displayModeOf(null)).toBeNull();
    for (const v of [null, undefined, 'x', {}, { notices: true }, { display_mode: null }, { display_mode: 'Quiet' }, { display_mode: 'loud' }]) {
      expect(displayModeOf(v)).toBeNull();
      const silent = createSilentNotices(ON);
      silent.onSettings({ display_mode: 'developer' }, { hello: true });
      silent.onSettings(v, { hello: true });
      expect(silent.mode()).toBe('quiet');
      expect(silentKinds(silent)).toEqual(QUIET);
      expect(createSilentNotices(ON).mode()).toBe('quiet');
    }
  });

  it('a live frame without a mode keeps the current one', () => {
    const silent = createSilentNotices(ON);
    silent.onSettings({ display_mode: 'standard' }, { hello: true });
    expect(silent.onSettings({ notices: false }, { hello: false })).toBe(false);
    expect(silent.onSettings({ display_mode: 'bogus' }, { hello: false })).toBe(false);
    expect(silent.mode()).toBe('standard');
    expect(silentKinds(silent)).toEqual(['queue', 'routine']);
  });

  it('MATRON_SILENT_NOTICE_KINDS set to anything but blanks overrides the mode; blank leaves it to the mode', () => {
    const listed = createSilentNotices({ ...ON, envValue: 'slow_tool' });
    listed.onSettings({ display_mode: 'standard' }, { hello: true });
    expect(listed.overridden()).toBe(true);
    expect(listed.mode()).toBe('standard');
    expect(silentKinds(listed)).toEqual(['slow_tool']);
    listed.onSettings({ display_mode: 'developer' }, { hello: false });
    expect(silentKinds(listed)).toEqual(['slow_tool']);

    const none = createSilentNotices({ ...ON, envValue: 'none' });
    none.onSettings({ display_mode: 'quiet' }, { hello: true });
    expect(silentKinds(none)).toEqual([]);

    const typo = createSilentNotices({ ...ON, envValue: 'queu', warn: () => {} });
    typo.onSettings({ display_mode: 'quiet' }, { hello: true });
    expect(typo.overridden()).toBe(true);
    expect(silentKinds(typo)).toEqual([]);

    for (const blank of ['', '  ']) {
      const s = createSilentNotices({ ...ON, envValue: blank });
      expect(s.overridden()).toBe(false);
      s.onSettings({ display_mode: 'standard' }, { hello: true });
      expect(silentKinds(s)).toEqual(['queue', 'routine']);
    }

    expect(silentKinds(createSilentNotices({ ...ON, envValue: 'queue' }))).toEqual(['queue']);
  });

  it('a failed notice follows its kind\'s silent list, like any other notice', () => {
    for (const mode of DISPLAY_MODES) {
      const silent = createSilentNotices(ON);
      silent.onSettings({ display_mode: mode }, { hello: true });
      for (const kind of NOTICE_KINDS) {
        expect(silent.isSilent({ kind }, { failed: true })).toBe(silent.isSilent({ kind }));
      }
    }
    const fresh = createSilentNotices(ON);
    expect(fresh.isSilent({ kind: 'control' }, { failed: true })).toBe(true);
    expect(fresh.isSilent({ kind: 'spawn' }, { failed: true })).toBe(true);
    expect(createSilentNotices({ ...ON, envValue: 'control' }).isSilent({ kind: 'spawn' }, { failed: true })).toBe(false);
    expect(createSilentNotices(ON).isSilent(null, { failed: true })).toBe(false);
  });
});

describe('noticeMeta reminder ids and event', () => {
  it('a reminder notice names its ids and what happened', () => {
    const m = noticeMeta('reminder', '🚫 Cancelled timer #5 ("hey").', { reminderIds: [5], reminderEvent: 'cancelled' });
    expect(m.reminder_ids).toEqual([5]);
    expect(m.reminder_event).toBe('cancelled');
    expect(noticeMeta('reminder', 'x', { reminderIds: [3, 4], reminderEvent: 'failed' })).toMatchObject({ reminder_ids: [3, 4], reminder_event: 'failed' });
    expect(noticeMeta('reminder', 'x', { reminderIds: [7], reminderEvent: 'sending' }).reminder_event).toBe('sending');
    expect(noticeMeta('reminder', 'x', { reminderEvent: 'fired' })).not.toHaveProperty('reminder_event');
  });

  it('marks a repeating reminder, which one occurrence does not end', () => {
    expect(noticeMeta('reminder', 'x', { reminderIds: [7], reminderEvent: 'failed', reminderRepeats: true }).reminder_repeats).toBe(true);
    expect(noticeMeta('reminder', 'x', { reminderIds: [7], reminderEvent: 'failed' })).not.toHaveProperty('reminder_repeats');
    expect(noticeMeta('control', 'x', { reminderRepeats: true })).not.toHaveProperty('reminder_repeats');
  });

  it('drops bad ids and unknown events, and never tags another kind', () => {
    const m = noticeMeta('reminder', 'x', { reminderIds: [0, -1, 1.5, '2', 9], reminderEvent: 'snoozed' });
    expect(m.reminder_ids).toEqual([9]);
    expect(m).not.toHaveProperty('reminder_event');
    expect(noticeMeta('reminder', 'x', { reminderIds: [], reminderEvent: null })).not.toHaveProperty('reminder_ids');
    const other = noticeMeta('control', 'x', { reminderIds: [1], reminderEvent: 'sending' });
    expect(other).not.toHaveProperty('reminder_ids');
    expect(other).not.toHaveProperty('reminder_event');
  });
});

