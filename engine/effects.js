// engine/effects.js
// Runs effects written as [["draw"], ["buff", "self", 1, 1, 1], ...].
// Each effect is [name, ...args]. Nested effects are run first and their
// result is passed in as an argument. "?" means "the result of the previous
// step" inside an "alter".

import { START_HP, MAX_HAND } from "./rules.js";
import { makeInstance, drawCard, addToHand, retire, floor0, log, turnOrder } from "./state.js";
import { dealDamage } from "./damage.js";
import { carrier, setAttr, attrWouldChange } from "./attributes.js";

export const PREV = "?";

// The events a card can have in its `event: { ... }` (names and texts: loc/en_us/events.js).
export const EVENT_NAMES = ["play", "death", "destroy", "replace", "hurt", "damage", "fast", "slow", "start", "end", "before", "after"];

const MAX_DEPTH = 50;   // effects that trigger effects that trigger effects... a loop gets stopped here

// ---- how effects get run -------------------------------------------------

export function runEffects(state, effects, ctx) {
    state.depth = (state.depth ?? 0) + 1;
    try {
        if (state.depth > MAX_DEPTH) throw new Error("effects are nested too deep (an event that keeps triggering itself?)");
        for (const node of effects ?? []) evaluate(state, node, ctx);
    } finally {
        state.depth--;
    }
}

// ---- troops entering and leaving the board ---------------------------------

// A troop's play event runs whenever it reaches the board: played from hand,
// spawned by another card, or (later) transformed into.
export function enterBoard(state, troop, lane) {
    state.lanes[lane].troops[troop.owner] = troop;
    troop.lane = lane;
    runEffects(state, state.cards[troop.cardId].event?.play, { owner: troop.owner, self: troop, lane });
}

// Takes a troop off the board without running any events. Returns false if it was already gone.
export function removeTroop(state, troop, how = "die") {
    const slots = state.lanes[troop.lane].troops;
    if (slots[troop.owner] !== troop) return false;
    slots[troop.owner] = null;
    if (how !== "transform") retire(state, troop);
    if (how === "die") log(state, `${troop.cardId} (player ${troop.owner}) is destroyed`);
    return true;
}

// How a troop leaves the board:
//   "die"       - killed (hp 0 or less, a kill effect...): goes to the discard pile, death event runs
//   "evolve"    - replaced by an evolution: goes to the discard pile, but NO death event
//   "transform" - turned into another card: not discarded at all, the card just changed
export function leaveBoard(state, troop, how = "die", killer = null) {
    if (!removeTroop(state, troop, how)) return false;
    if (how === "die") {
        const lane = troop.lane;
        runEffects(state, state.cards[troop.cardId].event?.death, { owner: troop.owner, self: troop, lane });
        if (killer) {
            runEffects(state, state.cards[killer.cardId].event?.destroy, { owner: killer.owner, self: killer, lane, target: troop });
        }
    }
    return true;
}

// Runs one of a troop's events.
export function troopEvent(state, troop, name, target) {
    runEffects(state, state.cards[troop.cardId].event?.[name], { owner: troop.owner, self: troop, lane: troop.lane, target });
}

// After damage went through (dealt > 0): the source's "damage" event (target = whatever it
// damaged) and the victim's "hurt" event (target = whatever hurt it). Only troops have events;
// a trick or a crystal just takes part. These events run even when the troop they belong to
// was just killed (hp 0 = dead already): what they do to OTHER troops still happens, while
// anything aimed at a dead troop is skipped (see resolveTargets), so nothing can be revived.
export function damageEvents(state, source, victim, dealt) {
    if (dealt <= 0) return;
    if (source && source.type === 0) {
        runEffects(state, state.cards[source.cardId].event?.damage, { owner: source.owner, self: source, lane: source.lane, target: victim });
    }
    if (victim.type === 0) {
        runEffects(state, state.cards[victim.cardId].event?.hurt, { owner: victim.owner, self: victim, lane: victim.lane, target: source ?? undefined });
    }
}

