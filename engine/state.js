// engine/state.js
// Game state and basic helpers. No DOM / page code in the engine, ever.

import { LANES, START_HP, START_HAND, MAX_HAND, DECK_SIZE, HYPERS_PER_DECK, poolOf, weightOf } from "./rules.js";
import { expandDeck } from "./deck.js";

// Cost, attack, speed and hp can never drop below zero.
export const floor0 = n => Math.max(0, n);

export function shuffle(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// Who goes first within a lane when speed doesn't decide it: the attacker.
export const turnOrder = state => (state.attacker === 1 ? [1, 0] : [0, 1]);

export function log(state, msg) {
    state.log.push(msg);
}

// Entries in your cards file are templates. Every card in an actual game is an
// instance with its own id and its own stats, so a buff changes one copy and
// never the template.
export function makeInstance(state, cardId, owner) {
    const base = state.cards[cardId];
    if (!base) throw new Error(`Unknown card "${cardId}"`);
    const inst = { id: state.nextId++, cardId, owner, type: base.type };
    if (base.type === 0) {
        Object.assign(inst, {
            atk: base.atk, spd: base.spd, hp: base.hp, maxHp: base.hp,
            attr: [...(base.attr ?? [])], lane: null,
        });
    }
    return inst;
}

// Cards that "conjure" can pick from, with their odds.
function buildPool(cards) {
    const pool = [];
    for (const [id, c] of Object.entries(cards)) {
        pool.push({ id, weight: weightOf(c), type: c.type, pool: poolOf(c), classes: new Set((c.class ?? "").split(" ")) });
    }
    return pool;
}

// cards: every card template (normal cards, hyperpowers, tokens).
// decks: [deckForPlayer0, deckForPlayer1], each { deck, hyp, ult } (see deck.js).
// Only the one rule that must always hold is checked here: 60 cards + 4 hyperpowers.
// The strict rules (max 4 copies and so on) are validateDeck, for online play.
export function createGame(cards, decks, { rng = Math.random } = {}) {
    const state = {
        cards, rng, nextId: 1, turn: 0, phase: "setup",
        attacker: null, winner: null, log: [],
        pool: buildPool(cards),
        lanes: Array.from({ length: LANES }, () => ({ area: null, troops: [null, null] })),
        players: [0, 1].map(() => ({
            hp: START_HP, maxHp: START_HP,    // the crystal; buffs change both
            money: 0, extraMoney: 0,
            mulliganRemaining: [], mulliganConfirmed: false,
            deck: [], hand: [], discard: [],
            exiled: [],        // removed from the game for good (used hyperpowers, tokens)
            superBlocks: [],   // the hyperpowers that were not drawn (for the block meter, later)
            pending: [],       // guaranteed cards waiting for room in a full hand
        })),
    };
    decks.forEach((d, p) => {
        const { main, hyper } = expandDeck(d);
        if (main.length !== DECK_SIZE || hyper.length !== HYPERS_PER_DECK) {
            throw new Error(`Player ${p}'s deck needs ${DECK_SIZE} cards + ${HYPERS_PER_DECK} hyperpowers, got ${main.length} + ${hyper.length}`);
        }
        const player = state.players[p];
        player.deck = shuffle(main.map(id => makeInstance(state, id, p)), rng);
        drawCard(state, p, START_HAND);
        const picks = shuffle(hyper.map(id => makeInstance(state, id, p)), rng);
        if (picks.length > 0) {
            addToHand(state, p, picks.pop());      // one random hyperpower starts in hand
            player.superBlocks = picks;            // the rest wait for the block meter
        }
        player.mulliganRemaining = player.hand
            .filter(c => poolOf(cards[c.cardId]) === "main")
            .map(c => c.id);
    });
    return state;
}

// Returns false (and does nothing) when the hand is full.
export function addToHand(state, p, inst) {
    const hand = state.players[p].hand;
    if (hand.length >= MAX_HAND) return false;
    hand.push(inst);
    return true;
}

// A guaranteed card (like Power Up): into the hand now, or as soon as there's room.
export function giveToken(state, p, cardId) {
    const inst = makeInstance(state, cardId, p);
    if (!addToHand(state, p, inst)) state.players[p].pending.push(inst);
}

export function flushPending(state, p) {
    const player = state.players[p];
    while (player.pending.length > 0 && addToHand(state, p, player.pending[0])) player.pending.shift();
}

// Where a card goes when it's used up or destroyed: normal cards to the discard
// pile, hyperpowers and tokens are removed from the game for good.
export function retire(state, inst) {
    const player = state.players[inst.owner];
    (poolOf(state.cards[inst.cardId]) === "main" ? player.discard : player.exiled).push(inst);
}

// Draws up to n cards. A full hand means the card simply stays in the deck.
// An empty deck is refilled by shuffling the discard pile (fresh instances,
// so old buffs don't come back with it).
export function drawCard(state, p, n = 1) {
    const player = state.players[p];
    const drawn = [];
    for (let i = 0; i < n; i++) {
        if (player.hand.length >= MAX_HAND) break;
        if (player.deck.length === 0) {
            if (player.discard.length === 0) break;
            player.deck = shuffle(player.discard.map(c => makeInstance(state, c.cardId, p)), state.rng);
            player.discard = [];
            log(state, `player ${p} shuffled their discard pile into the deck`);
        }
        const card = player.deck.pop();
        player.hand.push(card);
        drawn.push(card);
    }
    return drawn;
}

// Replace one original opening card. Its replacement cannot be replaced again.
export function mulligan(state, p, instanceId) {
    const player = state.players[p];
    if (!player || state.phase !== "setup" || player.mulliganConfirmed) return false;
    const remainingIndex = player.mulliganRemaining.indexOf(instanceId);
    const handIndex = player.hand.findIndex(c => c.id === instanceId);
    if (remainingIndex < 0 || handIndex < 0 || player.deck.length === 0) return false;
    const old = player.hand[handIndex];
    const replacement = player.deck.pop();
    player.hand[handIndex] = replacement;
    player.mulliganRemaining.splice(remainingIndex, 1);
    player.deck.push(old);
    shuffle(player.deck, state.rng);
    return true;
}

// Confirmation locks the current hand, including when no cards were replaced.
export function confirmMulligan(state, p) {
    const player = state.players[p];
    if (!player || state.phase !== "setup" || player.mulliganConfirmed) return false;
    player.mulliganConfirmed = true;
    return true;
}
