// engine/check.js
// Checks every card in the database:
//   1. the data: unknown fields, events, effects, targets and attributes
//   2. every ability (events, power, act) is run once in a throwaway game, to see that nothing crashes
//   3. the order of events (turn events, fights, before / after) and how bonus attacks work
//   4. stunned troops
//   5. areas and who gets the "destroy" credit
//   6. "repeat", the "=" target, default target locations and "bloodthirsty"
//   7. buffs, on troops and on crystals
// Open engine/check.html through your local server (python -m http.server) and read the page.
// When you add a new kind of field to cards (evo, const, ...), add it to KNOWN_FIELDS below.

import { card as CARDS } from "../cards/db.js";
import { createGame, startGame, endPhase, playCard, confirmMulligan } from "./engine.js";
import { runEffects, wouldDoSomething, removeArea, repeatBody, EVENT_NAMES, EFFECT_NAMES, parseLaneTarget, laneFits, laneProblems } from "./effects.js";
import { makeInstance } from "./state.js";
import { validateAttributes, parseAttr, setAttr, hasAttr, attrList, ATTRS } from "./attributes.js";
import { refreshAreaEffects } from "./areas.js";
import { poolOf, AREA, START_HP } from "./rules.js";

const KNOWN_FIELDS = ["cost", "rare", "class", "type", "target", "fixedCost", "weight", "pool",
                      "atk", "spd", "hp", "eq", "aura", "attr", "event", "power", "act"];
const problems = [];
const bad = (id, text) => problems.push(`${id}: ${text}`);

// ---- 1. the data -------------------------------------------------------------

function checkEffects(id, where, nodes) {
  if (!Array.isArray(nodes)) return bad(id, `${where} must be a list of effects`);
  for (const node of nodes) checkNode(id, where, node);
}
function checkNode(id, where, node) {
  const [name, ...args] = typeof node === "string" ? [node] : (Array.isArray(node) ? node : [String(node)]);
  if (!EFFECT_NAMES.includes(name)) bad(id, `${where}: unknown effect "${name}"`);
  if (name === "repeat") {                  // its second argument is one effect or a list of them
    const [times, body] = args;
    if (!Number.isInteger(times) || times < 0) bad(id, `${where}: repeat needs a whole number of 0 or more`);
    for (const inner of repeatBody(body)) checkNode(id, where, inner);
    return;
  }
  for (const arg of args) if (Array.isArray(arg)) checkNode(id, where, arg);
}
// An area's target: { self, opp, all }, each a list of "buff" / "attribute" effects on "target".
function checkAreaTargets(id, effects) {
  for (const [key, list] of Object.entries(effects)) {
    if (!["self", "opp", "all"].includes(key)) bad(id, `unknown area target "${key}"`);
    if (!Array.isArray(list)) { bad(id, `area target "${key}" must be a list of effects`); continue; }
    for (const [name, on, text] of list) {
      if (!["buff", "attribute"].includes(name) || on !== "target") bad(id, `area target "${key}" only supports ["buff" or "attribute", "target", ...]`);
      else if (name === "attribute") {
        try { if (ATTRS[parseAttr(text).name].noStart) bad(id, `an area can't grant "${text}"`); }
        catch (e) { bad(id, e.message); }
      }
    }
  }
}

for (const [id, base] of Object.entries(CARDS)) {
  for (const key of Object.keys(base)) if (!KNOWN_FIELDS.includes(key)) bad(id, `unknown field "${key}"`);
  if (![0, 1, 2, 3, 4].includes(base.type)) bad(id, `bad type ${base.type}`);
  if (typeof base.cost !== "number" && !(base.rare >= 8)) bad(id, "has no cost");
  if (base.type === 0) {
    for (const stat of ["atk", "spd", "hp"]) if (typeof base[stat] !== "number") bad(id, `troop without ${stat}`);
  }
  if (base.type === 1 && !base.act) bad(id, "trick without act");
    if (base.act) checkEffects(id, "act", base.act);
    for (const problem of laneProblems(base)) bad(id, problem);
  if (base.power) checkEffects(id, "power", base.power);
  for (const [name, effects] of Object.entries(base.event ?? {})) {
    if (!EVENT_NAMES.includes(name)) bad(id, `unknown event "${name}"`);
    checkEffects(id, `event.${name}`, effects);
  }
  if (base.type === AREA) checkAreaTargets(id, base.target ?? {});
  else if (base.target && !base.target.startsWith("lane")) {
    const [kind, who = "a"] = base.target.split(":");
    if (!["troop", "crystal"].includes(kind) || !"aso".includes(who)) bad(id, `bad target "${base.target}" (like troop:s, troop:o, crystal:a)`);
  }
}
problems.push(...validateAttributes(CARDS));

// ---- 2. running every ability -------------------------------------------------

