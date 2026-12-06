const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { sellerToolEnabled, toolPrice, validateToolPrices, buildToolCharges } = require('../src/services/sellerTools.service');

test('la activación exige respuesta nueva y conserva los permisos previos hasta entonces', () => {
  const seller = { can_access_seller_dashboard: true, seller_tools_offer_version: 0 };
  assert.equal(sellerToolEnabled(seller, { version: 0 }, 'dashboard'), true);
  assert.equal(sellerToolEnabled(seller, { enabled: true, version: 1 }, 'dashboard'), false);
  assert.equal(sellerToolEnabled({ ...seller, seller_tools_offer_version: 1 }, { version: 1 }, 'dashboard'), true);
  assert.equal(sellerToolEnabled(seller, { enabled: false, version: 1 }, 'dashboard'), false);
});

test('solo las herramientas habilitadas y aceptadas generan cargos, con descuento por periodo', () => {
  const config = { version: 2, prices: { dashboard: 20, inventory: 10, alerts: 5 } };
  const seller = { seller_tools_offer_version: 2, can_access_seller_dashboard: true, can_access_personal_inventory: true, can_access_stock_alerts: false, seller_tools_prices: { inventory: 8 } };
  assert.deepEqual(buildToolCharges(seller, config, 25), [
    { key: 'dashboard', name: 'Mi Dashboard', total: 15 },
    { key: 'inventory', name: 'Mi inventario', total: 6 },
  ]);
  assert.deepEqual(buildToolCharges({ ...seller, seller_tools_offer_version: 1 }, config), []);
});

test('alertas anteriores a la oferta y elección posterior', () => {
  assert.equal(sellerToolEnabled({}, { version: 0 }, 'alerts'), true);
  assert.equal(sellerToolEnabled({}, { version: 1 }, 'alerts'), false);
  assert.equal(sellerToolEnabled({ seller_tools_offer_version: 1, can_access_stock_alerts: true }, { version: 1 }, 'alerts'), true);
});

test('precio particular, precio cero y predeterminado', () => {
  const config = { prices: { dashboard: 12, inventory: 5, alerts: 3 } };
  assert.equal(toolPrice({ seller_tools_prices: { dashboard: 0 } }, config, 'dashboard'), 0);
  assert.equal(toolPrice({ seller_tools_prices: { dashboard: null } }, config, 'dashboard'), 12);
  assert.equal(toolPrice({ seller_tools_prices: { dashboard: 8 } }, config, 'dashboard'), 8);
  assert.throws(() => validateToolPrices({ dashboard: -1, inventory: 0, alerts: 0 }), /Precio/);
  assert.deepEqual(validateToolPrices({}, true), { dashboard: null, inventory: null, alerts: null });
});
