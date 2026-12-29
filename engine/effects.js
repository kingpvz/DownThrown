// engine/effects.js
// Runs effects written as [["draw"], ["buff", "self", 1, 1, 1], ...].
// Each effect is [name, ...args]. Nested effects are run first and their
// result is passed in as an argument. "?" means "the result of the previous
// step" inside an "alter". As a target, "=" means "the same target(s) as the
// previous effect of this ability".
//
// This file also holds the combat primitives (exchange, strikeCrystal, bonusAttack).
// They live here on purpose: combat runs effects, and the "attack" effect runs combat, so the
// two need each other. Keeping them in one module means there is no circular import.
// engine.js (the normal fight) uses the very same functions, so there is one set of combat rules.

import { LANES, MAX_HAND, AREA } from "./rules.js";
import { makeInstance, drawCard, addToHand, retire, floor0, log, turnOrder } from "./state.js";
import { dealDamage } from "./damage.js";
import { carrier, setAttr, removeAttr, hasAttr, attrWouldChange } from "./attributes.js";
import { refreshAreaEffects, stripAreaEffects } from "./areas.js";

export const PREV = "?";
export const SAME = "=";

// ["heal", target, -1] restores the target to full health.
export const FULL_HEAL = -1;

// The events a card can have in its `event: { ... }` (names and texts: loc/en_us/events.js).
export const EVENT_NAMES = ["play", "death", "destroy", "replace", "hurt", "damage", "fast", "slow", "start", "end", "before", "after"];

const MAX_DEPTH = 50;   // effects that trigger effects that trigger effects... a loop gets stopped here

// ---- winning ---------------------------------------------------------------

// The game ends the moment a crystal reaches 0 hp. From then on no effect, event or attack
// does anything, so nothing can reverse it. There are no draws: if the SAME effect takes both
// crystals to 0, the current attacker wins.
export function checkWinner(state) {
    if (state.winner !== null) return;
    const [dead0, dead1] = state.players.map(p => p.hp <= 0);
    if (dead0 && dead1) state.winner = state.attacker;
    else if (dead0) state.winner = 1;
    else if (dead1) state.winner = 0;
    if (state.winner !== null) log(state, `player ${state.winner} wins`);
}

// ---- how effects get run -------------------------------------------------

