// engine/engine.js
// Turns, phases, playing cards and combat. The page never changes the state
// directly: it calls these functions and then draws whatever state results.

import { LANES, DRAW_PER_TURN, POWERUP_TURNS, costOf } from "./rules.js";
import { drawCard, giveToken, flushPending, retire, floor0, log, turnOrder } from "./state.js";
import { runEffects, enterBoard, leaveBoard, wouldDoSomething, damageEvents, troopEvent, removeTroop } from "./effects.js";
import { dealDamage } from "./damage.js";

export { createGame, mulligan } from "./state.js";
export { validateDeck } from "./deck.js";

// Turn order: attacker plays troops -> defender plays anything -> attacker plays
// non-troops -> fight. Then the roles swap.
export const PHASES = ["attackerTroops", "defenderAny", "attackerRest"];

const fail = error => ({ ok: false, error });
const validLane = n => Number.isInteger(n) && n >= 0 && n < LANES;

export function startGame(state) {
  if (state.phase === "setup") startTurn(state);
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

// Runs "start" or "end" events, lane 0 first. In a lane: area, attacker's troop, defender's troop.
function turnEvents(state, name) {
  // Listed before anything runs: a card that arrives during these events waits for the next time.
  const queue = state.lanes.flatMap((lane, l) =>
    [lane.area, ...turnOrder(state).map(p => lane.troops[p])].filter(Boolean).map(card => ({ card, lane: l })));
  for (const { card, lane } of queue) {
    const here = state.lanes[lane];
    if (here.area !== card && here.troops[card.owner] !== card) continue;   // gone by now
    const effects = state.cards[card.cardId].event?.[name];
    if (!effects) continue;
    log(state, `lane ${lane}: ${card.cardId} (player ${card.owner}) ${name} event`);
    runEffects(state, effects, { owner: card.owner, self: card, lane });
    cleanup(state);
  }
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
// "" or missing -> null (no target, can be played anywhere)
function parseTarget(text) {
  if (!text) return null;
  const [kind, who = "a"] = text.split(":");
  return { kind, who };
}

// choice = { lane, player }
//   lane   - where a troop or area goes, or the lane of the troop you target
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
  if (base.type >= 3) return fail("equipment isn't implemented yet");

  if ((base.type === 0 || base.type === 2) && !validLane(lane)) return fail("pick a lane");
  if (base.type === 0 && state.lanes[lane].troops[p]) return fail("you already have a troop in that lane");

  let target;
  const wanted = parseTarget(base.target);
  if (wanted) {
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
  if (base.type === 0 || base.type === 2) options = lanes.map(lane => ({ lane }));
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
  } else if (base.type === 2) {                           // area (replaces the old one)
    const old = state.lanes[lane].area;
    if (old) {
      retire(state, old);
      runEffects(state, state.cards[old.cardId].event?.replace, { owner: old.owner, self: old, lane });
    }
    state.lanes[lane].area = inst;
    runEffects(state, base.event?.play, ctx);
  }

  cleanup(state);
  checkWinner(state);
  return { ok: true };
}

// PLACEHOLDER combat (you haven't defined it yet): in each lane the attacker's
// troop fights the defender's troop there, or hits the defender's crystal if the lane is empty.
//
// When two troops fight, F is the one that was faster BEFORE the fight (the attacker's troop
// on a tie) and S is the other one. Speed changes during the fight don't matter. The order:
//   F strikes, S strikes
//   F's "fast", S's "slow"              (neither on a tie)
//   F's "damage", S's "damage"          (only if it dealt damage)
//   F's "hurt", S's "hurt"              (only if it took damage)
//   F's "destroy" and "death", then S's "destroy" and "death"
// Events run even if their troop is at 0 hp, but nothing can target a dead troop.
function fight(state) {
    const atk = state.attacker, def = 1 - atk;
    log(state, "fight!");
    for (let l = 0; l < LANES; l++) {
        const a = state.lanes[l].troops[atk];
        if (!a) continue;
        const d = state.lanes[l].troops[def];
        if (d) {
            duel(state, l, a, d);
        } else {
            const crystal = { crystal: def };
            const { dealt } = dealDamage(state, crystal, a.atk, a);
            log(state, `lane ${l}: player ${def}'s crystal takes ${dealt}`);
            damageEvents(state, a, crystal, dealt);
        }
        cleanup(state);
    }
}

// a = the attacker's troop, d = the defender's troop in the same lane
function duel(state, lane, a, d) {
    const tie = a.spd === d.spd;                        // speed is read once, before the strikes
    const [f, s] = d.spd > a.spd ? [d, a] : [a, d];
    const fDealt = dealDamage(state, s, f.atk, f).dealt;
    const sDealt = dealDamage(state, f, s.atk, s).dealt;

    const fire = (troop, name) => {
        if (!state.cards[troop.cardId].event?.[name]) return;
        log(state, `lane ${lane}: ${troop.cardId} (player ${troop.owner}) ${name} event`);
        troopEvent(state, troop, name, troop === f ? s : f);
    };
    if (!tie) { fire(f, "fast"); fire(s, "slow"); }
    if (fDealt > 0) fire(f, "damage");
    if (sDealt > 0) fire(s, "damage");
    if (sDealt > 0) fire(f, "hurt");
    if (fDealt > 0) fire(s, "hurt");

    // Both dead troops leave the board before any "destroy" / "death" event runs.
    const dead = [f, s].filter(t => t.hp <= 0 && removeTroop(state, t));
    for (const [troop, other] of [[f, s], [s, f]]) {
        if (dead.includes(other)) fire(troop, "destroy");
        if (dead.includes(troop)) fire(troop, "death");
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

function checkWinner(state) {
  const [dead0, dead1] = state.players.map(p => p.hp <= 0);
  if (dead0 && dead1) state.winner = "draw";
  else if (dead0) state.winner = 1;
  else if (dead1) state.winner = 0;
}
