import { describe, it, expect } from 'vitest';
import { validScope, normaliseScope, scopeOf, audienceScopes, memoryApplies, splitByAudience } from '../lib/memory-scope.js';

const m = (name, scope) => ({ id: `me_${name}`, name, description: name, ...(scope === undefined ? {} : { scope }) });

describe('memory scopes', () => {
  it('validScope: the three forms, repo names in the canonical characters, at most 128 chars', () => {
    for (const ok of ['global', 'coordinator', 'repo:acme-app', 'repo:Matron_Journal.v2', `repo:${'a'.repeat(123)}`]) expect(validScope(ok), ok).toBe(true);
    for (const bad of ['', 'Global', 'repo', 'repo:', 'repo:a/b', 'repo:a b', 'team:ops', `repo:${'a'.repeat(124)}`, 42, null, undefined]) expect(validScope(bad), String(bad)).toBe(false);
  });

  it('scopeOf: a missing or empty scope is global', () => {
    expect(scopeOf(m('a'))).toBe('global');
    expect(scopeOf(m('a', ''))).toBe('global');
    expect(scopeOf(m('a', 'coordinator'))).toBe('coordinator');
    expect(scopeOf(null)).toBe('global');
  });

  it('audienceScopes names what a session is given, in order', () => {
    expect(audienceScopes({})).toEqual(['global']);
    expect(audienceScopes({ repo: 'acme-app' })).toEqual(['global', 'repo:acme-app']);
    expect(audienceScopes({ coordinator: true, repo: 'x' })).toEqual(['global', 'repo:x', 'coordinator']);
    expect(audienceScopes({ repo: '' })).toEqual(['global']);
  });

  it('an ordinary session gets global and its own repo (case-insensitively), never coordinator or another repo', () => {
    const a = { repo: 'acme-app' };
    expect(memoryApplies(m('g', 'global'), a)).toBe(true);
    expect(memoryApplies(m('g'), a)).toBe(true);
    expect(memoryApplies(m('r', 'repo:acme-app'), a)).toBe(true);
    expect(memoryApplies(m('r', 'repo:Acme-App'), a)).toBe(true);
    expect(memoryApplies(m('o', 'repo:acme-infra'), a)).toBe(false);
    expect(memoryApplies(m('c', 'coordinator'), a)).toBe(false);
    expect(memoryApplies(m('r', 'repo:acme-app'), { repo: null })).toBe(false);
    expect(memoryApplies(m('r', 'repo:acme-app'), {})).toBe(false);
  });

  it('an unrecognised scope is left out of an ordinary session; the Coordinator gets everything', () => {
    expect(memoryApplies(m('x', 'team:ops'), { repo: 'a' })).toBe(false);
    for (const scope of ['global', 'coordinator', 'repo:anything', 'team:ops', undefined]) {
      expect(memoryApplies(m('x', scope), { coordinator: true }), String(scope)).toBe(true);
    }
  });

  it('validScope: box:<name>, and lists of up to 8 forms without global or repeats', () => {
    for (const ok of ['box:desk-a', 'repo:a,repo:b', 'box:desk-a,repo:a,coordinator', Array.from({ length: 8 }, (_, i) => `box:b${i}`).join(',')]) expect(validScope(ok), ok).toBe(true);
    for (const bad of ['box:', 'box:a b', 'global,repo:a', 'repo:a,repo:a', 'repo:A,repo:a', 'repo:a, repo:b', 'repo:a,', ',repo:a', Array.from({ length: 9 }, (_, i) => `box:b${i}`).join(',')]) expect(validScope(bad), bad).toBe(false);
  });

  it('normaliseScope: takes a string, spaces after commas, or an array; null when not a scope', () => {
    expect(normaliseScope('repo:a')).toBe('repo:a');
    expect(normaliseScope('repo:a, box:b')).toBe('repo:a,box:b');
    expect(normaliseScope(['repo:a', ' box:b '])).toBe('repo:a,box:b');
    for (const bad of ['', 'team:x', ['global', 'repo:a'], [], [1], 7, null]) expect(normaliseScope(bad), JSON.stringify(bad)).toBe(null);
  });

  it('a session on a box gets that box\'s memories (case-insensitively), and a listed scope reaches every session any form names', () => {
    expect(audienceScopes({ repo: 'app', box: 'desk-a' })).toEqual(['global', 'repo:app', 'box:desk-a']);
    expect(audienceScopes({ box: 'Desk A' })).toEqual(['global']);
    const desk = { repo: 'desk', box: 'desk-a' };
    expect(memoryApplies(m('b', 'box:desk-a'), desk)).toBe(true);
    expect(memoryApplies(m('b', 'box:DESK-A'), desk)).toBe(true);
    expect(memoryApplies(m('b', 'box:desk-b'), desk)).toBe(false);
    expect(memoryApplies(m('b', 'box:desk-a'), { repo: 'desk' })).toBe(false);
    expect(memoryApplies(m('l', 'repo:app,repo:infra'), { repo: 'infra' })).toBe(true);
    expect(memoryApplies(m('l', 'repo:app,box:desk-a'), desk)).toBe(true);
    expect(memoryApplies(m('l', 'repo:app,repo:infra'), desk)).toBe(false);
    expect(memoryApplies(m('l', 'coordinator,team:x'), desk)).toBe(false);
    const r = splitByAudience([m('a', 'repo:app,box:desk-b'), m('b', 'box:desk-a')], desk);
    expect(r.shown.map((x) => x.name)).toEqual(['b']);
    expect(r.omittedScopes).toEqual(['box:desk-b', 'repo:app']);
  });

  it('splitByAudience: shown and omitted, with the omitted scopes sorted and unique; junk skipped', () => {
    const list = [m('a', 'coordinator'), m('b', 'repo:infra'), m('c'), m('d', 'repo:app'), m('e', 'coordinator'), null, 'junk'];
    const r = splitByAudience(list, { repo: 'app' });
    expect(r.shown.map((x) => x.name)).toEqual(['c', 'd']);
    expect(r.omitted.map((x) => x.name)).toEqual(['a', 'b', 'e']);
    expect(r.omittedScopes).toEqual(['coordinator', 'repo:infra']);
    expect(splitByAudience(list, { coordinator: true }).omitted).toEqual([]);
    expect(splitByAudience(undefined, {})).toEqual({ shown: [], omitted: [], omittedScopes: [] });
  });
});