// ctx = { owner: playerIndex, self: theCardInstance, lane: laneIndex, target, prev }
// target is a troop instance, or { crystal: playerIndex }
function evaluate(state, node, ctx) {
    if (typeof node === "string") node = [node];       // "draw" is the same as ["draw"]
    const [name, ...args] = node;

    if (SPECIAL[name]) return SPECIAL[name](state, args, ctx);

    const fn = EFFECTS[name];
    if (!fn) throw new Error(`Unknown effect "${name}" in ${JSON.stringify(node)}`);

    const resolved = args.map(a => {
        if (Array.isArray(a)) return evaluate(state, a, ctx);
        if (a === PREV) {
            if (ctx.prev === undefined) throw new Error(`"?" used outside of "alter" in ${JSON.stringify(node)}`);
            return ctx.prev;
        }
        return a;
    });
    return fn(state, ctx, ...resolved);
}

// Effects that need their arguments un-run, so they decide the order themselves.
const SPECIAL = {
    // ["alter", producer, follow-up, ...]: run the producer, then each follow-up with "?" = its result
    alter(state, nodes, ctx) {
        const [producer, ...rest] = nodes;
        const result = evaluate(state, producer, ctx);
        for (const node of rest) evaluate(state, node, { ...ctx, prev: result });
        return result;
    },
};

// A troop that is on the board right now (not in a hand, not destroyed).
const isOnBoard = (state, t) => t.type === 0 && t.lane !== null && state.lanes[t.lane].troops[t.owner] === t;
// Damage and healing only reach crystals and troops on the board, never cards in a hand.
const hittable = (state, t) => t.crystal !== undefined || isOnBoard(state, t);
// A troop that reached the board and is at 0 hp is dead, even while it is still waiting to be removed.
// No effect can target a dead troop: it can't be buffed, healed, damaged again or given anything.
const isDead = t => t.type === 0 && t.lane !== null && t.hp <= 0;
const alive = t => t.crystal !== undefined || !isDead(t);

// ---- the effects themselves (add new ones here) --------------------------

