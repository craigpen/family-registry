// Adds wishes from a plain text file, one per line, as if they were added in the app one by one.
//
//   node tools/import-text.mjs <wishes.txt> [--for <name>] [--ideas] [--relay ws://…] [--yes]
//
// Each non-empty line is one wish. Bullets and numbers at the start ("- ", "* ", "3. ") are
// dropped. A link anywhere in the line is kept as the wish's link; a line that's only a link
// gets a name guessed from the link. A "$" price ("$24.99") is kept as the price. Text after
// " -- " is kept as notes. A line ending in "!!" is marked "really wants it".
//
// Or a .json file: an array of { title, links?, price?, notes?, reallyWant? }, for lists
// whose wishes span several lines (worked out by hand first).
//
// --for <name>  puts them on someone else's list you help keep (a child's, say), or with
//               --ideas, makes them secret ideas for that person (hidden from them).
// --relay       sends to these relays instead of the real ones (repeatable; for testing).
// --yes         doesn't ask before sending.
//
// Asks for the personal link of whoever is adding them (or reads FAMILY_LINK). Skips lines
// already on that list with the same name. Shows everything and asks before sending.

import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { SimplePool } from 'nostr-tools/pool';
import {
  KIND, buildItemEvent, deriveState, groupKeys, guessFromLink, memberKeys, newItemId, newItemKey, normalizeUrl,
  parseInvite, readEvent,
} from '../packages/core/src/index.ts';

const REAL_RELAYS = ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://nostr.bitcoiner.social', 'wss://relay.coinos.io', 'wss://nos.lol'];

// Arguments.
const args = process.argv.slice(2);
const opt = { relays: [], ideas: false, yes: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--for') opt.for = args[++i];
  else if (a === '--relay') opt.relays.push(args[++i]);
  else if (a === '--ideas') opt.ideas = true;
  else if (a === '--yes') opt.yes = true;
  else opt.file = a;
}
if (!opt.file) { console.error('Usage: node tools/import-text.mjs <wishes.txt> [--for <name>] [--ideas] [--relay ws://…] [--yes]'); process.exit(1); }
if (opt.ideas && !opt.for) { console.error('--ideas needs --for <name>: whose secret ideas they are.'); process.exit(1); }
const RELAYS = opt.relays.length ? opt.relays : REAL_RELAYS;

// The wishes.
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const PRICE_RE = /(?:^|\s)\(?(\$\s?\d[\d,]*(?:\.\d{2})?)\)?(?=\s|$|[,;])/;
function parseLine(raw) {
  let line = raw.replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, '').trim();
  if (!line) return null;
  const reallyWant = /!!\s*$/.test(line);
  line = line.replace(/\s*!!\s*$/, '');
  let notes;
  const sep = line.indexOf(' -- ');
  if (sep >= 0) { notes = line.slice(sep + 4).trim() || undefined; line = line.slice(0, sep); }
  const links = (line.match(URL_RE) ?? []).map(u => normalizeUrl(u.replace(/[)\].,;]+$/, '')));
  line = line.replace(URL_RE, ' ');
  const price = line.match(PRICE_RE)?.[1]?.replace(/\s/g, '');
  if (price) line = line.replace(PRICE_RE, ' ');
  let title = line.replace(/\s+/g, ' ').replace(/^[\s:,;–—-]+|[\s:,;–—-]+$/g, '').trim();
  if (!title && links[0]) title = guessFromLink(links[0]).title ?? guessFromLink(links[0]).site ?? '';
  if (!title) return null;
  return { title: title.slice(0, 200), links: links.slice(0, 10), price, notes: notes?.slice(0, 2000), reallyWant };
}
const text = readFileSync(opt.file, 'utf8');
const wishes = opt.file.toLowerCase().endsWith('.json')
  ? JSON.parse(text).map(w => ({
    title: String(w.title).trim().slice(0, 200), links: (w.links ?? []).map(normalizeUrl).slice(0, 10),
    price: w.price || undefined, notes: w.notes?.trim().slice(0, 2000) || undefined, reallyWant: !!w.reallyWant,
  })).filter(w => w.title)
  : text.split(/\r?\n/).map(parseLine).filter(Boolean);
if (!wishes.length) { console.error('No wishes found in that file.'); process.exit(1); }

const rl = createInterface({ input: process.stdin, output: process.stdout });
const link = (process.env.FAMILY_LINK ?? await rl.question('Paste the personal link of whoever is adding these, then press Enter: ')).trim();
const invite = parseInvite(link.slice(link.indexOf('#')));
if (!invite) { console.error('That doesn\'t look like a personal link (it needs #g=…&m=…&o=…).'); process.exit(1); }
const me = await memberKeys(invite.member);

