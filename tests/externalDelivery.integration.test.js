const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const mongod = process.env.MONGOD_PATH || (process.platform === 'win32' ? 'C:/Program Files/MongoDB/Server/8.0/bin/mongod.exe' : '/usr/bin/mongod');

test('API externa: HTTP, aislamiento, transacciones, concurrencia y ciclo operativo', { skip: !fs.existsSync(mongod) ? 'Se requiere mongod local o MONGOD_PATH; nunca utiliza una base existente' : false, timeout: 180000 }, async t => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'external-api-isolated-test-secret-000000000000000';
  process.env.EXTERNAL_DELIVERY_API_ENABLED = 'true';
  process.env.CLIENT_URL = 'http://127.0.0.1:5173';
  process.env.AWS_REGION = 'us-east-1';
  process.env.AWS_ACCESS_KEY_ID = 'isolated-test-placeholder';
  process.env.AWS_SECRET_ACCESS_KEY = 'isolated-test-placeholder';
  process.env.AWS_S3_BUCKET_NAME = 'isolated-test-no-network';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  require('ts-node/register/transpile-only');
  const mongoose = require('mongoose');
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const reserve = net.createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const testRoot = path.resolve(__dirname, '.tmp'); fs.mkdirSync(testRoot, { recursive: true });
  const dbpath = fs.mkdtempSync(path.join(testRoot, 'external-api-'));
  const child = spawn(mongod, ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--replSet', 'tpExternalTest', '--oplogSize', '16', '--wiredTigerCacheSizeGB', '0.25', '--wiredTigerEngineConfigString', 'log=(file_max=10MB)', '--setParameter', 'indexBuildMinAvailableDiskSpaceMB=32', '--logpath', path.join(dbpath, 'mongod.log'), '--quiet'], { windowsHide: true, stdio: 'ignore' });
  let server;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      const direct = new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${port}/admin?directConnection=true`, { serverSelectionTimeoutMS: 500 });
      try { await direct.connect(); await direct.db().admin().command({ replSetInitiate: { _id: 'tpExternalTest', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } }); ready = true; break; }
      catch (error) { if (child.exitCode !== null) throw new Error(`mongod finalizo: ${child.exitCode}`); await new Promise(resolve => setTimeout(resolve, 200)); }
      finally { await direct.close(); }
    }
    assert.equal(ready, true, 'mongod temporal inicia');
    await mongoose.connect(`mongodb://127.0.0.1:${port}/tp_external_api_isolated?replicaSet=tpExternalTest`, { serverSelectionTimeoutMS: 20000, autoIndex: false });
    const { ExternalIntegrationModel: Integration, ExternalIntegrationSkuModel: Mapping, ExternalIntegrationDeliveryModel: Result, IntegrationRateLimitModel: Quota } = require('../src/entities/implements/ExternalIntegrationSchema');
    const { VendedorModel: Seller } = require('../src/entities/implements/VendedorSchema');
    const { UserModel: User } = require('../src/entities/implements/UserSchema');
    const { ProductoModel: Product } = require('../src/entities/implements/ProductoSchema');
    const { PedidoModel: Shipping } = require('../src/entities/implements/PedidoSchema');
    const { VentaModel: Sale } = require('../src/entities/implements/VentaSchema');
    const { VentaExternaModel: Package } = require('../src/entities/implements/VentaExternaSchema');
    const { SucursalModel: Branch } = require('../src/entities/implements/SucursalSchema');
    const { CategoriaModel: Category } = require('../src/entities/implements/CategoriaSchema');
    const { generateToken } = require('../src/helpers/jwt');
    const { createVariantKey } = require('../src/utils/variantKey');
    const { hashValue, parseDelivery } = require('../src/utils/externalDeliveryContract');
    const deliveryService = require('../src/services/externalDelivery.service');
    const { ShippingService } = require('../src/services/shipping.service');
    const { SaleService } = require('../src/services/sale.service');
    const { NotificationService } = require('../src/services/notification.service');
    NotificationService.handleShippingStatusChange = async () => undefined;
    const routes = require('../src/routes/externalIntegration.routes');
    const { FinanceStatsAggregateService } = require('../src/services/financeStatsAggregate.service');
    FinanceStatsAggregateService.markDateDirty = async () => undefined;
    for (const name of mongoose.modelNames()) { await mongoose.model(name).createCollection(); }
    await deliveryService.initializeExternalIntegration();
    await Shipping.createIndexes();
    const branch = await Branch.create({ nombre: 'Sucursal aislada', direccion: 'Direccion de prueba', ciudad: 'La Paz', telefono: '70000001' });
    const category = await Category.create({ categoria: 'Pruebas aisladas' });
    const seller = await Seller.create({ nombre: 'Vendedor', apellido: 'Prueba', mail: 'integration@example.invalid', carnet: 12345001, telefono: 70000001, fecha_vigencia: new Date(Date.now() + 86400000 * 30), precio_paquete: 5, comision_porcentual: 10, pago_sucursales: [{ id_sucursal: branch._id, activo: true, entrega_simple: 1, alquiler: 10 }] });
    const other = await Seller.create({ nombre: 'Otro', apellido: 'Prueba', mail: 'other@example.invalid', carnet: 12345002, telefono: 70000002, fecha_vigencia: seller.fecha_vigencia, pago_sucursales: [{ id_sucursal: branch._id, entrega_simple: 1 }] });
    const user = await User.create({ email: seller.mail, password: 'test-placeholder', role: 'seller', vendedor: seller._id });
    const otherUser = await User.create({ email: other.mail, password: 'test-placeholder', role: 'seller', vendedor: other._id });
    const jwt = generateToken(String(user._id), 'seller'), otherJwt = generateToken(String(otherUser._id), 'seller');
    const app = express(); app.use(express.json({ limit: '32kb' })); app.use(cookieParser()); app.use('/integration', routes.externalDeliveryRouter); app.use('/external-integrations', routes.default);
    app.use((error, req, res, next) => res.status(error.type === 'entity.too.large' ? 413 : 400).json({ success: false }));
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (url, method = 'GET', data, credential, extra = {}) => {
      const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...extra }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    };
    let key, integrationId, product, variantKey, stockBody, simpleBody;
    await t.test('creacion de clave y aislamiento administrativo', async () => {
      assert.equal((await request('/external-integrations')).status, 401);
      const created = await request('/external-integrations', 'POST', { name: 'Tienda aislada' }, jwt);
      assert.equal(created.status, 201, JSON.stringify(created.body)); key = created.body.key; integrationId = created.body.integration._id;
      assert.ok(!JSON.stringify(created.body.integration).includes('keyHash'));
      const list = await request('/external-integrations', 'GET', undefined, jwt);
      assert.equal(list.status, 200); assert.ok(!JSON.stringify(list.body).includes(key));
      for (const suffix of ['/mappings', '/activity']) assert.equal((await request(`/external-integrations/${integrationId}${suffix}`, 'GET', undefined, otherJwt)).status, 404);
      assert.equal((await request(`/external-integrations/${integrationId}`, 'PATCH', { active: false }, otherJwt)).status, 404);
      assert.equal((await request('/external-integrations', 'GET', undefined, otherJwt)).body.rows.length, 0);
      const csrf = await request('/external-integrations', 'POST', { name: 'CSRF' }, undefined, { cookie: `token=${jwt}`, origin: 'https://attacker.invalid' });
      assert.equal(csrf.status, 403);
    });
    await t.test('SKU propio y rechazo de producto ajeno', async () => {
      product = await Product.create({ nombre_producto: 'Producto aislado', id_categoria: category._id, id_vendedor: seller._id, sucursales: [{ id_sucursal: branch._id, combinaciones: [{ variantes: { Color: 'Azul' }, stock: 10, precio: 25 }] }] });
      variantKey = createVariantKey(String(product._id), { Color: 'Azul' });
      const mapping = { sku: 'SKU-1', productId: String(product._id), variantKey, branchId: String(branch._id) };
      assert.equal((await request(`/external-integrations/${integrationId}/mappings`, 'PUT', mapping, jwt)).status, 200);
      const foreign = await Product.create({ nombre_producto: 'Ajeno', id_categoria: category._id, id_vendedor: other._id, sucursales: [{ id_sucursal: branch._id, combinaciones: [{ variantes: { Color: 'Rojo' }, stock: 5, precio: 99 }] }] });
      const denied = await request(`/external-integrations/${integrationId}/mappings`, 'PUT', { ...mapping, sku: 'FOREIGN', productId: String(foreign._id), variantKey: createVariantKey(String(foreign._id), { Color: 'Rojo' }) }, jwt);
      assert.equal(denied.status, 400); assert.equal(await Mapping.countDocuments({ sku: 'FOREIGN' }), 0);
      stockBody = { externalOrderId: 'stock-1', type: 'stock', customer: { name: 'Cliente prueba', phone: '+59170000003' }, delivery: { originBranchId: String(branch._id), destinationBranchId: String(branch._id) }, items: [{ sku: 'SKU-1', quantity: 2 }] };
      simpleBody = { ...stockBody, externalOrderId: 'simple-1', type: 'simple', package: { description: 'Caja de prueba', collectionAmount: 50 } }; delete simpleBody.items;
    });
    await t.test('stock concurrente crea un solo pedido y descuenta una vez', async () => {
      const calls = await Promise.all(Array.from({ length: 4 }, () => request('/integration/deliveries', 'POST', stockBody, key)));
      assert.ok(calls.every(r => [200, 201].includes(r.status)), JSON.stringify(calls.map(r => r.body)));
      assert.equal(calls.filter(r => r.status === 201).length, 1);
      assert.equal(new Set(calls.map(r => r.body.shippingId)).size, 1);
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 8);
      assert.equal(await Sale.countDocuments({ pedido: calls[0].body.shippingId }), 1);
      assert.equal((await request('/integration/deliveries', 'POST', { ...stockBody, items: [{ sku: 'SKU-1', quantity: 3 }] }, key)).status, 409);
      const lookup = await request('/integration/deliveries/stock-1', 'GET', undefined, key);
      assert.equal(lookup.body.outcome, 'success'); assert.equal(lookup.body.shippingId, calls[0].body.shippingId);
      const foreignIntegration = await request('/external-integrations', 'POST', { name: 'Otra conexion' }, otherJwt);
      assert.equal((await request('/integration/deliveries/stock-1', 'GET', undefined, foreignIntegration.body.key)).status, 404);
      const sale = await Sale.findOne({ pedido: calls[0].body.shippingId }); assert.equal(sale.utilidad, 5);
    });
    await t.test('simple crea paquete y pedido sin confirmar impresion ni pago', async () => {
      const result = await request('/integration/deliveries', 'POST', simpleBody, key);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      const pkg = await Package.findById(result.body.packageId); const shipping = await Shipping.findById(result.body.shippingId);
      assert.equal(pkg.estado_pedido, 'En Espera'); assert.equal(pkg.esta_pagado, 'no'); assert.notEqual(pkg.qr_impreso, true);
      assert.equal(String(pkg.pedido_ref), result.body.shippingId); assert.equal(String(shipping.simple_package_source_id), result.body.packageId);
      assert.equal(pkg.precio_paquete, 5); assert.equal(pkg.saldo_por_paquete, 50);
      assert.equal((await request('/integration/deliveries', 'POST', simpleBody, key)).body.duplicate, true);
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 8);
    });
    await t.test('edicion y cancelacion operativas conservan inventario y saldo de pedidos pendientes', async () => {
      const result = await Result.findOne({ externalOrderId: 'stock-1' });
      const sale = await Sale.findOne({ pedido: result.shippingId });
      const balance = (await Seller.findById(seller._id)).saldo_pendiente;
      await SaleService.updateSaleById(String(sale._id), { cantidad: 3 });
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 7);
      assert.equal((await Seller.findById(seller._id)).saldo_pendiente, balance);
      await SaleService.updateSaleById(String(sale._id), { cantidad: 2 });
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 8);
      await ShippingService.updateShipping({ estado_pedido: 'Cancelado' }, String(result.shippingId));
      assert.equal((await request('/integration/deliveries/stock-1', 'GET', undefined, key)).body.currentStatus, 'Cancelado');
      assert.equal((await Seller.findById(seller._id)).saldo_pendiente, balance);
    });
    await t.test('fallo intermedio revierte pedido, ventas y stock', async () => {
      const original = Sale.prototype.save;
      Sale.prototype.save = async function () { throw new Error('secret-test-failure-never-expose'); };
      const before = await Shipping.countDocuments();
      const packagesBefore = await Package.countDocuments();
      const productsBefore = await Product.countDocuments();
      try {
        for (const payload of [{ ...stockBody, externalOrderId: 'rollback' }, { ...simpleBody, externalOrderId: 'rollback-simple' }]) {
          const result = await request('/integration/deliveries', 'POST', payload, key);
          assert.equal(result.status, 503); assert.ok(!JSON.stringify(result.body).includes('secret-test-failure'));
          assert.equal(await Shipping.countDocuments(), before);
          assert.equal(await Package.countDocuments(), packagesBefore);
          assert.equal(await Product.countDocuments(), productsBefore);
          assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 8);
          assert.equal(await Result.countDocuments({ externalOrderId: payload.externalOrderId, status: 'success' }), 0);
        }
      } finally { Sale.prototype.save = original; }
    });
    await t.test('competencia por ultimas unidades nunca produce stock negativo', async () => {
      await Product.updateOne({ _id: product._id }, { $set: { 'sucursales.0.combinaciones.0.stock': 1 } });
      const results = await Promise.all(['last-a', 'last-b'].map(externalOrderId => request('/integration/deliveries', 'POST', { ...stockBody, externalOrderId, items: [{ sku: 'SKU-1', quantity: 1 }] }, key)));
      assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 0);
    });
    await t.test('validacion, revocacion, vendedor suspendido y cuotas', async () => {
      assert.equal((await request('/integration/deliveries', 'POST', stockBody, 'invalid')).status, 401);
      assert.equal((await request('/integration/deliveries', 'POST', { ...stockBody, sellerId: String(other._id) }, key)).status, 400);
      assert.equal((await request('/integration/deliveries', 'POST', stockBody, key, { origin: process.env.CLIENT_URL })).status, 403);
      assert.equal((await request('/integration/deliveries', 'POST', { ...stockBody, customer: { name: 'x'.repeat(40000), phone: '+59170000003' } }, key)).status, 413);
      await request(`/external-integrations/${integrationId}`, 'PATCH', { active: false }, jwt);
      assert.equal((await request('/integration/resources', 'GET', undefined, key)).status, 401);
      await request(`/external-integrations/${integrationId}`, 'PATCH', { active: true }, jwt);
      const rotated = await request(`/external-integrations/${integrationId}/regenerate`, 'POST', {}, jwt);
      assert.equal((await request('/integration/resources', 'GET', undefined, key)).status, 401); key = rotated.body.key;
      assert.equal((await request('/integration/resources', 'GET', undefined, key)).status, 200);
      await Seller.updateOne({ _id: seller._id }, { $set: { fecha_vigencia: new Date('2000-01-01') } });
      assert.equal((await request('/integration/resources', 'GET', undefined, key)).status, 403);
      await Seller.updateOne({ _id: seller._id }, { $set: { fecha_vigencia: new Date(Date.now() + 86400000 * 30) } });
      const bucket = Math.floor(Date.now() / 60000); await Quota.updateOne({ _id: `key:${integrationId}:${bucket}` }, { $set: { count: 60, expiresAt: new Date(Date.now() + 120000) } }, { upsert: true });
      const limited = await request('/integration/resources', 'GET', undefined, key, { 'x-forwarded-for': 'new-ip' }); assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '60');
      await Quota.deleteMany({});
    });
    await t.test('eliminacion operativa devuelve stock y reintento no recrea entrega eliminada', async () => {
      const result = await Result.findOne({ externalOrderId: 'stock-1' });
      const beforeBalance = (await Seller.findById(seller._id)).saldo_pendiente;
      await ShippingService.deleteShippingById(String(result.shippingId));
      assert.equal((await Seller.findById(seller._id)).saldo_pendiente, beforeBalance);
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 2);
      const repeat = await request('/integration/deliveries', 'POST', stockBody, key);
      assert.equal(repeat.body.duplicate, true); assert.equal(await Shipping.countDocuments({ _id: result.shippingId }), 0);
      const lookup = await request('/integration/deliveries/stock-1', 'GET', undefined, key); assert.equal(lookup.body.deleted, true);
    });
    await t.test('eliminar una entrega simple anula su paquete y conserva la referencia', async () => {
      const result = await Result.findOne({ externalOrderId: 'simple-1' });
      await ShippingService.deleteShippingById(String(result.shippingId));
      const pkg = await Package.findById(result.packageId);
      assert.equal(pkg.anulado, true); assert.equal(pkg.estado_pedido, 'Cancelado');
      const repeated = await request('/integration/deliveries', 'POST', simpleBody, key);
      assert.equal(repeated.body.duplicate, true); assert.equal(await Shipping.countDocuments({ _id: result.shippingId }), 0);
    });
    await t.test('traslados simples y de stock requieren ruta y aplican tarifa configurada', async () => {
      const destination = await Branch.create({ nombre: 'Destino aislado', direccion: 'Direccion ficticia', ciudad: 'La Paz', telefono: '70000005' });
      await Seller.updateOne({ _id: seller._id }, { $push: { pago_sucursales: { id_sucursal: destination._id, activo: true, entrega_simple: 1, alquiler: 10 } } });
      const route = { originBranchId: String(branch._id), destinationBranchId: String(destination._id) };
      const simple = { ...simpleBody, externalOrderId: 'simple-transfer', delivery: route };
      assert.equal((await request('/integration/deliveries', 'POST', simple, key)).status, 400);
      const { SimplePackageBranchPriceModel } = require('../src/entities/implements/SimplePackageBranchPriceSchema');
      await SimplePackageBranchPriceModel.create({ origen_sucursal: branch._id, destino_sucursal: destination._id, precio: 12 });
      const created = await request('/integration/deliveries', 'POST', simple, key);
      assert.equal(created.status, 201, JSON.stringify(created.body)); assert.equal(created.body.deliveryCharge, 12);
      const pkg = await Package.findById(created.body.packageId); assert.equal(pkg.precio_total, 17);
      const stock = await request('/integration/deliveries', 'POST', { ...stockBody, externalOrderId: 'stock-transfer', delivery: route, items: [{ sku: 'SKU-1', quantity: 1 }] }, key);
      assert.equal(stock.status, 201, JSON.stringify(stock.body)); assert.equal(stock.body.deliveryCharge, 12);
      assert.equal((await Product.findById(product._id)).sucursales[0].combinaciones[0].stock, 1);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect(); child.kill();
    await new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); setTimeout(resolve, 5000).unref(); } });
    // Only this run's generated directory is eligible for recursive cleanup.
    const resolved = path.resolve(dbpath);
    if (resolved.startsWith(testRoot + path.sep) && path.basename(resolved).startsWith('external-api-') && !fs.lstatSync(resolved).isSymbolicLink()) {
      const log = path.join(resolved, 'mongod.log');
      if (fs.existsSync(log)) fs.copyFileSync(log, path.join(testRoot, 'external-api-last-mongod.log'));
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});
