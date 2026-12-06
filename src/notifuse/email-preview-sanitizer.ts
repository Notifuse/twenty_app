export const MAX_EMAIL_PREVIEW_HTML_BYTES = 1_500_000;

export const EMAIL_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; connect-src 'none'; media-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline' https:; img-src https: data:; font-src https: data:;";

const PREVIEW_LINK_STYLE =
  'a[data-notifuse-link]{cursor:default;}a[data-notifuse-link]:not([style*="color"]){color:#1a73e8;text-decoration:underline;}';

export class EmailPreviewHtmlTooLargeError extends Error {
  constructor(bytes: number) {
    super(`Email preview HTML exceeds maximum size (${bytes} bytes)`);
    this.name = 'EmailPreviewHtmlTooLargeError';
  }
}

const RAWTEXT_DROP_TAGS = new Set([
  'script',
  'noscript',
  'xmp',
  'noembed',
  'noframes',
  'textarea',
  'title',
  'iframe',
]);

const NESTED_DROP_TAGS = new Set([
  'svg',
  'math',
  'object',
  'applet',
  'template',
  'form',
  'select',
  'option',
  'button',
  'video',
  'audio',
  'frameset',
]);

const SELF_CLOSING_FOREIGN_DROP_TAGS = new Set(['svg', 'math']);

const SINGLE_DROP_TAGS = new Set([
  'meta',
  'base',
  'embed',
  'frame',
  'input',
  'source',
  'track',
]);

const VOID_HTML_TAGS = new Set([
  'area',
  'br',
  'col',
  'hr',
  'img',
  'link',
  'wbr',
]);

const SAFE_BODY_TAGS = new Set([
  'a',
  'abbr',
  'address',
  'area',
  'article',
  'aside',
  'b',
  'bdi',
  'bdo',
  'big',
  'blockquote',
  'br',
  'caption',
  'center',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'font',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'picture',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'tt',
  'u',
  'ul',
  'var',
  'wbr',
]);

const SAFE_GENERAL_ATTRS = new Set([
  'id',
  'class',
  'title',
  'alt',
  'lang',
  'dir',
  'role',
  'width',
  'height',
  'align',
  'valign',
  'bgcolor',
  'color',
  'border',
  'cellpadding',
  'cellspacing',
  'colspan',
  'rowspan',
  'headers',
  'scope',
  'face',
  'size',
  'start',
  'type',
  'reversed',
  'open',
  'summary',
]);

const SAFE_HTML_ROOT_ATTRS = new Set(['lang', 'dir']);
const SAFE_BODY_ROOT_ATTRS = new Set([
  'style',
  'bgcolor',
  'text',
  'class',
  'id',
  'dir',
  'lang',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
  sol: '/',
  bsol: '\\',
  lpar: '(',
  rpar: ')',
  semi: ';',
  nbsp: ' ',
};

const SAFE_DATA_IMAGE_REGEX =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;

const isAsciiWhitespace = (code: number): boolean =>
  code === 0x20 ||
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0d ||
  code === 0x0c;

const isTagNameStart = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

const isTagNameChar = (code: number): boolean =>
  isTagNameStart(code) ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0x2d ||
  code === 0x3a;

const decodeHtmlEntities = (input: string): string =>
  input.replace(
    /&(?:#x([0-9a-fA-F]{1,8});?|#([0-9]{1,8});?|([a-zA-Z]{2,12});?)/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return '';
          }
        }
        return '';
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return '';
          }
        }
        return '';
      }
      if (named !== undefined) {
        const mapped = NAMED_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return match;
    },
  );

const escapeAttrValue = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const stripControlAndWhitespace = (value: string): string =>
  value.replace(/[\u0000-\u0020\u007f]+/g, '');

const decodeCssEscapes = (value: string): string =>
  value.replace(/\\(?:([0-9a-fA-F]{1,6})[\t\n\f\r ]?|([\s\S]))/g, (_m, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return '';
        }
      }
      return '';
    }
    return ch ?? '';
  });

export const sanitizeImageUrl = (rawValue: string): string | null => {
  const decoded = decodeHtmlEntities(rawValue).trim();
  const compact = stripControlAndWhitespace(decoded);
  if (!compact) return null;

  const lower = compact.toLowerCase();
  if (lower.startsWith('https://')) {
    return decoded;
  }
  if (SAFE_DATA_IMAGE_REGEX.test(compact)) {
    return compact;
  }
  return null;
};