const EFFECTS = {
    // ["draw"] or ["draw", 3]. A full hand draws fewer.
    draw(state, ctx, n = 1) {
        return drawCard(state, ctx.owner, n);
    },

    // ["conjure", "class:dancing"], ["conjure", "*", 3], ["conjure", "pool:hyper"], ["conjure", "id:powerup"]
    // Goes to the owner's hand. A full hand conjures fewer. Returns the card (or cards) made.
    conjure(state, ctx, spec, n = 1) {
        const matching = candidates(state, spec);
        if (matching.length === 0) throw new Error(`conjure: nothing can be conjured with "${spec}"`);
        const made = [];
        for (let i = 0; i < n; i++) {
            if (state.players[ctx.owner].hand.length >= MAX_HAND) break;
            const inst = makeInstance(state, pickWeighted(matching, state.rng), ctx.owner);
            addToHand(state, ctx.owner, inst);
            made.push(inst);
        }
        return n === 1 ? made[0] : made;
    },

    // ["spawn", "class:dancing", "lane:random"]: puts a random troop straight onto the board
    // (it is not played from hand, but its play event still runs). Does nothing if there's no free lane.
    spawn(state, ctx, spec, laneSpec = "lane:random") {
        const matching = candidates(state, spec, entry => entry.type === 0);
        if (matching.length === 0) throw new Error(`spawn: no troop matches "${spec}"`);
        const free = freeLanes(state, ctx.owner);
        const [, where] = laneSpec.split(":");
        let lane;
        if (where === "random") {
            if (free.length === 0) return undefined;
            lane = free[Math.floor(state.rng() * free.length)];
        } else {
            lane = Number(where);
            if (!free.includes(lane)) return undefined;
        }
        const inst = makeInstance(state, pickWeighted(matching, state.rng), ctx.owner);
        log(state, `${inst.cardId} (player ${ctx.owner}) spawns in lane ${lane}`);
        enterBoard(state, inst, lane);
        return inst;
    },

    // ["tf", target, spec]: turns a troop on the board into a random troop that matches spec
    // ("*" = any). The old card is not discarded (it didn't die, it changed), and the new troop
    // reaches the board in the same lane, so its play event runs. Returns the new troop(s).
    tf(state, ctx, target, spec = "*") {
        const made = [];
        for (const t of resolveTargets(state, target, ctx).filter(t => isOnBoard(state, t))) {
            const matching = candidates(state, spec, entry => entry.type === 0);
            if (matching.length === 0) throw new Error(`tf: no troop matches "${spec}"`);
            const lane = t.lane;
            leaveBoard(state, t, "transform");
            const inst = makeInstance(state, pickWeighted(matching, state.rng), t.owner);
            log(state, `${t.cardId} (player ${t.owner}) transforms into ${inst.cardId}`);
            enterBoard(state, inst, lane);
            made.push(inst);
        }
        return made.length === 1 ? made[0] : made;
    },

    // ["buff", target, atk, spd, hp]
    buff(state, ctx, target, atk = 0, spd = 0, hp = 0) {
        const troops = resolveTargets(state, target, ctx).filter(t => t.type === 0);
        for (const t of troops) {
            t.atk = floor0(t.atk + atk);
            t.spd = floor0(t.spd + spd);
            t.hp = floor0(t.hp + hp);           // hp 0 means destroyed (the cleanup after the effect handles it)
            t.maxHp = floor0(t.maxHp + hp);     // an hp buff changes both current and max hp
        }
        return troops;
    },

    // ["dmg", target, amount]: a troop on the board or a crystal. Attributes (armor...) are applied
    // by dealDamage; the card dealing it (ctx.self) is the source, so its own attributes count.
    // Then the source's "damage" event and the victim's "hurt" event run.
    dmg(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx).filter(t => hittable(state, t));
        // Everyone takes the damage first, and only then do events run. A troop this kills is
        // already dead when the others' events run, so those can't buff it back to life.
        const results = targets.map(t => dealDamage(state, t, amount, ctx.self));
        targets.forEach((t, i) => damageEvents(state, ctx.self, t, results[i].dealt));
        return targets;
    },

    // ["attribute", target, "armor 2"] or ["attribute", target, "armor 2", "set"]
    // Gives a troop or crystal an attribute. If it already has it: "max" (default) keeps the stronger
    // one, "set" overwrites, "add" adds the numbers together.
    attribute(state, ctx, target, attr, how = "max") {
        const targets = resolveTargets(state, target, ctx).filter(t => t.crystal !== undefined || t.type === 0);
        for (const t of targets) setAttr(state, carrier(state, t), attr, how);
        return targets;
    },

    // ["heal", target, amount]: a troop on the board or a crystal; never above max health
    heal(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx).filter(t => hittable(state, t));
        for (const t of targets) {
            if (t.crystal !== undefined) {
                const p = state.players[t.crystal];
                p.hp = Math.min(START_HP, p.hp + amount);
            } else {
                t.hp = Math.min(t.maxHp, t.hp + amount);
            }
        }
        return targets;
    },

    // ["powerup", "target"]: triggers the power-up ability (the card's `power`) of the troop(s)
    powerup(state, ctx, target) {
        const troops = resolveTargets(state, target, ctx).filter(t => t.type === 0);
        for (const t of troops) {
            runEffects(state, state.cards[t.cardId].power, { owner: t.owner, self: t, lane: t.lane });
        }
        return troops;
    },
};

export const EFFECT_NAMES = [...Object.keys(SPECIAL), ...Object.keys(EFFECTS)];

