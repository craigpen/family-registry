import * as v from 'valibot';
import { db } from './db.ts';
import type { Family } from './family.ts';
import { addIdea, addItem } from './items.ts';

/*
 * Importing a list from a shop (Amazon to start with). The browser extension reads the list
 * page and hands it to the app's /import page in the same browser (window messages, checked
 * to come from this very page). PLAN.md "Importing an Amazon list".
 */

export const ImportedItem = v.object({
  asin: v.optional(v.string(), ''),
  title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
  url: v.optional(v.string(), ''),
  image: v.optional(v.string(), ''),
  price: v.optional(v.string(), ''),
  highest: v.optional(v.boolean(), false),
  notes: v.optional(v.string(), ''),
});
export const ImportedList = v.object({
  source: v.optional(v.string(), 'amazon'),
  name: v.pipe(v.string(), v.maxLength(200)),
  url: v.string(),
  items: v.pipe(v.array(ImportedItem), v.maxLength(500)),
});
export type ImportedList = v.InferOutput<typeof ImportedList>;
export type ImportedItem = v.InferOutput<typeof ImportedItem>;

export const parseImportedList = (raw: unknown) => {
  const r = v.safeParse(ImportedList, raw);
  return r.success ? r.output : null;
};

export type ImportMode = 'mine' | 'helper' | 'ideas';

/** True when I help keep this person's list, so their list (not only secret ideas) is mine to fill. */
export const canFillListOf = (fam: Family, pubkey: string) =>
  pubkey !== fam.me.pubkey && !!fam.people.get(pubkey)?.helpers.includes(fam.me.pubkey);

/**
 * Where items go for a given person: my list, a list I help keep, or secret ideas.
 * Someone who helps keep a list can still choose secret ideas for that person (`secret`).
 */
export function modeFor(fam: Family, pubkey: string, secret = false): ImportMode {
  if (pubkey === fam.me.pubkey) return 'mine';
  return canFillListOf(fam, pubkey) && !secret ? 'helper' : 'ideas';
}

/*
 * What the person was doing when they chose Import from the add sheet (adding a secret idea for
 * Amelia, say), so the import page starts there. Kept for this tab only, and read once.
 */
const INTENT = 'fr/import-intent';
export interface ImportIntent { owner?: string; secret?: boolean }
export function rememberImportIntent(intent: ImportIntent) {
  try { sessionStorage.setItem(INTENT, JSON.stringify(intent)); } catch { /* private mode: just no head start */ }
}
export function takeImportIntent(): ImportIntent {
  try {
    const raw = sessionStorage.getItem(INTENT);
    sessionStorage.removeItem(INTENT);
    const v = raw ? JSON.parse(raw) as ImportIntent : {};
    return { owner: typeof v.owner === 'string' ? v.owner : undefined, secret: v.secret === true };
  } catch { return {}; }
}

/** "Lily's birthday" suggests Lily; otherwise whoever this list went to last time, else me. */
export function suggestTarget(fam: Family, list: ImportedList, remembered?: string): string {
  if (remembered && (remembered === fam.me.pubkey || fam.people.has(remembered))) return remembered;
  const name = list.name.toLowerCase();
  const match = fam.others.find(p => new RegExp(`\\b${p.name.replace(/^(Aunt|Uncle) /, '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(name));
  return match?.pubkey ?? fam.me.pubkey;
}

const asinOf = (url: string) => url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/)?.[1];

/** Items already on the chosen list (matched by Amazon product ID, or failing that by title). */
export function alreadyThere(fam: Family, target: string, item: ImportedItem, secret = false): boolean {
  const mode = modeFor(fam, target, secret);
  const existing = fam.itemsOf(target).filter(i => (mode === 'ideas') === i.content.surprise);
  return existing.some(i =>
    (item.asin && i.content.links.some(l => asinOf(l) === item.asin)) ||
    i.content.title.trim().toLowerCase() === item.title.trim().toLowerCase());
}

/** Adds the chosen items, and remembers where this list goes for next time. */
export async function importItems(fam: Family, list: ImportedList, target: string, items: ImportedItem[], onProgress?: (n: number) => void, secret = false): Promise<number> {
  const mode = modeFor(fam, target, secret);
  let n = 0;
  for (const it of items) {
    const draft = {
      title: it.title, links: it.url ? [it.url] : [], price: it.price || undefined, notes: it.notes || undefined,
      reallyWant: it.highest, image: it.image && (it.image.startsWith('data:image/') || it.image.startsWith('https://')) ? it.image : undefined,
      seenAt: it.asin ? 'Amazon' : undefined,
    };
    if (mode === 'ideas') await addIdea(draft, target);
    else await addItem(draft, mode === 'mine' ? undefined : target);
    onProgress?.(++n);
  }
  const prefs = (await db.prefs.get('prefs')) ?? { id: 'prefs' as const, largeText: false };
  await db.prefs.put({ ...prefs, importTargets: { ...(prefs.importTargets ?? {}), [list.url]: target } });
  return n;
}

/* The handshake with the extension, through window messages on this page only. */
export const READY = 'family-registry/import-ready';
export const LIST = 'family-registry/import';

export function listenForList(onList: (list: ImportedList) => void): () => void {
  const handler = (e: MessageEvent) => {
    // From this page itself, or from the extension's side panel this page is shown inside.
    const fromSelf = e.source === window && e.origin === location.origin;
    const fromPanel = parent !== window && e.source === parent && /^(chrome|moz|safari-web)-extension:\/\//.test(e.origin);
    if (!fromSelf && !fromPanel) return;
    if (e.data?.type !== LIST) return;
    const list = parseImportedList(e.data.list);
    if (list) onList(list);
  };
  addEventListener('message', handler);
  // Say we're ready (again shortly after, in case the extension's script wasn't listening yet).
  const ready = () => {
    postMessage({ type: READY }, location.origin);
    if (parent !== window) parent.postMessage({ type: READY }, '*'); // carries no data
  };
  ready();
  const t = setInterval(ready, 1000);
  return () => { removeEventListener('message', handler); clearInterval(t); };
}
