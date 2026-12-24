/**
 * A robust, dependency-free HTML sanitizer to prevent XSS attacks in blog posts.
 * Uses the browser DOMParser to construct a true AST in memory and whitelist valid tags and attributes.
 */
const ALLOWED_TAGS = new Set([
  'p', 'br', 'strong', 'em', 'u', 's', 'b', 'i', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'hr',
  'a', 'img', 'figure', 'figcaption', 'span', 'div',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'iframe' // conditionally allowed below for safe video embeds
]);

// SEC-19: 'style' attribute removed to prevent CSS injection & clickjacking; user 'id' is namespaced below
const ALLOWED_ATTRS = new Set([
  'href', 'src', 'alt', 'title', 'class', 'id', 'target', 'rel',
  'width', 'height', 'frameborder', 'allow', 'allowfullscreen', 'colspan', 'rowspan'
]);

const SAFE_URL_PATTERN = /^(https?:\/\/|\/(?!\/)|#|mailto:|tel:)/i;

const SAFE_IFRAME_SRC = /^https:\/\/(www\.)?(youtube\.com\/embed\/|youtube-nocookie\.com\/embed\/|player\.vimeo\.com\/video\/)/i;

const SAFE_IFRAME_ALLOW_TOKENS = new Set([
  'accelerometer',
  'autoplay',
  'clipboard-write',
  'encrypted-media',
  'gyroscope',
  'picture-in-picture',
  'web-share',
  'fullscreen'
]);

const UNSAFE_CLASS_BASE_RE = /^(fixed|sticky|absolute|inset(?:-[xy])?-.+|top-.+|bottom-.+|left-.+|right-.+|z-.+|pointer-events-.+|opacity-0|invisible|sr-only|w-screen|h-screen|min-h-screen|min-w-screen|translate-.+|scale-.+|transform)$/;

function escapeHtmlText(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeClasses(rawClass: string): string {
  return rawClass
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => {
      // Strip responsive/state prefixes and !important flag before checking base utility
      const base = token.split(':').pop()!.replace(/^!+/, '').replace(/^-/, '').toLowerCase();
      return !UNSAFE_CLASS_BASE_RE.test(base);
    })
    .join(' ');
}

export const sanitizeHtml = (html: string): string => {
  if (!html) return '';

  if (typeof DOMParser === 'undefined') {
    // #561: Strict escaping fallback in non-DOM / Node environments
    return escapeHtmlText(html);
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const cleanNode = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const tagName = el.tagName.toLowerCase();

      // If tag is not in whitelist, remove it completely
      if (!ALLOWED_TAGS.has(tagName)) {
        el.remove();
        return;
      }

      // Special validation for iframe: must strictly match YouTube / Vimeo embed patterns
      if (tagName === 'iframe') {
        const src = el.getAttribute('src') || '';
        if (!SAFE_IFRAME_SRC.test(src.trim())) {
          el.remove();
          return;
        }
        el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
      }

      // Clean attributes
      const attrs = Array.from(el.attributes);
      for (const attr of attrs) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();

        // Strip any event handler attribute (e.g., onload, onclick, onerror)
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
          continue;
        }

        // Only allow whitelisted attributes
        if (!ALLOWED_ATTRS.has(name)) {
          if (!(tagName === 'iframe' && name === 'sandbox')) {
            el.removeAttribute(attr.name);
          }
          continue;
        }

        // Restrict iframe allow permissions strictly
        if (name === 'allow') {
          if (tagName !== 'iframe') {
            el.removeAttribute(attr.name);
            continue;
          }
          const safeAllow = value
            .split(';')
            .map(part => part.trim().toLowerCase().split(/\s+/)[0])
            .filter(tok => SAFE_IFRAME_ALLOW_TOKENS.has(tok));
          if (safeAllow.length > 0) {
            el.setAttribute('allow', safeAllow.join('; '));
          } else {
            el.removeAttribute(attr.name);
          }
          continue;
        }

        if (name === 'frameborder' && value !== '0' && value !== '1') {
          el.setAttribute('frameborder', '0');
          continue;
        }

        // #561: Strip overlay/clickjacking/UI-redressing utility classes
        if (name === 'class') {
          const safeClass = sanitizeClasses(value);
          if (safeClass) {
            el.setAttribute('class', safeClass);
          } else {
            el.removeAttribute(attr.name);
          }
          continue;
        }

        // Restrict target to safe values only
        if (name === 'target') {
          const normTarget = value.toLowerCase();
          if (normTarget !== '_blank' && normTarget !== '_self') {
            el.removeAttribute(attr.name);
            continue;
          }
          el.setAttribute('target', normTarget);
          continue;
        }

        // Validate URLs in href or src attributes
        if (name === 'href' || name === 'src') {
          if (!SAFE_URL_PATTERN.test(value) && !value.startsWith('./') && !value.startsWith('../')) {
            el.removeAttribute(attr.name);
            continue;
          }
        }

        // SEC-19: Namespace id attributes to prevent DOM clobbering
        if (name === 'id') {
          el.setAttribute('id', 'udf-content-' + value.replace(/[^a-zA-Z0-9_-]/g, ''));
        }
      }

      // Security hardening for external links (case-insensitive check after all attributes processed)
      if (tagName === 'a' && (el.getAttribute('target') || '').trim().toLowerCase() === '_blank') {
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }

    // Recursively clean children
    let child = node.firstChild;
    while (child) {
      const next = child.nextSibling;
      cleanNode(child);
      child = next;
    }
  };

  Array.from(doc.body.childNodes).forEach(node => cleanNode(node));

  return doc.body.innerHTML;
};
