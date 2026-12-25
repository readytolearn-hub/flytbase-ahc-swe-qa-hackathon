export type MessagePart =
  | { kind: 'text'; value: string }
  | { kind: 'link'; value: string; href: string };

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

export function parseMessageLinks(text: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(URL_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;

    if (start > lastIndex) {
      parts.push({ kind: 'text', value: text.slice(lastIndex, start) });
    }

    // Trim common trailing punctuation that is usually sentence grammar, not part of the URL.
    const trimmed = raw.replace(/[.,;:!?)]+$/, '');
    const trailing = raw.slice(trimmed.length);

    let isSafeHttp = false;
    try {
      const parsed = new URL(trimmed);
      isSafeHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      isSafeHttp = false;
    }

    if (isSafeHttp) {
      parts.push({ kind: 'link', value: trimmed, href: trimmed });
      if (trailing) parts.push({ kind: 'text', value: trailing });
    } else {
      parts.push({ kind: 'text', value: raw });
    }

    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    parts.push({ kind: 'text', value: text.slice(lastIndex) });
  }

  return parts.length > 0 ? parts : [{ kind: 'text', value: text }];
}
