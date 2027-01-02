export const card = {
    powerup: {
        cost: 1, rare: -1, class: '', type: 1, target: 'troop:s', fixedCost: true,
        act: [["powerup", "target"]]
    },
    // HYPERPOWERS
    dancingstrike: {
        rare: 8, class: 'dancing', type: 1, target: '', //no target means it can be played anywhere on the board and its location doesn't matter
        act: [["spawn", "class:dancing", "*:s"]] //spawn a random dancing troop in a random lane
    },
    fullhand: {
        rare: 8, class: '', type: 1, target: '',
        act: [["draw", 2], ["conjure", "*"]] //draw 2 cards and conjure a random card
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
    winnie: {
        cost: 1, rare: 0, class: 'human', type: 0,
        atk: 1, spd: 1, hp: 1, eq: 0, aura: '', attr: [],
        power: [["tf", "this", "*"]] //transform this troop into a random troop
    },
    cheerleader: {
        cost: 1, rare: 0, class: 'dancing human', type: 0,
        atk: 1, spd: 2, hp: 2, eq: 1, aura: '', attr: [],
        event: { fast: [["buff", "this", 0, 0, 1]], slow: [["buff", "this", 0, 2, 0]] }, //when faster: +1hp; when slower: +2spd
        power: [["conjure", "class:dancing", 3]] //conjure 3 cards with the dancing class
    },
    clinstructor: {
        cost: 4, rare: 0, class: 'dancing pro human', type: 0,
        atk: 0, spd: 5, hp: 4, eq: 2, aura: '', attr: ["armor 1"],
        event: { play: [["buff", "class:dancing:sa", 1, 1, 1]], fast: [["buff", "this", 2, -2]] }, //when played: all your dancing cards get +1atk +1spd +1hp; when faster: +2atk -1spd
        power: [["alter", ["conjure", "class:dancing"], ["buff", "?", 2, 2, 2]]] //conjure a dancing card, it gets +2 atk, +2 spd and +2 hp
    },
    earthbender: {
        cost: 3, rare: 2, class: 'elem monster', type: 0,
        atk: 2, spd: 4, hp: 3, eq: 1, aura: '', attr: ["armor 2"],
        event: { destroy: [["heal", "this", 2]], fast: [["buff", "this", 0, -2, 1], ["buff", "target", -1, 0, 0]] }, //when destroys: heal 2 to self; when faster: -2spd +1hp, opponent's troop gets -1atk
        power: [["heal", "*:s", 3], ["heal", "crystal:s", 3]] //heal 3 to all your troops and your crystal
    },
    sharpstub: {
        cost: 5, rare: 2, class: 'magic monster', type: 0,
        atk: 4, spd: 0, hp: 7, eq: 2, aura: '', attr: ["pierce"],
        event: { damage: [["buff", "target", 0, -2, -1]], fast: [["buff", "this", 1, -2, 1]], death: [["attribute", "random:sa", "armor 1", "add"]] },
        power: [["dmg", "*:o", 2]] //deal 2 damage to every opponent's troop
    },
    dealer: {
        cost: 3, rare: 1, class: 'pro human', type: 0,
        atk: 1, spd: 8, hp: 2, eq: 1, aura: '', attr: [],
        event: { start: [["draw"]], end: [["draw"]] },
        power: [["draw", 4]]
    },
    trickster: {
        cost: 4, rare: 2, class: 'crazy', type: 0,
        atk: 3, spd: 10, hp: 3, eq: 2, aura: '', attr: [],
        event: { before: [["dmg", "*:oe", 3]], fast: [["heal", "this", 3]], after: [["buff", "this", 1, 1, 0]] }, // before fighting in this lane: damage the opponent's troop here (if there is one ofc) for 3; when faster: heals for 3; after fighting in this lane: +1atk +1spd
        power: [["attack", "this", 3]] //this will attack in this lane three times (bonus attacks, fast/slow events still occur after every one of these bonus attacks)
    },
    medic: {
        cost: 5, rare: 2, class: 'pro human', type: 0,
        atk: 2, spd: 4, hp: 6, eq: 3, aura: '', attr: ["pierce", "armor 1"],
        event: { hurt: [["heal", "this", 3], ["heal", "crystal:s", 3]], death: [["heal", "*:s", 3], ["heal", "crystal:s", 3]] }, //when killed by taking damage, should heal all your living troops for 3 and the crystal for 6 (3 from hurt + 3 from death)
        power: [["heal", "crystal:s", -1]] //-1 means to full hp
    },
    jackthereaper: {
        cost: 7, rare: 2, class: 'crazy monster', type: 0,
        atk: 7, spd: 7, hp: 6, eq: 2, aura: '', attr: ["armor 1", "bloodthirsty"],
        event: {destroy: [["heal", "this", -1]], fast: [["kill", "target"]]}, //when destroys: heal to full; when faster: kills the attacked troop
        power: [["repeat", 2, ["kill", "random:o"]]] //kill 2 random opponent's troops
    },
    wizard: {
        cost: 5, rare: 3, class: 'magic human', type: 0,
        atk: 3, spd: 2, hp: 6, eq: 1, aura: '', attr: ["splash"],
        const: [["buff", "*:sp", 0, 3]], //while this troop is on the board, all your troops in play have +3spd
        listen: [["play", "troop:s", ["buff", "target", 1, 1]]], //listens for when you play a troop, that troop gets +1atk +1spd when played
        event: { fast: [["buff", "this", -1, 0, 2], ["buff", "*:sp", 1]], slow: [["buff", "this", 0, 3]] }, //all troops except this one get +1atk when faster, while this only gets +2hp; when slower, this gets +3spd
        power: [["buff", "*:sa", 0, 10, 0]] //all your troops in play and in hand get +10 speed
    },

    // TRICKS
    drawer: {
        cost: 2, rare: 0, class: 'pro', type: 1, target: '',
        act: [["draw", 3]] //draw 3 cards
    },
    radiocandy: {
        cost: 2, rare: 1, class: 'monster food', type: 1, target: 'troop:s',
        act: [["buff", "target", 2, 2, 3]]
    },
    electricshock: {
        cost: 0, rare: 1, class: 'elem', type: 1, target: 'troop:o',
        act: [["stun", "target"]] //stun an opponent's troop
    },
    anvil: {
        cost: 5, rare: 0, class: '', type: 1, target: 'troop:o',
        act: [["kill", "target"]] //destroy an opponent's troop
    },
    aloevera: {
        cost: 7, rare: 3, class: 'plant', type: 1, target: '',
        act: [["buff", "crystal:s", 10]] //your crystal gets +10hp (+10 max hp and +10 actual hp)
    },

    // AURA

    // EQUIPMENT

    // AREAS
    healthymeadow: {
        cost: 3, rare: 2, class: 'plant', type: 4,
        target: {
            self: [["buff", "target", 0, 0, 2]], //your troops here have +2hp (when the area is replaced (or the troop leaves the lane), the buff is removed)
            opp: [["buff", "target", 0, -1]], //opponent's troops here have -1spd (but only while they are here)
            all: [["buff", "target", 0, 0, 1]], //all troops here have +1hp (so in total, your troops here have 3 extra hp and opponent's troops here have -1 speed and +1 hp)
        },
        event: {
            start: [["heal", "*:se", 2]], //heal your troops here for 2 (at the start of the turn)
            replace: [["conjure", "class:plant"]] //conjure a random plant when this area is replaced with a different one (or the same one, played by your opponent) - you cannot replace your area with the same area (but you can replace it with a different area)
        }
    }

};