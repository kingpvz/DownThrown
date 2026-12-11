// engine/deck.js
// A deck looks like:
//   { deck: [["cheerleader", 4], ["drawer", 3], ...], hyp: [id, id, id], ult: id }

import { DECK_SIZE, MAX_COPIES, HYPER_BASIC, HYPER_ULTIMATE, poolOf } from "./rules.js";

// The STRICT check, for online play (and anywhere fairness matters). Challenges and
// offline modes can use any deck, as long as it has 60 cards + 4 hyperpowers (createGame checks that).
// Returns a list of problems; an empty list means the deck is valid.
export function validateDeck(cards, { deck = [], hyp = [], ult } = {}) {
    const errors = [];
    const seen = new Set();
    let total = 0;
    for (const [id, count] of deck) {
        const base = cards[id];
        if (!base) { errors.push(`unknown card "${id}"`); continue; }
        if (poolOf(base) !== "main") errors.push(`"${id}" can't be put in a deck`);
        if (seen.has(id)) errors.push(`"${id}" is listed twice`);
        seen.add(id);
        if (!Number.isInteger(count) || count < 1 || count > MAX_COPIES) {
            errors.push(`"${id}": copies must be 1 to ${MAX_COPIES}, got ${count}`);
        } else {
            total += count;
        }
    }
    if (total !== DECK_SIZE) errors.push(`deck has ${total} cards, it needs ${DECK_SIZE}`);
    if (hyp.length !== 3) errors.push(`needs 3 hyperpowers, got ${hyp.length}`);
    if (new Set(hyp).size !== hyp.length) errors.push("the hyperpowers must all be different");
    for (const id of hyp) {
        if (cards[id]?.rare !== HYPER_BASIC) errors.push(`"${id}" isn't a basic hyperpower`);
    }
    if (cards[ult]?.rare !== HYPER_ULTIMATE) errors.push(`"${ult}" isn't an ultimate hyperpower`);
    return errors;
}

// [["cheerleader", 4], ...] -> ["cheerleader", "cheerleader", ...], and the four hyperpowers together
export function expandDeck({ deck, hyp = [], ult }) {
    return {
        main: deck.flatMap(([id, count]) => Array(count).fill(id)),
        hyper: [...hyp, ...(ult ? [ult] : [])],
    };
}
