'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { greet } = require('./utlis');

const config = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'),
);

console.log(greet('world') + config.suffix);
