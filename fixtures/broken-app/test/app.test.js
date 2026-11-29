'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { greet } = require('../src/utils');

test('greet says hello', () => {
  assert.strictEqual(greet('world'), 'hello, world');
});