// The family as it stands: the link's group, following any new words after a removal.
const pool = new SimplePool();
const fetch = filter => Promise.all(RELAYS.map(url => pool.querySync([url], filter, { maxWait: 8000 }).catch(() => []))).then(x => x.flat());
const groups = [{ ...await groupKeys(invite.group), organizer: invite.organizer }];
const seen = new Map();
for (let i = 0; i < groups.length; i++) {
  for (const ev of await fetch({ kinds: [KIND], '#h': [groups[i].tag] })) seen.set(ev.id, ev);
  for (const ev of seen.values()) {
    const r = readEvent(ev, groups, me.secretKey);
    if (r.type === 'rekey' && r.group === groups[i].tag) {
      const next = await groupKeys(r.words);
      if (!groups.some(g => g.tag === next.tag)) groups.push({ ...next, organizer: invite.organizer });
    }
  }
}
// Secret ideas carry no group tag; mine are found by author.
for (const ev of await fetch({ kinds: [KIND], authors: [me.pubkey] })) seen.set(ev.id, ev);
const state = deriveState([...seen.values()].map(ev => readEvent(ev, groups, me.secretKey)), groups);
// Moved groups: write only to the newest words.
const current = groups.filter(g => !state.rekeys.has(g.tag) && state.groups.find(s => s.tag === g.tag)?.members.length);

const self = state.people.get(me.pubkey);
if (!self) { console.error('Couldn\'t find you in the family\'s member list. Check the link, or that the relays answered.'); process.exit(1); }
const byName = name => {
  const hits = [...state.people.values()].filter(p => p.name.toLowerCase() === name.toLowerCase());
  if (hits.length !== 1) { console.error(`"${name}" matches ${hits.length} people. In the family: ${[...state.people.values()].map(p => p.name).join(', ')}`); process.exit(1); }
  return hits[0];
};
const owner = opt.for ? byName(opt.for) : self;
if (opt.ideas && owner.pubkey === me.pubkey) { console.error('You can\'t add secret ideas for yourself.'); process.exit(1); }
if (!opt.ideas && owner.pubkey !== me.pubkey && !owner.helpers.includes(me.pubkey)) {
  console.error(`You don't help keep ${owner.name}'s list, so you can only add secret ideas for them (--ideas).`); process.exit(1);
}
const audience = current.filter(g => owner.groups.includes(g.tag));
if (!audience.length) { console.error(`${owner.name} isn't in any group with you.`); process.exit(1); }

// Skip what's already there (same name, case and spacing ignored).
const key = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
const there = new Set(state.items.filter(i => i.owner === owner.pubkey && i.content.surprise === opt.ideas).map(i => key(i.content.title)));
const fresh = [], dupes = [];
for (const w of wishes) (there.has(key(w.title)) || fresh.some(f => key(f.title) === key(w.title)) ? dupes : fresh).push(w);

const where = opt.ideas ? `secret ideas for ${owner.name}` : owner.pubkey === me.pubkey ? `${self.name}'s own list` : `${owner.name}'s list (added by ${self.name})`;
console.log(`\n${fresh.length} to add as ${where}, in ${audience.map(g => `"${state.groups.find(s => s.tag === g.tag)?.name}"`).join(', ')}:`);
for (const w of fresh) {
  console.log(`  ${w.reallyWant ? '[really wants] ' : ''}${w.title}${w.price ? `  ${w.price}` : ''}`);
  for (const l of w.links) console.log(`      ${l}`);
  if (w.notes) console.log(`      notes: ${w.notes}`);
}
if (dupes.length) console.log(`\nAlready there, skipped: ${dupes.map(w => w.title).join('; ')}`);
if (!fresh.length) { console.log('\nNothing to add.'); process.exit(0); }

if (!opt.yes) {
  const answer = (await rl.question(`\nSend these to ${RELAYS.length === 1 ? RELAYS[0] : `${RELAYS.length} relays`}? Type yes: `).catch(() => '')).trim().toLowerCase();
  if (answer !== 'yes') { console.log('Nothing sent.'); process.exit(0); }
}
rl.close();

// Newest first in the app means the last line should be the oldest: number backward.
const start = Math.floor(Date.now() / 1000) - fresh.length;
const events = fresh.map((w, i) => buildItemEvent({
  id: newItemId(), itemKey: newItemKey(), groups: audience, secretKey: me.secretKey, createdAt: start + (fresh.length - i),
  hiddenFrom: opt.ideas ? owner.pubkey : undefined,
  content: {
    v: 1, title: w.title, links: w.links, ...(w.price ? { price: w.price } : {}), ...(w.notes ? { notes: w.notes } : {}),
    reallyWant: w.reallyWant, createdFor: owner.pubkey, surprise: opt.ideas,
  },
}));
const taken = new Map(RELAYS.map(u => [u, 0]));
for (const ev of events) {
  await Promise.all(RELAYS.map(async url => {
    try { await Promise.any(pool.publish([url], ev)); taken.set(url, taken.get(url) + 1); } catch { /* counted below */ }
  }));
}
for (const [url, n] of taken) console.log(`  ${url}: took ${n} of ${events.length}`);
if (![...taken.values()].some(n => n === events.length)) console.log('No relay took them all. Run it again: what got through is skipped.');
pool.close(RELAYS);
process.exit(0);