const mainTroops = Object.keys(CARDS).filter(id => poolOf(CARDS[id]) === "main" && CARDS[id].type === 0);
const firstOf = rare => Object.keys(CARDS).find(id => CARDS[id].rare === rare) ?? mainTroops[0];

function freshGame() {
  const deck = { deck: [[mainTroops[0], 60]], hyp: Array(3).fill(firstOf(8)), ult: firstOf(9) };
  const game = createGame(CARDS, [deck, deck], { rng: Math.random });
  confirmMulligan(game, 0);
  confirmMulligan(game, 1);
  startGame(game);
  return game;
}

let ran = 0;
for (const [id, base] of Object.entries(CARDS)) {
  const abilities = [
    ...Object.entries(base.event ?? {}).map(([name, effects]) => [`event.${name}`, effects]),
    ...(base.power ? [["power", base.power]] : []),
    ...(base.act ? [["act", base.act]] : []),
  ];
  for (const [where, effects] of abilities) {
    if (!Array.isArray(effects)) continue;
    const game = freshGame();
    // The card under test on the board for player 0 (lane 2), an enemy troop facing it, a friendly troop beside it.
    const self = makeInstance(game, id, 0);
    const enemy = makeInstance(game, mainTroops[0], 1);
    const friend = makeInstance(game, mainTroops[0], 0);
    for (const [troop, owner, lane] of [[enemy, 1, 2], [friend, 0, 3], ...(base.type === 0 ? [[self, 0, 2]] : [])]) {
      game.lanes[lane].troops[owner] = troop;
      troop.lane = lane;
    }
    if (base.type === AREA) { game.lanes[2].area = self; self.lane = 2; }
    const [kind, who = "a"] = (typeof base.target === "string" ? base.target : "").split(":");
    let target = enemy;                                  // events: the troop on the other side
    if (kind === "troop") target = who === "s" ? friend : enemy;
    if (kind === "crystal") target = { crystal: who === "o" ? 1 : 0 };
      let lane = kind === "troop" ? (who === "s" ? 3 : 2) : 2;
      const spec = parseLaneTarget(base.target);
      if (spec) {
          lane = [0, 1, 2, 3, 4].find(l => laneFits(game, l, spec, 0)) ?? 2;
          target = { lane, owner: spec.who === "s" ? 0 : spec.who === "o" ? 1 : null };
      }
      try {
          runEffects(game, effects, { owner: 0, self, lane, target });
      ran++;
    } catch (e) {
      bad(id, `${where} crashed: ${e.message}`);
    }
  }
}

// ---- 3. event order -----------------------------------------------------------

function place(game, id, owner, lane, stats = {}) {
  const troop = Object.assign(makeInstance(game, id, owner), stats);
  game.lanes[lane].troops[owner] = troop;
  troop.lane = lane;
  return troop;
}

// "start" / "end": lane by lane, leftmost first.
{
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  place(game, "dealer", A, 4);
  place(game, "dealer", D, 2);
  place(game, "dealer", A, 0);
  game.players.forEach(p => (p.hand.length = 0));
  const from = game.log.length;
  endPhase(game); endPhase(game); endPhase(game);

  const order = game.log.slice(from)
    .map(s => s.match(/^lane (\d): .* (start|end) event$/))
    .filter(Boolean).map(m => `${m[1]} ${m[2]}`).join(", ");
  const expected = "0 end, 2 end, 4 end, 0 start, 2 start, 4 start";
  if (order !== expected) bad("dealer", `turn events ran as "${order}", expected "${expected}"`);
  const hands = `${game.players[A].hand.length} ${game.players[D].hand.length}`;
  if (hands !== "5 3") bad("dealer", `hand sizes are "${hands}", expected "5 3"`);
}

// Two troops that kill each other: the faster one goes first, the attacker on a tie.
for (const [label, atkSpd, defSpd, defenderFirst] of [["faster attacker", 5, 1, false], ["faster defender", 1, 5, true], ["tie", 3, 3, false]]) {
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  place(game, mainTroops[0], A, 0, { atk: 9, hp: 1, spd: atkSpd });
  place(game, mainTroops[0], D, 0, { atk: 9, hp: 1, spd: defSpd });
  const from = game.log.length;
  endPhase(game); endPhase(game); endPhase(game);
  const first = game.log.slice(from).find(s => s.endsWith("is destroyed"));
  const expected = defenderFirst ? D : A;
  if (!first?.includes(`(player ${expected})`)) bad("fight order", `${label}: expected player ${expected} to go first, got "${first}"`);
}

