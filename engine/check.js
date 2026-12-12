// engine/check.js
// Checks every card in the database:
//   1. the data: unknown fields, events, effects, targets and attributes
//   2. every ability (events, power, act) is run once in a throwaway game, to see that nothing crashes
// Open engine/check.html through your local server (python -m http.server) and read the page.
// When you add a new kind of field to cards (evo, const, ...), add it to KNOWN_FIELDS below.

import { card as CARDS } from "../cards/db.js";
import { createGame, startGame } from "./engine.js";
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

// ---- the result ---------------------------------------------------------------

function out(text) {
  console.log(text);
  if (typeof document !== "undefined") document.getElementById("out").textContent += text + "\n";
}
out(`${Object.keys(CARDS).length} cards checked, ${ran} abilities run.`);
out(problems.length === 0 ? "No problems found." : `${problems.length} problem(s):\n  ` + problems.join("\n  "));
