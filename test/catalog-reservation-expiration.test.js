const test = require('node:test');
const assert = require('node:assert/strict');
const { PedidoModel } = require('../src/entities/implements/PedidoSchema');
const { ProductoModel } = require('../src/entities/implements/ProductoSchema');
const { VentaModel } = require('../src/entities/implements/VentaSchema');
const { CatalogOrderIntegrationService } = require('../src/services/catalogOrderIntegration.service');

test('vencimiento reintenta sin devolver stock dos veces', async () => {
  const originals = {
    claim: PedidoModel.findOneAndUpdate,
    remove: PedidoModel.deleteOne,
    findProduct: ProductoModel.findById,
    updateProduct: ProductoModel.updateOne,
    findSales: VentaModel.find,
  };
  const item = { internalProductId: 'product', internalVariantKey: 'variant', internalBranchId: 'branch', quantity: 2, currentStock: 3 };
  const product = { _id: 'product', sucursales: [{ id_sucursal: 'branch', combinaciones: [{ variantKey: 'variant', stock: 3, catalog_reservations: [{ orderId: 'order', quantity: 2 }] }] }] };
  let deleteAttempts = 0;
  try {
    PedidoModel.findOneAndUpdate = async () => ({ _id: 'internal', catalog_stock_items: [item] });
    VentaModel.find = () => ({ select: () => ({ lean: async () => [] }) });
    PedidoModel.deleteOne = async () => { if (++deleteAttempts === 1) throw new Error('fallo temporal'); return { deletedCount: 1 }; };
    ProductoModel.findById = () => ({ lean: async () => product });
    ProductoModel.updateOne = async () => {
      const combination = product.sucursales[0].combinaciones[0];
      if (combination.catalog_reservations.length) {
        combination.stock += 2;
        combination.catalog_reservations = [];
      }
      return { modifiedCount: 1 };
    };
    await assert.rejects(CatalogOrderIntegrationService.expireOrder('order'), /fallo temporal/);
    const result = await CatalogOrderIntegrationService.expireOrder('order');
    assert.equal(result.status, 'expired');
    assert.equal(product.sucursales[0].combinaciones[0].stock, 5);
  } finally {
    PedidoModel.findOneAndUpdate = originals.claim;
    PedidoModel.deleteOne = originals.remove;
    ProductoModel.findById = originals.findProduct;
    ProductoModel.updateOne = originals.updateProduct;
    VentaModel.find = originals.findSales;
  }
});

test('un pedido entregado no se anula', async () => {
  const claim = PedidoModel.findOneAndUpdate;
  const find = PedidoModel.findOne;
  try {
    PedidoModel.findOneAndUpdate = async () => null;
    PedidoModel.findOne = () => ({ lean: async () => ({ estado_pedido: 'Entregado' }) });
    assert.equal((await CatalogOrderIntegrationService.expireOrder('order')).status, 'delivered');
  } finally {
    PedidoModel.findOneAndUpdate = claim;
    PedidoModel.findOne = find;
  }
});
