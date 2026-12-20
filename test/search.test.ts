import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchCount, minMatches, parseQuery, stem, tokenize, wantsCheapest } from '../src/search.ts';

const finds = (query: string, item: string) => {
  const terms = parseQuery(query);
  return matchCount(terms, item) >= minMatches(terms);
};

test('plurals and possessives match their singular forms', () => {
  assert.equal(stem('thighs'), 'thigh');
  assert.equal(stem('berries'), 'berry');
  assert.equal(stem('tomatoes'), 'tomato');
  assert.equal(stem('peaches'), 'peach');
  assert.equal(stem('hummus'), 'hummus');
  assert.deepEqual(tokenize("Lover's Bacon & Eggs®"), ['lover', 'bacon', 'and', 'egg']);
  assert.ok(finds('chicken thighs', 'Boneless Skinless Chicken Thigh'));
});

test('question words are ignored', () => {
  assert.deepEqual(parseQuery("what's the cheapest chicken on sale this week?").map((t) => t.word), ['chicken']);
  assert.deepEqual(parseQuery('stuff for tacos').map((t) => t.word), ['taco']);
  assert.deepEqual(parseQuery("what's on sale"), []);
  assert.ok(wantsCheapest('cheapest chicken') && !wantsCheapest('chicken'));
});

test('synonyms and broader words find specific items', () => {
  assert.ok(finds('hamburger meat', 'Kroger 80/20 Ground Beef Roll'));
  assert.ok(finds('soda', 'Coca-Cola, Pepsi or Dr Pepper'));
  assert.ok(finds('pop', 'Dr Pepper 12 pack'));
  assert.ok(!finds('soda', "Kellogg's Frosted Flakes or Pop-Tarts"));
  assert.ok(finds('fruit', 'Honeycrisp Apples'));
  assert.ok(finds('produce', 'Broccoli Crowns'));
  assert.ok(finds('seafood', 'Atlantic Salmon Fillet'));
  assert.ok(!finds('seafood', 'Ground Beef'));
  assert.ok(finds('tacos', 'Mission Corn Tortillas'));
  assert.ok(finds('bogo', 'Sirloin Steak BUY 1, GET 1 FREE'));
});

test('one-letter typos in longer words still match, short words must be exact', () => {
  assert.ok(finds('brocoli', 'Broccoli Florets'));
  assert.ok(finds('chiken', 'Chicken Breast'));
  assert.ok(!finds('ham', 'Jam'));
  assert.ok(!finds('zzqx', 'Chicken Breast'));
});

test('two-word queries need both words; longer ones need most', () => {
  assert.ok(!finds('chicken thighs', 'Chicken Breast'));
  assert.equal(minMatches(parseQuery('organic baby spinach salad')), 3);
  assert.ok(finds('organic baby spinach salad', 'O Organics Baby Spinach'));
});
