// Labels only the bridge itself may put on an item. `secret` marks a
// request_secret question, and the Matron apps offer a native secure input on
// it that posts the typed value to the item's link. An agent that could file
// or relabel an item as `secret` (its own, or one on another person's
// mission) could point that input anywhere.
// `secret-view` marks a share_sensitive_data View card, on which the apps
// offer Face ID and send a signed request to the card's link.
const RESERVED_LABELS = new Set(['secret', 'secret-view']);

// The first reserved label in `labels`, in any case or spacing, else null.
export function reservedLabelIn(labels) {
  if (!Array.isArray(labels)) return null;
  return labels.find((l) => typeof l === 'string' && RESERVED_LABELS.has(l.trim().toLowerCase())) ?? null;
}

export function reservedLabelError(label) {
  return `the "${label.trim()}" label is reserved for the bridge's own secret requests: use request_secret to ask for a credential`;
}
