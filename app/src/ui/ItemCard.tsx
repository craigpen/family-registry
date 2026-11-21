import { CheckCircle, Gift, HandHeart, Heart, Lightbulb } from '@phosphor-icons/react';
import { siteName, type ItemState } from '@family-registry/core';
import { copy } from '../copy.ts';
import { t } from './text.tsx';

const c = copy.item;

/** A soft colored tile stands in until there's a photo. The hue comes from the item id. */
const hue = (id: string) => parseInt(id.slice(0, 4), 16) % 360;

export function Photo({ item, hero = false }: { item: ItemState; hero?: boolean }) {
  return (
    <span className={`photo${hero ? ' hero' : ''}`} style={{ '--h': hue(item.id) } as React.CSSProperties}>
      {item.content.image ? <img src={item.content.image} alt="" /> : item.content.surprise ? <Lightbulb weight="duotone" aria-hidden /> : <Gift weight="duotone" aria-hidden />}
    </span>
  );
}

export const whereFrom = (it: ItemState) => it.content.seenAt || (it.content.links[0] ? siteName(it.content.links[0]) : undefined);

export function ReallyWant() {
  return <span className="heart" title={c.reallyWant}><Heart weight="fill" aria-label={c.reallyWant} /></span>;
}

/**
 * What a giver sees: up for grabs, mine, or claimed (never by whom: only the one getting it knows).
 * Never shown to the recipient (their app has no claims).
 */
export function ClaimPill({ item, viewer }: { item: ItemState; viewer: string }) {
  const h = item.claims.holder;
  if (!h) return <span className="pill free">{c.upForGrabs}</span>;
  if (h.author === viewer) return <span className="pill mine">{h.state === 'bought' ? <><CheckCircle weight="fill" aria-hidden />{c.youBought}</> : <><HandHeart weight="fill" aria-hidden />{c.youreGetting}</>}</span>;
  return <span className="pill taken"><HandHeart weight="fill" aria-hidden />{c.claimed}</span>;
}

export function ItemCard({ item, onOpen, viewer, isNew = false, meta: extra }: {
  item: ItemState; onOpen: () => void;
  /** Set when someone other than the owner is looking: shows whether it's claimed. */
  viewer?: string; isNew?: boolean; meta?: string;
}) {
  const meta = extra ?? [item.content.price, whereFrom(item)].filter(Boolean).join(' · ');
  const taken = !!viewer && !!item.claims.holder && item.claims.holder.author !== viewer;
  return (
    <button className={`item${taken ? ' dim' : ''}${item.content.surprise ? ' surprise' : ''}`} onClick={onOpen}>
      {isNew && <span className="dot" title={copy.common.newDot} />}
      <Photo item={item} />
      <span className="body">
        <div className="t">{item.content.title} {item.content.reallyWant && <ReallyWant />}</div>
        {meta && <div className="s">{meta}</div>}
        {viewer && <ClaimPill item={item} viewer={viewer} />}
      </span>
    </button>
  );
}
