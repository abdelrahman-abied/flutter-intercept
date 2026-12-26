// CONTRACTS §4, §26.8: the page of both webviews (bottom panel and editor tab) and its policy.
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));
import { webviewHtml } from '../../src/ui/view';

describe('webviewHtml', () => {
  const html = webviewHtml({ cspSource: 'https://*.vscode-cdn.net', nonce: 'N0nce', scriptUri: 'https://x.vscode-cdn.net/dist/webview/webview.js', styleUri: 'https://x.vscode-cdn.net/dist/webview/webview.css', inPanel: true });
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1];
  const policy = Object.fromEntries(csp.split(';').map((d) => d.trim()).filter(Boolean).map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]));

  it('allows its own files, scripts with the nonce, and the worker of the PDF viewer; nothing else', () => {
    expect(policy).toEqual({
      'default-src': "'none'",
      'style-src': 'https://*.vscode-cdn.net',
      'script-src': "'nonce-N0nce'",
      'img-src': 'https://*.vscode-cdn.net data:',
      'font-src': 'https://*.vscode-cdn.net',
      'worker-src': 'blob:',
    });
    // No connect-src: neither the panel nor that worker, which inherits the policy, can reach the network.
    expect(csp).not.toMatch(/unsafe|connect-src|\*(?!\.vscode-cdn\.net)/);
  });

  it('every script has the nonce', () => {
    expect([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script nonce="N0nce" src="https://x.vscode-cdn.net/dist/webview/webview.js">']);
  });
});
