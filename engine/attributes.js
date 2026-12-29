// engine/attributes.js
// Attributes are strings written "NAME" or "NAME PARAM", e.g. "armor 1".
// Anything can carry them: a troop instance (troop.attr), a crystal (players[p].attr),
// or a card's own data (card.attr, which is how a trick gets e.g. armor piercing).
// Areas add some on top while a troop is in their lane (troop.areaAttr, see areas.js).
// A carrier can't have the same attribute twice. Nothing here ever changes an array in
// place: a carrier's attr is always replaced by a new array, so card data stays untouched.

import { floor0 } from "./state.js";

// ---- the registry (add new attributes here) ----------------------------------
// param: true  -> needs a number ("armor 1")
// param: false -> takes none ("pierce")
// on: "source" | "target" -> which side has to carry it for its hooks to count (default: either).
//   armor protects whoever carries it (target); pierce works for whoever deals the damage (source).
// noStart: true -> the attribute only ever appears during a game (given by an effect). A card's own
//   data may never list it; validateAttributes reports it. Areas can't grant it either. ("stunned")
// prepare(ctx, attr) and modify(ctx, attr) are optional hooks used by dealDamage (damage.js):
//   prepare: runs first on every attribute of the source and the target; sets flags
//   modify:  runs second; changes ctx.amount
// ctx = { state, source, target, amount, pierce }
// An attribute with no hooks (like "stunned") is read by the combat code instead.
export const ATTRS = {
    armor: {
        param: true,
        on: "target",
        modify(ctx, a) { if (!ctx.pierce) ctx.amount = floor0(ctx.amount - a.n); },
    },
    pierce: { param: false, on: "source", prepare(ctx) { ctx.pierce = true; } },
    // The next time this troop would attack (a fight or a bonus attack) it does nothing and loses
    // the attribute instead. Given by the "stun" effect; troops in hand can have it too.
    stunned: { param: false, noStart: true },
    // After its lane's fight, if this troop dealt any damage during it and there is an enemy troop
    // here, it makes one bonus attack (see fight in engine.js).
    bloodthirsty: { param: false },
};

// ---- parsing -----------------------------------------------------------------

export function parseAttr(text) {
    const [name, param] = text.trim().split(/\s+/);
    if (!ATTRS[name]) throw new Error(`Unknown attribute "${name}" in "${text}"`);
    return { name, n: param === undefined ? undefined : Number(param) };
}

export function formatAttr(name, n) {
    return n === undefined ? name : `${name} ${n}`;
}

// Problems in card data, as a list of strings (empty = fine). Call it from a test or the demo.
export function validateAttributes(cards) {
    const problems = [];
    for (const [id, card] of Object.entries(cards)) {
        const seen = new Set();
        for (const text of card.attr ?? []) {
            try {
                const { name, n } = parseAttr(text);
                if (ATTRS[name].param && !(Number.isFinite(n) && n >= 0)) problems.push(`${id}: "${text}" needs a number`);
                if (!ATTRS[name].param && n !== undefined) problems.push(`${id}: "${text}" takes no parameter`);
                if (ATTRS[name].noStart) problems.push(`${id}: "${name}" can't be on a card, it only comes from effects during a game`);
                if (seen.has(name)) problems.push(`${id}: "${name}" appears twice`);
                seen.add(name);
            } catch (e) {
                problems.push(`${id}: ${e.message}`);
            }
        }
    }
    return problems;
}

// ---- reading -------------------------------------------------------------------

// The thing that holds the attributes: a troop (or any card instance), or the player for { crystal: p }.
export const carrier = (state, target) => (target.crystal !== undefined ? state.players[target.crystal] : target);

// A carrier's own attributes. An instance that has no attr of its own (e.g. a trick that was
// never given any) uses its card's data.
const ownList = (state, thing) => thing.attr ?? state.cards[thing.cardId]?.attr ?? [];

// Puts what an area grants on top of a list.
const withArea = (thing, list) =>
    (thing.areaAttr ?? []).reduce((result, [text, how = "max"]) => merge(result, text, how), list);

// The attribute strings that currently apply to a carrier (its own plus the area's).
export function attrList(state, thing) {
    if (!thing) return [];
    return withArea(thing, ownList(state, thing));
}

export const getAttr = (state, thing, name) =>
    attrList(state, thing).map(parseAttr).find(a => a.name === name) ?? null;

export const hasAttr = (state, thing, name) => getAttr(state, thing, name) !== null;

// ---- changing ------------------------------------------------------------------
// how, when the carrier already has this attribute with a parameter:
//   "max" - the stronger one stays (default)
//   "set" - overwrite with the new one, even if weaker
//   "add" - the numbers are added together
// An attribute without a parameter is either there or not.

function merge(list, text, how) {
    const incoming = parseAttr(text);
    const i = list.findIndex(s => parseAttr(s).name === incoming.name);
    if (i < 0) return [...list, formatAttr(incoming.name, incoming.n)];
    const old = parseAttr(list[i]);
    let n = incoming.n;
    if (n !== undefined) {
        if (how === "max") n = Math.max(old.n ?? 0, n);
        else if (how === "add") n = (old.n ?? 0) + n;
        else if (how !== "set") throw new Error(`Unknown attribute mode "${how}" (max, set, add)`);
    }
    const next = [...list];
    next[i] = formatAttr(incoming.name, n);
    return next;
}

// Would giving this attribute change anything? (for wouldDoSomething)
export function attrWouldChange(state, thing, text, how = "max") {
    const before = attrList(state, thing);
    const after = withArea(thing, merge(ownList(state, thing), text, how));
    return after.length !== before.length || after.some((s, i) => s !== before[i]);
}

// Both of these change only the carrier's own attributes, never what an area grants.
export function setAttr(state, thing, text, how = "max") {
    thing.attr = merge(ownList(state, thing), text, how);
    return thing;
}

// Takes an attribute away (by name, whatever its parameter). Does nothing if it isn't there.
export function removeAttr(state, thing, name) {
    thing.attr = ownList(state, thing).filter(s => parseAttr(s).name !== name);
    return thing;
}