export function runEffects(state, effects, ctx) {
    state.depth = (state.depth ?? 0) + 1;
    const run = { ...ctx, memo: {} };       // memo remembers the last targets, for "="
    try {
        if (state.depth > MAX_DEPTH) throw new Error("effects are nested too deep (an event that keeps triggering itself?)");
        for (const node of effects ?? []) {
            evaluate(state, node, run);
            refreshAreaEffects(state);          // area effects keep applying to whatever just changed
        }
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
    refreshAreaEffects(state);
    runEffects(state, state.cards[troop.cardId].event?.play, { owner: troop.owner, self: troop, lane });
}

// Takes a troop off the board without running any events. Returns false if it was already gone.
export function removeTroop(state, troop, how = "die") {
    const slots = state.lanes[troop.lane].troops;
    if (slots[troop.owner] !== troop) return false;
    slots[troop.owner] = null;
    stripAreaEffects(troop);
    if (how !== "transform") retire(state, troop);
    if (how === "die") log(state, `${troop.cardId} (player ${troop.owner}) is destroyed`);
    return true;
}

// Removes an area other than by replacing it (that is done in playCard).
//   "destroy" - goes to the discard pile (or out of the game), its death event runs
//   "bounce"  - only leaves the lane; whoever calls this decides where the card goes
// Neither runs the "replace" event.
export function removeArea(state, lane, how = "destroy") {
    const area = state.lanes[lane].area;
    if (!area) return false;
    state.lanes[lane].area = null;
    if (how === "destroy") retire(state, area);
    refreshAreaEffects(state);
    if (how === "destroy") runEffects(state, state.cards[area.cardId].event?.death, { owner: area.owner, self: area, lane });
    return true;
}

// How a troop leaves the board:
//   "die"       - killed (hp 0 or less, a kill effect...): goes to the discard pile, death event runs
//   "evolve"    - replaced by an evolution: goes to the discard pile, but NO death event
//   "transform" - turned into another card: not discarded at all, the card just changed
// troop.killedBy (a troop or an area) gets its "destroy" event first. An area that has
// left its lane in the meantime gets nothing.
export function leaveBoard(state, troop, how = "die") {
    if (!removeTroop(state, troop, how)) return false;
    if (how === "die") {
        const killer = troop.killedBy;
        if (killer && (killer.type !== AREA || state.lanes[killer.lane].area === killer)) {
            runEffects(state, state.cards[killer.cardId].event?.destroy, { owner: killer.owner, self: killer, lane: killer.lane, target: troop });
        }
        runEffects(state, state.cards[troop.cardId].event?.death, { owner: troop.owner, self: troop, lane: troop.lane });
    }
    return true;
}

// Remembers who killed a troop on the board with an effect (tricks have no "destroy" event,
// and a troop that kills itself has no killer).
function creditKill(ctx, victim) {
    const source = ctx.self;
    if (victim.type !== 0 || victim.lane === null || victim.hp > 0 || victim === source) return;
    if (source && (source.type === 0 || source.type === AREA)) victim.killedBy ??= source;
}

// Runs one of a troop's events.
export function troopEvent(state, troop, name, target) {
    runEffects(state, state.cards[troop.cardId].event?.[name], { owner: troop.owner, self: troop, lane: troop.lane, target });
}

// While a lane is fighting, state.dealers collects the troops that dealt damage (for "bloodthirsty").
function noteDamage(state, source, dealt) {
    if (dealt > 0 && source?.type === 0) state.dealers?.add(source.id);
}

// After damage went through (dealt > 0): the source's "damage" event (target = whatever it
// damaged) and the victim's "hurt" event (target = whatever hurt it). Troops and areas have
// "damage", only troops have "hurt"; a trick or a crystal just takes part. These events run even
// when the troop they belong to was just killed (hp 0 = dead already): what they do to OTHER
// troops still happens, while anything aimed at a dead troop is skipped (see resolveTargets),
// so nothing can be revived.
export function damageEvents(state, source, victim, dealt) {
    if (dealt <= 0) return;
    if (source && (source.type === 0 || source.type === AREA)) {
        runEffects(state, state.cards[source.cardId].event?.damage, { owner: source.owner, self: source, lane: source.lane, target: victim });
    }
    if (victim.type === 0) {
        runEffects(state, state.cards[victim.cardId].event?.hurt, { owner: victim.owner, self: victim, lane: victim.lane, target: source ?? undefined });
    }
}

// ---- combat: strikes and bonus attacks -----------------------------------

// One of a troop's combat events: logs it, then runs it. target = the troop it fought.
function fightEvent(state, lane, troop, name, target) {
    if (state.winner !== null || !state.cards[troop.cardId].event?.[name]) return;
    log(state, `lane ${lane}: ${troop.cardId} (player ${troop.owner}) ${name} event`);
    troopEvent(state, troop, name, target);
}

// A stunned troop that was about to attack does nothing instead, and wakes up.
// (Called at the moment of the attack, before anything else of that attack happens, so a stun that
// an event applies DURING the fight is kept for the next attack.)
function unstun(state, troop, lane) {
    removeAttr(state, troop, "stunned");
    log(state, `lane ${lane}: ${troop.cardId} (player ${troop.owner}) is stunned and doesn't attack`);
}

// A troop hits the enemy crystal (its lane has no enemy troop).
// A stunned troop doesn't: it wakes up instead.
export function strikeCrystal(state, troop, lane) {
    if (state.winner !== null) return;
    if (hasAttr(state, troop, "stunned")) return unstun(state, troop, lane);
    const def = 1 - troop.owner;
    const crystal = { crystal: def };
    const { dealt } = dealDamage(state, crystal, troop.atk, troop);
    noteDamage(state, troop, dealt);
    log(state, `lane ${lane}: player ${def}'s crystal takes ${dealt}`);
    checkWinner(state);
    damageEvents(state, troop, crystal, dealt);
}

// Two troops in one lane fight. a = the troop that attacks (the attacker's troop in a normal
// fight, the troop making a bonus attack otherwise), d = the troop it fights.
// counter: true  = a normal fight, both troops strike
//          false = a bonus attack, only a strikes (d's fast / slow events still happen)
//
// Stunned troops: every troop that would strike but is stunned doesn't, and wakes up instead
// (in a normal fight that can be both troops, in a bonus attack only a: d wasn't going to strike,
// so it stays stunned). The rest of the fight goes on as usual: the other troop's strike lands, and
// all events (fast / slow / damage / hurt / destroy / death) work as normal, only a stunned troop
// deals no damage, so it has no "damage" event and its opponent no "hurt" event from it.
// fast / slow come from combat itself: a troop gets them when it attacks or is attacked, so a
// stunned troop that gets attacked still has them, and so does the troop attacking it.
// If nobody attacks at all (both stunned, or a stunned troop making a bonus attack) the
// fight doesn't happen: the stunned troops just wake up, and no event runs.
//
// F is the one that was faster BEFORE the fight (a on a tie) and S is the other one.
// Speed changes during the fight don't matter. The order:
//   F strikes, S strikes                (S doesn't strike when counter is false and S is d)
//   F's "fast", S's "slow"              (neither on a tie)
//   F's "damage", S's "damage"          (only if it dealt damage)
//   F's "hurt", S's "hurt"              (only if it took damage)
//   F's "destroy" and "death", then S's "destroy" and "death"
// Events run even if their troop is at 0 hp, but nothing can target a dead troop.
// Troops at 0 hp leave the board before any "destroy" / "death" event runs.
// "destroy" only goes to the troop that caused the kill: its strike took the last hp, or one
// of its own events did. A troop that killed itself (or died to something else) has no killer.
export function exchange(state, lane, a, d, { counter = true } = {}) {
    if (state.winner !== null) return;
    // Who was going to strike but is stunned? They wake up now.
    const skipping = (counter ? [a, d] : [a]).filter(t => hasAttr(state, t, "stunned"));
    for (const t of skipping) unstun(state, t, lane);
    if (skipping.includes(a) && (!counter || skipping.includes(d))) return;   // nobody strikes: no fight

    const tie = a.spd === d.spd;                        // speed is read once, before the strikes
    const [f, s] = d.spd > a.spd ? [d, a] : [a, d];
    const strikes = troop => !skipping.includes(troop) && (counter || troop === a);
    const fDealt = strikes(f) ? dealDamage(state, s, f.atk, f).dealt : 0;
    const sDealt = strikes(s) ? dealDamage(state, f, s.atk, s).dealt : 0;
    noteDamage(state, f, fDealt);
    noteDamage(state, s, sDealt);

    // victim -> the troop that killed it. A strike that left the victim at 0 hp is the killer's;
    // so is a kill made by one of the killer's own events (the victim was alive before it ran).
    const killer = new Map();
    const credit = (troop, victim) => { if (victim.hp <= 0 && !killer.has(victim)) killer.set(victim, troop); };
    if (fDealt > 0) credit(f, s);
    if (sDealt > 0) credit(s, f);

    const fire = (troop, name) => {
        const other = troop === f ? s : f;
        const wasAlive = other.hp > 0;
        fightEvent(state, lane, troop, name, other);
        if (wasAlive) credit(troop, other);
    };
    // fast / slow fire for a troop that attacks AND for a troop that is attacked (once per fight), so
    // both fire even if one of the two is stunned. (If neither attacks we returned above.)
    if (!tie) { fire(f, "fast"); fire(s, "slow"); }
    if (fDealt > 0) fire(f, "damage");
    if (sDealt > 0) fire(s, "damage");
    if (sDealt > 0) fire(f, "hurt");
    if (fDealt > 0) fire(s, "hurt");

    const dead = [f, s].filter(t => t.hp <= 0 && removeTroop(state, t));
    for (const [troop, other] of [[f, s], [s, f]]) {
        if (dead.includes(other) && killer.get(other) === troop) fire(troop, "destroy");
        if (dead.includes(troop)) fire(troop, "death");
    }
}

// A bonus attack: the troop fights in its current lane like it normally would (same speed
// comparison, same events), except that the enemy troop there doesn't strike back, and the
// lane's "before" / "after" events don't happen. With no enemy troop it hits the crystal.
// A stunned troop does nothing (it just wakes up), and that counts as the bonus attack.
// Returns false (and does nothing) if the troop is not on the board or is already dead.
export function bonusAttack(state, troop) {
    if (state.winner !== null || !isOnBoard(state, troop) || troop.hp <= 0) return false;
    const lane = troop.lane;
    log(state, `lane ${lane}: ${troop.cardId} (player ${troop.owner}) makes a bonus attack`);
    const other = state.lanes[lane].troops[1 - troop.owner];
    if (other && other.hp > 0) exchange(state, lane, troop, other, { counter: false });
    else strikeCrystal(state, troop, lane);
    return true;
}

// ctx = { owner: playerIndex, self: theCardInstance, lane: laneIndex, target, prev, memo }
// target is a troop instance, { crystal: playerIndex }, or for a trick that targets a lane
// { lane: laneIndex, owner: playerIndex or null }
function evaluate(state, node, ctx) {
    if (state.winner !== null) return [];               // the game is over: nothing happens anymore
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

// The body of a "repeat" is one effect (["kill", "random:o"] or "draw") or a list of
// effects ([["buff", ...], ["attribute", ...]]). A list is told apart by its first item
// being an array, so inside a list every effect must be written as an array.
export const repeatBody = body => (Array.isArray(body) && Array.isArray(body[0]) ? body : [body]);

// Effects that need their arguments un-run, so they decide the order themselves.
const SPECIAL = {
    // ["alter", producer, follow-up, ...]: run the producer, then each follow-up with "?" = its result
    alter(state, nodes, ctx) {
        const [producer, ...rest] = nodes;
        const result = evaluate(state, producer, ctx);
        for (const node of rest) evaluate(state, node, { ...ctx, prev: result });
        return result;
    },

    // ["repeat", times, effect or list of effects]: runs it that many times. Every repetition
    // picks its random targets again. Returns the result of the last effect run.
    repeat(state, [times, body], ctx) {
        if (!Number.isInteger(times) || times < 0) throw new Error(`repeat: the amount must be a whole number of 0 or more, got ${times}`);
        let result = [];
        for (let i = 0; i < times; i++) {
            for (const node of repeatBody(body)) {
                result = evaluate(state, node, ctx);
                refreshAreaEffects(state);
            }
        }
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

// ---- lanes -----------------------------------------------------------------

// A trick's lane target: "lane" or "lane:XY".
//   X = whose side: a = either (same as plain "lane"), s = mine, o = opponent's
//   Y = optional:   e = that side's troop slot is empty, f = it is full
// With X = a, BOTH slots have to be empty (ae) or full (af).
// Returns { who, fill } or null if the text isn't a lane target.
export function parseLaneTarget(text) {
    const match = typeof text === "string" && /^lane(?::([aso])([ef])?)?$/.exec(text);
    return match ? { who: match[1] ?? "a", fill: match[2] ?? null } : null;
}

// Can player p pick this lane for a trick with that lane target?
export function laneFits(state, lane, { who, fill }, p) {
    if (!fill) return true;
    const sides = who === "s" ? [p] : who === "o" ? [1 - p] : [0, 1];
    return sides.every(side => Boolean(state.lanes[lane].troops[side]) === (fill === "f"));
}

// Where a "spawn" can put its troop right now: { owner, lanes: [free lanes] }.
//   "*:s" / "*:o"      a random free lane on my / the opponent's side
//   "0:s" ... "4:o"    that lane, on that side
//   "target"           the lane the trick was played on (its target must be lane:se or lane:oe)
function spawnSpots(state, ctx, where) {
    if (where === "target") {
        const { lane, owner, type } = ctx.target ?? {};
        if (type !== undefined || !Number.isInteger(lane) || (owner !== 0 && owner !== 1)) {
            throw new Error(`spawn: "target" needs a trick that targets a lane with an owner (lane:se or lane:oe)`);
        }
        return { owner, lanes: freeLanes(state, owner).filter(l => l === lane) };
    }
    const match = /^(\*|\d+):([so])$/.exec(where);
    if (!match || (match[1] !== "*" && Number(match[1]) >= LANES)) {
        throw new Error(`spawn: bad place "${where}" (like *:s, *:o, 0:s, ${LANES - 1}:o or target)`);
    }
    const owner = match[2] === "s" ? ctx.owner : 1 - ctx.owner;
    const free = freeLanes(state, owner);
    return { owner, lanes: match[1] === "*" ? free : free.filter(l => l === Number(match[1])) };
}

// Problems with a card's lane target and its spawn places, as a list of strings (for check.js).
export function laneProblems(card) {
    const problems = [];
    const spec = parseLaneTarget(card.target);
    if (typeof card.target === "string" && card.target.startsWith("lane")) {
        if (!spec) problems.push(`bad target "${card.target}" (like lane, lane:s, lane:oe, lane:af)`);
        else if (card.type !== 1) problems.push("only tricks can target a lane");
    }
    const visit = (node, inAct) => {
        if (!Array.isArray(node)) return;
        const [name, ...args] = node;
        if (name === "repeat") {
            for (const inner of repeatBody(args[1])) visit(inner, inAct);
            return;
        }
        if (name === "spawn") {
            const where = args[1] ?? "*:s";
            if (where === "target") {
                if (!inAct || spec?.fill !== "e" || spec.who === "a") problems.push(`spawn on "target" needs a trick targeting lane:se or lane:oe`);
            } else {
                const match = typeof where === "string" && /^(\*|\d+):([so])$/.exec(where);
                if (!match || (match[1] !== "*" && Number(match[1]) >= LANES)) problems.push(`bad spawn place "${where}"`);
            }
        } else if (inAct && spec && args.includes("target")) {
            problems.push(`${name}: "target" is a lane here, only spawn can use it`);
        }
        for (const arg of args) visit(arg, inAct);
    };
    for (const node of card.act ?? []) visit(node, true);
    for (const node of [...(card.power ?? []), ...Object.values(card.event ?? {}).flat()]) visit(node, false);
    return problems;
}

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

    // ["spawn", "class:dancing", "*:s"]: puts a random matching troop straight onto the board
    // (it is not played from hand, but its play event still runs). The place is described at
    // spawnSpots above; "*:s" if left out. The troop belongs to the side it spawns on.
    // Does nothing if the place isn't free.
    spawn(state, ctx, spec, where = "*:s") {
        const matching = candidates(state, spec, entry => entry.type === 0);
        if (matching.length === 0) throw new Error(`spawn: no troop matches "${spec}"`);
        const { owner, lanes } = spawnSpots(state, ctx, where);
        if (lanes.length === 0) return undefined;
        const lane = lanes.length === 1 && !where.startsWith("*") ? lanes[0] : lanes[Math.floor(state.rng() * lanes.length)];
        const inst = makeInstance(state, pickWeighted(matching, state.rng), owner);
        log(state, `${inst.cardId} (player ${owner}) spawns in lane ${lane}`);
        enterBoard(state, inst, lane);
        return inst;
    },

    // ["tf", target, spec]: turns a troop on the board into a random troop that matches spec
    // ("*" = any). The old card is not discarded (it didn't die, it changed), and the new troop
    // reaches the board in the same lane, so its play event runs. Returns the new troop(s).
    // The new troop is a fresh instance, so a stun on the old one doesn't carry over.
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
        ctx.memo.targets = made;            // "=" after a transform means the new troop(s)
        return made.length === 1 ? made[0] : made;
    },

    // ["buff", troop, atk, spd, hp]   changes attack, speed and hp
    // ["buff", crystal, hp]           a crystal only has hp, so that is its only number
    // Everything defaults to 0 and nothing drops below 0. An hp buff, positive or negative,
    // changes both current and max hp. That is what sets it apart from heal and dmg, which
    // only change current hp. It isn't damage: no attributes apply, no "hurt" or "damage" events.
    // In a troop's or area's event, "target" can turn out to be a crystal (sharpstub's "damage"
    // event hitting one). Such a buff is meant for troops, so the crystal is left alone.
    // A crystal is buffed when named ("crystal:s") or when a trick was aimed at it.
    buff(state, ctx, target, ...amounts) {
        const byEvent = (target === "target" || target === SAME) && (ctx.self?.type === 0 || ctx.self?.type === AREA);
        const targets = resolveTargets(state, target, ctx)
            .filter(t => (t.crystal !== undefined ? !byEvent : t.type === 0));
        const changeHp = (thing, hp) => {
            thing.hp = floor0(thing.hp + hp);
            thing.maxHp = floor0(thing.maxHp + hp);
        };
        for (const t of targets) {
            if (t.crystal !== undefined) {
                if (amounts.length > 1) throw new Error(`buff: a crystal only takes hp, got ${amounts.length} numbers (${amounts.join(", ")})`);
                changeHp(state.players[t.crystal], amounts[0] ?? 0);
            } else {
                const [atk = 0, spd = 0, hp = 0] = amounts;
                t.atk = floor0(t.atk + atk);
                t.spd = floor0(t.spd + spd);
                changeHp(t, hp);            // hp 0 means destroyed (the cleanup after the effect handles it)
                creditKill(ctx, t);
            }
        }
        checkWinner(state);                 // after ALL targets: taking both crystals to 0 goes to the attacker
        return targets;
    },

    // ["dmg", target, amount]: a troop on the board or a crystal. Attributes (armor...) are applied
    // by dealDamage; the card dealing it (ctx.self) is the source, so its own attributes count.
    // Then the source's "damage" event and the victim's "hurt" event run.
    dmg(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx, false, "p").filter(t => hittable(state, t));
        // Everyone takes the damage first, and only then do events run. A troop this kills is
        // already dead when the others' events run, so those can't buff it back to life.
        const results = targets.map(t => dealDamage(state, t, amount, ctx.self));
        targets.forEach(t => creditKill(ctx, t));
        checkWinner(state);                 // after ALL targets: hitting both crystals at once goes to the attacker
        targets.forEach((t, i) => damageEvents(state, ctx.self, t, results[i].dealt));
        return targets;
    },

    // ["kill", target]: destroys troop(s) on the board, whatever their hp and attributes. It isn't
    // damage (armor doesn't help, no "hurt" or "damage" events). The troop is dead right away and
    // the cleanup removes it like any other death: discard pile, "death" event, and the killer's
    // "destroy" event if the killer is a troop or an area. Cards in hand and crystals are not affected.
    kill(state, ctx, target) {
        const troops = resolveTargets(state, target, ctx, false, "p").filter(t => isOnBoard(state, t));
        for (const t of troops) {
            t.hp = 0;
            creditKill(ctx, t);
        }
        return troops;
    },

    // ["attribute", target, "armor 2"] or ["attribute", target, "armor 2", "set"]
    // Gives a troop or crystal an attribute. If it already has it: "max" (default) keeps the stronger
    // one, "set" overwrites, "add" adds the numbers together.
    attribute(state, ctx, target, attr, how = "max") {
        const targets = resolveTargets(state, target, ctx).filter(t => t.crystal !== undefined || t.type === 0);
        for (const t of targets) setAttr(state, carrier(state, t), attr, how);
        return targets;
    },

    // ["stun", target]: the troop(s) skip their next attack (a fight or a bonus attack) and wake up
    // instead (see exchange and strikeCrystal). Works on troops on the board AND in hand (a stunned
    // troop in hand is still stunned when it's played). Crystals can't be stunned. Stunning a troop
    // that is already stunned does nothing: it is not stacked.
    stun(state, ctx, target) {
        const troops = resolveTargets(state, target, ctx, false, "p").filter(t => t.type === 0);
        for (const t of troops) setAttr(state, t, "stunned");
        return troops;
    },

    // ["heal", target, amount]: a troop on the board or a crystal; never above max health.
    // An amount of FULL_HEAL (-1) restores full health.
    heal(state, ctx, target, amount) {
        const targets = resolveTargets(state, target, ctx, false, "p").filter(t => hittable(state, t));
        const healed = (hp, max) => (amount === FULL_HEAL ? max : Math.min(max, hp + amount));
        for (const t of targets) {
            const thing = carrier(state, t);
            thing.hp = healed(thing.hp, thing.maxHp);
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

    // ["attack", target] or ["attack", target, 3]: the troop(s) make that many bonus attacks (1 by
    // default) in their current lane (see bonusAttack above). Each one is a full attack with its
    // fast / slow / damage / hurt / destroy / death events, but the enemy troop doesn't strike back
    // and "before" / "after" don't happen. A troop that dies or leaves the board stops attacking.
    // A stunned troop's first bonus attack only wakes it up; the ones after it are normal.
    attack(state, ctx, target, amount = 1) {
        if (!Number.isInteger(amount) || amount < 0) throw new Error(`attack: the amount must be a whole number of 0 or more, got ${amount}`);
        const troops = resolveTargets(state, target, ctx, false, "p").filter(t => isOnBoard(state, t));
        for (const t of troops) {
            for (let i = 0; i < amount; i++) {
                if (!bonusAttack(state, t)) break;
            }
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
    spawn: (state, ctx, spec, where = "*:s") =>
        spawnSpots(state, ctx, where).lanes.length > 0 && candidates(state, spec, entry => entry.type === 0).length > 0,
    tf: (state, ctx, target, spec = "*") =>
        resolveTargets(state, target, ctx, true).some(t => isOnBoard(state, t)) && candidates(state, spec, entry => entry.type === 0).length > 0,
    // on a crystal the first number is the hp, on a troop any of the three counts
    buff: (state, ctx, target, ...amounts) =>
        resolveTargets(state, target, ctx, true).some(t =>
            t.crystal !== undefined ? (amounts[0] ?? 0) !== 0 : t.type === 0 && amounts.some(n => n !== 0)),
    dmg: (state, ctx, target, amount) => amount > 0 && resolveTargets(state, target, ctx, true, "p").some(t => hittable(state, t)),
    kill: (state, ctx, target) => resolveTargets(state, target, ctx, true, "p").some(t => isOnBoard(state, t)),
    attribute: (state, ctx, target, attr, how = "max") =>
        resolveTargets(state, target, ctx, true).filter(t => t.crystal !== undefined || t.type === 0)
            .some(t => attrWouldChange(state, carrier(state, t), attr, how)),
    // only a troop that isn't stunned yet can be stunned
    stun: (state, ctx, target) =>
        resolveTargets(state, target, ctx, true, "p").filter(t => t.type === 0).some(t => attrWouldChange(state, t, "stunned")),
    heal: (state, ctx, target, amount) => (amount > 0 || amount === FULL_HEAL) && resolveTargets(state, target, ctx, true, "p").some(t => {
        if (!hittable(state, t)) return false;
        const thing = carrier(state, t);
        return thing.hp < thing.maxHp;
    }),
    powerup: (state, ctx, target) => resolveTargets(state, target, ctx, true).filter(t => t.type === 0).some(t =>
        (state.cards[t.cardId].power ?? []).some(node => isUseful(state, node, { owner: t.owner, self: t, lane: t.lane, memo: {} }))),
    // a bonus attack always does something (it hits a troop or the crystal) as long as a troop on the board can make it
    attack: (state, ctx, target, amount = 1) =>
        amount > 0 && resolveTargets(state, target, ctx, true, "p").some(t => isOnBoard(state, t) && t.hp > 0),
};

function isUseful(state, node, ctx) {
    if (typeof node === "string") node = [node];
    const [name, ...args] = node;
    if (name === "alter") return isUseful(state, args[0], ctx);          // the follow-ups just modify the first step's result
    if (name === "repeat") return args[0] > 0 && repeatBody(args[1]).some(inner => isUseful(state, inner, ctx));
    const check = USEFUL[name];
    if (!check) return true;                                              // an effect with no check: assume it does something
    if (args.some(a => Array.isArray(a) || a === PREV)) return true;     // depends on an earlier step: can't tell
    return check(state, ctx, ...args);
}

// true if at least one of the effects would change something. No effects at all: nothing to judge, so true.
export function wouldDoSomething(state, effects, ctx) {
    if (!effects || effects.length === 0) return true;
    const run = { ...ctx, memo: {} };
    return effects.some(node => isUseful(state, node, run));
}

// ---- targets and filters --------------------------------------------------

// "class:dancing:sa" -> key "class", value "dancing", flags "sa"
// "*:oe"             -> key "*", flags "oe"          ("random:sa" works the same: one random troop)
// "crystal:s"        -> key "crystal", value "s"     (whose crystal: s, o or a)
// Flags are two letters. First = whose: a = all, s = self, o = opponent.
// Second = where: a = all, p = on board, h = in hand, e = here (the current lane).
// If the second flag is left out it means "a", except for the effects that only make sense on the
// board (dmg, kill, heal, stun, attack), where it means "p". Writing a flag always wins.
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

// Turns a target spec into the list of targets, and remembers it for a following "=".
// dry = true: just for "would this do anything?" checks. "random" then returns every candidate
// instead of picking one, so the game's random numbers are left alone.
function resolveTargets(state, spec, ctx, dry = false, where = "a") {
    if (spec === SAME) {
        const last = ctx.memo?.targets;
        if (!last && !dry) throw new Error(`"=" used before any effect had a target`);
        return (last ?? []).filter(alive);          // whoever died in the meantime is skipped
    }
    const found = findTargets(state, spec, ctx, dry, where);
    if (ctx.memo) ctx.memo.targets = found;
    return found;
}

function findTargets(state, spec, ctx, dry, defaultWhere) {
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

    const who = flags[0] ?? "a", where = flags[1] ?? defaultWhere;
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
