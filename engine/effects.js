// engine/effects.js
// Runs effects written as [["draw"], ["buff", "self", 1, 1, 1], ...].
// Each effect is [name, ...args]. Nested effects are run first and their
// result is passed in as an argument. "?" means "the result of the previous
// step" inside an "alter".

import { START_HP, MAX_HAND } from "./rules.js";
import { makeInstance, drawCard, addToHand, retire, floor0, log } from "./state.js";
import { dealDamage } from "./damage.js";
import { carrier, setAttr, attrWouldChange } from "./attributes.js";

export const PREV = "?";

// ---- how effects get run -------------------------------------------------

export function runEffects(state, effects, ctx) {
    for (const node of effects ?? []) evaluate(state, node, ctx);
}

// ---- troops entering and leaving the board ---------------------------------

// A troop's play event runs whenever it reaches the board: played from hand,
// spawned by another card, or (later) transformed into.
export function enterBoard(state, troop, lane) {
    state.lanes[lane].troops[troop.owner] = troop;
    troop.lane = lane;
    runEffects(state, state.cards[troop.cardId].event?.play, { owner: troop.owner, self: troop, lane });
}

// How a troop leaves the board:
//   "die"       - killed (hp 0 or less, a kill effect...): goes to the discard pile, death event runs
//   "evolve"    - replaced by an evolution: goes to the discard pile, but NO death event
//   "transform" - turned into another card: not discarded at all, the card just changed
export function leaveBoard(state, troop, how = "die", killer = null) {
    const slots = state.lanes[troop.lane].troops;
    if (slots[troop.owner] !== troop) return false;      // already gone
    slots[troop.owner] = null;
    if (how === "transform") return true;
    retire(state, troop);
    if (how === "die") {
        log(state, `${troop.cardId} (player ${troop.owner}) is destroyed`);
        const lane = troop.lane;
        runEffects(state, state.cards[troop.cardId].event?.death, { owner: troop.owner, self: troop, lane });
        if (killer) {
            runEffects(state, state.cards[killer.cardId].event?.destroy, { owner: killer.owner, self: killer, lane });
        }
    }
    return true;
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

    // ["dmg", target, amount]: a troop or a crystal. Attributes (armor...) are applied by dealDamage;
    // the card dealing it (ctx.self) is the source, so its own attributes count.
    dmg(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx);
        for (const t of targets) {
            if (t.crystal !== undefined || t.type === 0) dealDamage(state, t, amount, ctx.self);
        }
        return targets;
    },

    // ["attribute", target, "armor 2"] or ["attribute", target, "armor 2", "set"]
    // Gives a troop or crystal an attribute. If it already has it: "max" (default) keeps the stronger
    // one, "set" overwrites, "add" adds the numbers together.
    attribute(state, ctx, target, attr, how = "max") {
        const targets = resolveTargets(state, target, ctx);
        for (const t of targets) setAttr(state, carrier(state, t), attr, how);
        return targets;
    },

    // ["heal", target, amount]: never above max health
    heal(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx);
        for (const t of targets) {
            if (t.crystal !== undefined) {
                const p = state.players[t.crystal];
                p.hp = Math.min(START_HP, p.hp + amount);
            } else if (t.type === 0) {
                t.hp = Math.min(t.maxHp, t.hp + amount);
            }
        }
        return targets;
    },

    // ["powerup", "target"]: triggers the power-up ability of the troop(s)
    powerup(state, ctx, target) {
        const troops = resolveTargets(state, target, ctx).filter(t => t.type === 0);
        for (const t of troops) {
            runEffects(state, state.cards[t.cardId].power, { owner: t.owner, self: t, lane: t.lane });
        }
        return troops;
    },
};

// ---- would an effect do anything right now? -------------------------------
// A trick that would do nothing can't be played (a heal at full health, damage with
// no troop to hit, a draw with no room in hand...). The page uses this to grey cards out.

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
    buff: (state, ctx, target, atk = 0, spd = 0, hp = 0) =>
        (atk !== 0 || spd !== 0 || hp !== 0) && resolveTargets(state, target, ctx).some(t => t.type === 0),
    dmg: (state, ctx, target, amount) => amount > 0 && resolveTargets(state, target, ctx).length > 0,
    attribute: (state, ctx, target, attr, how = "max") =>
        resolveTargets(state, target, ctx).some(t => attrWouldChange(state, carrier(state, t), attr, how)),
    heal: (state, ctx, target, amount) => amount > 0 && resolveTargets(state, target, ctx).some(t =>
        t.crystal !== undefined ? state.players[t.crystal].hp < START_HP : t.type === 0 && t.hp < t.maxHp),
    powerup: (state, ctx, target) => resolveTargets(state, target, ctx).filter(t => t.type === 0).some(t =>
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
// "*:oe"             -> key "*", flags "oe"
// Flags are two letters. First = whose: a = all, s = self, o = opponent.
// Second = where: a = all, p = on board, h = in hand, e = here (the current lane).
function parseSpec(spec) {
    const parts = spec.split(":");
    if (parts[0] === "*") return { key: "*", value: null, flags: parts[1] ?? "" };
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

function resolveTargets(state, spec, ctx) {
    if (typeof spec !== "string") return [].concat(spec ?? []).filter(Boolean);   // from "?"
    if (spec === "self") return [ctx.self];
    if (spec === "target") {
        if (!ctx.target) throw new Error(`"target" used by a card that has no target`);
        return [ctx.target];
    }

    const { key, value, flags } = parseSpec(spec);
    const who = flags[0] ?? "a", where = flags[1] ?? "a";
    if (!"aso".includes(who) || !"aphe".includes(where)) {
        throw new Error(`Bad target flags "${flags}" in "${spec}" (first: a/s/o, second: a/p/h/e)`);
    }

    const found = [];
    for (const p of [0, 1]) {
        const mine = p === ctx.owner;
        if ((who === "s" && !mine) || (who === "o" && mine)) continue;
        if (where === "a" || where === "h") found.push(...state.players[p].hand);
        if (where === "a" || where === "p") {
            for (const lane of state.lanes) if (lane.troops[p]) found.push(lane.troops[p]);
        }
        if (where === "e" && state.lanes[ctx.lane]?.troops[p]) found.push(state.lanes[ctx.lane].troops[p]);
    }

    return found.filter(inst => {
        if (key === "*") return true;
        if (key === "class") return (state.cards[inst.cardId].class ?? "").split(" ").includes(value);
        throw new Error(`Unknown target filter "${key}" in "${spec}"`);
    });
}