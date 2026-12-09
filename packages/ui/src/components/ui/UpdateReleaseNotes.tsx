import React from 'react';
import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { openExternalUrl, parseUrlSafely } from '@/lib/url';

// GitHub's Atom feed supplies HTML. Host updates can supply Markdown, and the
// desktop updater can prefix the HTML for each release with a Markdown heading.
const markdown = new Marked({ gfm: true });

function renderNotes(content: string, releaseUrl: string): string {
  const notes = DOMPurify.sanitize(markdown.parse(content, { async: false }), {
    RETURN_DOM: true,
    ALLOWED_TAGS: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'a', 'strong', 'b', 'em', 'i', 'del', 's',
      'blockquote', 'pre', 'code', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  if (!notes) return '';
  for (const link of notes.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const target = parseUrlSafely(link.getAttribute('href')!, releaseUrl);
    if (target?.protocol === 'https:' || target?.protocol === 'http:') {
      link.setAttribute('href', target.href);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    } else link.replaceWith(...link.childNodes);
  }
  return notes.innerHTML;
}

export function UpdateReleaseNotes({ content, releaseUrl }: { content: string; releaseUrl: string }) {
  const html = React.useMemo(() => renderNotes(content, releaseUrl), [content, releaseUrl]);
  return <div
    className="markdown-content typography-markdown-body min-w-0 break-words [&_a]:text-[var(--primary-base)] [&_pre]:overflow-x-auto"
    onClick={event => {
      const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
      if (!link) return;
      event.preventDefault();
      void openExternalUrl(link.href);
    }}
    dangerouslySetInnerHTML={{ __html: html }}
  />;
}
