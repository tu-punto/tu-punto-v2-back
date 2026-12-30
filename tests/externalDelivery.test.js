const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { parseDelivery, fingerprintDelivery, integrationDto, newIntegrationKey, hashValue, pagination } = require('../src/utils/externalDeliveryContract');
const body = () => ({ externalOrderId: 'store:123', type: 'stock', customer: { name: 'Cliente de prueba', phone: '+59170000000' }, delivery: { originBranchId: 'aaaaaaaaaaaaaaaaaaaaaaaa', destinationBranchId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }, items: [{ sku: 'SKU-1', quantity: 1 }] });
test('el contrato normaliza orden de propiedades, lineas repetidas y valores por defecto', () => {
  const a = body(); a.items = [{ sku: 'B', quantity: 1 }, { sku: 'A', quantity: 1 }, { sku: 'B', quantity: 2 }];
  const b = { items: [{ quantity: 3, sku: 'B' }, { quantity: 1, sku: 'A' }], delivery: { destinationBranchId: a.delivery.destinationBranchId, originBranchId: a.delivery.originBranchId }, customer: { phone: a.customer.phone, name: a.customer.name }, type: a.type, externalOrderId: a.externalOrderId };
  assert.equal(fingerprintDelivery(parseDelivery(a)), fingerprintDelivery(parseDelivery(b)));
});
test('rechaza operadores, campos privilegiados, cantidades invalidas y cuerpos ambiguos', () => {
  const edits = [a => a.sellerId = 'other', a => a.customer.name = { $ne: null }, a => a.delivery.originBranchId = { $ne: null }, a => a.items[0].quantity = -1, a => a.items[0].quantity = 0.5, a => a.items[0].quantity = Infinity, a => a.items[0].price = 0, a => a.customer.name = '<x>\n', a => a.externalOrderId = '../../other', a => a.package = {}, a => a.items = Array(51).fill({ sku: 'A', quantity: 1 })];
  for (const edit of edits) { const a = body(); edit(a); assert.throws(() => parseDelivery(a), e => e.code === 'INVALID_REQUEST'); }
  assert.throws(() => parseDelivery(null)); assert.throws(() => pagination({ page: { $gt: 0 } })); assert.throws(() => pagination({ limit: '101' }));
});
test('simple limita el monto a cobrar y no admite confirmacion de pagos', () => {
  const a = body(); a.type = 'simple'; delete a.items; a.package = { description: 'Paquete de prueba' };
  assert.deepEqual(parseDelivery(a).package, { description: 'Paquete de prueba', size: 'estandar', spaces: 1, collectionAmount: 0 });
  a.package.collectionAmount = 0.001; assert.throws(() => parseDelivery(a));
  a.package.collectionAmount = null; assert.throws(() => parseDelivery(a));
  a.package.collectionAmount = 100; a.package.paid = true; assert.throws(() => parseDelivery(a));
});
test('los ejemplos de la guia y las referencias OpenAPI son validos', () => {
  const fs = require('node:fs'), path = require('node:path');
  const guide = fs.readFileSync(path.resolve(__dirname, '../docs/external-delivery-api.md'), 'utf8');
  const payloads = [...guide.matchAll(/```json\s*([\s\S]*?)```/g)].map(match => JSON.parse(match[1])).filter(value => value.type && value.customer);
  assert.equal(payloads.length, 2); payloads.forEach(parseDelivery);
  const contract = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../docs/external-delivery-api.openapi.json'), 'utf8'));
  const check = value => {
    if (!value || typeof value !== 'object') return;
    if (value.$ref) assert.ok(value.$ref.slice(2).split('/').reduce((current, key) => current?.[key], contract), value.$ref);
    Object.values(value).forEach(check);
  };
  check(contract); assert.equal(contract.openapi, '3.0.3');
});
test('las respuestas administrativas nunca contienen hash o secreto persistido', () => {
  const key = newIntegrationKey(); assert.match(key, /^tp_live_[A-Za-z0-9_-]{32}$/);
  const dto = integrationDto({ _id: 'id', name: 'Test', active: true, keyHash: hashValue(key), keyPrefix: key.slice(0, 16) });
  assert.equal(dto.keyHash, undefined); assert.ok(!JSON.stringify(dto).includes(key));
});
