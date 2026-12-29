// engine/test.js
// Plays real battles with the cards in cards/db.js and checks that the engine keeps its promises.
// Open engine/battle.html through your local server (python -m http.server) and read the page,
// or run it in Node:  node engine/test.js
//
//   Part 1  a scripted battle, turn by turn, with exact expectations (armor, pierce, areas, stun,
//           dealer, trickster, fast / slow / damage events, dead troops that can't be revived...)
//   Part 2  Power Ups on turn 5, hyperpowers, bonus attacks, replacing an area, the mulligan, Aloe Vera
//   Part 3  random battles: bots play random legal cards, and after EVERY action the whole game
//           state is checked (no card in two places, no negative stats, areas cleaned up, ...)
//
// When something fails you get the seed / turn and the last log lines, so you can replay it.

import { card as CARDS } from "../cards/db.js";
import { createGame, startGame, playCard, endPhase, legalChoices, mulligan, confirmMulligan, PHASES } from "./engine.js";
import { makeInstance, drawCard } from "./state.js";
import { hasAttr, attrList, parseAttr } from "./attributes.js";
import { LANES, START_HP, MAX_HAND, START_HAND, poolOf } from "./rules.js";

const HYP = ["dancingstrike", "fullhand", "meteorite"], ULT = "megaheal";
const BATTLES = 60;        // how many random battles to play
const MAX_TURNS = 80;      // a battle that goes longer than this is stopped (not a failure)

// ---- tiny test helpers ---------------------------------------------------------

const lines = [];
function out(text = "") {
  lines.push(text);
  console.log(text);
  if (typeof document !== "undefined") document.getElementById("out").textContent += text + "\n";
}

let passed = 0;
const failures = [];
let section = "";
const heading = title => { section = title; out(`\n== ${title} ==`); };

function check(ok, label, g) {
  if (ok) { passed++; return true; }
  const where = g ? `  [turn ${g.turn}, ${g.phase}]\n      last log: ${g.log.slice(-5).join(" | ")}` : "";
  failures.push(`${section}: ${label}${where}`);
  out(`  FAIL  ${label}${where}`);
  return false;
}
const same = (actual, expected, label, g) => check(actual === expected, `${label} (expected ${expected}, got ${actual})`, g);

