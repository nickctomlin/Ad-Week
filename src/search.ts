// Forgiving text search for the MCP tools, used when a small AI model picks the search words.
// It matches plurals ("thighs" finds "thigh"), synonyms and broader words ("soda" finds "Dr Pepper",
// "fruit" finds apples), and one-letter typos in longer words. Results are ranked by how many of the
// query's words matched, so "chicken thighs" lists thighs first, then other chicken.
// It runs in memory: a search only covers this week's few thousand deals.

// Words that say how to search, not what to find ("what's the cheapest chicken on sale this week?").
const STOP = new Set(`a an and any anything are at best buy can cheap cheaper cheapest could deal deals discount discounted
  do does find food for get good great has have i idea ideas in ingredient ingredients is it item items lowest make making
  me my near nearby need of on or price prices sale sales show some something store stores stuff that the there these thing
  things this to today want week weekly what whats where which with`.split(/\s+/));

/** Words in a question that mean "sort by price" ("cheapest chicken"). */
export const wantsCheapest = (query: string | undefined) => /\b(cheap|cheaper|cheapest|lowest price|least expensive)\b/i.test(query ?? '');

// Words that mean the same thing (each one finds all the others).
const SAME: string[][] = [
  ['soda', 'soft drink'],
  ['ground beef', 'hamburger meat', 'burger meat'],
  ['ground', 'mince', 'minced'],
  ['green onion', 'scallion'],
  ['cilantro', 'coriander'],
  ['chickpea', 'garbanzo'],
  ['shrimp', 'prawn'],
  ['yogurt', 'yoghurt'],
  ['ketchup', 'catsup'],
  ['zucchini', 'courgette'],
  ['eggplant', 'aubergine'],
  ['sparkling water', 'seltzer', 'club soda', 'soda water'],
  ['orange juice', 'oj'],
  ['peanut butter', 'pb'],
  ['vegetable', 'veggie', 'veg'],
  ['chip', 'crisp'],
  ['bbq', 'barbecue'],
  ['donut', 'doughnut'],
  ['hot dog', 'frank', 'frankfurter', 'wiener'],
  ['rotisserie', 'roasted chicken'],
];

// Broader words that also find the specific things under them (one way: "pepsi" doesn't find "soda").
const BROADER: Record<string, string[]> = {
  // "pop" finds soda, but "soda" doesn't find every ad that mentions Pop-Tarts.
  pop: ['soda', 'soft drink', 'coca cola', 'coke', 'pepsi', 'sprite', 'dr pepper'],
  soda: ['coca cola','coke', 'pepsi', 'sprite', 'dr pepper', '7up', 'mountain dew', 'fanta', 'canada dry'],
  pasta: ['spaghetti', 'penne', 'macaroni', 'rotini', 'linguine', 'fettuccine', 'noodle', 'lasagna', 'ravioli'],
  steak: ['ribeye', 'sirloin', 'strip', 'filet', 't bone', 'tenderloin'],
  beer: ['ale', 'lager', 'ipa', 'pilsner', 'stout'],
  berry: ['strawberry', 'blueberry', 'raspberry', 'blackberry'],
  fruit: ['apple', 'banana', 'orange', 'grape', 'berry', 'strawberry', 'blueberry', 'peach', 'pear', 'mango', 'pineapple',
    'melon', 'watermelon', 'cantaloupe', 'kiwi', 'cherry', 'plum', 'clementine', 'mandarin', 'lemon', 'lime', 'avocado'],
  vegetable: ['broccoli', 'carrot', 'lettuce', 'spinach', 'onion', 'potato', 'tomato', 'pepper', 'cucumber', 'squash',
    'zucchini', 'celery', 'cabbage', 'corn', 'green bean', 'asparagus', 'cauliflower', 'mushroom', 'kale', 'salad'],
  meat: ['beef', 'chicken', 'pork', 'turkey', 'steak', 'sausage', 'bacon', 'ham', 'lamb', 'brisket'],
  fish: ['salmon', 'tilapia', 'cod', 'tuna', 'catfish', 'trout', 'pollock', 'mahi', 'swai'],
  seafood: ['fish', 'shrimp', 'salmon', 'crab', 'lobster', 'tilapia', 'cod', 'scallop', 'crawfish'],
  poultry: ['chicken', 'turkey'],
  breakfast: ['egg', 'bacon', 'sausage', 'cereal', 'pancake', 'waffle', 'oatmeal', 'bagel', 'syrup'],
  snack: ['chip', 'cracker', 'cookie', 'pretzel', 'popcorn', 'nut'],
  dessert: ['ice cream', 'cake', 'pie', 'cookie', 'brownie', 'pudding'],
  drink: ['soda', 'juice', 'water', 'tea', 'coffee', 'beverage', 'lemonade'],
  taco: ['tortilla', 'salsa', 'taco seasoning'],
  dairy: ['milk', 'cheese', 'butter', 'yogurt', 'cream', 'egg'],
  bakery: ['bread', 'cake', 'muffin', 'donut', 'bagel', 'cookie', 'pie', 'croissant', 'roll', 'bun'],
  bogo: ['buy 1 get 1', 'buy one get one', 'b1g1'],
  bread: ['loaf', 'bun', 'roll', 'bagel', 'tortilla'],
};

