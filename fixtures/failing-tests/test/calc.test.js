'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { add } = require('../src/calc');

test('add sums two numbers', () => {
  assert.strictEqual(add(2, 3), 5);
});

test('add handles zero', () => {
  assert.strictEqual(add(0, 0), 0);
});
