import { bytesToHex } from '@noble/hashes/utils.js';
import {
  asMember, buildOwnWordsEvent, buildRekeyEvent, buildRosterEvent, buildVaultEvent, fingerprint, groupKeys, memberKeys, randomWords,
  type GroupKeys, type Member, type Vault,
} from '@family-registry/core';
import { db, type MyGroup } from './db.ts';
import { deriveFamily, type Family } from './family.ts';
import { COLORS, NAMESPACE, linkFor } from './identity.ts';
import { saveProfile } from './profile.ts';
import { groupsOf, me, nextTime, publish, readableGroupsOf, secretKeyOf } from './store.ts';
import { moveGroup } from './rekey.ts';

/*
 * Organizer actions: the roster (who's in each group) and the vault (everyone's words).
 * Both are replaceable events; each change publishes a new version.
 */

async function family(): Promise<Family> {
  return deriveFamily(await me(), await db.events.toArray());
}

async function saveRoster(fam: Family, tag: string, members: Member[], name?: string) {
  const g = groupsOf(fam.me).find(x => x.tag === tag)!;
  const cur = fam.groups.find(x => x.tag === tag)!;
  // Each organizer signs their own version; the newest accepted one wins on every device.
  await publish(buildRosterEvent({ v: 1, name: name ?? cur.name, members: members.map(asMember) }, g, secretKeyOf(fam.me), nextTime(cur.rosterAt)));
}

async function saveVault(fam: Family, vault: Vault) {
  const organizers = [...fam.people.values()].filter(p => p.organizer).map(p => p.pubkey);
  const prev = (await db.events.where('slot').equals(`${fam.me.pubkey}:30078:vault`).first())?.createdAt;
  await publish(buildVaultEvent(vault, organizers, fam.me.groups.map(g => g.tag), secretKeyOf(fam.me), nextTime(prev)));
}

const emptyVault = (fam: Family): Vault => ({ v: 1, groups: [], people: [{ pubkey: fam.me.pubkey, words: fam.me.memberWords }] });

/** Makes sure the vault knows every group this organizer is in (with its words). */
function withGroups(fam: Family, vault: Vault): Vault {
  const groups = [...vault.groups];
  for (const g of fam.me.groups) if (!groups.some(x => x.tag === g.tag)) groups.push({ tag: g.tag, words: g.words, organizer: g.organizer });
  return { ...vault, groups };
}

/*
 * Keeping the backup whole. Everyone's app sends their own words to the organizers, sealed for
 * them; an organizer's app adds anyone missing from the vault. So a lost or overwritten vault
 * fills in again by itself as people open the app.
 */

let sharing = false;
/** Sends my words to the other organizers, once per set of organizers. Only after a full sync. */
export async function shareMyWords(fam: Family) {
  if (sharing || !fam.people.has(fam.me.pubkey)) return;
  const organizers = [...fam.people.values()].filter(p => p.organizer && p.pubkey !== fam.me.pubkey).map(p => p.pubkey);
  if (!organizers.length) return;
  const sent = fam.ownWords.get(fam.me.pubkey);
  if (sent && organizers.every(o => sent.for.includes(o)) && sent.words.join('-') === fam.me.memberWords.join('-')) return;
  sharing = true;
  try {
    await publish(buildOwnWordsEvent(fam.me.memberWords, organizers, groupsOf(fam.me).map(g => g.tag), secretKeyOf(fam.me), nextTime(sent?.at)));
  } finally {
    sharing = false;
  }
}

/** Whether some words make some key (scrypt: about a second, so each is worked out once). */
const wordsFit = new Map<string, Promise<boolean>>();
const fits = (pubkey: string, words: string[]) => {
  const k = `${pubkey}:${words.join('-')}`;
  if (!wordsFit.has(k)) wordsFit.set(k, memberKeys(words).then(m => m.pubkey === pubkey));
  return wordsFit.get(k)!;
};