// A test fight in lane 0: an attacker's troop "atkdummy" and a defender's troop "defdummy", both
// with every event in `names` (empty, they just log). attacker / defender = { stats, card }:
// stats are set on the troop, card is merged into its card data (e.g. to give it an event with effects).
const FIGHT_EVENTS = ["fast", "slow", "damage", "hurt", "destroy", "death"];
function setupDuel(attacker, defender, names = FIGHT_EVENTS) {
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  const event = Object.fromEntries(names.map(name => [name, []]));
  game.cards = { ...CARDS, atkdummy: { ...CARDS[mainTroops[0]], event, ...attacker.card },
                           defdummy: { ...CARDS[mainTroops[0]], event, ...defender.card } };
  const atkTroop = place(game, "atkdummy", A, 0, attacker.stats);
  const defTroop = place(game, "defdummy", D, 0, defender.stats);
  return { game, A, D, atkTroop, defTroop, from: game.log.length };
}
// The combat events that happened since `from`, like "atk fast, def slow".
const eventLog = (game, from) => game.log.slice(from)
  .map(line => line.match(/(atk|def)dummy .* (\w+) event$/))
  .filter(Boolean).map(m => `${m[1]} ${m[2]}`).join(", ");
// The full timeline of a normal fight.
function duelLog(attacker, defender, names) {
  const { game, from } = setupDuel(attacker, defender, names);
  endPhase(game); endPhase(game); endPhase(game);
  return eventLog(game, from);
}
function expectLog(label, got, expected) {
  if (got !== expected) bad("fight order", `${label}: got "${got}", expected "${expected}"`);
}
const dies = spd => ({ stats: { atk: 9, hp: 1, spd } });
const lives = spd => ({ stats: { atk: 1, hp: 20, spd } });

expectLog("faster defender, both die", duelLog(dies(2), dies(7)),
  "def fast, atk slow, def damage, atk damage, def hurt, atk hurt, def destroy, def death, atk destroy, atk death");
expectLog("tie, both die", duelLog(dies(3), dies(3)),
  "atk damage, def damage, atk hurt, def hurt, atk destroy, atk death, def destroy, def death");
// Losing speed during the fight doesn't turn "fast" into "slow".
const slowsDown = { event: { fast: [], slow: [], damage: [["buff", "this", 0, -6, 0]] } };
expectLog("speed changes mid-fight", duelLog({ ...lives(7), card: slowsDown }, lives(2)),
  "atk fast, def slow, atk damage, def damage, def hurt");

// ---- "before" / "after" -------------------------------------------------------
// "before" comes first in the lane (area, attacker's troop, defender's troop), "after" comes last
// (attacker's troop, defender's troop, area), and a troop that died in the fight doesn't get its "after".
const withLaneEvents = [...FIGHT_EVENTS, "before", "after"];
expectLog("before / after, both live", duelLog(lives(7), lives(2), withLaneEvents),
  "atk before, def before, atk fast, def slow, atk damage, def damage, atk hurt, def hurt, atk after, def after");
expectLog("before / after, both die", duelLog(dies(2), dies(7), withLaneEvents),
  "atk before, def before, def fast, atk slow, def damage, atk damage, def hurt, atk hurt, def destroy, def death, atk destroy, atk death");

// "before" can change the fight: here it kills the blocker, so the attacker hits the crystal.
{
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  game.cards = { ...CARDS, killer: { ...CARDS[mainTroops[0]], event: { before: [["dmg", "*:oe", 99]] } } };
  place(game, "killer", A, 0, { atk: 3 });
  place(game, mainTroops[0], D, 0, { hp: 1 });
  const crystalBefore = game.players[D].hp;
  endPhase(game); endPhase(game); endPhase(game);
  if (game.players[D].hp !== crystalBefore - 3) bad("before", `the crystal has ${game.players[D].hp} hp, expected ${crystalBefore - 3} (the blocker died in "before")`);
}

// A lane with only the defender's troop still has a fight: it hits the attacker's crystal.
{
  const { game, A, from } = setupDuel(lives(3), { stats: { atk: 4, hp: 20, spd: 3 } }, withLaneEvents);
  game.lanes[0].troops[A] = null;                     // take the attacker's troop away
  const crystalBefore = game.players[A].hp;
  endPhase(game); endPhase(game); endPhase(game);
  expectLog("lone defender", eventLog(game, from), "def before, def after");
  if (game.players[A].hp !== crystalBefore - 4) bad("lone defender", `the attacker's crystal has ${game.players[A].hp} hp, expected ${crystalBefore - 4}`);
}

// "before" kills the attacker's troop, the defender's troop survives and hits the attacker's crystal.
{
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  game.cards = { ...CARDS, killer: { ...CARDS[mainTroops[0]], event: { before: [["dmg", "*:oe", 99]] } } };
  place(game, mainTroops[0], A, 0, { hp: 1 });
  place(game, "killer", D, 0, { atk: 3 });
  const crystalBefore = game.players[A].hp;
  endPhase(game); endPhase(game); endPhase(game);
  if (game.players[A].hp !== crystalBefore - 3) bad("before", `the attacker's crystal has ${game.players[A].hp} hp, expected ${crystalBefore - 3} (its troop died in "before")`);
}

