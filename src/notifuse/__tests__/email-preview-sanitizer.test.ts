import { describe, expect, it } from 'vitest';

import {
  EMAIL_PREVIEW_CSP,
  EmailPreviewHtmlTooLargeError,
  MAX_EMAIL_PREVIEW_HTML_BYTES,
  sanitizeCssText,
  sanitizeEmailPreviewHtml,
} from 'src/notifuse/email-preview-sanitizer';

describe('sanitizeEmailPreviewHtml', () => {
  it('always wraps output in canonical DOCTYPE + head with strict CSP and no-referrer even when <head> is absent', () => {
    const out = sanitizeEmailPreviewHtml('<p>Hello <strong>Claire</strong></p>');
    expect(out.startsWith('<!DOCTYPE html>\n')).toBe(true);
    expect(out).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${EMAIL_PREVIEW_CSP}">`,
    );
    expect(out).toContain('<meta name="referrer" content="no-referrer">');
    expect(out).toContain('<p>Hello <strong>Claire</strong></p>');
  });

  it('strips all original <meta> tags so email markup cannot inject refresh redirects or weaken CSP', () => {
    const out = sanitizeEmailPreviewHtml(
      '<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><meta name="referrer" content="unsafe-url"></head><body>Hi</body></html>',
    );
    expect(out).not.toContain('refresh');
    expect(out).not.toContain('unsafe-url');
    expect(out.match(/http-equiv="Content-Security-Policy"/g)?.length).toBe(1);
  });

  it('strips <script>, <iframe>, <object>, <embed>, <form>, <input>, <button>, <base> and their contents', () => {
    const raw = `
      <html><body>
        <base href="https://evil.example/">
        <script>window.alert("xss")</script>
        <iframe srcdoc="<script>alert(1)</script>">fallback</iframe>
        <object data="https://evil.example/a.swf">obj</object>
        <embed src="https://evil.example/a.swf">
        <form action="https://evil.example/steal"><input name="pw"><button>Go</button></form>
        <p>Safe body</p>
      </body></html>
    `;
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('alert(');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<iframe');
    expect(out).not.toContain('<object');
    expect(out).not.toContain('<embed');
    expect(out).not.toContain('<form');
    expect(out).not.toContain('<input');
    expect(out).not.toContain('<button');
    expect(out).not.toContain('<base');
    expect(out).toContain('<p>Safe body</p>');
  });

  it('prevents allow-scripts mXSS via <noscript>, <xmp>, <noembed>, <noframes>, <title>, <textarea>, <plaintext>', () => {
    const raw = [
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
      '<xmp><img src=x onerror=alert(2)></xmp>',
      '<noembed><script>alert(3)</script></noembed>',
      '<noframes><script>alert(4)</script></noframes>',
      '<title></title><p>After title</p>',
      '<textarea></textarea>',
      '<p>Before plaintext</p><plaintext><img src=x onerror=alert(5)>',
    ].join('');
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('alert(');
    expect(out).not.toContain('<noscript');
    expect(out).not.toContain('<xmp');
    expect(out).not.toContain('<plaintext');
    expect(out).toContain('<p>After title</p>');
    expect(out).toContain('<p>Before plaintext</p>');
  });

  it('strips <svg>, <math>, <template>, <video>, <audio>, <source>, <track> including nested foreign tags', () => {
    const raw = `
      <svg onload="alert(1)"><svg><script>alert(2)</script></svg><a xlink:href="javascript:alert(3)">x</a></svg>
      <svg/>
      <math><mtext><img src=x onerror=alert(4)></mtext></math>
      <template><script>alert(5)</script></template>
      <video poster="https://evil.example/p.jpg"><source src="https://evil.example/v.mp4"></video>
      <audio src="https://evil.example/a.mp3"></audio>
      <p>Kept</p>
    `;
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('<svg');
    expect(out).not.toContain('<math');
    expect(out).not.toContain('<template');
    expect(out).not.toContain('<video');
    expect(out).not.toContain('<audio');
    expect(out).not.toContain('alert(');
    expect(out).toContain('<p>Kept</p>');
  });

  it('strips HTML comments including --!> HTML5 closers and bogus <? / <! comments', () => {
    const raw =
      '<!-- a --!><script>alert(1)</script><!--[if mso]><table><tr><td>MSO</td></tr></table><![endif]--><?xml version="1.0"?><!bogus><p>Clean</p>';
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('alert(1)');
    expect(out).not.toContain('MSO');
    expect(out).not.toContain('bogus');
    expect(out).not.toContain('xml');
    expect(out).toContain('<p>Clean</p>');
  });

  it('strips all inline event handlers and malformed slash-separated attributes', () => {
    const out = sanitizeEmailPreviewHtml(
      '<img/src="https://cdn.example.com/a.png"/onerror=alert(1) onclick="alert(2)" srcset="https://evil.example/x.png 2x" alt="Logo">',
    );
    expect(out).toContain('src="https://cdn.example.com/a.png"');
    expect(out).toContain('alt="Logo"');
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('srcset');
    expect(out).not.toContain('alert(');
  });

  it('blocks javascript:, vbscript:, http://, data:image/svg+xml, and HTML-entity encoded image URLs while allowing safe https/raster data images', () => {
    const raw = [
      '<img src="javascript:alert(1)">',
      '<img src="&#106;&#97;&#118;&#97;script:alert(2)">',
      '<img src="http://insecure.example.com/pixel.gif">',
      '<img src="data:image/svg+xml;base64,PHN2Zy8+">',
      '<img src="data:text/html;base64,PHNjcmlwdD4=">',
      '<img src="https://cdn.example.com/hero.png">',
      '<img src="data:image/png;base64,iVBORw0KGgo=">',
    ].join('');
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('insecure.example.com');
    expect(out).not.toContain('svg+xml');
    expect(out).not.toContain('text/html');
    expect(out).toContain('src="https://cdn.example.com/hero.png"');
    expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it('neutralizes <a> navigation (removes href, marks data-notifuse-link, preserves safe tooltip) to prevent accidental unsubscribe/magic-link clicks', () => {
    const raw = [
      '<a href="https://app.example.com/unsub?token=secret" style="color:#fff">Unsubscribe</a>',
      '<a href="javascript:alert(1)">Bad link</a>',
      '<a href="mailto:hi@example.com" title="Email us">Contact</a>',
    ].join('');
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('href=');
    expect(out).not.toContain('javascript:');
    expect(out).toContain('title="https://app.example.com/unsub?token=secret"');
    expect(out).toContain('title="Email us"');
    expect(out).toContain('data-notifuse-link="1"');
    expect(out).toContain('style="color:#fff"');
  });

  it('allows only https:// rel=stylesheet <link> tags (e.g. Google Fonts) and strips http:// or other rel values', () => {
    const raw = [
      '<head>',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Inter" onload="alert(1)">',
      '<link rel="stylesheet" href="http://insecure.example.com/a.css">',
      '<link rel="preload" href="https://evil.example.com/a.js">',
      '<link rel="stylesheet alternate" href="https://evil.example.com/b.css">',
      '</head><body>Hi</body>',
    ].join('');
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).toContain(
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Inter">',
    );
    expect(out).not.toContain('onload');
    expect(out).not.toContain('insecure.example.com');
    expect(out).not.toContain('preload');
    expect(out).not.toContain('evil.example.com');
  });

  it('hardens <style> and inline style attributes against @import, expression(), CSS escapes, image-set(), and </style> breakout', () => {
    const raw = `
      <head>
        <style>
          @import url("https://evil.example/track.css");
          @\\69 mport "https://evil.example/escaped.css";
          @\\069mport "https://evil.example/leading-zero.css";
          @\\000069\\00006d\\p\\o\\r\\t
            "https://evil.example/multiline.css";
          .a { background: url("javascript:alert(1)"); }
          .b { background: url("\\6a avascript:alert(2)"); }
          .c { background: url("data:image/svg+xml;base64,PHN2Zz4="); }
          .d { background: image-set(url("https://evil.example/x.png") 1x); }
          .e { width: expression(alert(3)); \\65 xpression(alert(6)); behavior: url(evil.htc); \\62 ehavior: url(evil2.htc); -moz-binding: url(x.xml); }
          .f { background: url("https://cdn.example.com/bg.jpg"); color: #222; }
          .g { content: "</style><script>alert(4)</script>"; }
        </style>
      </head>
      <body style="background-color:#f4f4f4;background-image:url('javascript:alert(5)')">
        <div style="color:#111;background:url(https://cdn.example.com/card.png)">Card</div>
      </body>
    `;
    const out = sanitizeEmailPreviewHtml(raw);
    expect(out).not.toContain('@import');
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('svg+xml');
    expect(out).not.toContain('image-set');
    expect(out).not.toContain('expression(');
    expect(out).not.toContain('behavior:');
    expect(out).not.toContain('-moz-binding');
    expect(out).not.toContain('<script>alert(4)');
    expect(out).toContain('url("https://cdn.example.com/bg.jpg")');
    expect(out).toContain('color: #222');
    expect(out).toContain('background-color:#f4f4f4');
    expect(out).toContain('url(&quot;https://cdn.example.com/card.png&quot;)');
  });

  it('preserves valid MJML email table structure, inline styling, lang/dir, and media queries', () => {
    const mjmlHtml = `
      <!doctype html>
      <html lang="fr" dir="ltr">
        <head>
          <style type="text/css">
            @media only screen and (min-width:480px) {
              .mj-column-per-100 { width:100% !important; max-width: 100%; }
            }
          </style>
        </head>
        <body style="word-spacing:normal;background-color:#F4F4F4;">
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
            <tr><td align="center"><p style="font-size:16px;">Bonjour Claire !</p></td></tr>
          </table>
        </body>
      </html>
    `;
    const out = sanitizeEmailPreviewHtml(mjmlHtml);
    expect(out).toContain('<html lang="fr" dir="ltr">');
    expect(out).toContain('@media only screen and (min-width:480px)');
    expect(out).toContain('<body style="word-spacing:normal;background-color:#F4F4F4;">');
    expect(out).toContain('<table role="presentation" cellpadding="0" cellspacing="0" width="100%">');
    expect(out).toContain('<p style="font-size:16px;">Bonjour Claire !</p>');
  });

  it('throws EmailPreviewHtmlTooLargeError when input exceeds the 1.5 MB limit', () => {
    const huge = `<p>${'a'.repeat(MAX_EMAIL_PREVIEW_HTML_BYTES + 100)}</p>`;
    expect(() => sanitizeEmailPreviewHtml(huge)).toThrow(
      EmailPreviewHtmlTooLargeError,
    );
  });

  it('handles sanitizeCssText directly for nested parentheses and unclosed comments', () => {
    expect(sanitizeCssText('/* unclosed comment')).toBe('');
    expect(sanitizeCssText('width: expression((1 + 2)); color: red;')).toContain(
      'width: none; color: red;',
    );
  });
});
