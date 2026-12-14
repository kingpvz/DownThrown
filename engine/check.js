// engine/check.js
// Checks every card in the database:
//   1. the data: unknown fields, events, effects, targets and attributes
//   2. every ability (events, power, act) is run once in a throwaway game, to see that nothing crashes
// Open engine/check.html through your local server (python -m http.server) and read the page.
// When you add a new kind of field to cards (evo, const, ...), add it to KNOWN_FIELDS below.

import { card as CARDS } from "../cards/db.js";
import { createGame, startGame, endPhase } from "./engine.js";
import { runEffects, EVENT_NAMES, EFFECT_NAMES } from "./effects.js";
import { makeInstance } from "./state.js";
import { validateAttributes } from "./attributes.js";
import { poolOf } from "./rules.js";

const KNOWN_FIELDS = ["cost", "rare", "class", "type", "target", "fixedCost", "weight", "pool",
                      "atk", "spd", "hp", "eq", "core", "attr", "event", "power", "act"];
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
  for (const arg of args) if (Array.isArray(arg)) checkNode(id, where, arg);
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
  if (base.power) checkEffects(id, "power", base.power);
  for (const [name, effects] of Object.entries(base.event ?? {})) {
    if (!EVENT_NAMES.includes(name)) bad(id, `unknown event "${name}"`);
    checkEffects(id, `event.${name}`, effects);
  }
  if (base.target) {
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
    const [kind, who = "a"] = (base.target ?? "").split(":");
    let target = enemy;                                  // events: the troop on the other side
    if (kind === "troop") target = who === "s" ? friend : enemy;
    if (kind === "crystal") target = { crystal: who === "o" ? 1 : 0 };
    try {
      runEffects(game, effects, { owner: 0, self, lane: kind === "troop" ? (who === "s" ? 3 : 2) : 2, target });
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

// The full timeline of a fight, with a test card that has every combat event.
function duelLog(attacker, defender) {
  const game = freshGame();
  const A = game.attacker, D = 1 - A;
  const event = { fast: [], slow: [], damage: [], hurt: [], destroy: [], death: [] };
  game.cards = { ...CARDS, atkdummy: { ...CARDS[mainTroops[0]], event, ...attacker.card },
                           defdummy: { ...CARDS[mainTroops[0]], event, ...defender.card } };
  place(game, "atkdummy", A, 0, attacker.stats);
  place(game, "defdummy", D, 0, defender.stats);
  const from = game.log.length;
  endPhase(game); endPhase(game); endPhase(game);
  return game.log.slice(from)
    .map(line => line.match(/(atk|def)dummy .* (\w+) event$/))
    .filter(Boolean).map(m => `${m[1]} ${m[2]}`).join(", ");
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

// ---- the result ---------------------------------------------------------------

function out(text) {
  console.log(text);
  if (typeof document !== "undefined") document.getElementById("out").textContent += text + "\n";
}
out(`${Object.keys(CARDS).length} cards checked, ${ran} abilities run.`);
out(problems.length === 0 ? "No problems found." : `${problems.length} problem(s):\n  ` + problems.join("\n  "));