// Areas: their before / after run first in the lane, and even when the lane has no troops at all.
{
  const area = { type: AREA, cost: 1, rare: 0, class: "", event: { before: [], after: [] } };
  const areaLog = game => game.log.map(line => line.match(/(area|atk|def)dummy .* (\w+) event$/))
    .filter(Boolean).map(m => `${m[1]} ${m[2]}`).join(", ");

  const { game } = setupDuel(lives(7), lives(2), withLaneEvents);
  game.cards = { ...game.cards, areadummy: area };
  game.lanes[0].area = makeInstance(game, "areadummy", 0);
  endPhase(game); endPhase(game); endPhase(game);
  expectLog("area in a fight", areaLog(game),
    "area before, atk before, def before, atk fast, def slow, atk damage, def damage, atk hurt, def hurt, atk after, def after, area after");

  const empty = freshGame();
  empty.cards = { ...CARDS, areadummy: area };
  empty.lanes[3].area = makeInstance(empty, "areadummy", 0);
  endPhase(empty); endPhase(empty); endPhase(empty);
  expectLog("area in an empty lane", areaLog(empty), "area before, area after");
}

// ---- bonus attacks ("attack" effect) -------------------------------------------
// The troop strikes, the troop it fights does NOT strike back, the speed comparison still decides
// "fast" / "slow" (both sides' events happen), and "before" / "after" never run.
function bonus(attacker, defender, amount, names = withLaneEvents) {
  const s = setupDuel(attacker, defender, names);
  runEffects(s.game, [["attack", "this", amount]], { owner: s.A, self: s.atkTroop, lane: 0 });
  return { ...s, log: eventLog(s.game, s.from) };
}
const striker = spd => ({ stats: { atk: 2, hp: 20, spd } });
const wall = (spd, hp = 10) => ({ stats: { atk: 9, hp, spd } });

{
  const r = bonus(striker(5), wall(1), 2);
  expectLog("bonus attack, faster", r.log, "atk fast, def slow, atk damage, def hurt, atk fast, def slow, atk damage, def hurt");
  if (r.atkTroop.hp !== 20 || r.defTroop.hp !== 6) bad("bonus attack", `hp is ${r.atkTroop.hp} / ${r.defTroop.hp}, expected 20 / 6 (the enemy doesn't strike back)`);
}
expectLog("bonus attack, slower", bonus(striker(1), wall(5), 1).log, "def fast, atk slow, atk damage, def hurt");
expectLog("bonus attack, tie", bonus(striker(3), wall(3), 1).log, "atk damage, def hurt");

// Kills the blocker with the first attack, the second one hits the crystal.
{
  const r = bonus(striker(5), wall(1, 1), 2);
  expectLog("bonus attack kills", r.log, "atk fast, def slow, atk damage, def hurt, atk destroy, def death");
  if (r.game.players[r.D].hp !== 18) bad("bonus attack", `the crystal has ${r.game.players[r.D].hp} hp, expected 18`);
}

// A lone troop hits the crystal.
{
  const game = freshGame();
  const A = game.attacker;
  const troop = place(game, mainTroops[0], A, 1, { atk: 3 });
  runEffects(game, [["attack", "this", 2]], { owner: A, self: troop, lane: 1 });
  if (game.players[1 - A].hp !== 14) bad("bonus attack", `the crystal has ${game.players[1 - A].hp} hp, expected 14`);
}

// A troop that dies during a bonus attack makes no more of them (this one kills itself with "damage").
{
  const suicidal = { ...striker(5), card: { event: { damage: [["buff", "this", 0, 0, -99]] } } };
  const r = bonus(suicidal, wall(1), 3);
  expectLog("bonus attack, attacker dies", r.log, "def slow, atk damage, def hurt");
  if (r.defTroop.hp !== 8) bad("bonus attack", `the enemy has ${r.defTroop.hp} hp, expected 8 (only one attack)`);
}

// "destroy" goes to the troop that did the kill, also when one of its events did it.
{
  const eventKiller = { stats: { atk: 9, hp: 10, spd: 5 },
    card: { event: { fast: [["dmg", "*:oe", 99]], slow: [], damage: [], hurt: [], destroy: [], death: [] } } };
  expectLog("bonus attack, killed by an event", bonus(striker(1), eventKiller, 1).log,
    "def fast, atk slow, atk damage, def hurt, def destroy, atk death");
}

// ---- 4. stunned troops ---------------------------------------------------------
// A stunned troop that would attack does nothing and wakes up instead. The other troop still hits it
// (its events happen as normal). Both stunned: before, both wake up, after. A stunned troop in hand
// is still stunned once it's played.