let repairing = false;
/**
 * As an organizer: puts anyone missing from the vault back in, from the words they sent (checked
 * against their key). Only after a full sync, and only adds to a vault that's already here, so it
 * can never replace the real one with a smaller one.
 */
export async function repairBackup(fam: Family) {
  if (repairing || !fam.isOrganizer || !fam.vault) return;
  const have = new Set(fam.vault.people.map(p => p.pubkey));
  const candidates = [...fam.ownWords].filter(([pk]) => !have.has(pk) && fam.people.has(pk));
  if (!candidates.length) return;
  repairing = true;
  try {
    const add: Vault['people'] = [];
    for (const [pubkey, w] of candidates) if (await fits(pubkey, w.words)) add.push({ pubkey, words: w.words });
    if (!add.length) return;
    const now = await family();
    if (!now.vault) return;
    const vault = withGroups(now, now.vault);
    const missing = add.filter(a => !vault.people.some(p => p.pubkey === a.pubkey));
    if (missing.length) await saveVault(now, { ...vault, people: [...vault.people, ...missing] });
  } finally {
    repairing = false;
  }
}

export interface NewPerson {
  name: string;
  birthday?: string;
  birthYear?: number;
  groups: string[];
  /** Won't use the app (a young child, say): their helpers keep their list. */
  managed?: boolean;
  /** People who can add to and edit their list. */
  helpers?: string[];
}

/** Adds someone to the family: new words, a place in each chosen group's roster, and a copy in the vault. */
export async function addPerson(p: NewPerson): Promise<string> {
  const fam = await family();
  const words = randomWords();
  const { pubkey } = await memberKeys(words);
  const color = COLORS[(fam.people.size) % COLORS.length];
  for (const tag of p.groups) {
    const g = fam.groups.find(x => x.tag === tag)!;
    await saveRoster(fam, tag, [...g.members, {
      pubkey, name: p.name.trim(), birthday: p.birthday || undefined, ...(p.birthYear ? { birthYear: p.birthYear } : {}), color, organizer: false,
      managed: !!p.managed, helpers: p.helpers ?? (p.managed ? [fam.me.pubkey] : []),
    }]);
  }
  const vault = withGroups(fam, fam.vault ?? emptyVault(fam));
  await saveVault(fam, { ...vault, people: [...vault.people, { pubkey, words }] });
  return pubkey;
}

/** Adds people who are already in the family to another group. */
export async function addToGroup(tag: string, pubkeys: string[]) {
  const fam = await family();
  const g = fam.groups.find(x => x.tag === tag)!;
  const add = pubkeys.map(pk => fam.people.get(pk)).filter(p => p && !g.members.some(m => m.pubkey === p.pubkey)) as Member[];
  if (add.length) await saveRoster(fam, tag, [...g.members, ...add.map(p => ({ ...p, organizer: false }))]);
}

/** Starts another group (say "Family + in-laws") that this organizer runs. */
export async function createGroup(name: string, memberPubkeys: string[]): Promise<string> {
  const fam = await family();
  const words = randomWords();
  const keys = await groupKeys(words, NAMESPACE);
  const group: MyGroup = { words, organizer: fingerprint(fam.me.pubkey), tag: keys.tag, key: bytesToHex(keys.key) };
  await db.identity.update('me', { groups: [...fam.me.groups, group] });
  const updated = deriveFamily((await db.identity.get('me'))!, await db.events.toArray());
  const others = memberPubkeys.map(pk => fam.people.get(pk)).filter(p => !!p).map(p => ({ ...p, organizer: false }));
  await saveRoster(updated, group.tag, [{ ...fam.self, organizer: true }, ...others], name.trim());
  await saveVault(updated, withGroups(updated, updated.vault ?? emptyVault(updated)));
  return group.tag;
}

export async function renameGroup(tag: string, name: string) {
  const fam = await family();
  await saveRoster(fam, tag, fam.groups.find(g => g.tag === tag)!.members, name.trim());
}

