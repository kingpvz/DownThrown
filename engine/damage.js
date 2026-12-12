// engine/damage.js
// The one way damage is dealt, by effects ("dmg") and by combat alike.
//
//   dealDamage(state, target, amount, source)
//     target: a troop instance, or { crystal: playerIndex }
//     source: whatever deals the damage: a troop instance, a trick/area instance, or null.
//             Its attributes (e.g. armor piercing) count; a trick's come from its card data.
//
// It only lowers hp. It does NOT remove dead troops or decide the winner: the callers'
// cleanup() / checkWinner() already do that, and combat needs to pass the killer along.
// Returns { dealt, absorbed }: how much actually went through, and how much attributes stopped.

import { floor0, log } from "./state.js";
import { ATTRS, attrList, carrier, parseAttr } from "./attributes.js";

export function dealDamage(state, target, amount, source = null) {
    const victim = carrier(state, target);
    const raw = floor0(amount);
    const ctx = { state, source, target: victim, amount: raw, pierce: false };

    // Attributes of both sides take part, but each one only counts on the side it says
    // ("on" in attributes.js): armor protects whoever carries it, so an armored attacker
    // doesn't hit weaker. Flags first, so the order of the two sides never matters.
    const attrs = [
        ...attrList(state, source).map(text => ({ ...parseAttr(text), side: "source" })),
        ...attrList(state, victim).map(text => ({ ...parseAttr(text), side: "target" })),
    ].filter(a => (ATTRS[a.name].on ?? a.side) === a.side);
    for (const a of attrs) ATTRS[a.name].prepare?.(ctx, a);
    for (const a of attrs) ATTRS[a.name].modify?.(ctx, a);

    const dealt = floor0(ctx.amount);
    victim.hp = floor0(victim.hp - dealt);

    const absorbed = raw - dealt;
    if (absorbed > 0) {
        const who = target.crystal !== undefined ? `player ${target.crystal}'s crystal` : `${victim.cardId} (player ${victim.owner})`;
        log(state, `${who} prevents ${absorbed} damage`);
    }
    return { dealt, absorbed };
}
