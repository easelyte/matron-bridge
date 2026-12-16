// Labels only the bridge itself may put on an item. `secret` marks a
// request_secret question, and the Matron apps offer a native secure input on
// it that posts the typed value to the item's link. An agent that could file
// or relabel an item as `secret` (its own, or one on another person's
// mission) could point that input anywhere.
// `secret-view` marks a share_sensitive_data View card, on which the apps
// offer Face ID and send a signed request to the card's link.
// `approval-key-setup` marks the bridge's own notice that a secret went out
// as a plain link (lib/approval-key-notice.js), on which the apps offer a
// Set Up Approval Key button; an agent must not be able to raise that
// prompt on an item of its own.
const APPROVAL_KEY_SETUP = 'approval-key-setup';
const RESERVED_LABELS = new Set(['secret', 'secret-view', APPROVAL_KEY_SETUP]);

// The first reserved label in `labels`, in any case or spacing, else null.
export function reservedLabelIn(labels) {
  if (!Array.isArray(labels)) return null;
  return labels.find((l) => typeof l === 'string' && RESERVED_LABELS.has(l.trim().toLowerCase())) ?? null;
}

export function reservedLabelError(label) {
  if (label.trim().toLowerCase() === APPROVAL_KEY_SETUP) {
    return `the "${label.trim()}" label is reserved for the bridge's own approval-key notice`;
  }
  return `the "${label.trim()}" label is reserved for the bridge's own secret requests: use request_secret to ask for a credential`;
}