/** Crude English stemmer, applied the same way to queries and item names. */
export function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (/(ch|sh|x|ss|z|o)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

export function tokenize(text: string): string[] {
  return text.normalize('NFD').replace(/[\u0300-\u036f®™©]/g, '').toLowerCase().replace(/['’]/g, '').replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/).filter(Boolean).map(stem);
}

const phrase = (s: string) => tokenize(s);
const ALTERNATIVES = new Map<string, string[][]>();
for (const group of SAME) {
  for (const member of group) {
    const key = phrase(member).join(' ');
    ALTERNATIVES.set(key, [...(ALTERNATIVES.get(key) ?? []), ...group.map(phrase)]);
  }
}
for (const [word, narrower] of Object.entries(BROADER)) {
  const key = phrase(word).join(' ');
  ALTERNATIVES.set(key, [...(ALTERNATIVES.get(key) ?? [[key]]), ...narrower.map(phrase)]);
}
// "Produce" means fruit and vegetables.
ALTERNATIVES.set('produce', [['produce'], ...ALTERNATIVES.get('fruit')!, ...ALTERNATIVES.get('vegetable')!]);

/** One concept the user asked for, with every way an item name might say it. */
export type Term = { word: string; alternatives: string[][] };

export function parseQuery(query: string | undefined): Term[] {
  const toks = query ? tokenize(query).filter((t) => !STOP.has(t)) : [];
  const terms: Term[] = [];
  for (let i = 0; i < toks.length; i++) {
    // Two-word phrases with synonyms ("ground beef", "hot dog") count as one concept.
    const pair = i + 1 < toks.length ? `${toks[i]} ${toks[i + 1]}` : '';
    if (pair && ALTERNATIVES.has(pair)) {
      terms.push({ word: pair, alternatives: [pair.split(' '), ...ALTERNATIVES.get(pair)!] });
      i++;
      continue;
    }
    terms.push({ word: toks[i], alternatives: [[toks[i]], ...(ALTERNATIVES.get(toks[i]) ?? [])] });
  }
  return terms;
}

/** True when a and b differ by at most one inserted, deleted or changed letter. */
function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function hasAlternative(alt: string[], words: Set<string>, list: string[]): boolean {
  if (alt.every((t) => words.has(t))) return true;
  // Typos: only for a single longer word ("chiken", "brocoli"), against words of similar length.
  return alt.length === 1 && alt[0].length >= 5 && list.some((w) => w.length >= 4 && oneEdit(alt[0], w));
}

/** How many of the query's terms the text matches (0 = none). */
export function matchCount(terms: Term[], text: string): number {
  if (!terms.length) return 0;
  const list = tokenize(text);
  const words = new Set(list);
  return terms.filter((t) => t.alternatives.some((alt) => hasAlternative(alt, words, list))).length;
}

/** Least number of terms an item must match to be listed: all of 1–2 words, most of longer queries. */
export const minMatches = (terms: Term[]) => (terms.length <= 2 ? terms.length : Math.ceil(terms.length * 0.6));
