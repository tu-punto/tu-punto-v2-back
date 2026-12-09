const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');

test('alta y renovaciones concurrentes conservan una deuda y un cargo por herramienta', { skip: process.env.RUN_SELLER_TOOLS_REPLICA_TEST !== '1' }, async () => {
  const mongoose = require('mongoose');
  await mongoose.connect('mongodb://127.0.0.1:29173/tp_seller_tools_isolated_test?replicaSet=tpTest&serverSelectionTimeoutMS=10000');
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, 'tpTest');
    const { SellerToolsConfigModel } = require('../src/entities/implements/SellerToolsConfigSchema');
    const { VendedorModel } = require('../src/entities/implements/VendedorSchema');
    const { FlujoFinancieroModel } = require('../src/entities/implements/FlujoFinancieroSchema');
    const { SellerService } = require('../src/services/seller.service');
    const { respondOffer } = require('../src/controllers/sellerTools.controller');
    await SellerToolsConfigModel.create({ key: 'global', enabled: true, version: 1, prices: { dashboard: 20, inventory: 10, alerts: 5 } });
    const pending = await VendedorModel.create({ nombre: 'Oferta', apellido: 'Prueba', carnet: 12345679, telefono: 70000001,
      mail: 'offer-isolated@example.invalid', fecha_vigencia: new Date(Date.now() + 86400000 * 5) });
    const response = () => ({ locals: { auth: { sellerId: String(pending._id) } }, statusCode: 200,
      status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } });
    const selections = { dashboard: true, inventory: false, alerts: true };
    const stale = response();
    await respondOffer({ body: { version: 1, choices: selections, prices: { dashboard: 19, inventory: 10, alerts: 5 } } }, stale);
    assert.equal(stale.statusCode, 409);
    assert.equal((await VendedorModel.findById(pending._id).lean()).seller_tools_offer_version, 0);
    const accepted = response();
    await respondOffer({ body: { version: 1, choices: selections, prices: { dashboard: 20, inventory: 10, alerts: 5 } } }, accepted);
    assert.equal(accepted.statusCode, 200);
    const afterAcceptance = await VendedorModel.findById(pending._id).lean();
    assert.equal(afterAcceptance.seller_tools_offer_version, 1);
    assert.equal(afterAcceptance.can_access_seller_dashboard, true);
    assert.equal(afterAcceptance.can_access_personal_inventory, false);
    assert.equal(afterAcceptance.can_access_stock_alerts, true);
    const seller = await SellerService.registerSeller({
      nombre: 'Prueba', apellido: 'Aislada', carnet: 12345678, telefono: 70000000,
      mail: 'seller-tools-isolated@example.invalid', fecha_vigencia: new Date(Date.now() + 86400000 * 5),
      pago_sucursales: [], esDeuda: true, can_access_seller_dashboard: true,
      can_access_personal_inventory: true, seller_tools_prices: { inventory: 8 },
    });
    let stored = await VendedorModel.findById(seller._id).lean();
    assert.equal(stored.deuda, 28);
    const initial = await FlujoFinancieroModel.find({ id_vendedor: seller._id, monto: { $gt: 0 } }).lean();
    assert.equal(initial.length, 2);
    assert.ok(initial.every(item => !item.id_sucursal));
    assert.equal(initial.reduce((sum, item) => sum + item.monto, 0), 28);

    const results = await Promise.allSettled([
      SellerService.renewSeller(String(seller._id), { pago_sucursales: [], esDeuda: true, meses_renovacion: 1 }),
      SellerService.renewSeller(String(seller._id), { pago_sucursales: [], esDeuda: true, meses_renovacion: 1 }),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    stored = await VendedorModel.findById(seller._id).lean();
    assert.equal(stored.deuda, 56);
    const charges = await FlujoFinancieroModel.find({ id_vendedor: seller._id, monto: { $gt: 0 } }).lean();
    assert.equal(charges.length, 4);
    assert.equal(charges.reduce((sum, item) => sum + item.monto, 0), 56);
  } finally { await mongoose.disconnect(); }
});
