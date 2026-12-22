// engine/areas.js
// Area effects (the `target: { self, opp, all }` of an area card). They last only while the area
// is in the lane. Two kinds work: "buff" (stats) and "attribute".
//   stats:      troop.areaStats remembers what the troop currently gets, and refreshAreaEffects applies only
//               the DIFFERENCE. Swapping areas is one net change: nothing is clamped or checked
//               halfway through.
//   attributes: kept apart in troop.areaAttr and merged in when read (attrList), so the troop's
//               own attributes are never overwritten.

import { floor0 } from "./state.js";

const none = () => ({ atk: 0, spd: 0, hp: 0 });

// What the area in a lane gives this troop right now.
function wanted(state, area, troop) {
    const stats = none(), attrs = [];
    const effects = area && state.cards[area.cardId].target;
    if (effects) {
        for (const key of [troop.owner === area.owner ? "self" : "opp", "all"]) {
            for (const [name, , ...args] of effects[key] ?? []) {
                if (name === "attribute") attrs.push(args);          // [text, how]
                else if (name === "buff") {
                    const [atk = 0, spd = 0, hp = 0] = args;
                    stats.atk += atk;
                    stats.spd += spd;
                    stats.hp += hp;
                }
            }
        }
    }
    return { stats, attrs };
}

function applyStats(troop, want) {
    const have = troop.areaStats ?? none();
    for (const stat of ["atk", "spd"]) {
        const natural = troop[stat] - have[stat];       // the value without the area
        troop[stat] = floor0(natural + want[stat]);
        want[stat] = troop[stat] - natural;             // remember what was really applied
    }
    troop.maxHp += want.hp - have.hp;
    troop.hp = floor0(troop.hp + want.hp - have.hp);
    troop.areaStats = want;
}

export function refreshAreaEffects(state) {
    for (const { area, troops } of state.lanes) {
        for (const troop of troops) {
            if (!troop || troop.hp <= 0) continue;              // the dead stay dead
            const { stats, attrs } = wanted(state, area, troop);
            const natural = troop.hp - (troop.areaStats?.hp ?? 0);   // hp without the area
            applyStats(troop, stats);
            troop.areaAttr = attrs;
            // The area only gets the kill if ITS effect is what killed. A troop that dies because
            // an older area's buff was taken away has no killer.
            if (troop.hp <= 0 && natural > 0) troop.killedBy = area;
        }
    }
}

// For a troop leaving the board (death, bounce, evolve...).
export function stripAreaEffects(troop) {
    delete troop.areaAttr;
    if (!troop.areaStats) return;
    const dead = troop.hp <= 0;
    applyStats(troop, none());
    if (dead) troop.hp = 0;
    delete troop.areaStats;
}
