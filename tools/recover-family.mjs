// Looks, read-only, for what a family's member list (roster) and backup (vault) used to say.
// Asks each relay on its own (one may still hold an older copy) and lists everyone whose
// things are in the family's groups, so the list can be rebuilt if no old copy is left.
//
//   node tools/recover-family.mjs            (then paste your own personal link)
//
// Your link stays on this computer: it's only used to work out keys here. Nothing is sent
// to the relays but questions. Words are never printed; the report says only whether a
// backup has someone's words. Found events are saved, still sealed, to recovered-events.json
// next to the report, so they can be published again later.

import { createInterface } from 'node:readline/promises';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SimplePool } from 'nostr-tools/pool';
import {
  KIND, fingerprint, groupKeys, memberKeys, parseInvite, readEvent, rosterTag,
} from '../packages/core/src/index.ts';

const RELAYS = ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://nostr.bitcoiner.social', 'wss://relay.coinos.io', 'wss://nos.lol'];
const outDir = process.argv[2] ?? 'dist/recovery';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const link = (await rl.question('Paste your personal link, then press Enter: ')).trim();
rl.close();
const invite = parseInvite(link.slice(link.indexOf('#')));
if (!invite) { console.error('That doesn\'t look like a personal link (it needs #g=…&m=…&o=…).'); process.exit(1); }

const me = await memberKeys(invite.member);
console.log(`\nYou: ${me.pubkey.slice(0, 12)}…  organizer in link: ${invite.organizer.join('-')}  (yours: ${fingerprint(me.pubkey).join('-')})`);

const pool = new SimplePool();
const ask = (url, filter) => pool.querySync([url], filter, { maxWait: 8000 }).catch(() => []);
const seen = new Map(); // id -> { event, relays: Set }
const keep = (url, evs) => { for (const e of evs) { const s = seen.get(e.id) ?? { event: e, relays: new Set() }; s.relays.add(url); seen.set(e.id, s); } };

// Groups: the link's, then any new words an organizer gave it after a removal (followed in turn).
const groups = [await groupKeys(invite.group)];
const reached = new Map();
for (let i = 0; i < groups.length; i++) {
  const g = groups[i];
  await Promise.all(RELAYS.map(async url => {
    const evs = await ask(url, { kinds: [KIND], '#h': [g.tag] });
    reached.set(url, (reached.get(url) ?? 0) + evs.length);
    keep(url, evs);
  }));
  for (const { event } of seen.values()) {
    const r = readEvent(event, groups, me.secretKey);
    if (r.type === 'rekey' && r.group === g.tag) {
      const next = await groupKeys(r.words);
      if (!groups.some(x => x.tag === next.tag)) groups.push(next);
    }
  }
}
// Whether each relay answers at all, so "0 events" can't hide "couldn't connect".
const alive = new Map(await Promise.all(RELAYS.map(async url => [url, (await ask(url, { kinds: [1], limit: 1 })).length > 0])));
// Everything I signed, whatever its group (the backup, other groups' lists).
await Promise.all(RELAYS.map(async url => keep(url, await ask(url, { kinds: [KIND], authors: [me.pubkey] }))));
pool.close(RELAYS);

const records = [...seen.values()].map(s => ({ ...s, r: readEvent(s.event, groups, me.secretKey) }));
const when = t => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16);
const short = pk => pk.slice(0, 10);

console.log('\nRelays:');
for (const url of RELAYS) console.log(`  ${url}: ${alive.get(url) ? `${reached.get(url) ?? 0} events` : 'did not answer'}`);
console.log(`\nGroups followed: ${groups.map(g => g.tag.slice(0, 8)).join(' -> ')}`);

console.log('\nMember lists found (newest first):');
for (const x of records.filter(x => x.r.type === 'roster').sort((a, b) => b.r.createdAt - a.r.createdAt)) {
  const r = x.r;
  console.log(`  ${when(r.createdAt)}  group ${r.group.slice(0, 8)}  by ${short(r.author)}  "${r.roster.name}"  ${r.roster.members.length} people  [${[...x.relays].map(u => new URL(u).host).join(', ')}]`);
  for (const m of r.roster.members) console.log(`      ${short(m.pubkey)}  ${m.name}${m.organizer ? '  (organizer)' : ''}${m.managed ? '  (kept by others)' : ''}`);
}

console.log('\nBackups found (newest first):');
for (const x of records.filter(x => x.r.type === 'vault').sort((a, b) => b.r.createdAt - a.r.createdAt)) {
  const v = x.r.vault;
  console.log(`  ${when(x.r.createdAt)}  by ${short(x.r.author)}  ${v.people.length} people's words, ${v.groups.length} groups  [${[...x.relays].map(u => new URL(u).host).join(', ')}]`);
  for (const p of v.people) console.log(`      ${short(p.pubkey)}  has words`);
}

// Everyone with something in the groups: their own wishes, profiles, devices.
const people = new Map();
const person = pk => { if (!people.has(pk)) people.set(pk, { items: [], wrote: 0, profile: false, devices: 0, last: 0 }); return people.get(pk); };
for (const { r } of records) {
  if (r.type === 'item' && 'createdFor' in r.content) {
    const p = person(r.content.createdFor);
    if (!r.content.surprise && p.items.length < 4) p.items.push(r.content.title);
    if (r.author !== r.content.createdFor) person(r.author).wrote++;
  }
  if (r.type === 'profile') person(r.person).profile = true;
  if (r.type === 'joined') { const p = person(r.author); p.devices++; p.last = Math.max(p.last, r.joined.lastSeen); }
  if (r.type !== 'unreadable' && r.type !== 'sealed') person(r.author);
}
console.log('\nEveryone with something in the family:');
for (const [pk, p] of people) {
  console.log(`  ${short(pk)}  ${p.devices} device(s)${p.last ? `, last open ${when(p.last)}` : ''}${p.profile ? ', has a profile' : ''}${p.wrote ? `, added ${p.wrote} for others` : ''}`);
  if (p.items.length) console.log(`      wishes: ${p.items.join(' | ')}`);
}

mkdirSync(outDir, { recursive: true });
const keepTypes = new Set(['roster', 'vault']);
writeFileSync(join(outDir, 'recovered-events.json'), JSON.stringify(records.filter(x => keepTypes.has(x.r.type)).map(x => x.event), null, 2));
console.log(`\nSaved the sealed member lists and backups to ${join(outDir, 'recovered-events.json')} (rosterTag of your group: ${rosterTag(groups[0].tag)}).`);
process.exit(0);
