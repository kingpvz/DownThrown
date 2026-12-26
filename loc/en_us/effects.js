export const loc = {
    powerup: { name: "Power Up", desc: "Trigger a troop's power up ability." },
    spawn: { name: "Spawn {x} in {y}" },
    draw: { name: "Draw {n} Card{m}" }, //n is the amount of cards (or "a" in case of a single card), m is "s" if n>1 else ""
    conjure: { name: "Conjure {x}", desc: "Conjure a random card of the provided type." },
    dmg: { name: "Deal {x} damage to {y}" },
    heal: { name: "Heal {y} {forto} {x}" }, //for to is "for" if y != -1, else "to" and y becomes the target, while y becomes "full HP"
    tf: { name: "Transform {x} into {y}" },
    buff: { name: "{x} gets {buffs}" }, //buffs only appear when > 0 (so buff 1 0 2 would be "+1 Attack and +2 HP")
    alter: {},
    attribute: { name: "{x} gets {y}", desc: "{x} gets the {y} attribute ({z})." }, //z describes the behavior (add/replace/...)
    stun: { name: "Stun {x}", desc: "{x} becomes stunned and skips the next attack." },
    attack: { name: "{x} does {y} bonus attack{s}" }, //y is "a" if only one bonus attack occurs (s is "s" otherwise)
    kill: {name: "Destroy {x}"}
};