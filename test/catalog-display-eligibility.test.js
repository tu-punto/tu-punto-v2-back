const test = require('node:test');
const assert = require('node:assert/strict');
const dayjs = require('dayjs');
const { isCatalogSellerEligible } = require('../src/utils/catalogSellerEligibility');
const { formatCatalogProductName, resolveCatalogSaleName } = require('../src/utils/catalogProductName');

test('catalogo excluye vendedores que declinaron aunque su vigencia siga activa', () => {
  const seller = { fecha_vigencia: dayjs().add(10, 'day').toDate(), comision_porcentual: 10 };
  assert.equal(isCatalogSellerEligible(seller), true);
  assert.equal(isCatalogSellerEligible({ ...seller, declinacion_servicio_fecha: dayjs().toDate() }), false);
});

test('recupera la variante de pedidos anteriores si la venta no guardo atributos', () => {
  assert.equal(resolveCatalogSaleName({
    nombre_variante: 'Lámpara', variantKey: 'led', variantes: {},
    producto: { nombre_producto: 'Lámpara', sucursales: [{ combinaciones: [
      { variantKey: 'led', variantes: { Color: 'Blanco', Tipo: 'LED' } },
    ] }] },
  }), 'Lámpara - Blanco / LED');
});

test('catalogo conserva la ventana de renovacion y la comision obligatoria', () => {
  assert.equal(isCatalogSellerEligible({ fecha_vigencia: dayjs().subtract(5, 'day').toDate(), comision_fija: 1 }), true);
  assert.equal(isCatalogSellerEligible({ fecha_vigencia: dayjs().subtract(30, 'day').toDate(), comision_fija: 1 }), false);
  assert.equal(isCatalogSellerEligible({ fecha_vigencia: dayjs().add(10, 'day').toDate() }), false);
});

test('nombre completo reconstruido para ventas antiguas y nuevas sin duplicar el producto', () => {
  assert.equal(formatCatalogProductName('Libro Coloreable', { diseño: 'This or That', material: 'Cartulina' }), 'Libro Coloreable - This or That / Cartulina');
  assert.equal(formatCatalogProductName('Lampara', { tipo: 'De mesa', color: 'Blanco' }, 'Lampara'), 'Lampara - De mesa / Blanco');
  assert.equal(formatCatalogProductName('Lampara', new Map([['tipo', 'LED']]), 'Lampara'), 'Lampara - LED');
  assert.equal(formatCatalogProductName('Lampara', null, 'Lampara - LED'), 'Lampara - LED');
  assert.equal(formatCatalogProductName('Lampara', {}, 'Lampara'), 'Lampara');
});
