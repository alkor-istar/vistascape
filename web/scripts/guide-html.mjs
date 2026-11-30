/**
 * Renders docs/user-guide.md to one static HTML page (`guide.html`) so the
 * per-screen help links (`guide.html#anchor`) resolve in the dev server and in
 * the static build. A deliberately small Markdown subset: headings, paragraphs,
 * ordered/unordered lists, tables, fenced code, **bold**, `code` and links.
 * Heading ids follow the GitHub rule (`headingAnchor`), with `-1`, `-2`
 * suffixes for repeats.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Run from web/ (npm scripts, Vite, Vitest all do).
export const GUIDE_SOURCE = resolve(process.cwd(), '../docs/user-guide.md');

export function headingAnchor(heading) {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

const escapeHtml = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(text) {
  const codes = [];
  let out = escapeHtml(text).replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Absolute and in-page links stay links; links to other repository docs have
  // no page in the bundle, so they read as plain text.
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) =>
    /^(https?:|#)/.test(href) ? `<a href="${href}">${label}</a>` : label,
  );
  return out.replace(/\uE000(\d+)\uE000/g, (_, index) => codes[Number(index)]);
}

export function renderGuide(markdown) {
  const lines = markdown.split(/\r?\n/);
  const html = [];
  const seen = new Map();
  let title = 'User guide';
  let index = 0;
  const startsBlock = (line) => /^(#{1,6}\s|```|\|)/.test(line) || /^\s*([-*]|\d+\.)\s/.test(line);
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === '') {
      index += 1;
    } else if (line.startsWith('```')) {
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith('```')) code.push(lines[index++]);
      index += 1;
      html.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = /^#+/.exec(line)[0].length;
      const text = line.replace(/^#+\s*/, '').trim();
      if (level === 1) title = text;
      const base = headingAnchor(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const id = count === 0 ? base : `${base}-${count}`;
      html.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
      index += 1;
    } else if (line.startsWith('|')) {
      const rows = [];
      while (index < lines.length && lines[index].startsWith('|')) rows.push(lines[index++]);
      const cells = (row) =>
        row
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((cell) => cell.trim());
      const [head, , ...body] = rows;
      html.push(
        '<table><thead><tr>' +
          cells(head)
            .map((cell) => `<th>${inline(cell)}</th>`)
            .join('') +
          '</tr></thead><tbody>' +
          body
            .map(
              (row) =>
                '<tr>' +
                cells(row)
                  .map((cell) => `<td>${inline(cell)}</td>`)
                  .join('') +
                '</tr>',
            )
            .join('') +
          '</tbody></table>',
      );
    } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (index < lines.length && lines[index].trim() !== '') {
        const current = lines[index];
        const marker = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(current);
        if (marker) items.push(marker[2]);
        else if (startsBlock(current)) break;
        else items[items.length - 1] += ` ${current.trim()}`;
        index += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`);
    } else {
      const paragraph = [];
      while (index < lines.length && lines[index].trim() !== '' && !startsBlock(lines[index])) {
        paragraph.push(lines[index++].trim());
      }
      if (paragraph.length === 0) index += 1;
      else html.push(`<p>${inline(paragraph.join(' '))}</p>`);
    }
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:15px/1.55 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1.5rem 1rem 4rem;color:#1b1b1b;background:#fff}
h2{margin-top:2rem;border-bottom:1px solid #ccc}h3{margin-top:1.5rem}
code{background:#f0f0f0;padding:0 .25em;border-radius:3px}pre{background:#f0f0f0;padding:.75rem;overflow-x:auto}
table{border-collapse:collapse;display:block;overflow-x:auto}th,td{border:1px solid #bbb;padding:.25rem .5rem;text-align:left}
:target{background:#fff5b8}
</style>
</head>
<body>
${html.join('\n')}
</body>
</html>
`;
}

export function renderGuideFile(path = GUIDE_SOURCE) {
  return renderGuide(readFileSync(path, 'utf8'));
}
