// engine/demo.js
// Plays a tiny scripted game with no graphics. Open engine/test.html through
// your local server (python -m http.server) and read the page or the console.

import { card as CARDS } from "../cards/db.js";            // <- your cards file / export name
import { loc } from "../loc/en_us/cards.js";               // <- names (the engine itself only knows ids)
import { makeInstance } from "./state.js";
import { MAX_HAND } from "./rules.js";
import { createGame, startGame, playCard, endPhase, validateDeck, legalChoices } from "./engine.js";

function out(text) {
  console.log(text);
  if (typeof document !== "undefined") document.getElementById("out").textContent += text + "\n";
}

// Seeded random numbers, so the demo plays out the same way every time.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function name(state, c) {
  const label = loc[c.cardId]?.name ?? c.cardId;
  return c.type === 0 ? `${label} ${c.atk}/${c.spd}/${c.hp}` : label;
}

function describe(state) {
  const lines = [`--- turn ${state.turn}, phase ${state.phase}, attacker: player ${state.attacker} ---`];
  state.players.forEach((p, i) => {
    lines.push(`player ${i}: crystal ${p.hp}, money ${p.money}, deck ${p.deck.length}, discard ${p.discard.length}, used up ${p.exiled.length}, super blocks ${p.superBlocks.length}, waiting ${p.pending.length}`);
    lines.push(`  hand (${p.hand.length}): ${p.hand.map(c => name(state, c)).join(", ")}`);
  });
  state.lanes.forEach((lane, l) => {
    const t = lane.troops.map(c => (c ? name(state, c) : "-"));
    if (lane.troops.some(Boolean)) lines.push(`lane ${l}: player 0 ${t[0]}  |  player 1 ${t[1]}`);
  });
  return lines.join("\n");
}

// A demo deck. Offline, any 60 cards + 4 hyperpowers is fine. validateDeck is the strict
// check for online play, and this deck would fail it (max 4 copies of a card).
const makeDeck = () => ({
  deck: [["cheerleader", 20], ["clinstructor", 20], ["drawer", 20]],
  hyp: ["dancingstrike", "fullhand", "meteorite"],
  ult: "megaheal",
});
out("the strict (online) check would say:\n  " + validateDeck(CARDS, makeDeck()).join("\n  ") + "\n");

const game = createGame(CARDS, [makeDeck(), makeDeck()], { rng: seeded(7) });
startGame(game);
out(describe(game));
out("\n^ opening hand: 6 from the deck + 1 hyperpower (deck 54, 3 super blocks)\n");

function play(p, cardId, choice) {
  const inst = game.players[p].hand.find(c => c.cardId === cardId);
  if (!inst) return out(`player ${p} has no ${cardId} in hand`);
  const r = playCard(game, p, inst.id, choice);
  out(`player ${p} plays ${cardId}: ${r.ok ? "ok" : "refused (" + r.error + ")"}`);
}

// Demo cheat: puts a card in hand (dropping the first card if the hand is already full).
const give = (p, cardId) => {
  const hand = game.players[p].hand;
  if (hand.length >= MAX_HAND) hand.shift();
  hand.push(makeInstance(game, cardId, p));
};

// What the page would show: cards with no legal choice are greyed out.
function showPlayable(p) {
  const seen = new Set();
  const shown = [];
  for (const c of game.players[p].hand) {
    if (seen.has(c.cardId)) continue;
    seen.add(c.cardId);
    const n = legalChoices(game, p, c.id).length;
    shown.push(`${loc[c.cardId]?.name ?? c.cardId}${n ? ` (${n})` : " [greyed out]"}`);
  }
  out(`player ${p} can play: ${shown.join(", ")}`);
}

// Skip ahead to turn 5, when the Power Up tokens arrive.
while (game.turn < 5) { endPhase(game); endPhase(game); endPhase(game); }
const A = game.attacker, D = 1 - A;
out(describe(game));
out(`\n^ turn 5: everyone has a Power Up, and hands are filling up (max ${MAX_HAND})\n`);

give(A, "cheerleader"); give(D, "cheerleader"); give(D, "meteorite"); give(D, "dancingstrike"); give(A, "megaheal");
play(A, "cheerleader", { lane: 3 });
play(A, "powerup", { lane: 3 });           // wrong phase -> refused
endPhase(game);
showPlayable(D);                           // their cheerleader is on board, so Meteorite and Power Up have a target
play(D, "cheerleader", { lane: 3 });
play(D, "powerup", { lane: 0 });           // no troop of yours there -> refused
play(D, "powerup", { lane: 3 });           // triggers the cheerleader's power: conjure 3 (fewer if the hand is full)
play(D, "dancingstrike");                  // spawns a random dancing troop in a free lane
play(D, "meteorite", { lane: 3 });         // 4 damage to the opponent's troop in lane 3
endPhase(game);
showPlayable(A);                           // crystal is full -> Mega Heal greyed; their troop is gone -> Power Up greyed
game.players[A].hp = 8;                    // demo cheat
showPlayable(A);
play(A, "powerup", { lane: 3 });           // refused
play(A, "megaheal", {});                   // heals our crystal, not above 20
out(describe(game));

// Start / end events: the dealer in lane 4 is played first, but lane 0 still fires first.
game.lanes.forEach(lane => (lane.troops = [null, null]));   // demo cheat: empty board
endPhase(game);                                             // fight, next turn
game.players.forEach(p => p.hand.splice(5));                // demo cheat: room to draw
const B = game.attacker;
give(B, "dealer"); play(B, "dealer", { lane: 4 });
endPhase(game);
give(1 - B, "dealer"); play(1 - B, "dealer", { lane: 0 });
endPhase(game);
endPhase(game);                                             // fight, "end", next turn, "start"
out(describe(game));
out("\nlog:\n" + game.log.join("\n"));