// ---- would an effect do anything right now? -------------------------------
// A trick that would do nothing can't be played (a heal at full health, damage with
// no troop to hit, a draw with no room in hand...). The page uses this to grey cards out.
// These checks never use random numbers (resolveTargets gets dry = true), so asking
// "can I play this?" can't change how the game plays out.

const freeLanes = (state, owner) => state.lanes.map((_, i) => i).filter(i => !state.lanes[i].troops[owner]);
const roomLeft = (state, p) => MAX_HAND - state.players[p].hand.length - state.players[p].pending.length;

const USEFUL = {
    draw: (state, ctx, n = 1) => {
        const player = state.players[ctx.owner];
        return n > 0 && roomLeft(state, ctx.owner) > 0 && player.deck.length + player.discard.length > 0;
    },
    conjure: (state, ctx, spec, n = 1) => n > 0 && roomLeft(state, ctx.owner) > 0 && candidates(state, spec).length > 0,
    spawn: (state, ctx, spec, laneSpec = "lane:random") => {
        const [, where] = laneSpec.split(":");
        const free = freeLanes(state, ctx.owner);
        const laneOk = where === "random" ? free.length > 0 : free.includes(Number(where));
        return laneOk && candidates(state, spec, entry => entry.type === 0).length > 0;
    },
    tf: (state, ctx, target, spec = "*") =>
        resolveTargets(state, target, ctx, true).some(t => isOnBoard(state, t)) && candidates(state, spec, entry => entry.type === 0).length > 0,
    buff: (state, ctx, target, atk = 0, spd = 0, hp = 0) =>
        (atk !== 0 || spd !== 0 || hp !== 0) && resolveTargets(state, target, ctx, true).some(t => t.type === 0),
    dmg: (state, ctx, target, amount) => amount > 0 && resolveTargets(state, target, ctx, true).some(t => hittable(state, t)),
    attribute: (state, ctx, target, attr, how = "max") =>
        resolveTargets(state, target, ctx, true).filter(t => t.crystal !== undefined || t.type === 0)
            .some(t => attrWouldChange(state, carrier(state, t), attr, how)),
    heal: (state, ctx, target, amount) => amount > 0 && resolveTargets(state, target, ctx, true).some(t =>
        t.crystal !== undefined ? state.players[t.crystal].hp < START_HP : isOnBoard(state, t) && t.hp < t.maxHp),
    powerup: (state, ctx, target) => resolveTargets(state, target, ctx, true).filter(t => t.type === 0).some(t =>
        (state.cards[t.cardId].power ?? []).some(node => isUseful(state, node, { owner: t.owner, self: t, lane: t.lane }))),
};

function isUseful(state, node, ctx) {
    if (typeof node === "string") node = [node];
    const [name, ...args] = node;
    if (name === "alter") return isUseful(state, args[0], ctx);          // the follow-ups just modify the first step's result
    const check = USEFUL[name];
    if (!check) return true;                                              // an effect with no check: assume it does something
    if (args.some(a => Array.isArray(a) || a === PREV)) return true;     // depends on an earlier step: can't tell
    return check(state, ctx, ...args);
}

// true if at least one of the effects would change something. No effects at all: nothing to judge, so true.
export function wouldDoSomething(state, effects, ctx) {
    if (!effects || effects.length === 0) return true;
    return effects.some(node => isUseful(state, node, ctx));
}

// ---- targets and filters --------------------------------------------------

// "class:dancing:sa" -> key "class", value "dancing", flags "sa"
// "*:oe"             -> key "*", flags "oe"          ("random:sa" works the same: one random troop)
// "crystal:s"        -> key "crystal", value "s"     (whose crystal: s, o or a)
// Flags are two letters. First = whose: a = all, s = self, o = opponent.
// Second = where: a = all, p = on board, h = in hand, e = here (the current lane).
function parseSpec(spec) {
    const parts = spec.split(":");
    if (parts[0] === "*" || parts[0] === "random") return { key: parts[0], value: null, flags: parts[1] ?? "" };
    return { key: parts[0], value: parts[1], flags: parts[2] ?? "" };
}

