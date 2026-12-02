// Memory scopes (spec 2026-10-01 memory scopes): who a memory is for, and
// whether a given session is in its audience. Pure and dependency-free so
// the spawn-time block (lib/coordinator.js) and the memory_list filter
// (lib/memory-tools.js) decide the same way.
//
//   global        every session — what every memory was before scopes
//   coordinator   the user's Coordinator only
//   repo:<name>   sessions whose working directory is a checkout of <name>
//   box:<name>    sessions on the box (this bridge's device) named <name>,
//                 for a box whose sessions have no repo of their own
//
// A scope may list up to 8 of those forms, comma-separated with no spaces
// (`repo:web-app,repo:infra`): the memory is for every session any of them
// names. `global` stands alone, and a form is listed once.
//
// The Coordinator is in every memory's audience: it hands work across
// repos (the merge train, deploy owners) and its playbook names those
// rules, so it reads the whole list, each line with its scope. An ordinary
// session gets the global memories, its repo's and its box's. A memory with
// no `scope` (an older journal) is global; a form this bridge does not
// recognise (a journal a version ahead) matches no session, so a memory
// whose only forms are unknown is left out of an ordinary session's set
// rather than guessed at.
export const SCOPE_PART_RE = /^(global|coordinator|(?:repo|box):[A-Za-z0-9_.-]{1,123})$/;
export const SCOPE_MAX = 512;
export const SCOPE_PARTS_MAX = 8;
export const DEFAULT_SCOPE = 'global';

export const scopeOf = (m) => (m && typeof m.scope === 'string' && m.scope ? m.scope : DEFAULT_SCOPE);
export const scopeParts = (scope) => String(scope || DEFAULT_SCOPE).split(',');

export function validScope(v) {
  if (typeof v !== 'string' || !v || v.length > SCOPE_MAX) return false;
  const parts = scopeParts(v);
  if (parts.length > SCOPE_PARTS_MAX || !parts.every((p) => SCOPE_PART_RE.test(p))) return false;
  if (parts.length > 1 && parts.includes(DEFAULT_SCOPE)) return false;
  return new Set(parts.map((p) => p.toLowerCase())).size === parts.length;
}

// What memory_save may be handed: the scope string, the same with spaces
// around the commas, or an array of forms. → the stored form, or null when
// it is not a scope.
export function normaliseScope(v) {
  const joined = Array.isArray(v)
    ? (v.every((p) => typeof p === 'string') ? v.map((p) => p.trim()).join(',') : null)
    : (typeof v === 'string' ? v.split(',').map((p) => p.trim()).join(',') : null);
  return joined !== null && validScope(joined) ? joined : null;
}

const named = (v) => typeof v === 'string' && v !== '';

// The scopes a session is given, in the order the block names them.
export function audienceScopes({ coordinator = false, repo = null, box = null } = {}) {
  const out = [DEFAULT_SCOPE];
  if (named(repo)) out.push(`repo:${repo}`);
  if (named(box) && SCOPE_PART_RE.test(`box:${box}`)) out.push(`box:${box}`);
  if (coordinator) out.push('coordinator');
  return out;
}

// Repo and box names compare case-insensitively (GitHub's rule for repos;
// the journal stores the name as saved).
function partApplies(part, { repo, box }) {
  if (part === DEFAULT_SCOPE) return true;
  const same = (prefix, name) => part.startsWith(prefix) && named(name) && part.slice(prefix.length).toLowerCase() === name.toLowerCase();
  return same('repo:', repo) || same('box:', box);
}

export function memoryApplies(m, { coordinator = false, repo = null, box = null } = {}) {
  if (coordinator) return true;
  return scopeParts(scopeOf(m)).some((part) => partApplies(part, { repo, box }));
}

// "repo:a, repo:b and 3 more": scopes named in a sentence, at most `max`
// of them. Listed scopes can make the set of left-out forms long.
export const SCOPES_NAMED_MAX = 20;
export function nameScopes(scopes, max = SCOPES_NAMED_MAX) {
  return scopes.length > max ? `${scopes.slice(0, max).join(', ')} and ${scopes.length - max} more` : scopes.join(', ');
}

// { shown, omitted, omittedScopes } — omittedScopes sorted and unique, so
// a session can be told what it is not seeing (and how to see it).
export function splitByAudience(memories, audience) {
  const shown = [];
  const omitted = [];
  for (const m of Array.isArray(memories) ? memories : []) {
    if (!m || typeof m !== 'object') continue;
    (memoryApplies(m, audience) ? shown : omitted).push(m);
  }
  const omittedScopes = [...new Set(omitted.flatMap((m) => scopeParts(scopeOf(m))))].sort();
  return { shown, omitted, omittedScopes };
}
