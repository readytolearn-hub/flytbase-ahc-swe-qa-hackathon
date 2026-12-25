import { describe, expect, it } from 'vitest';
import { parseMessageLinks } from './links';

describe('parseMessageLinks', () => {
  it('linkifies http and https URLs and preserves surrounding text', () => {
    expect(parseMessageLinks('Check https://example.com/a?x=1 and http://localhost:4010/!')).toEqual([
      { kind: 'text', value: 'Check ' },
      { kind: 'link', value: 'https://example.com/a?x=1', href: 'https://example.com/a?x=1' },
      { kind: 'text', value: ' and ' },
      { kind: 'link', value: 'http://localhost:4010/', href: 'http://localhost:4010/' },
      { kind: 'text', value: '!' },
    ]);
  });

  it('keeps javascript: and data: URIs as plain text', () => {
    const js = 'javascript:alert(1)';
    const data = 'data:text/html,<script>alert(1)</script>';
    expect(parseMessageLinks(js)).toEqual([{ kind: 'text', value: js }]);
    expect(parseMessageLinks(data)).toEqual([{ kind: 'text', value: data }]);
  });

  it('keeps plain text messages unchanged', () => {
    expect(parseMessageLinks('hello team')).toEqual([{ kind: 'text', value: 'hello team' }]);
  });

  it('handles very long https URLs as a single link part', () => {
    const longUrl = `https://example.com/${'a'.repeat(120)}`;
    expect(parseMessageLinks(longUrl)).toEqual([
      { kind: 'link', value: longUrl, href: longUrl },
    ]);
  });
});
