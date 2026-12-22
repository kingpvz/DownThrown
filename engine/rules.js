// engine/rules.js
// The numbers and small rules you'll want to tweak, all in one place.

export const LANES = 5;
export const START_HP = 20;          // crystal health
export const START_HAND = 6;         // cards from the deck (a hyperpower is added on top)
export const MAX_HAND = 15;          // a full hand means: no draw, fewer conjured cards
export const DRAW_PER_TURN = 1;      // assumption: both players draw 1 per turn, from turn 2 on
export const POWERUP_TURNS = [5, 10, 15];
export const DECK_SIZE = 60;
export const MAX_COPIES = 4;
export const HYPERS_PER_DECK = 4;   // 3 basic + 1 ultimate; a game always needs exactly this many
export const HYPER_BASIC = 8;        // rarity of a basic hyperpower
export const HYPER_ULTIMATE = 9;     // rarity of an ultimate hyperpower
export const AREA = 4;               // card type of an area (2 and 3 are equipment)

// How likely a card is to be picked by "conjure" (relative to a normal card's 1).
// Tweak these as playtesters report. A card can override its own with `weight`.
export const WEIGHTS = {
  normal: 1,
  token: 0,           // tokens are never conjured at random, only by name ("id:powerup")
  hyperBasic: 0.01,
  hyperUltimate: 0.001,
};

export function weightOf(base) {
  if (base.weight !== undefined) return base.weight;
  if (base.rare === -1) return WEIGHTS.token;
  if (base.rare === HYPER_BASIC) return WEIGHTS.hyperBasic;
  if (base.rare === HYPER_ULTIMATE) return WEIGHTS.hyperUltimate;
  return WEIGHTS.normal;
}

// Which pool a card belongs to: "main" (normal cards), "hyper" (hyperpowers) or
// "none" (tokens). Derived from rarity unless the card sets `pool` itself.
export function poolOf(base) {
  if (base.pool) return base.pool;
  if (base.rare === -1) return "none";
  if (base.rare >= HYPER_BASIC) return "hyper";
  return "main";
}

// Hyperpowers have no cost in the data: their base cost is always 1.
export function costOf(base, id) {
  if (typeof base.cost === "number") return base.cost;
  if (base.rare >= HYPER_BASIC) return 1;
  throw new Error(`Card "${id}" has no cost`);
}
