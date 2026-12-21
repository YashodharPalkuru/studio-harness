import {test} from 'node:test';
import assert from 'node:assert/strict';
import {evaluate, ranks, spearman} from '../src/eval';

const set = (pairs: [number, number][]) => pairs.map(([owner, score], i) => ({id: `v${i}`, owner, score}));

test('ranks share ties', () => { assert.deepEqual(ranks([10, 20, 20, 5]), [2, 3.5, 3.5, 1]); });
test('spearman is 1 for the same order and -1 reversed', () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
});
test('a scorer that agrees with the owner passes', () => {
  const r = evaluate(set([[9, 8.5], [7, 7], [6, 6.5], [4, 4], [3, 3.8], [2, 2]]));
  assert.equal(r.pass, true); assert.equal(r.pairwise, 1);
});
test('a reversed scorer fails and names the worst pairs first', () => {
  const r = evaluate(set([[9, 2], [7, 3], [6, 4], [4, 6], [3, 7], [2, 9]]));
  assert.equal(r.pass, false); assert.equal(r.pairwise, 0);
  assert.deepEqual([r.worst[0].a, r.worst[0].b], ['v0', 'v5']);
});
test('too few videos never pass; scorer ties count half; unscored items are skipped', () => {
  assert.equal(evaluate(set([[9, 9], [2, 2]])).pass, false);
  const r = evaluate([{id: 'a', owner: 9, score: 5}, {id: 'b', owner: 2, score: 5}, {id: 'c', owner: 5}]);
  assert.equal(r.n, 2); assert.equal(r.pairwise, 0.5);
});