function seeded(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const st = t => (t ? `${t.atk}/${t.spd}/${t.hp}(${t.maxHp})` : "-");       // atk/spd/hp(max hp)
const give = (g, p, id) => { const inst = makeInstance(g, id, p); g.players[p].hand.push(inst); return inst; };
const setHand = (g, p, ...ids) => { g.players[p].hand.length = 0; ids.forEach(id => give(g, p, id)); };
const troopAt = (g, p, lane) => g.lanes[lane].troops[p];
const discardHas = (g, p, id) => g.players[p].discard.some(c => c.cardId === id);

function play(g, p, id, choice = {}) {
  const inst = g.players[p].hand.find(c => c.cardId === id);
  if (!inst) { check(false, `player ${p} should have ${id} in hand`, g); return { ok: false }; }
  const r = playCard(g, p, inst.id, choice);
  check(r.ok, `player ${p} plays ${id}${r.ok ? "" : " but it was refused: " + r.error}`, g);
  return r;
}
function refused(g, p, id, choice, why) {
  const inst = g.players[p].hand.find(c => c.cardId === id);
  if (!inst) { check(false, `player ${p} should have ${id} in hand`, g); return; }
  const r = playCard(g, p, inst.id, choice);
  check(!r.ok && why.test(r.error ?? ""), `player ${p} playing ${id} should be refused (${why}), got ${JSON.stringify(r)}`, g);
}
const nextPhase = (g, n = 1) => { for (let i = 0; i < n; i++) endPhase(g); };

// A new game where player 0 attacks first, with a lot of extra money so expensive cards can be played.
function newGame(seed, { extra = 8, filler = "winnie" } = {}) {
  const deck = { deck: [[filler, 60]], hyp: HYP, ult: ULT };
  const g = createGame(CARDS, [deck, deck], { rng: seeded(seed) });
  const realRng = g.rng;
  let first = true;
  g.rng = () => { if (first) { first = false; return 0.1; } return realRng(); };   // 1st random number = who attacks
  g.players.forEach(p => { p.extraMoney = extra; });
  confirmMulligan(g, 0);
  confirmMulligan(g, 1);
  startGame(g);
  return g;
}

// ---- Part 1: a scripted battle ---------------------------------------------------

function scriptedBattle() {
  heading("Part 1: scripted battle (3 turns)");
  const g = newGame(11);
  same(g.attacker, 0, "player 0 attacks on turn 1", g);
  same(g.players[0].money, 9, "money on turn 1 = turn + extra money", g);

  // --- turn 1: cheerleader + earthbender against cheerleader + sharpstub + dealer
  setHand(g, 0, "cheerleader", "earthbender", "healthymeadow", "drawer");
  setHand(g, 1, "sharpstub", "cheerleader", "dealer");
  refused(g, 0, "healthymeadow", { lane: 0 }, /phase/);                 // areas aren't troops
  refused(g, 1, "sharpstub", { lane: 1 }, /phase/);                     // the defender waits
  play(g, 0, "cheerleader", { lane: 0 });
  play(g, 0, "earthbender", { lane: 1 });
  same(st(troopAt(g, 0, 1)), "2/4/3(3)", "earthbender on the board", g);
  nextPhase(g);
  refused(g, 0, "drawer", {}, /phase/);                                  // the attacker waits now
  play(g, 1, "sharpstub", { lane: 1 });
  play(g, 1, "cheerleader", { lane: 0 });
  play(g, 1, "dealer", { lane: 2 });
  same(g.players[1].money, 0, "player 1 spent all 9 money", g);
  nextPhase(g);
  const h0 = g.players[0].hand.length;
  play(g, 0, "drawer");
  same(g.players[0].hand.length, h0 - 1 + 3, "Card Drawer draws 3", g);
  const h1 = g.players[1].hand.length;
  nextPhase(g);                                                          // fight, end events, turn 2 starts

  same(g.turn, 2, "turn 2 started", g);
  same(g.attacker, 1, "the roles swapped", g);
  same(st(troopAt(g, 0, 0)), "1/2/1(2)", "lane 0: cheerleaders tie on speed and trade 1 damage (P0)", g);
  same(st(troopAt(g, 1, 0)), "1/2/1(2)", "lane 0: ... (P1)", g);
  check(troopAt(g, 0, 1) === null && discardHas(g, 0, "earthbender"), "lane 1: sharpstub's pierce went through armor 2 and killed the earthbender", g);
  same(st(troopAt(g, 1, 1)), "3/0/5(7)", "lane 1: sharpstub took 2 and lost 1 atk to the dying earthbender's fast event", g);
  same(g.players[0].hp, 19, "lane 2: the lone dealer hit the crystal", g);
  same(g.players[1].hp, 20, "player 1's crystal is untouched", g);
  same(g.players[1].hand.length, h1 + 3, "dealer: +1 card at its end event, +1 turn draw, +1 at its start event", g);

  // --- turn 2: area, stun, radio candy, meteorite against armor
  setHand(g, 0, "electricshock", "healthymeadow", "earthbender", "radiocandy");
  setHand(g, 1, "trickster", "meteorite");
  play(g, 1, "trickster", { lane: 3 });
  refused(g, 1, "meteorite", { lane: 1 }, /phase/);                      // not a troop
  nextPhase(g);
  play(g, 0, "electricshock", { lane: 3 });
  check(hasAttr(g, troopAt(g, 1, 3), "stunned"), "the trickster is stunned", g);
  play(g, 0, "healthymeadow", { lane: 0 });
  same(st(troopAt(g, 0, 0)), "1/2/4(5)", "meadow: my troop gets +2 +1 hp", g);
  same(st(troopAt(g, 1, 0)), "1/1/2(3)", "meadow: their troop gets -1 spd and +1 hp", g);
  play(g, 0, "earthbender", { lane: 1 });
  play(g, 0, "radiocandy", { lane: 1 });
  same(st(troopAt(g, 0, 1)), "4/6/6(6)", "radio candy: +2/+2/+3", g);
  nextPhase(g);
  play(g, 1, "meteorite", { lane: 1 });
  same(troopAt(g, 0, 1).hp, 4, "meteorite 4 damage - armor 2 = 2", g);
  nextPhase(g);                                                          // fight, end events, turn 3 starts

  same(g.turn, 3, "turn 3 started", g);
  same(st(troopAt(g, 0, 0)), "1/2/6(6)", "lane 0: faster cheerleader got +1 hp, then the meadow healed it at turn start", g);
  same(st(troopAt(g, 1, 0)), "1/3/1(3)", "lane 0: the slower cheerleader got +2 speed", g);
  same(st(troopAt(g, 1, 1)), "2/0/1(7)", "lane 1: sharpstub is nearly dead", g);
  same(st(troopAt(g, 0, 1)), "4/2/1(6)", "lane 1: earthbender hurt, +1 hp (fast), -2 spd -1 hp (sharpstub's damage event)", g);
  same(g.players[0].hp, 18, "lane 2: dealer hit the crystal again", g);
  same(st(troopAt(g, 1, 3)), "4/11/3(3)", "lane 3: the stunned trickster woke up without attacking, then got +1/+1 (after event)", g);
  check(!hasAttr(g, troopAt(g, 1, 3), "stunned"), "the trickster is no longer stunned", g);

  // --- turn 3: deaths that must not be undone, then a win
  g.players[1].hp = 1;                                                   // cheat: one more hit wins
  setHand(g, 0, "winnie");
  const before = new Map();
  const p1Troops = () => [...g.players[1].hand, ...g.lanes.map(l => l.troops[1])].filter(c => c && c.type === 0);
  p1Troops().forEach(c => before.set(c.id, JSON.stringify(c.attr)));
  play(g, 0, "winnie", { lane: 4 });
  nextPhase(g, 3);                                                       // fight: the game ends

  check(troopAt(g, 1, 0) === null && discardHas(g, 1, "cheerleader"), "lane 0: a troop killed by the fight stays dead even though its own fast event buffs hp", g);
  same(st(troopAt(g, 0, 0)), "1/4/5(6)", "lane 0: the survivor took 1 and got +2 spd", g);
  check(troopAt(g, 0, 1) === null && troopAt(g, 1, 1) === null, "lane 1: both troops died", g);
  check(discardHas(g, 0, "earthbender") && discardHas(g, 1, "sharpstub"), "lane 1: both went to their discard piles", g);
  const gainedArmor = p1Troops().filter(c => before.has(c.id) && before.get(c.id) !== JSON.stringify(c.attr));
  same(gainedArmor.length, 1, "sharpstub's death gave exactly one random troop of player 1 an armor", g);
  same(g.players[0].hp, 13, "lanes 2 and 3: dealer (1) and trickster (4) hit the crystal", g);
  same(st(troopAt(g, 1, 3)), "5/12/3(3)", "lane 3: trickster after event again", g);
  same(g.players[1].hp, 0, "lane 4: the winnie killed the crystal", g);
  same(g.winner, 0, "player 0 won", g);
  const turn = g.turn, phase = g.phase;
  endPhase(g);
  check(g.turn === turn && g.phase === phase, "endPhase does nothing after the game is over", g);
  give(g, 0, "winnie");
  refused(g, 0, "winnie", { lane: 3 }, /over/);
}

// ---- Part 2: smaller scenarios ----------------------------------------------------

function powerUps() {
  heading("Part 2a: Power Ups, bonus attacks, hyperpowers");
  const g = newGame(5, { extra: 0 });
  const has = (p, id) => g.players[p].hand.filter(c => c.cardId === id).length;
  while (g.turn < 5) {
    same(has(0, "powerup") + has(1, "powerup"), 0, `no Power Up before turn 5 (turn ${g.turn})`, g);
    nextPhase(g, 3);
  }
  same(g.turn, 5, "turn 5 reached", g);
  same(has(0, "powerup"), 1, "player 0 got exactly one Power Up", g);
  same(has(1, "powerup"), 1, "player 1 got exactly one Power Up", g);
  const A = g.attacker, D = 1 - A;
  const tokenA = g.players[A].hand.find(c => c.cardId === "powerup");
  same(legalChoices(g, A, tokenA.id).length, 0, "Power Up is greyed out without a troop (and in the wrong phase)", g);

  give(g, A, "trickster"); give(g, D, "cheerleader"); give(g, D, "megaheal");
  play(g, A, "trickster", { lane: 2 });
  nextPhase(g);                                                          // defender's turn to act
  refused(g, D, "powerup", { lane: 2 }, /no troop|target/);              // nothing of mine in lane 2 yet
  play(g, D, "cheerleader", { lane: 2 });
  const handBefore = g.players[D].hand.length;
  play(g, D, "powerup", { lane: 2 });
  same(g.players[D].hand.length, handBefore - 1 + 3, "Power Up on a cheerleader: conjures 3 dancing cards", g);
  check(g.players[D].exiled.some(c => c.cardId === "powerup") && !discardHas(g, D, "powerup"), "a used Power Up is removed from the game, not discarded", g);
  refused(g, D, "megaheal", {}, /nothing/);                              // crystal is full
  g.players[D].hp = 8;
  play(g, D, "megaheal", {});
  same(g.players[D].hp, 18, "Mega Heal heals 10", g);
  g.players[D].hp = 20;

  nextPhase(g);                                                          // attacker's non-troop phase
  same(legalChoices(g, A, g.players[A].hand.find(c => c.cardId === "powerup").id).map(c => c.lane).join(), "2", "now Power Up can only go on the trickster in lane 2", g);
  play(g, A, "powerup", { lane: 2 });
  check(troopAt(g, D, 2) === null && discardHas(g, D, "cheerleader"), "bonus attack 1 killed the cheerleader", g);
  same(g.players[D].hp, 14, "bonus attacks 2 and 3 hit the crystal for 3 each", g);
  same(st(troopAt(g, A, 2)), "3/10/3(3)", "bonus attacks don't trigger before / after events", g);
  nextPhase(g);                                                          // fight: lone trickster, then after event
  same(g.players[D].hp, 11, "the fight: the trickster hits once more", g);
  same(st(troopAt(g, A, 2)), "4/11/3(3)", "after event: +1 atk +1 spd", g);
}

function beforeEvent() {
  heading("Part 2e: a 'before fighting here' event changes who fights");
  const g = newGame(7);
  setHand(g, 0, "trickster");
  setHand(g, 1, "winnie");
  play(g, 0, "trickster", { lane: 0 });
  nextPhase(g);
  play(g, 1, "winnie", { lane: 0 });
  nextPhase(g, 2);                                                       // fight
  check(troopAt(g, 1, 0) === null && discardHas(g, 1, "winnie"), "the trickster's before event (3 damage) killed the blocker before the fight", g);
  same(g.players[1].hp, 17, "so the trickster hit the crystal for 3 instead", g);
  same(st(troopAt(g, 0, 0)), "4/11/3(3)", "and its after event ran", g);
}

function areaReplacement(damaged) {
  heading(`Part 2b: replacing an area (${damaged ? "the troop is nearly dead" : "the troop is healthy"})`);
  const g = newGame(3);
  setHand(g, 0, "winnie");
  play(g, 0, "winnie", { lane: 2 });
  nextPhase(g);                                                          // defender
  give(g, 0, "healthymeadow");
  nextPhase(g);                                                          // attacker's non-troop phase
  play(g, 0, "healthymeadow", { lane: 2 });
  same(st(troopAt(g, 0, 2)), "1/1/4(4)", "my meadow: winnie 1/1/1 gets +3 hp", g);
  setHand(g, 0, "healthymeadow");
  refused(g, 0, "healthymeadow", { lane: 2 }, /already/);                // the same area twice
  nextPhase(g, 1);                                                       // fight, next turn: player 1 attacks
  check(g.turn === 2, "turn 2", g);

  // player 1 replaces it with their own meadow, in their non-troop phase (they are the attacker now)
  nextPhase(g, 2);
  setHand(g, 1, "healthymeadow");
  const winnie = troopAt(g, 0, 2);
  if (damaged) winnie.hp = 2;                                            // 2 - 3 (old area) + 1 (new area) = 0
  const hpBefore = winnie.hp;
  play(g, 1, "healthymeadow", { lane: 2 });
  check(g.players[0].discard.some(c => c.cardId === "healthymeadow"), "the old area went to its owner's discard pile", g);
  same(g.players[0].hand.filter(c => c.cardId === "healthymeadow").length >= 1, true, "replace event: player 0 conjured a plant", g);
  if (damaged) {
    check(troopAt(g, 0, 2) === null && discardHas(g, 0, "winnie"), `the troop with ${hpBefore} hp died when the old area's buff was swapped for the new one`, g);
  } else {
    same(st(troopAt(g, 0, 2)), "1/0/2(2)", "the old area's +3 hp was taken away, the new area's +1 hp and -1 spd applied (one single change)", g);
  }
}

function reshuffle() {
  heading("Part 2c: an empty deck is refilled from the discard pile");
  const g = newGame(21);
  const p = g.players[0];
  const old = makeInstance(g, "cheerleader", 0);
  Object.assign(old, { atk: 9, hp: 9, maxHp: 9 });                       // a buffed troop that was destroyed earlier
  p.deck.length = 0;
  p.discard.push(old, makeInstance(g, "drawer", 0));
  p.hand.length = 0;
  const drawn = drawCard(g, 0, 3);
  same(drawn.length, 2, "only the 2 cards of the discard pile can be drawn", g);
  check(p.discard.length === 0 && p.deck.length === 0, "the discard pile is empty again", g);
  check(drawn.every(c => c.id !== old.id), "the shuffled cards are fresh instances", g);
  const cheer = drawn.find(c => c.cardId === "cheerleader");
  same(st(cheer), "1/2/2(2)", "a reshuffled troop has lost its old buffs", g);
  check(g.log.some(line => /shuffled their discard pile/.test(line)), "the reshuffle is logged", g);
  same(drawCard(g, 0, 1).length, 0, "with deck and discard pile empty nothing can be drawn", g);
}

function mulliganAndStart() {
  heading("Part 2d: opening hand and mulligan");
  const deck = { deck: [["winnie", 60]], hyp: HYP, ult: ULT };
  const g = createGame(CARDS, [deck, deck], { rng: seeded(9) });
  const p = g.players[0];
  same(p.hand.length, START_HAND + 1, "opening hand: 6 from the deck + 1 hyperpower", g);
  same(p.hand.filter(c => poolOf(CARDS[c.cardId]) === "hyper").length, 1, "exactly one hyperpower in hand", g);
  same(p.superBlocks.length, 3, "the other 3 hyperpowers wait as super blocks", g);
  same(p.deck.length, 54, "deck: 60 - 6", g);
  const hyper = p.hand.find(c => poolOf(CARDS[c.cardId]) === "hyper");
  const originals = p.hand.filter(c => c !== hyper);
  const oldTop = p.deck.at(-1);
  check(startGame(g) === false, "cannot start before confirmation", g);
  check(mulligan(g, 0, hyper.id) === false, "hyperpower cannot be replaced", g);
  check(mulligan(g, 0, originals[0].id) === true, "one opening card is replaced", g);
  check(p.hand.includes(oldTop), "replacement is drawn before shuffling", g);
  check(mulligan(g, 0, oldTop.id) === false, "replacement cannot be replaced", g);
  check(mulligan(g, 0, originals[0].id) === false, "old card cannot be replaced again", g);
  for (const card of originals.slice(1)) {
    check(mulligan(g, 0, card.id) === true, "another original card can be replaced", g);
  }
  check(p.mulliganRemaining.length === 0, "all six replacements used", g);
  same(p.hand.length, START_HAND + 1, "mulligan keeps the hand size", g);
  check(p.hand.includes(hyper), "mulligan keeps the hyperpower", g);
  same(p.deck.length, 54, "mulligan keeps the deck size", g);
  check(confirmMulligan(g, 0) === true, "player 0 confirms", g);
  check(startGame(g) === false, "player 1 must also confirm", g);
  check(confirmMulligan(g, 1) === true, "player 1 may keep the original hand", g);
  check(mulligan(g, 1, g.players[1].hand[0].id) === false, "confirmed hands are locked", g);
  check(startGame(g) === true, "both confirmations start the game", g);
  check(mulligan(g, 0, originals[1].id) === false, "cannot replace after setup", g);
  let threw = false;
  try { createGame(CARDS, [{ deck: [["winnie", 59]], hyp: HYP, ult: ULT }, deck]); } catch { threw = true; }
  check(threw, "a deck of 59 cards is refused", g);
}

function aloeVera() {
  heading("Part 2f: Aloe Vera buffs the crystal");
  const g = newGame(13, { extra: 20 });
  const [me, them] = g.players;
  const crystal = () => `${me.hp}/${me.maxHp}`;
  same(crystal(), "20/20", "starting crystal", g);
  setHand(g, 0, "aloevera", "aloevera", "megaheal", "megaheal");
  refused(g, 0, "aloevera", {}, /phase/);                                // a trick, not a troop
  nextPhase(g, 2);                                                       // attacker's non-troop phase

  play(g, 0, "aloevera");                                                // fine on a full crystal, unlike a heal
  same(crystal(), "30/30", "+10 hp and +10 max hp", g);
  same(`${them.hp}/${them.maxHp}`, "20/20", "the opponent's crystal is untouched", g);
  same(me.money, 14, "Aloe Vera costs 7", g);
  check(discardHas(g, 0, "aloevera"), "Aloe Vera went to the discard pile", g);
  refused(g, 0, "megaheal", {}, /nothing/);                              // full at the new maximum

  me.hp = 4;                                                             // damaged
  play(g, 0, "aloevera");
  same(crystal(), "14/40", "a damaged crystal keeps its damage", g);
  play(g, 0, "megaheal", {});
  same(crystal(), "24/40", "Mega Heal can heal above the starting health now", g);
  me.hp = 35;
  play(g, 0, "megaheal", {});
  same(crystal(), "40/40", "healing stops at the new max hp", g);
}

// ---- Part 3: random battles with a state check after every action --------------------

// Everything that must be true at all times (after any play and after any phase change).
function stateProblems(g) {
  const bad = [];
  const seen = new Map();
  const see = (inst, where, owner) => {
    if (!inst) return;
    if (seen.has(inst.id)) bad.push(`card #${inst.id} (${inst.cardId}) is in two places: ${seen.get(inst.id)} and ${where}`);
    seen.set(inst.id, where);
    if (owner !== undefined && inst.owner !== owner) bad.push(`${inst.cardId} #${inst.id} is in ${where} but belongs to player ${inst.owner}`);
  };
  const stats = (t, where) => {
    for (const k of ["atk", "spd", "hp", "maxHp"]) {
      if (!Number.isInteger(t[k]) || t[k] < 0) bad.push(`${t.cardId} #${t.id} (${where}) has ${k} = ${t[k]}`);
    }
    if (t.hp > t.maxHp) bad.push(`${t.cardId} #${t.id} (${where}) has more hp than max hp: ${st(t)}`);
    const names = attrList(g, t).map(a => parseAttr(a).name);
    if (new Set(names).size !== names.length) bad.push(`${t.cardId} #${t.id} (${where}) has an attribute twice: ${attrList(g, t)}`);
  };

  g.players.forEach((p, i) => {
    for (const zone of ["deck", "hand", "discard", "exiled", "pending", "superBlocks"]) {
      p[zone].forEach(c => { see(c, `player ${i} ${zone}`, i); if (c.type === 0) stats(c, `${zone} of player ${i}`); });
    }
    if (!Number.isInteger(p.maxHp) || p.maxHp < 0) bad.push(`player ${i}'s crystal has ${p.maxHp} max hp`);
    if (!Number.isInteger(p.hp) || p.hp < 0 || p.hp > p.maxHp) bad.push(`player ${i}'s crystal has ${p.hp}/${p.maxHp} hp`);
    if (!Number.isInteger(p.money) || p.money < 0 || p.money > g.turn + p.extraMoney) bad.push(`player ${i} has ${p.money} money on turn ${g.turn}`);
    if (p.hand.length > MAX_HAND) bad.push(`player ${i} has ${p.hand.length} cards in hand`);
    if (p.pending.length > 0 && p.hand.length < MAX_HAND) bad.push(`player ${i} has a card waiting for room but only ${p.hand.length} cards in hand`);
    p.deck.concat(p.discard).forEach(c => { if (poolOf(CARDS[c.cardId]) !== "main") bad.push(`${c.cardId} (not a normal card) is in the deck / discard pile of player ${i}`); });
    p.exiled.forEach(c => { if (poolOf(CARDS[c.cardId]) === "main") bad.push(`${c.cardId} (a normal card) was removed from the game for player ${i}`); });
  });

  g.lanes.forEach((lane, l) => {
    const area = lane.area;
    if (area) {
      see(area, `lane ${l} area`);
      if (area.lane !== l) bad.push(`the area in lane ${l} thinks it is in lane ${area.lane}`);
    }
    lane.troops.forEach((t, p) => {
      if (!t) return;
      see(t, `lane ${l} troops`, p);
      if (t.lane !== l) bad.push(`${t.cardId} #${t.id} is in lane ${l} but thinks it is in lane ${t.lane}`);
      stats(t, `lane ${l}`);
      if (t.hp <= 0) bad.push(`${t.cardId} #${t.id} is still on the board with ${t.hp} hp`);
      // area leftovers: the hp the area gave must match the area that is there now
      const cfg = area ? CARDS[area.cardId].target ?? {} : {};
      const want = area
        ? [t.owner === area.owner ? "self" : "opp", "all"].flatMap(k => cfg[k] ?? []).filter(e => e[0] === "buff").reduce((sum, e) => sum + (e[4] ?? 0), 0)
        : 0;
      const have = t.areaStats?.hp ?? 0;
      if (want !== have) bad.push(`${t.cardId} #${t.id} in lane ${l} carries ${have} hp from an area, but the area there gives ${want}`);
    });
  });

  const dead = g.players.map(p => p.hp <= 0);
  if ((dead[0] || dead[1]) && g.winner === null) bad.push("a crystal is destroyed but nobody won");
  if (!dead[0] && !dead[1] && g.winner !== null) bad.push(`the game says ${g.winner} won but both crystals are alive`);
  if (g.phase !== "setup" && !PHASES.includes(g.phase)) bad.push(`unknown phase ${g.phase}`);
  return bad;
}

const coverage = { played: {}, events: {}, other: {} };
const OTHER = {
  "stunned troop woke up": / is stunned and doesn't attack/,
  "bonus attack": / makes a bonus attack/,
  "troop transformed": / transforms into /,
  "troop spawned": / spawns in lane /,
  "armor / damage prevented": / prevents \d+ damage/,
  "troop destroyed": / is destroyed$/,
  "crystal hit": /'s crystal takes [1-9]/,
};
function collect(g) {
  for (const line of g.log) {
    let m;
    if ((m = line.match(/^player \d plays (\w+)$/))) coverage.played[m[1]] = (coverage.played[m[1]] ?? 0) + 1;
    if ((m = line.match(/ (\w+) event$/))) coverage.events[m[1]] = (coverage.events[m[1]] ?? 0) + 1;
    for (const [name, re] of Object.entries(OTHER)) if (re.test(line)) coverage.other[name] = (coverage.other[name] ?? 0) + 1;
  }
}

function snapshot(g) {
  return JSON.stringify([
    g.turn, g.phase, g.log.length,
    g.players.map(p => [p.money, p.hp, p.maxHp, p.hand.map(c => c.id), p.deck.length, p.discard.length, p.exiled.length]),
    g.lanes.map(l => [l.area?.id, l.troops.map(t => t?.id)]),
  ]);
}

function randomBattle(seed, results) {
  const rng = seeded(seed * 7919);
  const pick = arr => arr[Math.floor(rng() * arr.length)];
  const mainIds = Object.keys(CARDS).filter(id => poolOf(CARDS[id]) === "main");
  const makeDeck = () => {
    const counts = {};
    for (let i = 0; i < 60; i++) { const id = pick(mainIds); counts[id] = (counts[id] ?? 0) + 1; }
    return { deck: Object.entries(counts), hyp: HYP, ult: ULT };
  };
  const g = createGame(CARDS, [makeDeck(), makeDeck()], { rng });
  for (const p of [0, 1]) {
    for (const id of [...g.players[p].mulliganRemaining]) {
      if (rng() < 0.5) mulligan(g, p, id);
    }
    confirmMulligan(g, p);
  }
  startGame(g);

  let problems = 0;
  const report = (what) => {
    if (problems++ > 3) return;
    const text = `seed ${seed}, turn ${g.turn}, ${g.phase}: ${what}\n      last log: ${g.log.slice(-6).join(" | ")}`;
    failures.push("Part 3: " + text);
    out("  FAIL  " + text);
  };
  const verify = (when) => { for (const bad of stateProblems(g)) report(`${bad} (${when})`); };
  verify("start");

  while (g.winner === null && g.turn <= MAX_TURNS && problems <= 3) {
    const actor = g.phase === "defenderAny" ? 1 - g.attacker : g.attacker;
    for (let n = 0; n < 40; n++) {
      const options = [];
      for (const c of g.players[actor].hand) for (const choice of legalChoices(g, actor, c.id)) options.push({ c, choice });
      if (options.length === 0 || rng() < 0.1) break;
      const { c, choice } = pick(options);
      const r = playCard(g, actor, c.id, choice);
      if (!r.ok) report(`legalChoices allowed ${c.cardId} ${JSON.stringify(choice)} but playCard refused: ${r.error}`);
      verify(`after ${c.cardId}`);
      if (g.winner !== null || problems > 3) break;
    }
    if (rng() < 0.3) {          // the player who must wait tries to play: refused, and nothing may change
      const waiting = g.players[1 - actor].hand;
      if (waiting.length > 0) {
        const before = snapshot(g);
        const r = playCard(g, 1 - actor, pick(waiting).id, { lane: Math.floor(rng() * LANES), player: Math.floor(rng() * 2) });
        if (r.ok || snapshot(g) !== before) report(`a player who isn't allowed to play could change the game (${JSON.stringify(r)})`);
      }
      const before = snapshot(g);
      if (playCard(g, actor, 999999, {}).ok || snapshot(g) !== before) report("playing a card that isn't in the hand changed the game");
    }
    endPhase(g);
    verify("after endPhase");
  }
  collect(g);
  const text = g.log.join("\n");
  if (/NaN|undefined/.test(text)) report("the log contains NaN or undefined");
  results.turns.push(g.turn);
  if (g.winner !== null) results.finished++;
  results.problems += problems > 0 ? 1 : 0;
}

function randomBattles() {
  heading(`Part 3: ${BATTLES} random battles (bots play random legal cards, every action is checked)`);
  const results = { turns: [], finished: 0, problems: 0 };
  for (let seed = 1; seed <= BATTLES; seed++) randomBattle(seed, results);
  const total = results.turns.reduce((a, b) => a + b, 0);
  out(`  ${BATTLES} battles, ${results.finished} ended with a winner, ${BATTLES - results.finished} stopped after ${MAX_TURNS} turns, ${total} turns played in total`);
  check(results.problems === 0, `no battle broke a rule (${results.problems} battle(s) did)`);

  // Did the battles actually use everything? (A card or event nobody used proves nothing.)
  const unplayed = Object.keys(CARDS).filter(id => !coverage.played[id]);
  out("  cards played: " + Object.entries(coverage.played).sort().map(([id, n]) => `${id} ${n}`).join(", "));
  check(unplayed.length === 0, `every card was played at least once (never played: ${unplayed.join(", ") || "-"})`);
  const wanted = new Set(["start", "end", "before", "after", "fast", "slow", "damage", "death", "destroy", "hurt"]
    .filter(name => Object.values(CARDS).some(c => c.event?.[name])));
  const missing = [...wanted].filter(name => !coverage.events[name]);
  out("  events that fired: " + Object.entries(coverage.events).sort().map(([n, c]) => `${n} ${c}`).join(", "));
  check(missing.length === 0, `every event used by a card fired at least once (never fired: ${missing.join(", ") || "-"})`);
  out("  other things seen: " + Object.entries(coverage.other).map(([n, c]) => `${n} ${c}`).join(", "));
  const unseen = Object.keys(OTHER).filter(name => !coverage.other[name]);
  check(unseen.length === 0, `stun, bonus attacks, transforms, spawns, armor and kills all happened (never seen: ${unseen.join(", ") || "-"})`);
}

// ---- run everything --------------------------------------------------------------

try {
  scriptedBattle();
  powerUps();
  beforeEvent();
  areaReplacement(false);
  areaReplacement(true);
  reshuffle();
  mulliganAndStart();
  aloeVera();
  randomBattles();
} catch (e) {
  failures.push(`the test itself crashed: ${e.stack ?? e}`);
  out(`\nCRASH: ${e.stack ?? e}`);
}

out(`\n${passed} checks passed, ${failures.length} failed.`);
if (failures.length === 0) out("Everything works as intended.");
else if (typeof process !== "undefined") process.exitCode = 1;
