// Publishes a new member list (roster) for a family, signed by its organizer, from a small
// JSON file. For putting a family back together after its roster was lost.
//
//   node tools/restore-roster.mjs dist/recovery/restore.json
//
// restore.json:
//   { "family": "Our family",
//     "members": [ { "key": "4dfec8167e", "name": "Craig", "organizer": true }, ... ] }
//
// "key" is the start of someone's key, as tools/recover-family.mjs printed it. Each member
// may also have color ("#CF4339"), birthday ("MM-DD"), birthYear, managed, helpers (keys),
// partner (a key), anniversary ("MM-DD") and anniversaryYear. It shows the list and asks
// before sending anything. Your link stays on this computer.

import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { SimplePool } from 'nostr-tools/pool';
import {
  KIND, asMember, buildRosterEvent, fingerprint, groupKeys, memberKeys, parseInvite, parseRoster, readEvent,
} from '../packages/core/src/index.ts';

const RELAYS = ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://nostr.bitcoiner.social', 'wss://relay.coinos.io', 'wss://nos.lol'];
const COLORS = ['#5B7FD6', '#CF4339', '#E58A3A', '#2F8F6B', '#A05BC9', '#C9576F', '#3A8FB7', '#8A6A3A', '#D9962B', '#4C9A9A'];

const file = process.argv[2];
if (!file) { console.error('Usage: node tools/restore-roster.mjs <restore.json>'); process.exit(1); }
const plan = JSON.parse(readFileSync(file, 'utf8'));

const rl = createInterface({ input: process.stdin, output: process.stdout });
const link = (await rl.question('Paste your personal link, then press Enter: ')).trim();
const invite = parseInvite(link.slice(link.indexOf('#')));
if (!invite) { console.error('That doesn\'t look like a personal link.'); process.exit(1); }
const me = await memberKeys(invite.member);
if (fingerprint(me.pubkey).join('-') !== invite.organizer.join('-')) { console.error('This link isn\'t the organizer\'s: only the organizer can sign the list.'); process.exit(1); }
const group = await groupKeys(invite.group);

// Full keys: everyone with anything in the group, plus me.
const pool = new SimplePool();
const events = (await Promise.all(RELAYS.map(url => pool.querySync([url], { kinds: [KIND], '#h': [group.tag] }, { maxWait: 8000 }).catch(() => [])))).flat();
const keys = new Set([me.pubkey]);
let newest = 0;
for (const ev of events) {
  const r = readEvent(ev, [group], me.secretKey);
  if (r.type === 'unreadable' || r.type === 'sealed') continue;
  keys.add(r.author);
  if (r.type === 'item' && 'createdFor' in r.content) keys.add(r.content.createdFor);
  if (r.type === 'profile') keys.add(r.person);
  if (r.type === 'roster' && r.author === me.pubkey) newest = Math.max(newest, r.createdAt);
}
const full = prefix => {
  const hits = [...keys].filter(k => k.startsWith(prefix.toLowerCase()));
  if (hits.length !== 1) throw new Error(`"${prefix}" matches ${hits.length} people in the family`);
  return hits[0];
};

const members = plan.members.map((m, i) => asMember({
  pubkey: full(m.key), name: m.name, color: m.color ?? COLORS[i % COLORS.length],
  ...(m.birthday ? { birthday: m.birthday } : {}), ...(m.birthYear ? { birthYear: m.birthYear } : {}),
  organizer: !!m.organizer, managed: !!m.managed, helpers: (m.helpers ?? []).map(full),
  ...(m.partner ? { partner: full(m.partner) } : {}),
  ...(m.anniversary ? { anniversary: m.anniversary } : {}), ...(m.anniversaryYear ? { anniversaryYear: m.anniversaryYear } : {}),
}));
if (!members.some(m => m.pubkey === me.pubkey && m.organizer)) throw new Error('You need to be in the list, as an organizer');
const roster = parseRoster({ v: 1, name: plan.family ?? 'Our family', members });
if (!roster) throw new Error('That list isn\'t valid (check names, colors and dates)');
const missing = [...keys].filter(k => !members.some(m => m.pubkey === k));

console.log(`\n"${roster.name}", ${members.length} people:`);
for (const m of members) console.log(`  ${m.pubkey.slice(0, 10)}  ${m.name}  ${m.color}${m.organizer ? '  organizer' : ''}${m.birthday ? `  birthday ${m.birthday}` : ''}${m.partner ? `  partner ${m.partner.slice(0, 10)}` : ''}`);
if (missing.length) console.log(`\nNot in this list, though they have things in the family: ${missing.map(k => k.slice(0, 10)).join(', ')}`);

const answer = (await rl.question('\nSend this list to the relays? Type yes: ').catch(() => '')).trim().toLowerCase();
rl.close();
if (answer !== 'yes') { console.log('Nothing sent.'); process.exit(0); }

const at = Math.max(Math.floor(Date.now() / 1000), newest + 1);
const ev = buildRosterEvent(roster, group, me.secretKey, at);
const results = await Promise.all(RELAYS.map(async url => {
  try { await Promise.any(pool.publish([url], ev)); return `${new URL(url).host}: taken`; } catch (e) { return `${new URL(url).host}: refused (${e?.errors?.[0]?.message ?? e})`; }
}));
console.log(results.map(r => `  ${r}`).join('\n'));
pool.close(RELAYS);
process.exit(0);