const sanitizeLinkTooltipUrl = (rawValue: string): string | null => {
  const decoded = decodeHtmlEntities(rawValue).trim();
  const compact = stripControlAndWhitespace(decoded);
  if (!compact) return null;

  const lower = compact.toLowerCase();
  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('tel:') ||
    compact.startsWith('#')
  ) {
    return decoded;
  }
  return null;
};

const sanitizeHttpsStylesheetUrl = (rawValue: string): string | null => {
  const decoded = decodeHtmlEntities(rawValue).trim();
  const compact = stripControlAndWhitespace(decoded);
  if (!compact) return null;
  if (compact.toLowerCase().startsWith('https://')) {
    return decoded;
  }
  return null;
};

const findMatchingParen = (input: string, openIndex: number): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const ALLOWED_CSS_AT_RULES = new Set([
  'media',
  'supports',
  'font-face',
  'keyframes',
  '-webkit-keyframes',
  'page',
  'layer',
]);

const isCssIdentChar = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') ||
  (ch >= 'A' && ch <= 'Z') ||
  (ch >= '0' && ch <= '9') ||
  ch === '-' ||
  ch === '_' ||
  ch.charCodeAt(0) >= 0x80;

const readCssIdentOrEscaped = (
  css: string,
  start: number,
): { raw: string; decoded: string; end: number } => {
  let i = start;
  while (i < css.length) {
    const ch = css[i] ?? '';
    if (ch === '\\') {
      i += 1;
      if (i >= css.length) break;
      const esc = css[i] ?? '';
      if (/[0-9a-fA-F]/.test(esc)) {
        let hexCount = 0;
        while (i < css.length && hexCount < 6 && /[0-9a-fA-F]/.test(css[i] ?? '')) {
          i += 1;
          hexCount += 1;
        }
        if (i < css.length && /[\t\n\f\r ]/.test(css[i] ?? '')) {
          if (css[i] === '\r' && css[i + 1] === '\n') {
            i += 2;
          } else {
            i += 1;
          }
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (isCssIdentChar(ch)) {
      i += 1;
      continue;
    }
    break;
  }
  const raw = css.slice(start, i);
  return { raw, decoded: decodeCssEscapes(raw), end: i };
};

const skipCssString = (css: string, quoteIndex: number): number => {
  const quote = css[quoteIndex];
  let i = quoteIndex + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return css.length;
};

const skipDisallowedAtRule = (css: string, fromIndex: number): number => {
  let i = fromIndex;
  let parenDepth = 0;
  let braceDepth = 0;

  while (i < css.length) {
    const ch = css[i] ?? '';
    if (ch === '"' || ch === "'") {
      i = skipCssString(css, i);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        i += 1;
        if (braceDepth === 0 && parenDepth === 0) {
          return i;
        }
        continue;
      }
      return i;
    }
    if (ch === ';' && parenDepth === 0 && braceDepth === 0) {
      return i + 1;
    }
    i += 1;
  }
  return css.length;
};

const skipCssDeclarationValue = (css: string, fromIndex: number): number => {
  let i = fromIndex;
  let parenDepth = 0;
  while (i < css.length) {
    const ch = css[i] ?? '';
    if (ch === '"' || ch === "'") {
      i = skipCssString(css, i);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
      continue;
    }
    if (parenDepth === 0) {
      if (ch === ';') return i + 1;
      if (ch === '}') return i;
    }
    i += 1;
  }
  return css.length;
};

export const sanitizeCssText = (rawCss: string): string => {
  // Strip all CSS comments (including unclosed trailing comments) first.
  const css = rawCss.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');

  let out = '';
  let i = 0;

  while (i < css.length) {
    const ch = css[i] ?? '';

    if (ch === '"' || ch === "'") {
      const end = skipCssString(css, i);
      out += css.slice(i, end);
      i = end;
      continue;
    }

    if (ch === '@') {
      const ident = readCssIdentOrEscaped(css, i + 1);
      const ruleName = ident.decoded.trim().toLowerCase();
      if (!ruleName || !ALLOWED_CSS_AT_RULES.has(ruleName)) {
        i = skipDisallowedAtRule(css, ident.end);
        continue;
      }
      out += `@${ruleName}`;
      i = ident.end;
      continue;
    }

    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdentOrEscaped(css, i);
      if (ident.end > i) {
        const lowerIdent = ident.decoded.toLowerCase();
        let wsEnd = ident.end;
        while (wsEnd < css.length && /[\t\n\f\r ]/.test(css[wsEnd] ?? '')) {
          wsEnd += 1;
        }

        // Check legacy script-capable CSS properties (-moz-binding, behavior), even if CSS-escaped.
        if (
          wsEnd < css.length &&
          css[wsEnd] === ':' &&
          (lowerIdent === '-moz-binding' || lowerIdent === 'behavior')
        ) {
          i = skipCssDeclarationValue(css, wsEnd + 1);
          continue;
        }

        // Check CSS function calls (url, expression, image-set, -webkit-image-set), even if CSS-escaped.
        if (wsEnd < css.length && css[wsEnd] === '(') {
          if (
            lowerIdent === 'expression' ||
            lowerIdent === 'image-set' ||
            lowerIdent === '-webkit-image-set'
          ) {
            const closeParen = findMatchingParen(css, wsEnd);
            out += 'none';
            if (closeParen === -1) {
              break;
            }
            i = closeParen + 1;
            continue;
          }

          if (lowerIdent === 'url') {
            const closeParen = findMatchingParen(css, wsEnd);
            if (closeParen === -1) {
              out += 'none';
              break;
            }
            let inner = css.slice(wsEnd + 1, closeParen).trim();
            if (
              (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) ||
              (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
            ) {
              inner = inner.slice(1, -1);
            }
            const unescaped = decodeCssEscapes(inner).trim();
            const safeUrl = sanitizeImageUrl(unescaped);
            if (safeUrl) {
              const escapedForCss = safeUrl.replace(/["\\\n\r\f]/g, (escCh) =>
                `\\${escCh.charCodeAt(0).toString(16)} `,
              );
              out += `url("${escapedForCss}")`;
            } else {
              out += 'none';
            }
            i = closeParen + 1;
            continue;
          }
        }

        out += ident.raw;
        i = ident.end;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  // Prevent closing </style> breakout inside <style> text content.
  return out.replace(/<\s*\/\s*style/gi, '\\3c /style');
};

interface ParsedAttribute {
  name: string;
  value: string;
  hasValue: boolean;
}

interface ParsedTag {
  name: string;
  attrs: ParsedAttribute[];
  selfClosing: boolean;
  endIndex: number;
}

const parseStartTag = (input: string, ltIndex: number): ParsedTag | null => {
  const len = input.length;
  let i = ltIndex + 1;
  if (i >= len || !isTagNameStart(input.charCodeAt(i))) {
    return null;
  }

  const nameStart = i;
  while (i < len && isTagNameChar(input.charCodeAt(i))) {
    i += 1;
  }
  const name = input.slice(nameStart, i).toLowerCase();

  const attrs: ParsedAttribute[] = [];
  let selfClosing = false;

  while (i < len) {
    while (i < len && isAsciiWhitespace(input.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const ch = input.charCodeAt(i);
    if (ch === 0x3e) {
      // '>'
      return { name, attrs, selfClosing, endIndex: i + 1 };
    }
    if (ch === 0x2f) {
      // '/'
      if (i + 1 < len && input.charCodeAt(i + 1) === 0x3e) {
        selfClosing = true;
        return { name, attrs, selfClosing, endIndex: i + 2 };
      }
      // Stray '/' inside tag acts as an attribute separator in HTML5.
      i += 1;
      continue;
    }

    const attrNameStart = i;
    while (
      i < len &&
      !isAsciiWhitespace(input.charCodeAt(i)) &&
      input.charCodeAt(i) !== 0x3d && // '='
      input.charCodeAt(i) !== 0x3e && // '>'
      input.charCodeAt(i) !== 0x2f // '/'
    ) {
      i += 1;
    }
    const attrName = input.slice(attrNameStart, i).toLowerCase();
    if (!attrName) {
      i += 1;
      continue;
    }

    while (i < len && isAsciiWhitespace(input.charCodeAt(i))) {
      i += 1;
    }

    let attrValue = '';
    let hasValue = false;
    if (i < len && input.charCodeAt(i) === 0x3d) {
      hasValue = true;
      i += 1;
      while (i < len && isAsciiWhitespace(input.charCodeAt(i))) {
        i += 1;
      }
      if (i < len && (input.charCodeAt(i) === 0x22 || input.charCodeAt(i) === 0x27)) {
        const quote = input.charCodeAt(i);
        i += 1;
        const valStart = i;
        while (i < len && input.charCodeAt(i) !== quote) {
          i += 1;
        }
        attrValue = input.slice(valStart, i);
        if (i < len && input.charCodeAt(i) === quote) {
          i += 1;
        }
      } else {
        const valStart = i;
        while (
          i < len &&
          !isAsciiWhitespace(input.charCodeAt(i)) &&
          input.charCodeAt(i) !== 0x3e
        ) {
          i += 1;
        }
        attrValue = input.slice(valStart, i);
      }
    }

    attrs.push({ name: attrName, value: attrValue, hasValue });
  }

  return { name, attrs, selfClosing, endIndex: len };
};

const findRawTextCloseEnd = (
  input: string,
  fromIndex: number,
  tagName: string,
): { contentEnd: number; tagEnd: number } => {
  const lower = input.toLowerCase();
  const needle = `</${tagName}`;
  let pos = fromIndex;

  while (pos < input.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) {
      return { contentEnd: input.length, tagEnd: input.length };
    }
    const afterName = idx + needle.length;
    if (afterName >= input.length) {
      return { contentEnd: idx, tagEnd: input.length };
    }
    const nextCode = input.charCodeAt(afterName);
    if (isAsciiWhitespace(nextCode) || nextCode === 0x2f || nextCode === 0x3e) {
      const gt = input.indexOf('>', afterName);
      return {
        contentEnd: idx,
        tagEnd: gt === -1 ? input.length : gt + 1,
      };
    }
    pos = afterName;
  }

  return { contentEnd: input.length, tagEnd: input.length };
};

const findCommentCloseEnd = (input: string, startAfterOpen: number): number => {
  // HTML5 comment ends at '-->' or '--!>' (and short comments '<!-->' / '<!--->' close early).
  if (input.startsWith('>', startAfterOpen)) return startAfterOpen + 1;
  if (input.startsWith('->', startAfterOpen)) return startAfterOpen + 2;

  let i = startAfterOpen;
  while (i < input.length) {
    const dash = input.indexOf('--', i);
    if (dash === -1) return input.length;
    if (input.startsWith('-->', dash)) {
      return dash + 3;
    }
    if (input.startsWith('--!>', dash)) {
      return dash + 4;
    }
    i = dash + 1;
  }
  return input.length;
};

const isAllowedSafeAttrName = (name: string): boolean => {
  if (!/^[a-z][a-z0-9-]*$/i.test(name)) return false;
  if (name.startsWith('on')) return false;
  if (name.startsWith('aria-')) return true;
  if (name.startsWith('data-') && name !== 'data-notifuse-link') return true;
  return SAFE_GENERAL_ATTRS.has(name);
};

const serializeSanitizedAttrs = (
  tagName: string,
  attrs: ParsedAttribute[],
  allowedSet?: Set<string>,
): string => {
  const out: string[] = [];
  const emitted = new Set<string>();
  let existingTitle: string | null = null;
  let linkTooltipUrl: string | null = null;

  for (const attr of attrs) {
    const name = attr.name;
    if (allowedSet && !allowedSet.has(name)) continue;

    if (name === 'style') {
      if (emitted.has('style')) continue;
      const decodedStyle = decodeHtmlEntities(attr.value);
      const safeCss = sanitizeCssText(decodedStyle).trim();
      if (safeCss) {
        emitted.add('style');
        out.push(`style="${escapeAttrValue(safeCss)}"`);
      }
      continue;
    }

    if (name === 'src' || name === 'background') {
      if (emitted.has(name)) continue;
      const safeUrl = sanitizeImageUrl(attr.value);
      if (safeUrl) {
        emitted.add(name);
        out.push(`${name}="${escapeAttrValue(safeUrl)}"`);
      }
      continue;
    }

    if (name === 'href') {
      if (tagName === 'a' || tagName === 'area') {
        const tooltip = sanitizeLinkTooltipUrl(attr.value);
        if (tooltip && !linkTooltipUrl) {
          linkTooltipUrl = tooltip;
        }
      }
      continue;
    }

    if (name === 'title') {
      if (emitted.has('title')) continue;
      const decodedTitle = decodeHtmlEntities(attr.value).trim();
      if (decodedTitle) {
        existingTitle = decodedTitle;
        emitted.add('title');
        out.push(`title="${escapeAttrValue(decodedTitle)}"`);
      }
      continue;
    }

    if (!allowedSet && !isAllowedSafeAttrName(name)) {
      continue;
    }
    if (emitted.has(name)) continue;
    emitted.add(name);

    if (!attr.hasValue) {
      out.push(name);
    } else {
      const decoded = decodeHtmlEntities(attr.value);
      out.push(`${name}="${escapeAttrValue(decoded)}"`);
    }
  }

  if (tagName === 'a' || tagName === 'area') {
    if (!existingTitle && linkTooltipUrl) {
      out.push(`title="${escapeAttrValue(linkTooltipUrl)}"`);
    }
    if (tagName === 'a') {
      out.push('data-notifuse-link="1"');
    }
  }

  return out.length > 0 ? ` ${out.join(' ')}` : '';
};

export const sanitizeEmailPreviewHtml = (rawHtml: string): string => {
  const inputBytes = Buffer.byteLength(rawHtml, 'utf8');
  if (inputBytes > MAX_EMAIL_PREVIEW_HTML_BYTES) {
    throw new EmailPreviewHtmlTooLargeError(inputBytes);
  }

  const headParts: string[] = [];
  const bodyParts: string[] = [];
  let htmlRootAttrs = '';
  let bodyRootAttrs = '';

  let inHead = false;
  let nestedDropTag: string | null = null;
  let nestedDropDepth = 0;

  let i = 0;
  const len = rawHtml.length;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      if (nestedDropDepth === 0 && !inHead) {
        bodyParts.push(rawHtml.slice(i));
      }
      break;
    }

    if (lt > i && nestedDropDepth === 0 && !inHead) {
      bodyParts.push(rawHtml.slice(i, lt));
    }

    const next = lt + 1 < len ? rawHtml.charCodeAt(lt + 1) : -1;

    // Comment, DOCTYPE, CDATA, or bogus declaration '<!...'
    if (next === 0x21) {
      if (rawHtml.startsWith('<!--', lt)) {
        i = findCommentCloseEnd(rawHtml, lt + 4);
      } else if (rawHtml.startsWith('<![CDATA[', lt)) {
        const endCdata = rawHtml.indexOf(']]>', lt + 9);
        i = endCdata === -1 ? len : endCdata + 3;
      } else {
        const gt = rawHtml.indexOf('>', lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      continue;
    }

    // Processing instruction / bogus comment '<?...'
    if (next === 0x3f) {
      const gt = rawHtml.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Closing tag '</...'
    if (next === 0x2f) {
      let j = lt + 2;
      if (j < len && isTagNameStart(rawHtml.charCodeAt(j))) {
        const nameStart = j;
        while (j < len && isTagNameChar(rawHtml.charCodeAt(j))) {
          j += 1;
        }
        const closeName = rawHtml.slice(nameStart, j).toLowerCase();
        const gt = rawHtml.indexOf('>', j);
        i = gt === -1 ? len : gt + 1;

        if (nestedDropDepth > 0) {
          if (closeName === nestedDropTag) {
            nestedDropDepth -= 1;
            if (nestedDropDepth === 0) {
              nestedDropTag = null;
            }
          }
          continue;
        }

        if (closeName === 'head') {
          inHead = false;
          continue;
        }
        if (closeName === 'html' || closeName === 'body') {
          continue;
        }
        if (SAFE_BODY_TAGS.has(closeName) && !VOID_HTML_TAGS.has(closeName) && !inHead) {
          bodyParts.push(`</${closeName}>`);
        }
        continue;
      }
      // Malformed '</...' bogus comment in HTML5 runs to '>'.
      const gt = rawHtml.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Opening tag '<tagName...'
    if (next !== -1 && isTagNameStart(next)) {
      const parsed = parseStartTag(rawHtml, lt);
      if (!parsed) {
        if (nestedDropDepth === 0 && !inHead) {
          bodyParts.push('&lt;');
        }
        i = lt + 1;
        continue;
      }

      i = parsed.endIndex;
      const tag = parsed.name;

      // Track nested depth while skipping a dropped container.
      if (nestedDropDepth > 0) {
        if (tag === nestedDropTag) {
          if (!(parsed.selfClosing && SELF_CLOSING_FOREIGN_DROP_TAGS.has(tag))) {
            nestedDropDepth += 1;
          }
        }
        continue;
      }

      if (tag === 'plaintext') {
        break;
      }

      if (RAWTEXT_DROP_TAGS.has(tag)) {
        const closed = findRawTextCloseEnd(rawHtml, i, tag);
        i = closed.tagEnd;
        continue;
      }

      if (NESTED_DROP_TAGS.has(tag)) {
        if (!(parsed.selfClosing && SELF_CLOSING_FOREIGN_DROP_TAGS.has(tag))) {
          nestedDropTag = tag;
          nestedDropDepth = 1;
        }
        continue;
      }

      if (SINGLE_DROP_TAGS.has(tag)) {
        continue;
      }

      if (tag === 'style') {
        const closed = findRawTextCloseEnd(rawHtml, i, 'style');
        const rawCss = rawHtml.slice(i, closed.contentEnd);
        i = closed.tagEnd;
        const safeCss = sanitizeCssText(rawCss).trim();
        if (safeCss) {
          headParts.push(`<style>${safeCss}</style>`);
        }
        continue;
      }

      if (tag === 'link') {
        const relAttr = parsed.attrs.find((a) => a.name === 'rel');
        const hrefAttr = parsed.attrs.find((a) => a.name === 'href');
        const relTokens = decodeHtmlEntities(relAttr?.value ?? '')
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        const isStylesheetOnly =
          relTokens.length === 1 && relTokens[0] === 'stylesheet';
        const safeHref = hrefAttr ? sanitizeHttpsStylesheetUrl(hrefAttr.value) : null;
        if (isStylesheetOnly && safeHref) {
          headParts.push(
            `<link rel="stylesheet" href="${escapeAttrValue(safeHref)}">`,
          );
        }
        continue;
      }

      if (tag === 'html') {
        if (!htmlRootAttrs) {
          htmlRootAttrs = serializeSanitizedAttrs(
            'html',
            parsed.attrs,
            SAFE_HTML_ROOT_ATTRS,
          );
        }
        continue;
      }

      if (tag === 'head') {
        inHead = true;
        continue;
      }

      if (tag === 'body') {
        inHead = false;
        if (!bodyRootAttrs) {
          bodyRootAttrs = serializeSanitizedAttrs(
            'body',
            parsed.attrs,
            SAFE_BODY_ROOT_ATTRS,
          );
        }
        continue;
      }

      if (inHead) {
        // Non-head-safe content implicitly opens body in HTML5.
        inHead = false;
      }

      if (SAFE_BODY_TAGS.has(tag)) {
        const attrsStr = serializeSanitizedAttrs(tag, parsed.attrs);
        bodyParts.push(`<${tag}${attrsStr}>`);
      }
      continue;
    }

    // Bare '<' not starting a valid tag: escape safely in text.
    if (nestedDropDepth === 0 && !inHead) {
      bodyParts.push('&lt;');
    }
    i = lt + 1;
  }

  const sanitized = [
    '<!DOCTYPE html>',
    `<html${htmlRootAttrs}>`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${EMAIL_PREVIEW_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<style>${PREVIEW_LINK_STYLE}</style>`,
    ...headParts,
    '</head>',
    `<body${bodyRootAttrs}>`,
    bodyParts.join(''),
    '</body>',
    '</html>',
  ].join('\n');

  const outputBytes = Buffer.byteLength(sanitized, 'utf8');
  if (outputBytes > MAX_EMAIL_PREVIEW_HTML_BYTES) {
    throw new EmailPreviewHtmlTooLargeError(outputBytes);
  }

  return sanitized;
};
