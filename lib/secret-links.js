// The two links for a secret request: the one people open (short, when
// short links are on) and the form's own address, which the Matron apps
// read from the request's tracker item.
//
// The apps' link is the long /secret?token=… address so that a login proxy
// in front of the viewer can let that one path through. It rides in an item
// link, which the journal caps at 2048 characters, while the token carries
// the label and the context in full. When it would not fit, the apps' link
// drops the context (the item's text shows it anyway) and shortens the
// label; it is signed for the same request and expiry either way. When even
// that does not fit, the apps get no link and the item offers the browser
// form alone.

import { createHmac } from 'node:crypto';

export const SECRET_APP_LINK_MAX = 2000;
export const SECRET_APP_LABEL_MAX = 200;

function clip(text, max) {
  const chars = Array.from(String(text));
  return chars.length <= max ? String(text) : `${chars.slice(0, max - 1).join('')}…`;
}

// ({ baseUrl, hmacSecret, payload, shorten }) -> { link, appLink | null }
export function buildSecretLinks({ baseUrl, hmacSecret, payload, shorten = (u) => u }) {
  const sign = (obj) => {
    const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
    const sig = createHmac('sha256', hmacSecret).update(body).digest('base64url');
    return `${baseUrl}/secret?token=${body}.${sig}`;
  };
  const longLink = sign(payload);
  let appLink = longLink;
  if (appLink.length > SECRET_APP_LINK_MAX) {
    const { context: _dropped, ...rest } = payload;
    appLink = sign({ ...rest, label: clip(payload.label, SECRET_APP_LABEL_MAX) });
  }
  if (appLink.length > SECRET_APP_LINK_MAX) appLink = null;
  return { link: shorten(longLink), appLink };
}