/** Remembers when someone's invite went out, for the organizer view. */
export async function markInvited(pubkey: string) {
  const fam = await family();
  const vault = withGroups(fam, fam.vault ?? emptyVault(fam));
  await saveVault(fam, { ...vault, people: vault.people.map(p => (p.pubkey === pubkey ? { ...p, invitedAt: Math.floor(Date.now() / 1000) } : p)) });
}

/** A person's link into a group, rebuilt from the vault. */
export function inviteLinkFor(fam: Family, pubkey: string, tag: string): string | undefined {
  const person = fam.vault?.people.find(p => p.pubkey === pubkey);
  const group = fam.vault?.groups.find(g => g.tag === tag) ?? fam.me.groups.find(g => g.tag === tag);
  return person && group ? linkFor(group.words, person.words, group.organizer) : undefined;
}

export interface PersonChanges {
  /** Married to (or partnered with): set on both, and taken off whoever they were linked to before. */
  partner?: string | null; anniversary?: string | null; anniversaryYear?: number | null;
  name?: string; birthday?: string | null; birthYear?: number | null; helpers?: string[]; managed?: boolean; organizer?: boolean }

/** Changes someone's details in every group they're in. */
export async function updatePerson(pubkey: string, ch: PersonChanges) {
  let fam = await family();
  // The couple, as it will be: the partner and date apply to both, and a previous partner is unlinked.
  const before = fam.people.get(pubkey);
  const coupleChanged = ch.partner !== undefined || ch.anniversary !== undefined || ch.anniversaryYear !== undefined;
  const partner = ch.partner !== undefined ? ch.partner : before?.partner ?? null;
  const date = partner ? (ch.anniversary !== undefined ? ch.anniversary : before?.anniversary ?? null) : null;
  const year = partner && date ? (ch.anniversaryYear !== undefined ? ch.anniversaryYear : before?.anniversaryYear ?? null) : null;
  const couple = (m: Member, to: string | null): Member => {
    const { partner: _p, anniversary: _a, anniversaryYear: _y, ...rest } = m;
    return to ? { ...rest, partner: to, ...(date ? { anniversary: date } : {}), ...(year ? { anniversaryYear: year } : {}) } : rest as Member;
  };
  const relink = (m: Member): Member => {
    if (!coupleChanged) return m;
    if (m.pubkey === pubkey) return couple(m, partner);
    if (partner && m.pubkey === partner) return couple(m, pubkey);
    if (m.partner === pubkey || (before?.partner && m.pubkey === before.partner)) return couple(m, null);
    return m;
  };
  for (const g of fam.groups) {
    if (!g.members.some(m => m.pubkey === pubkey)) continue;
    await saveRoster(fam, g.tag, g.members.map(relink).map(m => m.pubkey !== pubkey ? m : {
      ...m,
      ...(ch.name !== undefined ? { name: ch.name.trim() } : {}),
      ...(ch.birthday !== undefined ? { birthday: ch.birthday ?? undefined } : {}),
      ...(ch.birthYear !== undefined ? { birthYear: ch.birthYear ?? undefined } : {}),
      ...(ch.helpers !== undefined ? { helpers: ch.helpers.filter(h => h !== pubkey) } : {}),
      ...(ch.managed !== undefined ? { managed: ch.managed } : {}),
      ...(ch.organizer !== undefined ? { organizer: ch.organizer } : {}),
    }));
    fam = await family();
  }
  // A birthday the person set themselves would hide the roster's: change it there too.
  const own = fam.profiles.get(pubkey);
  const both: { birthday?: string | null; birthYear?: number | null } = {};
  if (ch.birthday !== undefined && own?.birthday !== undefined) both.birthday = ch.birthday;
  if (ch.birthYear !== undefined && own?.birthYear !== undefined) both.birthYear = ch.birthYear;
  if (Object.keys(both).length) await saveProfile(pubkey, both);
  // A new co-organizer needs to be able to open the vault.
  if (ch.organizer) await saveVault(fam, withGroups(fam, fam.vault ?? emptyVault(fam)));
}

