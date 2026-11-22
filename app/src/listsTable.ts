import { copy } from './copy.ts';
import type { Family } from './family.ts';

const c = copy.people.table;

/**
 * Everyone's wish lists as one table, for the organizer to paste into a spreadsheet, document or email.
 * Only what each person asked for: no surprise ideas and nothing about who's getting what,
 * so it's safe to paste somewhere the family can see. Received things are left out.
 */
export function listsTable(fam: Family): { rows: string[][]; text: string; html: string } {
  const head = [c.person, c.item, c.price, c.notes, c.link, c.reallyWant];
  const rows: string[][] = [];
  const seen = new Set<string>();
  for (const g of fam.groups) for (const m of g.members) {
    if (seen.has(m.pubkey)) continue;
    seen.add(m.pubkey);
    const name = fam.people.get(m.pubkey)?.name ?? m.name;
    for (const i of fam.itemsOf(m.pubkey)) {
      const it = i.content;
      if (it.surprise || it.gotAt || i.given.length) continue;
      rows.push([name, it.title, it.price ?? '', it.notes ?? '', it.links[0] ?? '', it.reallyWant ? c.yes : '']);
    }
  }
  const cell = (s: string) => s.replace(/[\t\r\n]+/g, ' ').trim();
  const text = [head, ...rows].map(r => r.map(cell).join('\t')).join('\n');
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const td = (s: string, col: number) => col === 4 && s ? `<td><a href="${esc(s)}">${esc(s)}</a></td>` : `<td>${esc(s)}</td>`;
  const html = `<table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>`
    + rows.map(r => `<tr>${r.map(td).join('')}</tr>`).join('') + '</tbody></table>';
  return { rows, text, html };
}

/** Puts the table on the clipboard: as a real table where the paste target takes one, tab-separated text otherwise. */
export async function copyListsTable(fam: Family): Promise<number> {
  const { rows, text, html } = listsTable(fam);
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'text/html': new Blob([html], { type: 'text/html' }),
    })]);
  } catch {
    await navigator.clipboard.writeText(text);
  }
  return rows.length;
}
