// engine/engine.js
// Turns, phases, playing cards and combat. The page never changes the state
// directly: it calls these functions and then draws whatever state results.

import { LANES, DRAW_PER_TURN, POWERUP_TURNS, AREA, costOf } from "./rules.js";
import { drawCard, giveToken, flushPending, retire, floor0, log, turnOrder } from "./state.js";
import { runEffects, enterBoard, leaveBoard, wouldDoSomething, exchange, strikeCrystal, bonusAttack, checkWinner, parseLaneTarget, laneFits } from "./effects.js";
import { hasAttr } from "./attributes.js";
import { refreshAreaEffects } from "./areas.js";

export { createGame, mulligan, confirmMulligan } from "./state.js";
export { validateDeck } from "./deck.js";

// Turn order: attacker plays troops -> defender plays anything -> attacker plays
// non-troops -> fight. Then the roles swap.
export const PHASES = ["attackerTroops", "defenderAny", "attackerRest"];

const fail = error => ({ ok: false, error });
const validLane = n => Number.isInteger(n) && n >= 0 && n < LANES;

export function startGame(state) {
  if (state.phase !== "setup" || !state.players.every(p => p.mulliganConfirmed)) return false;
  startTurn(state);
  return true;
}

function startTurn(state) {
  state.turn++;
  state.attacker = state.turn === 1 ? (state.rng() < 0.5 ? 0 : 1) : 1 - state.attacker;
  state.players.forEach((player, i) => {
    player.money = state.turn + player.extraMoney;
    // The token comes first so that drawing can't take its place in a nearly full hand.
    if (POWERUP_TURNS.includes(state.turn) && state.cards.powerup) giveToken(state, i, "powerup");
    if (state.turn > 1) drawCard(state, i, DRAW_PER_TURN);   // turn 1: the opening hand is enough
  });
  state.phase = PHASES[0];
  log(state, `turn ${state.turn}: player ${state.attacker} attacks`);
  turnEvents(state, "start");
  checkWinner(state);
}

// Runs one event of an area or a troop in a lane (and the cleanup after it). Does nothing if
// the game is over, the card has no such event, or it is already gone from the lane by now.
function fireEvent(state, card, lane, name) {
  if (state.winner !== null) return;
  const here = state.lanes[lane];
  if (here.area !== card && here.troops[card.owner] !== card) return;   // gone by now
  const effects = state.cards[card.cardId].event?.[name];
  if (!effects) return;
  log(state, `lane ${lane}: ${card.cardId} (player ${card.owner}) ${name} event`);
  runEffects(state, effects, { owner: card.owner, self: card, lane });
  cleanup(state);
}

// Runs "start" or "end" events, lane 0 first. In a lane: area, attacker's troop, defender's troop.
function turnEvents(state, name) {
  // Listed before anything runs: a card that arrives during these events waits for the next time.
  const queue = state.lanes.flatMap((lane, l) =>
    [lane.area, ...turnOrder(state).map(p => lane.troops[p])].filter(Boolean).map(card => ({ card, lane: l })));
  for (const { card, lane } of queue) fireEvent(state, card, lane, name);
}

// The "before" events of one lane's fight: area, attacker's troop, defender's troop.
function beforeEvents(state, lane) {
  const here = state.lanes[lane];
  const queue = [here.area, ...turnOrder(state).map(p => here.troops[p])].filter(Boolean);
  for (const card of queue) fireEvent(state, card, lane, "before");
}

// The end of one lane's fight: the troops' "after" events (attacker's, then defender's), then
// "bloodthirsty" attacks, then the area's "after". Only what is still on the board counts.
function afterEvents(state, lane) {
  const here = state.lanes[lane];
  const area = here.area;
  const troops = turnOrder(state).map(p => here.troops[p]).filter(Boolean);
  for (const troop of troops) fireEvent(state, troop, lane, "after");
  for (const p of turnOrder(state)) bloodthirst(state, lane, p);
  if (area) fireEvent(state, area, lane, "after");
}

// One bonus attack, if player p's troop here is bloodthirsty, dealt damage during this fight
// and still has an enemy troop to attack (crystals have no blood). Never more than one.
function bloodthirst(state, lane, p) {
  if (state.winner !== null) return;
  const { troops } = state.lanes[lane];
  const troop = troops[p];
  if (!troop || !troops[1 - p] || !state.dealers.has(troop.id) || !hasAttr(state, troop, "bloodthirsty")) return;
  log(state, `lane ${lane}: ${troop.cardId} (player ${p}) is bloodthirsty`);
  bonusAttack(state, troop);
  cleanup(state);
}