/** One group someone was taken out of, as it was, so Undo can put it back. */
interface Taken { oldTag: string; next?: MyGroup; name: string; before: Member[]; at: number }

/**
 * Takes someone out of the family: off every group's roster, and out of the backup. Each group
 * they could open gets new words, sent to everyone who stays (PLAN.md "Removing someone"), so
 * they see nothing new from here on. Someone who never used the app (managed, never joined) has
 * nothing to open, so their groups keep their words. Returns an undo.
 */
export async function removePerson(pubkey: string): Promise<() => Promise<void>> {
  let fam = await family();
  const person = fam.people.get(pubkey);
  if (!person || pubkey === fam.me.pubkey) throw new Error('Not someone who can be removed');
  const rotate = !person.managed || !!fam.joined.get(pubkey)?.size;
  const sk = secretKeyOf(fam.me);
  const saved = fam.vault?.people.find(p => p.pubkey === pubkey);
  const taken: Taken[] = [];
  for (const tag of person.groups) {
    const g = fam.groups.find(x => x.tag === tag);
    const mine = fam.me.groups.find(x => x.tag === tag);
    if (!g || !mine) continue;
    const members = g.members.filter(m => m.pubkey !== pubkey).map(m => ({ ...m, helpers: m.helpers.filter(h => h !== pubkey) }));
    const at = nextTime(g.rosterAt);
    // The old group's roster without them: that's how their devices find out.
    await saveRoster(fam, tag, members);
    let next: MyGroup | undefined;
    if (rotate) {
      const words = randomWords();
      const keys = await groupKeys(words, NAMESPACE);
      next = { words, organizer: mine.organizer, tag: keys.tag, key: bytesToHex(keys.key), from: tag };
      await publish(buildRosterEvent({ v: 1, name: g.name, members: members.map(asMember) }, keys, sk));
      await publish(buildRekeyEvent(words, members.map(m => m.pubkey), groupsOf(fam.me).find(x => x.tag === tag)!, sk));
      await moveGroup(tag, next);
    }
    taken.push({ oldTag: tag, next, name: g.name, before: g.members, at });
    fam = await family();
  }
  const vault = withGroups(fam, fam.vault ?? emptyVault(fam));
  const oldTags = taken.filter(x => x.next).map(x => x.oldTag);
  await saveVault(fam, { ...vault, groups: vault.groups.filter(x => !oldTags.includes(x.tag)), people: vault.people.filter(p => p.pubkey !== pubkey) });
  return () => putBack(pubkey, taken, saved);
}

/** Undo for removePerson: back on each roster, sent the new words too, and back in the backup. */
async function putBack(pubkey: string, taken: Taken[], saved?: Vault['people'][number]) {
  let fam = await family();
  const sk = secretKeyOf(fam.me);
  const keysOf = (tag: string): GroupKeys => readableGroupsOf(fam.me).find(g => g.tag === tag)!;
  for (const x of taken) {
    const at = nextTime(x.at);
    await publish(buildRosterEvent({ v: 1, name: x.name, members: x.before.map(asMember) }, keysOf(x.oldTag), sk, at));
    if (x.next) {
      const cur = fam.groups.find(g => g.tag === x.next!.tag);
      await publish(buildRosterEvent({ v: 1, name: cur?.name ?? x.name, members: x.before.map(asMember) }, keysOf(x.next.tag), sk, nextTime(cur?.rosterAt)));
      await publish(buildRekeyEvent(x.next.words, x.before.map(m => m.pubkey), keysOf(x.oldTag), sk, at));
    }
    fam = await family();
  }
  if (saved) {
    const vault = withGroups(fam, fam.vault ?? emptyVault(fam));
    if (!vault.people.some(p => p.pubkey === pubkey)) await saveVault(fam, { ...vault, people: [...vault.people, saved] });
  }
}