// The "stun" effect: board and hand, never stacked, and a card whose only effect is stunning an
// already stunned troop can't be played.
{
  const game = freshGame();
  const inHand = game.players[0].hand.find(c => c.type === 0);
  const onBoard = place(game, mainTroops[0], 1, 0);
  const ctx = target => ({ owner: 0, self: inHand, lane: 0, target });
  if (!wouldDoSomething(game, [["stun", "target"]], ctx(inHand))) bad("stun", "stunning a troop in hand should count as doing something");
  runEffects(game, [["stun", "target"]], ctx(inHand));
  runEffects(game, [["stun", "target"]], ctx(onBoard));
  if (!hasAttr(game, inHand, "stunned")) bad("stun", "a troop in hand wasn't stunned");
  if (!hasAttr(game, onBoard, "stunned")) bad("stun", "a troop on the board wasn't stunned");
  runEffects(game, [["stun", "target"]], ctx(onBoard));
  if (onBoard.attr.filter(a => a === "stunned").length !== 1) bad("stun", `stunned twice: attr is [${onBoard.attr}]`);
  if (wouldDoSomething(game, [["stun", "target"]], ctx(onBoard))) bad("stun", "stunning an already stunned troop should count as doing nothing");
  runEffects(game, [["stun", "target"]], ctx({ crystal: 1 }));   // crystals just can't be stunned: no crash, no attribute
  if (game.players[1].attr?.includes("stunned")) bad("stun", "a crystal was stunned");
}

// "stunned" can't be on a card's own data.
if (validateAttributes({ x: { attr: ["stunned"] } }).length !== 1) bad("stun", "validateAttributes should reject a card that starts stunned");

// A stunned attacker: the defender's troop still hits it, the attacker deals nothing and wakes up.
{
  const { game, from, atkTroop, defTroop } = setupDuel(lives(7), lives(2), withLaneEvents);
  setAttr(game, atkTroop, "stunned");
  endPhase(game); endPhase(game); endPhase(game);
  expectLog("stunned attacker", eventLog(game, from),
    "atk before, def before, atk fast, def slow, def damage, atk hurt, atk after, def after");
  if (defTroop.hp !== 20 || atkTroop.hp !== 19) bad("stunned fight", `hp is ${atkTroop.hp} / ${defTroop.hp}, expected 19 / 20`);
  if (hasAttr(game, atkTroop, "stunned")) bad("stunned fight", "the attacker is still stunned");
}

// A stunned defender: same thing the other way around.
{
  const { game, from, atkTroop, defTroop } = setupDuel(lives(7), lives(2), withLaneEvents);
  setAttr(game, defTroop, "stunned");
  endPhase(game); endPhase(game); endPhase(game);
  expectLog("stunned defender", eventLog(game, from),
    "atk before, def before, atk fast, def slow, atk damage, def hurt, atk after, def after");
  if (defTroop.hp !== 19 || atkTroop.hp !== 20) bad("stunned fight", `hp is ${atkTroop.hp} / ${defTroop.hp}, expected 20 / 19`);
  if (hasAttr(game, defTroop, "stunned")) bad("stunned fight", "the defender is still stunned");
}

// Both stunned: before, both wake up, after. Nothing in between.
{
  const { game, from, atkTroop, defTroop } = setupDuel(lives(7), lives(2), withLaneEvents);
  setAttr(game, atkTroop, "stunned");
  setAttr(game, defTroop, "stunned");
  endPhase(game); endPhase(game); endPhase(game);
  expectLog("both stunned", eventLog(game, from), "atk before, def before, atk after, def after");
  if (defTroop.hp !== 20 || atkTroop.hp !== 20) bad("stunned fight", `hp is ${atkTroop.hp} / ${defTroop.hp}, expected 20 / 20`);
  if (hasAttr(game, atkTroop, "stunned") || hasAttr(game, defTroop, "stunned")) bad("stunned fight", "a troop is still stunned");
}

// A stunned troop can still be killed by the other one, and its hurt / death events (and the
// other one's destroy) happen as normal.
expectLog("stunned troop dies", (() => {
  const { game, from, atkTroop } = setupDuel(dies(7), dies(2));
  setAttr(game, atkTroop, "stunned");
  endPhase(game); endPhase(game); endPhase(game);
  return eventLog(game, from);
})(), "atk fast, def slow, def damage, atk hurt, atk death, def destroy");

// A lone stunned troop doesn't hit the crystal, and wakes up.
{
  const game = freshGame();
  const A = game.attacker;
  const troop = place(game, mainTroops[0], A, 1, { atk: 3 });
  setAttr(game, troop, "stunned");
  const crystalBefore = game.players[1 - A].hp;
  endPhase(game); endPhase(game); endPhase(game);
  if (game.players[1 - A].hp !== crystalBefore) bad("stunned troop", `a lone stunned troop hit the crystal (${game.players[1 - A].hp} hp, expected ${crystalBefore})`);
  if (hasAttr(game, troop, "stunned")) bad("stunned troop", "the lone troop is still stunned");
}