// Ends the current phase. After the last phase the fight happens and the next turn starts.
export function endPhase(state) {
  if (state.winner !== null || state.phase === "setup") return;
  const next = PHASES.indexOf(state.phase) + 1;
  if (next < PHASES.length) {
    state.phase = PHASES[next];
    return;
  }
  fight(state);
  checkWinner(state);
  if (state.winner !== null) return;      // the fight ended the game: no "end" events
  turnEvents(state, "end");
  checkWinner(state);
  if (state.winner === null) startTurn(state);
}

// What a card costs to play right now. Cost modifiers will be applied here, and a
// card with fixedCost: true (like Power Up) ignores all of them.
function playCost(state, p, base, id) {
  const cost = costOf(base, id);
  if (base.fixedCost) return cost;
  return floor0(cost);   // no modifiers exist yet; whatever they do, a cost never goes below 0
}

function canPlay(state, p, base) {
  const isAttacker = p === state.attacker;
  switch (state.phase) {
    case "attackerTroops": return isAttacker && base.type === 0;
    case "defenderAny":    return !isAttacker;
    case "attackerRest":   return isAttacker && base.type !== 0;
    default:               return false;
  }
}

// "troop:s" -> { kind: "troop", who: "s" }   (who: s = mine, o = opponent's, a = either)
// "lane:se" -> { kind: "lane", who: "se" }   (read further by parseLaneTarget in effects.js)
// "" or missing -> null (no target, can be played anywhere)
// An area's target is an object (its effects), not something the player picks -> null.
function parseTarget(text) {
  if (!text || typeof text !== "string") return null;
  const [kind, who = "a"] = text.split(":");
  return { kind, who };
}

// choice = { lane, player }
//   lane   - where a troop or area goes, the lane of the troop you target, or the lane you target
//   player - only needed when a card can target either side ("troop:a", "crystal:a")

// Can this card be played with this choice, right now? Changes nothing.
// Returns { ok: true, cost, target } or { ok: false, error: "why" }.
function checkPlay(state, p, inst, choice = {}) {
  if (state.winner !== null) return fail("the game is over");
  const player = state.players[p];
  const base = state.cards[inst.cardId];
  const { lane } = choice;

  if (!canPlay(state, p, base)) return fail(`${inst.cardId} can't be played in this phase`);
  const cost = playCost(state, p, base, inst.cardId);
  if (cost > player.money) return fail("not enough money");
  if (base.type === 2 || base.type === 3) return fail("equipment isn't implemented yet");

  if ((base.type === 0 || base.type === AREA) && !validLane(lane)) return fail("pick a lane");
  if (base.type === 0 && state.lanes[lane].troops[p]) return fail("you already have a troop in that lane");
  if (base.type === AREA) {
    const old = state.lanes[lane].area;
    if (old?.owner === p && old.cardId === inst.cardId) return fail("you already have that area there");
  }

  let target;
  const wanted = parseTarget(base.target);
  if (wanted?.kind === "lane") {
    const spec = parseLaneTarget(base.target);
    if (!spec) return fail(`unknown lane target "${base.target}"`);
    if (!validLane(lane)) return fail("pick a lane");
    if (!laneFits(state, lane, spec, p)) return fail("that lane can't be targeted by this card");
    // owner: whose side of the lane is meant, null for "either" (spawn needs s or o)
    target = { lane, owner: spec.who === "s" ? p : spec.who === "o" ? 1 - p : null };
  } else if (wanted) {
    const owner = wanted.who === "s" ? p : wanted.who === "o" ? 1 - p : choice.player;
    if (owner !== 0 && owner !== 1) return fail("choose whose it targets");
    if (wanted.kind === "troop") {
      if (!validLane(lane)) return fail("pick a lane");
      target = state.lanes[lane].troops[owner];
      if (!target) return fail("there's no troop there to target");
    } else if (wanted.kind === "crystal") {
      target = { crystal: owner };
    } else {
      return fail(`unknown target kind "${wanted.kind}"`);
    }
  }

  // A trick that would do nothing can't be played. The card itself leaves the hand first,
  // so it frees its own slot for effects like "draw".
  if (base.type === 1) {
    const index = player.hand.indexOf(inst);
    player.hand.splice(index, 1);
    let useful;
    try {
      useful = wouldDoSomething(state, base.act, { owner: p, self: inst, lane, target });
    } finally {
      player.hand.splice(index, 0, inst);
    }
    if (!useful) return fail("it would do nothing right now");
  }
  return { ok: true, cost, target };
}