// Used by "conjure" and "spawn": the cards a spec like "class:dancing" or "id:powerup" can pick,
// each with its weight. Weight 0 (tokens) is never picked at random, but a spec that names
// an id picks that exact card whatever its weight.
function candidates(state, spec, extra = () => true) {
    const byId = spec !== "*" && spec.split(" ").some(token => token.startsWith("id:"));
    return state.pool
        .filter(entry => extra(entry) && poolMatches(entry, spec))
        .map(entry => (byId ? { ...entry, weight: 1 } : entry))
        .filter(entry => entry.weight > 0);
}

function poolMatches(entry, spec) {
    const tokens = spec === "*" ? [] : spec.split(" ").map(parseSpec);
    return tokens.every(({ key, value }) => {
        if (key === "class") return entry.classes.has(value);
        if (key === "type") return String(entry.type) === value;
        if (key === "pool") return entry.pool === value;
        if (key === "id") return entry.id === value;
        throw new Error(`Unknown filter "${key}" in "${spec}"`);
    });
}

function pickWeighted(pool, rng) {
    let roll = rng() * pool.reduce((sum, entry) => sum + entry.weight, 0);
    for (const entry of pool) {
        roll -= entry.weight;
        if (roll < 0) return entry.id;
    }
    return pool[pool.length - 1].id;
}

// dry = true: just for "would this do anything?" checks. "random" then returns every candidate
// instead of picking one, so the game's random numbers are left alone.
function resolveTargets(state, spec, ctx, dry = false) {
    if (typeof spec !== "string") return [].concat(spec ?? []).filter(Boolean).filter(alive);   // from "?"
    if (spec === "self" || spec === "this") return [ctx.self].filter(alive);
    if (spec === "target") {
        if (!ctx.target) throw new Error(`"target" used by a card that has no target`);
        return [ctx.target].filter(alive);
    }

    const { key, value, flags } = parseSpec(spec);

    if (key === "crystal") {
        const whose = value ?? "a";
        if (!"aso".includes(whose)) throw new Error(`Bad crystal owner "${whose}" in "${spec}" (a/s/o)`);
        return [0, 1]
            .filter(p => whose === "a" || (whose === "s" ? p === ctx.owner : p !== ctx.owner))
            .map(p => ({ crystal: p }));
    }

    const who = flags[0] ?? "a", where = flags[1] ?? "a";
    if (!"aso".includes(who) || !"aphe".includes(where)) {
        throw new Error(`Bad target flags "${flags}" in "${spec}" (first: a/s/o, second: a/p/h/e)`);
    }

    // Board troops are listed lane by lane (leftmost first), so their events run in that order.
    const found = [];
    const players = turnOrder(state).filter(p => who === "a" || (who === "s") === (p === ctx.owner));
    if (where === "a" || where === "h") for (const p of players) found.push(...state.players[p].hand);
    if (where === "a" || where === "p") {
        for (const lane of state.lanes) for (const p of players) if (lane.troops[p]) found.push(lane.troops[p]);
    }
    if (where === "e") {
        for (const p of players) if (state.lanes[ctx.lane]?.troops[p]) found.push(state.lanes[ctx.lane].troops[p]);
    }

    if (key === "random") {
        const troops = found.filter(inst => inst.type === 0 && alive(inst));
        if (dry || troops.length === 0) return troops;
        return [troops[Math.floor(state.rng() * troops.length)]];
    }
    return found.filter(alive).filter(inst => {
        if (key === "*") return true;
        if (key === "class") return (state.cards[inst.cardId].class ?? "").split(" ").includes(value);
        throw new Error(`Unknown target filter "${key}" in "${spec}"`);
    });
}