// Bonus attacks: the first one of a stunned troop only wakes it up, the next ones are normal.
{
  const s = setupDuel(striker(5), wall(1), withLaneEvents);
  setAttr(s.game, s.atkTroop, "stunned");
  runEffects(s.game, [["attack", "this", 2]], { owner: s.A, self: s.atkTroop, lane: 0 });
  expectLog("stunned bonus attack", eventLog(s.game, s.from), "atk fast, def slow, atk damage, def hurt");
  if (s.defTroop.hp !== 8) bad("stunned bonus attack", `the enemy has ${s.defTroop.hp} hp, expected 8 (only the second attack lands)`);
  if (hasAttr(s.game, s.atkTroop, "stunned")) bad("stunned bonus attack", "the troop is still stunned");
}

// A bonus attack against a stunned troop: it didn't attack, so it stays stunned.
{
  const s = setupDuel(striker(5), wall(1), withLaneEvents);
  setAttr(s.game, s.defTroop, "stunned");
  runEffects(s.game, [["attack", "this", 1]], { owner: s.A, self: s.atkTroop, lane: 0 });
  if (!hasAttr(s.game, s.defTroop, "stunned")) bad("stunned bonus attack", "a troop that was only attacked lost its stun");
  if (s.defTroop.hp !== 8) bad("stunned bonus attack", `the enemy has ${s.defTroop.hp} hp, expected 8`);
}

// A stunned troop making a bonus attack in a lane with no enemy troop doesn't hit the crystal either.
{
  const game = freshGame();
  const A = game.attacker;
  const troop = place(game, mainTroops[0], A, 1, { atk: 3 });
  setAttr(game, troop, "stunned");
  runEffects(game, [["attack", "this", 2]], { owner: A, self: troop, lane: 1 });
  if (game.players[1 - A].hp !== 17) bad("stunned bonus attack", `the crystal has ${game.players[1 - A].hp} hp, expected 17 (one wake-up, one hit)`);
}

// ---- 5. areas -------------------------------------------------------------------

// Plays an area from hand into lane 0 for player p (whatever the phase was).
function playArea(game, p, id) {
  game.phase = p === game.attacker ? "attackerRest" : "defenderAny";
  game.players[p].money = 10;
  game.players[p].hand.length = 0;
  const inst = makeInstance(game, id, p);
  game.players[p].hand.push(inst);
  const result = playCard(game, p, inst.id, { lane: 0 });
  if (!result.ok) bad("area", `${id} refused: ${result.error}`);
  return inst;
}
const areaCard = (target, event) => ({ type: AREA, cost: 1, rare: 0, class: "", target, event });

// Meadow replaced by the opponent's meadow: -3 and +1 as one change.
for (const [hpLeft, survives] of [[2, false], [3, true]]) {
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  const troop = place(game, mainTroops[0], A, 0);
  playArea(game, A, "healthymeadow");
  if (troop.hp !== 4) bad("area", `hp is ${troop.hp}, expected 4`);
  troop.hp = hpLeft;                                   // damaged
  playArea(game, D, "healthymeadow");
  if (Boolean(game.lanes[0].troops[A]) !== survives) bad("area", `a troop with ${hpLeft} hp should ${survives ? "survive" : "die"} in the swap`);
}

// Armor from an area: added while it is there, the troop's own attributes are untouched.
{
  const game = freshGame();
  game.cards = { ...CARDS, fort: areaCard({ all: [["attribute", "target", "armor 1", "add"]] }) };
  const troop = place(game, "clinstructor", 0, 0);     // has armor 1 itself
  playArea(game, game.attacker, "fort");
  if (attrList(game, troop).join() !== "armor 2") bad("area armor", `attributes are [${attrList(game, troop)}], expected armor 2`);
  removeArea(game, 0);
  if (attrList(game, troop).join() !== "armor 1") bad("area armor", `attributes are [${attrList(game, troop)}] after removal, expected armor 1`);
}

// "destroy" credit. The killer conjures a card when it destroys, so the hand shows it.
{
  const reward = { destroy: [["conjure", "id:drawer"]] };
  const curse = areaCard({ opp: [["buff", "target", 0, 0, -5]] }, reward);
  const got = (game, p) => game.players[p].hand.some(c => c.cardId === "drawer");

  // the area's own debuff kills
  let game = freshGame();
  game.cards = { ...CARDS, curse };
  let p = game.attacker;
  place(game, mainTroops[0], 1 - p, 0);
  playArea(game, p, "curse");
  if (!got(game, p)) bad("destroy credit", "an area's debuff killed a troop but got no credit");

  // losing a buff kills: nobody gets the credit
  game = freshGame();
  game.cards = { ...CARDS, boost: areaCard({ all: [["buff", "target", 0, 0, 3]] }, reward), plain: areaCard({}, reward) };
  p = game.attacker;
  const troop = place(game, mainTroops[0], p, 0);
  playArea(game, p, "boost");
  troop.hp = 2;
  playArea(game, 1 - p, "plain");
  if (got(game, p) || got(game, 1 - p)) bad("destroy credit", "a kill from a removed buff was credited");

  // a troop's "before" event kills
  game = freshGame();
  p = game.attacker;
  game.cards = { ...CARDS, killer: { ...CARDS[mainTroops[0]], event: { before: [["dmg", "*:oe", 99]], ...reward } } };
  place(game, "killer", p, 0);
  place(game, mainTroops[0], 1 - p, 0);
  game.players[p].hand.length = 0;
  endPhase(game); endPhase(game); endPhase(game);
  if (!got(game, p)) bad("destroy credit", "a troop's before event killed but got no credit");
}

