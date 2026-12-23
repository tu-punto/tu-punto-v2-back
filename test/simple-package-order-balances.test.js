const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AWS_REGION ||= 'us-east-1';
const { SimplePackageRepository } = require('../src/repositories/simplePackage.repository');
const { SimplePackageService } = require('../src/services/simplePackage.service');
const { ShippingService } = require('../src/services/shipping.service');
const { TrackingFreezeService } = require('../src/services/trackingFreeze.service');
const { SellerRepository } = require('../src/repositories/seller.repository');
const { SimplePackageBranchPriceRepository } = require('../src/repositories/simplePackageBranchPrice.repository');
const { PackageEscalationConfigService } = require('../src/services/packageEscalationConfig.service');

test('creating an order keeps the saved package balance and delivery price', async () => {
  const originals = {
    get: SimplePackageRepository.getSimplePackagesByIDs,
    update: SimplePackageRepository.updateSimplePackageByID,
    register: ShippingService.registerShipping,
    process: ShippingService.processSalesForShipping,
    freeze: TrackingFreezeService.getFreezeFieldsForOrder,
  };
  const row = {
    _id: 'package-1', id_vendedor: 'seller-1', origen_sucursal: 'branch-a',
    destino_sucursal: 'branch-b', saldo_por_paquete: 80, precio_entre_sucursal: 5,
    precio_paquete: 10, precio_total: 15, amortizacion_vendedor: 4, deuda_comprador: 11,
    descripcion_paquete: 'Paquete de prueba', telefono_comprador: '70000000',
  };
  let shippingPayload;
  let salePayload;
  let sourcePatch;
  try {
    SimplePackageRepository.getSimplePackagesByIDs = async () => [row];
    SimplePackageRepository.updateSimplePackageByID = async (_id, patch) => { sourcePatch = patch; return { ...row, ...patch }; };
    TrackingFreezeService.getFreezeFieldsForOrder = async () => ({});
    ShippingService.registerShipping = async (payload) => { shippingPayload = payload; return { _id: 'shipping-1', estado_pedido: 'PARA ENVIAR A OTRA SUCURSAL' }; };
    ShippingService.processSalesForShipping = async (_id, sales) => { [salePayload] = sales; };

    await SimplePackageService.createSimplePackageOrders({ packageIds: ['package-1'], role: 'superadmin', paymentMethod: '', skipGuideNotification: true });
    assert.equal(shippingPayload.cargo_delivery, 5);
    assert.equal(shippingPayload.productos_temporales[0].precio_unitario, 80);
    assert.equal(salePayload.precio_unitario, 80);
    assert.equal(sourcePatch.saldo_por_paquete, undefined);
    assert.equal(sourcePatch.amortizacion_vendedor, undefined);
    assert.equal(sourcePatch.deuda_comprador, undefined);
  } finally {
    SimplePackageRepository.getSimplePackagesByIDs = originals.get;
    SimplePackageRepository.updateSimplePackageByID = originals.update;
    ShippingService.registerShipping = originals.register;
    ShippingService.processSalesForShipping = originals.process;
    TrackingFreezeService.getFreezeFieldsForOrder = originals.freeze;
  }
});

test('editing delivery preserves the stored package price and seller and package balances', async () => {
  const original = {
    get: SimplePackageRepository.getSimplePackageByID,
    update: SimplePackageRepository.updateSimplePackageByID,
    seller: SellerRepository.findById,
    route: SimplePackageBranchPriceRepository.findPriceByRoute,
    size: PackageEscalationConfigService.resolvePackageSizeBySpaces,
    delivery: PackageEscalationConfigService.getDeliveryPricing,
  };
  const sellerId = '111111111111111111111111';
  const origin = '222222222222222222222222';
  const destination = '333333333333333333333333';
  const row = { _id: '444444444444444444444444', id_vendedor: sellerId, origen_sucursal: origin,
    destino_sucursal: destination, package_size: 'estandar', delivery_spaces: 1,
    precio_paquete: 10, precio_paquete_unitario: 10, precio_entre_sucursal: 5,
    precio_total: 15, saldo_por_paquete: 80, amortizacion_vendedor: 4,
    deuda_comprador: 11, estado_pedido: 'En Espera' };
  let saved;
  try {
    SimplePackageRepository.getSimplePackageByID = async () => row;
    SimplePackageRepository.updateSimplePackageByID = async (_id, patch) => { saved = patch; return { ...row, ...patch }; };
    SellerRepository.findById = async () => ({ precio_paquete: 0, pago_sucursales: [origin, destination].map((id) => ({ id_sucursal: id, entrega_simple: 1, activo: true })) });
    SimplePackageBranchPriceRepository.findPriceByRoute = async () => ({ _id: 'route', precio: 5 });
    PackageEscalationConfigService.resolvePackageSizeBySpaces = async () => 'estandar';
    PackageEscalationConfigService.getDeliveryPricing = async () => ({ total: 20 });
    await SimplePackageService.updateSimplePackageByID({ id: row._id, role: 'operator', payload: { precio_entre_sucursal: 6 } });
    assert.equal(saved.precio_paquete, 10);
    assert.equal(saved.precio_entre_sucursal, 6);
    assert.equal(saved.saldo_por_paquete, 80);
    assert.equal(saved.amortizacion_vendedor, 4);
    assert.equal(saved.deuda_comprador, 12);
    assert.equal(saved.saldo_cobrar, 92);
  } finally {
    SimplePackageRepository.getSimplePackageByID = original.get;
    SimplePackageRepository.updateSimplePackageByID = original.update;
    SellerRepository.findById = original.seller;
    SimplePackageBranchPriceRepository.findPriceByRoute = original.route;
    PackageEscalationConfigService.resolvePackageSizeBySpaces = original.size;
    PackageEscalationConfigService.getDeliveryPricing = original.delivery;
  }
});
