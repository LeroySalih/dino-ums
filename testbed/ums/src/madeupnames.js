// The made-up names pupils get in a class without a school (company design rule
// 25): a colour and an animal, "Red Goose". The lists are fixed and nobody types
// a name. Colours that could be read as a skin colour, and animals that are used
// as insults, are left out; a new word needs the same check.
import { randomInt } from "node:crypto";

export const COLOURS = ["Red", "Orange", "Green", "Blue", "Purple", "Silver", "Gold", "Teal", "Lime", "Scarlet"];
export const ANIMALS = [
  "Badger", "Bee", "Butterfly", "Cheetah", "Deer", "Dolphin", "Dragonfly", "Duck", "Eagle", "Falcon", "Fox", "Frog", "Giraffe", "Goose", "Hare",
  "Hedgehog", "Horse", "Kangaroo", "Kingfisher", "Koala", "Ladybird", "Leopard", "Lion", "Lizard", "Llama", "Lobster", "Newt", "Octopus", "Otter", "Owl",
  "Parrot", "Penguin", "Pony", "Puffin", "Rabbit", "Robin", "Seal", "Squirrel", "Starfish", "Swan", "Tiger", "Tortoise", "Turtle", "Wombat", "Zebra",
];

const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/** `count` new names, none in `taken`, each with its own animal while there are enough. */
export function madeUpNames(count, taken = []) {
  const used = new Set(taken), animals = new Set(taken.map((n) => n.split(" ").pop()));
  const out = [];
  const order = [...shuffled(ANIMALS.filter((a) => !animals.has(a))), ...shuffled(ANIMALS)];
  while (out.length < count) {
    const animal = order.shift();
    if (!animal) throw new Error("no made-up names left for this class");
    const colour = shuffled(COLOURS).find((c) => !used.has(`${c} ${animal}`));
    if (!colour) continue;
    used.add(`${colour} ${animal}`);
    out.push(`${colour} ${animal}`);
  }
  return out;
}

/** "Red Goose" -> "red-goose", as in the username (the Keycloak form does the same to what a pupil types). */
export const nameKey = (name) => name.toLowerCase().replace(/\s+/g, "-");