// Area effects also apply to a troop that arrives later.
{
  const game = freshGame();
  playArea(game, game.attacker, "healthymeadow");
  const troop = place(game, mainTroops[0], game.attacker, 0);
  refreshAreaEffects(game);
  if (troop.hp !== 4) bad("area", `an arriving troop has ${troop.hp} hp, expected 4`);
}

// ---- 6. "repeat", "=", default locations, "bloodthirsty" ------------------------

const sturdy = { hp: 50, maxHp: 50 };
const plainCtx = { owner: 0, self: null, lane: 0 };

// "repeat" with one effect, and with a list where "=" is the previous effect's target.
{
  const game = freshGame();
  game.players[0].hand.length = 0;
  runEffects(game, [["repeat", 2, ["draw", 2]]], plainCtx);
  if (game.players[0].hand.length !== 4) bad("repeat", `drew ${game.players[0].hand.length} cards, expected 4`);

  const mine = [0, 1].map(l => place(game, mainTroops[0], 0, l, { atk: 1, attr: [] }));
  runEffects(game, [["repeat", 2, [["buff", "random:sp", 1], ["attribute", "=", "armor 1", "add"]]]], plainCtx);
  for (const t of mine) {
    const armor = t.attr[0] ? parseAttr(t.attr[0]).n : 0;
    if (armor !== t.atk - 1) bad("=", `a troop got ${t.atk - 1} attack but ${armor} armor`);
  }
  if (mine[0].atk + mine[1].atk !== 4) bad("repeat", "the list should have run twice");
}

// dmg, kill, heal, stun and attack only reach the board unless a location is written.
{
  const game = freshGame();
  const held = makeInstance(game, mainTroops[0], 1);
  game.players[1].hand = [held];
  const onBoard = place(game, mainTroops[0], 1, 0, sturdy);
  for (let i = 0; i < 20; i++) {
    onBoard.hp = 50;
    runEffects(game, [["kill", "random:o"]], plainCtx);
    if (onBoard.hp !== 0) { bad("default location", "a random kill picked a card in hand"); break; }
  }
  onBoard.hp = 50;
  runEffects(game, [["stun", "*:o"]], plainCtx);
  if (hasAttr(game, held, "stunned")) bad("default location", "a stun without a location reached the hand");
  runEffects(game, [["stun", "*:oh"]], plainCtx);
  if (!hasAttr(game, held, "stunned")) bad("default location", "a stun with \"h\" didn't reach the hand");
  runEffects(game, [["buff", "*:o", 1]], plainCtx);
  if (held.atk !== CARDS[mainTroops[0]].atk + 1) bad("default location", "buff should still reach the hand");
}

// "bloodthirsty": one bonus attack after the fight, only if it dealt damage and has someone to attack.
{
  const thirsty = spd => ({ stats: { atk: 1, hp: 20, spd, attr: ["bloodthirsty"] } });
  const once = "atk fast, def slow, atk damage, def damage, atk hurt, def hurt, atk fast, def slow, atk damage, def hurt";
  expectLog("bloodthirsty", duelLog(thirsty(7), lives(2)), once);

  const s = setupDuel(thirsty(7), lives(2));
  setAttr(s.game, s.atkTroop, "stunned");
  endPhase(s.game); endPhase(s.game); endPhase(s.game);
  if (s.defTroop.hp !== 20) bad("bloodthirsty", "a stunned troop that dealt no damage attacked anyway");

  const game = freshGame();
  const A = game.attacker;
  place(game, mainTroops[0], A, 0, { atk: 3, attr: ["bloodthirsty"] });
  const crystalBefore = game.players[1 - A].hp;
  endPhase(game); endPhase(game); endPhase(game);
  if (game.players[1 - A].hp !== crystalBefore - 3) bad("bloodthirsty", "a crystal got a bloodthirsty attack");
}

// ---- 7. buffs ---------------------------------------------------------------------
// Troop: ["buff", target, atk, spd, hp]. Crystal: ["buff", target, hp].
// An hp buff changes current AND max hp, up or down. Nothing drops below 0.

