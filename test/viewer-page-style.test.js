import { describe, it, expect } from 'vitest';
import { PAGE_CSS, renderMessagePage } from '../viewer/page-style.js';

describe('viewer page style', () => {
  it('carries a light palette and a dark one under prefers-color-scheme', () => {
    expect(PAGE_CSS).toContain('@media (prefers-color-scheme: dark)');
    expect(PAGE_CSS).toContain('#f7f5f0');
    expect(PAGE_CSS).toContain('#141a24');
  });

  it('escapes the title and message of a refusal page', () => {
    const html = renderMessagePage('<b>t</b>', '<script>x</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;t&lt;/b&gt;');
  });
});