// What the page needs to grey a card out or to highlight where it can go.
// [] means the card can't be played right now. Otherwise a list of valid choices:
// [{}] for a card with nothing to choose, { lane } for lanes, { lane, player } for troop targets,
// { player } for crystal targets. Pass one of them to playCard.
export function legalChoices(state, p, instanceId) {
  const inst = state.players[p].hand.find(c => c.id === instanceId);
  if (!inst) return [];
  const base = state.cards[inst.cardId];
  const wanted = parseTarget(base.target);
  const lanes = [...Array(LANES).keys()];
  const owners = !wanted || wanted.who === "a" ? [0, 1] : [wanted.who === "s" ? p : 1 - p];

  let options;
  if (base.type === 0 || base.type === AREA || wanted?.kind === "lane") options = lanes.map(lane => ({ lane }));
  else if (!wanted) options = [{}];
  else if (wanted.kind === "troop") options = owners.flatMap(player => lanes.map(lane => ({ lane, player })));
  else options = owners.map(player => ({ player }));

  return options.filter(choice => checkPlay(state, p, inst, choice).ok);
}

// Returns { ok: true } or { ok: false, error: "why" } so the page can show the reason.
export function playCard(state, p, instanceId, choice = {}) {
  const player = state.players[p];
  const index = player.hand.findIndex(c => c.id === instanceId);
  if (index < 0) return fail("that card is not in your hand");

  const inst = player.hand[index];
  const base = state.cards[inst.cardId];
  const checked = checkPlay(state, p, inst, choice);
  if (!checked.ok) return checked;

  const { lane } = choice;
  const { cost, target } = checked;
  player.hand.splice(index, 1);
  player.money -= cost;
  flushPending(state, p);      // the freed slot goes to a waiting Power Up before any draw can take it
  log(state, `player ${p} plays ${inst.cardId}`);
  const ctx = { owner: p, self: inst, lane, target };

  if (base.type === 0) {                                  // troop
    enterBoard(state, inst, lane);                        // runs its play event
  } else if (base.type === 1) {                           // trick
    runEffects(state, base.act, ctx);
    retire(state, inst);
  } else if (base.type === AREA) {                        // area (replaces the old one)
    const here = state.lanes[lane];
    const old = here.area;
    if (old) retire(state, old);
    inst.lane = lane;
    here.area = inst;
    refreshAreaEffects(state);      // old effects off and new ones on, as ONE change
    cleanup(state);           // only now the death check
    if (old) runEffects(state, state.cards[old.cardId].event?.replace, { owner: old.owner, self: old, lane });
    if (here.area === inst) runEffects(state, base.event?.play, ctx);
  }

  cleanup(state);
  checkWinner(state);
  return { ok: true };
}

// PLACEHOLDER combat (you haven't defined it yet). Lane by lane, leftmost first. A lane has a
// fight when anything is in it (an area or any troop, whoever's), and then:
//   1. "before" events (area, attacker's troop, defender's troop), each followed by a cleanup
//   2. whoever is still there fights: two troops fight each other; a lone troop, the attacker's
//      or the defender's, hits the opponent's crystal. "before" events can change who is left,
//      e.g. if the attacker's troop dies there, the defender's troop still hits the crystal.
//   3. troops' "after" events, "bloodthirsty" bonus attacks, the area's "after" event
// How two troops fight (strikes, fast / slow / damage / hurt / destroy / death events) is
// `exchange` in effects.js, the same code the "attack" effect (bonus attacks) uses.
// The fight stops as soon as somebody has won.
function fight(state) {
    const atk = state.attacker, def = 1 - atk;
    log(state, "fight!");
    for (let l = 0; l < LANES && state.winner === null; l++) {
        const here = state.lanes[l];
        if (!here.area && !here.troops[atk] && !here.troops[def]) continue;   // empty lane
        state.dealers = new Set();                           // who dealt damage in this lane's fight
        beforeEvents(state, l);
        const a = here.troops[atk];                          // read again: "before" events can change the lane
        const d = here.troops[def];
        if (a && d) exchange(state, l, a, d, { counter: true });
        else if (a || d) strikeCrystal(state, a ?? d, l);
        cleanup(state);
        afterEvents(state, l);
        delete state.dealers;
    }
}

// Removes any troop at 0 hp or less (buffs and effects can cause that).
function cleanup(state) {
  let again = true;
  while (again) {
    again = false;
    for (const lane of state.lanes) {
      for (const p of turnOrder(state)) {
        const troop = lane.troops[p];
        if (troop && troop.hp <= 0) { leaveBoard(state, troop, "die"); again = true; }
      }
    }
  }
}