// Runs effects for player 0 with no particular card as the source.
const run = (game, effects, target) => runEffects(game, effects, { owner: 0, self: null, lane: 0, target });
const expect = (label, got, expected) => { if (got !== expected) bad("buff", `${label}: got ${got}, expected ${expected}`); };
const hpOf = thing => `${thing.hp}/${thing.maxHp}`;

// Troops: a damaged troop keeps its damage, and the stats stop at 0.
{
  const game = freshGame();
  const troop = place(game, mainTroops[0], 0, 0, { atk: 2, spd: 2, hp: 3, maxHp: 5 });
  run(game, [["buff", "target", 1, 1, 2]], troop);
  expect("troop stats after +1 +1 +2", `${troop.atk} ${troop.spd} ${hpOf(troop)}`, "3 3 5/7");
  run(game, [["buff", "target", -1, -1, -2]], troop);
  expect("troop stats after -1 -1 -2", `${troop.atk} ${troop.spd} ${hpOf(troop)}`, "2 2 3/5");
  run(game, [["buff", "target", -9, -9]], troop);
  expect("troop stats after -9 -9", `${troop.atk} ${troop.spd} ${hpOf(troop)}`, "0 0 3/5");
}

// Crystal: +hp raises both, also above the starting health. Only the targeted crystal changes.
{
  const game = freshGame();
  const [mine, theirs] = game.players;
  expect("starting crystal", hpOf(mine), `${START_HP}/${START_HP}`);
  run(game, [["buff", "crystal:s", 5]]);
  expect("full crystal after +5", hpOf(mine), `${START_HP + 5}/${START_HP + 5}`);
  expect("other crystal", hpOf(theirs), `${START_HP}/${START_HP}`);
  run(game, [["buff", "target", -5]], { crystal: 0 });
  expect("crystal after -5", hpOf(mine), `${START_HP}/${START_HP}`);
  mine.hp -= 10;                                            // damaged
  run(game, [["buff", "crystal:s", 3]]);
  expect("damaged crystal after +3", hpOf(mine), `${START_HP - 7}/${START_HP + 3}`);
}

// heal stops at the crystal's new max hp, not at the starting health.
{
  const game = freshGame();
  const mine = game.players[0];
  run(game, [["buff", "crystal:s", 5]]);
  mine.hp = START_HP;
  if (!wouldDoSomething(game, [["heal", "crystal:s", 1]], { owner: 0 })) bad("buff", "healing a crystal below its raised max should count as doing something");
  run(game, [["heal", "crystal:s", 99]]);
  expect("heal after +5", hpOf(mine), `${START_HP + 5}/${START_HP + 5}`);
  mine.hp = 1;
  run(game, [["heal", "crystal:s", -1]]);
  expect("full heal after +5", hpOf(mine), `${START_HP + 5}/${START_HP + 5}`);
}

// Would it do something? (used to grey out tricks)
{
  const game = freshGame();
  if (!wouldDoSomething(game, [["buff", "crystal:s", 3]], { owner: 0 })) bad("buff", "+3 on a crystal should count as doing something");
  if (wouldDoSomething(game, [["buff", "crystal:s", 0]], { owner: 0 })) bad("buff", "+0 on a crystal should count as doing nothing");
}

// A troop's event whose "target" happens to be a crystal doesn't buff the crystal.
{
  const game = freshGame();
  const troop = place(game, mainTroops[0], 0, 0);
  for (const amounts of [[0, -2, -1], [-1]]) {
    runEffects(game, [["buff", "target", ...amounts]], { owner: 0, self: troop, lane: 0, target: { crystal: 1 } });
  }
  expect("crystal targeted by a troop's event", hpOf(game.players[1]), `${START_HP}/${START_HP}`);
}

// A crystal takes only one number.
{
  const game = freshGame();
  let threw = false;
  try { run(game, [["buff", "crystal:s", 0, 0, 3]]); } catch { threw = true; }
  if (!threw) bad("buff", "a crystal buff with three numbers should be refused");
}

// Taking a crystal to 0 ends the game; hp stops at 0.
{
  const game = freshGame();
  run(game, [["buff", "crystal:o", -99]]);
  expect("crystal after -99", hpOf(game.players[1]), "0/0");
  expect("winner", game.winner, 0);
}

// Both crystals at once: the attacker wins.
{
  const game = freshGame();
  run(game, [["buff", "crystal:a", -99]]);
  expect("winner when both crystals go", game.winner, game.attacker);
}

// ---- the result ---------------------------------------------------------------

function out(text) {
  console.log(text);
  if (typeof document !== "undefined") document.getElementById("out").textContent += text + "\n";
}
out(`${Object.keys(CARDS).length} cards checked, ${ran} abilities run.`);
out(problems.length === 0 ? "No problems found." : `${problems.length} problem(s):\n  ` + problems.join("\n  "));
