const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { countExternalPickupFines } = require('../src/utils/externalPickupFine');

test('nueva regla: primera multa a los 14 dias y luego cada 7', () => {
  for (const [days, expected] of [[0, 0], [7, 0], [13, 0], [14, 1], [20, 1], [21, 2], [28, 3]]) {
    assert.equal(countExternalPickupFines(days, 14), expected);
  }
});

test('paquetes anteriores conservan la primera multa a los 7 dias', () => {
  for (const [days, expected] of [[0, 0], [6, 0], [7, 1], [13, 1], [14, 2], [21, 3]]) {
    assert.equal(countExternalPickupFines(days), expected);
  }
});
