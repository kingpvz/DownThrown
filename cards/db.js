export const card = {
    powerup: {
        cost: 1, rare: -1, class: '', type: 1, target: 'troop:s', fixedCost: true,
        act: [["powerup", "target"]]
    },
    // HYPERPOWERS
    dancingstrike: {
        rare: 8, class: 'dancing', type: 1, target: '', //no target means it can be played anywhere on the board and its location doesn't matter
        act: [["spawn", "class:dancing", "lane:random"]] //spawn a random dancing troop in a random lane
    },
    fullhand: {
        rare: 8, class: '', type: 1, target: '',
        act: [["draw", 2], ["conjure", "*", 1]] //draw 2 cards and conjure a random card
    },
    meteorite: {
        rare: 8, class: 'elem', type: 1, target: 'troop:o',
        act: [["dmg", "target", 4]] //deal 4 damage to an opponent's troop
    },
    megaheal: {
        rare: 9, class: 'magic', type: 1, target: 'crystal:s',
        act: [["heal", "target", 10]] //heal our crystal for 10 hp
    },

    // TROOPS
    cheerleader: {
        cost: 1, rare: 0, class: 'dancing', type: 0,
        atk: 1, spd: 2, hp: 2, eq: 1, core: '', attr: [],
        event: { play: [["draw"]] }, //when played: draw a card
        power: [["conjure", "class:dancing", 3]] //conjure 3 cards with the dancing class
    },
    clinstructor: {
        cost: 2, rare: 0, class: 'dancing pro', type: 0,
        atk: 0, spd: 4, hp: 4, eq: 2, core: '', attr: ["armor 1"],
        event: { play: [["conjure", "class:dancing"], ["buff", "class:dancing:sa", 1, 1, 1]] }, //when played: conjure a dancing card. all your dancing cards in play and in hand get +1 atk, +1 spd and +1 hp
        power: [["alter", ["conjure", "class:dancing"], ["buff", "?", 2, 2, 2]]] //conjure a dancing card, it gets +2 atk, +2 spd and +2 hp
    },

    // TRICKS
    drawer: {
        cost: 2, rare: 0, class: 'pro', type: 1,
        act: [["draw", 3]] //draw 3 cards
    }

    // CORE EQUIPMENT

    // OTHER EQUIPMENT

    // AREAS

};