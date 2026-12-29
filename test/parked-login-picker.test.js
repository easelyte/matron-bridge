// A session whose login has expired opens Claude's sign-in picker by itself
// as it starts, while the /login that switched it to interactive mode is
// still parked. The parked command must not be typed after the sign-in.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { classifyScreen, isLoginSelectPrompt } from '../lib/prompt-detector.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`no function ${name}`);
  return source.slice(start, end + 3);
}

// The picker as a session with an expired login draws it.
const EXPIRED_PICKER = [
  '∷ Login expired · Sign in again to continue',
  '',
  '▔'.repeat(120),
  '  Login',
  '',
  '  Your login expired. Sign in again to continue.',
  '',
  '  Select login method:',
  '',
  '  ❯ 1. Claude account with subscription · Individual, Team, or Enterprise',
  '    2. Anthropic Console account · API usage billing',
  '    3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI',
  '',
  '  esc to cancel',
].join('\n');

describe('isLoginSelectPrompt', () => {
  it('knows the picker a session with an expired login opens', () => {
    const prompt = classifyScreen(EXPIRED_PICKER);
    expect(prompt.questionComplete).toBe(true);
    expect(prompt.question).toContain('Your login expired.');
    expect(isLoginSelectPrompt(prompt)).toBe(true);
  });

  it('is no other menu, and no missing prompt', () => {
    expect(isLoginSelectPrompt(classifyScreen('Pick a colour:\n❯ 1. Red\n  2. Blue\n'))).toBe(false);
    expect(isLoginSelectPrompt(null)).toBe(false);
  });
});

describe('dropParkedLoginFor', () => {
  const context = vm.createContext({ isLoginSelectPrompt, debug: vi.fn() });
  vm.runInContext(sourceOf('dropParkedLoginFor'), context);
  const picker = classifyScreen(EXPIRED_PICKER);

  it('drops a parked /login once Claude shows the picker itself, and keeps the return to print', () => {
    const session = { _postReadySlashCommand: '/login', _accountFlowReturnToPrint: true };
    expect(context.dropParkedLoginFor(session, picker)).toBe(true);
    expect(session._postReadySlashCommand).toBeNull();
    expect(session._accountFlowReturnToPrint).toBe(true);
  });

  it('drops it when a sign-in finishes', () => {
    const session = { _postReadySlashCommand: '/login' };
    expect(context.dropParkedLoginFor(session)).toBe(true);
    expect(session._postReadySlashCommand).toBeNull();
  });

  it('keeps it for any other prompt, and keeps other parked commands', () => {
    const other = classifyScreen('Pick a colour:\n❯ 1. Red\n  2. Blue\n');
    const session = { _postReadySlashCommand: '/login' };
    expect(context.dropParkedLoginFor(session, other)).toBe(false);
    expect(session._postReadySlashCommand).toBe('/login');
    for (const parked of ['/logout', '/design-login', '/effort high', null]) {
      const s = { _postReadySlashCommand: parked };
      expect(context.dropParkedLoginFor(s, picker)).toBe(false);
      expect(s._postReadySlashCommand).toBe(parked);
    }
  });
});

describe('wiring', () => {
  it('a prompt shown in the chat and a finished sign-in both drop the parked /login', () => {
    const surface = source.slice(source.indexOf('const surfaceIvPrompt = (prompt) => {'));
    expect(surface.slice(0, 800)).toContain('dropParkedLoginFor(session, prompt)');
    const update = sourceOf('handleInteractiveScreenUpdate');
    expect(update).toContain('if (loginSuccessNearAutoEnterCue(unwrappedScreen)) dropParkedLoginFor(session);');
  });

  it('/login is not typed into the picker when it is already up', () => {
    const login = source.slice(source.indexOf("case '!login':"), source.indexOf("case '!effort':"));
    const guard = login.indexOf('isLoginSelectPrompt(session.pendingInteractivePrompt)');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(login.indexOf('session.iv.sendText(`/${cmdWord}`)'));
    expect(guard).toBeLessThan(login.indexOf('session._postReadySlashCommand = `/${cmdWord}`'));
  });

  it('no account command is typed into a prompt the bridge could not read', () => {
    const login = source.slice(source.indexOf("case '!login':"), source.indexOf("case '!effort':"));
    const guard = login.indexOf('if (session.iv.alive && session.pendingUnclassifiedPrompt && !session._awaitingInputReady) {');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(login.indexOf('session.iv.sendText(`/${cmdWord}`)'));
    expect(guard).toBeLessThan(login.indexOf('session._postReadySlashCommand = `/${cmdWord}`'));
  });

  it('the resume hold does not time out into a prompt, read or not', () => {
    const watcher = sourceOf('startResumeReadyWatcher');
    expect(watcher).toContain('if (session.pendingInteractivePrompt || session.pendingUnclassifiedPrompt) {\n      hardCap = setTimeout(onHardCap, RESUME_READY_HARDCAP_MS);');
  });

  it('a /login already parked behind a prompt says it is queued, not to send it again', () => {
    const login = source.slice(source.indexOf("case '!login':"), source.indexOf("case '!effort':"));
    expect(login).toContain('is queued, but Claude is showing a prompt first. Send !screen to see it, or !esc to cancel it.');
  });
});
