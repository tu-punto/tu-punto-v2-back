import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { VentaExternaModel } from "../entities/implements/VentaExternaSchema";
import { listCourierSettlement, recordCourierCollection, settleCourierOrder, setHistoricalCourierShare } from "../controllers/paqueteriaLiquidacion.controller";
import { PackageEscalationConfigModel } from "../entities/implements/PackageEscalationConfigSchema";
import { PackageEscalationConfigService } from "../services/packageEscalationConfig.service";

const dbName = `codex_courier_test_${new Types.ObjectId().toHexString()}`;
const company = new Types.ObjectId();
const response = () => ({ locals: { auth: { id: "test-user" } }, code: 200, body: null as any, status(code: number) { this.code = code; return this; }, json(body: any) { this.body = body; return this; } });
const invoke = async (handler: any, params: any, body: any = {}) => { const res = response(); await handler({ params, body }, res); return res; };

async function main() {
  await mongoose.connect(`mongodb://127.0.0.1:27017/${dbName}`, { autoIndex: false });
  try {
    const outboundRoute = new Types.ObjectId(); const inboundRoute = new Types.ObjectId();
    const ranges = (price: number) => [{ from: 1, to: 5, small_price: price, large_price: price }, { from: 6, to: 15, small_price: price, large_price: price }, { from: 16, to: null, small_price: price, large_price: price }];
    await PackageEscalationConfigModel.create([{ route: outboundRoute, service_origin: "delivery", ranges: ranges(3) }, { route: inboundRoute, service_origin: "delivery", ranges: ranges(7) }]);
    assert.equal((await PackageEscalationConfigService.getDeliveryPricing({ routeId: String(outboundRoute), packageCount: 1, deliverySpaces: 1 })).total, 3);
    assert.equal((await PackageEscalationConfigService.getDeliveryPricing({ routeId: String(inboundRoute), packageCount: 1, deliverySpaces: 1 })).total, 7, "Los dos sentidos conservan tarifas independientes");
    const order: any = await VentaExternaModel.create({ paqueteria: company, carnet_vendedor: "TEST", vendedor: "TEST", numero_paquete: 1, descripcion_paquete: "TEST", fecha_pedido: new Date(), precio_paquete: 20, precio_total: 20, monto_paga_vendedor: 5, monto_paga_comprador: 15, saldo_cobrar: 15, esta_pagado: "mixto", estado_pedido: "Entregado", delivered: true, paqueteria_pricing_snapshot: { monto_para_tupunto: 5 } });
    const params = { id: String(company), orderId: String(order._id) };
    const seller = { pagador: "vendedor", receptor: "tupunto", monto: 5, clave: "test-seller-00000001" };
    const results = await Promise.all([invoke(recordCourierCollection, params, seller), invoke(recordCourierCollection, params, seller)]);
    assert.ok(results.every((result) => result.code === 200), "Los reintentos del mismo cobro deben ser idempotentes");
    assert.equal((await invoke(recordCourierCollection, params, { ...seller, monto: 4 })).code, 409, "Una referencia no puede reutilizarse para un importe distinto");
    const excess = await invoke(recordCourierCollection, params, { ...seller, clave: "test-seller-00000002" });
    assert.equal(excess.code, 400, "No debe permitirse cobrar dos veces el monto del vendedor");
    const buyer = await invoke(recordCourierCollection, params, { pagador: "comprador", receptor: "paqueteria", monto: 15, clave: "test-buyer-000000001" });
    assert.equal(buyer.code, 200);
    const before = await invoke(listCourierSettlement, { id: String(company) });
    assert.equal(before.body.data[0].saldo, 0);
    assert.equal(before.body.data[0].cobrado_paqueteria, 15);
    const settled = await invoke(settleCourierOrder, params);
    assert.equal(settled.code, 200);
    const again = await invoke(settleCourierOrder, params);
    assert.notEqual(again.code, 200, "No debe permitirse liquidar dos veces");
    const after = await invoke(listCourierSettlement, { id: String(company) });
    assert.equal(after.body.data.length, 0, "El pedido liquidado debe dejar de aparecer");
    const prepaid: any = await VentaExternaModel.create({ paqueteria: company, carnet_vendedor: "TEST", vendedor: "TEST", numero_paquete: 2, descripcion_paquete: "TEST", fecha_pedido: new Date(), precio_paquete: 20, precio_total: 20, monto_paga_vendedor: 20, monto_paga_comprador: 0, saldo_cobrar: 0, esta_pagado: "si", estado_pedido: "En camino", delivered: false, paqueteria_pricing_snapshot: { monto_para_tupunto: 5, fine_amount: 0 } });
    const prepaidParams = { id: String(company), orderId: String(prepaid._id) };
    assert.notEqual((await invoke(settleCourierOrder, prepaidParams)).code, 200, "No se liquida un cobro no registrado");
    assert.equal((await invoke(recordCourierCollection, prepaidParams, { pagador: "vendedor", receptor: "paqueteria", monto: 20, clave: "test-prepaid-00000001" })).code, 200);
    const prepaidList = await invoke(listCourierSettlement, { id: String(company) });
    assert.equal(prepaidList.body.data[0].eligible, true, "Un cobro total por la aliada permite liquidar antes de entregar");
    assert.equal(prepaidList.body.data[0].saldo, 5);
    assert.equal((await invoke(settleCourierOrder, prepaidParams)).code, 200);
    assert.equal((await invoke(recordCourierCollection, prepaidParams, { pagador: "vendedor", receptor: "tupunto", monto: 1, clave: "test-prepaid-00000002" })).code, 404, "No se aceptan cobros después de liquidar");
    const negative: any = await VentaExternaModel.create({ paqueteria: company, carnet_vendedor: "TEST", vendedor: "TEST", numero_paquete: 3, descripcion_paquete: "TEST", fecha_pedido: new Date(), precio_paquete: 20, precio_total: 20, monto_paga_vendedor: 8, monto_paga_comprador: 12, saldo_cobrar: 12, esta_pagado: "mixto", estado_pedido: "Entregado", delivered: true, paqueteria_pricing_snapshot: { monto_para_tupunto: 5 } });
    const negativeParams = { id: String(company), orderId: String(negative._id) };
    assert.equal((await invoke(recordCourierCollection, negativeParams, { pagador: "vendedor", receptor: "tupunto", monto: 8, clave: "test-negative-0000001" })).code, 200);
    assert.equal((await invoke(recordCourierCollection, negativeParams, { pagador: "comprador", receptor: "paqueteria", monto: 12, clave: "test-negative-0000002" })).code, 200);
    const negativeList = await invoke(listCourierSettlement, { id: String(company) });
    assert.equal(negativeList.body.data[0].saldo, -3, "Si Tu Punto cobró Bs. 8 y le corresponden Bs. 5, debe Bs. 3");
    const historic: any = await VentaExternaModel.create({ paqueteria: company, carnet_vendedor: "TEST", vendedor: "TEST", numero_paquete: 4, descripcion_paquete: "TEST", fecha_pedido: new Date(), precio_paquete: 0, precio_total: 0, monto_paga_vendedor: 0, monto_paga_comprador: 0, saldo_cobrar: 0, esta_pagado: "no", estado_pedido: "Entregado", delivered: true });
    const historicParams = { id: String(company), orderId: String(historic._id) };
    assert.notEqual((await invoke(settleCourierOrder, historicParams)).code, 200, "No se inventa la tarifa histórica");
    assert.equal((await invoke(setHistoricalCourierShare, historicParams, { monto: 4 })).code, 200);
    assert.equal((await invoke(setHistoricalCourierShare, historicParams, { monto: 9 })).code, 409, "No se sobrescribe el monto histórico");
    assert.equal((await invoke(settleCourierOrder, historicParams)).code, 200);
    const possibleFine: any = await VentaExternaModel.create({ paqueteria: company, carnet_vendedor: "TEST", vendedor: "TEST", numero_paquete: 5, descripcion_paquete: "TEST", fecha_pedido: new Date(), precio_paquete: 20, precio_total: 20, monto_paga_vendedor: 20, monto_paga_comprador: 0, saldo_cobrar: 0, esta_pagado: "si", estado_pedido: "En camino", delivered: false, paqueteria_pricing_snapshot: { monto_para_tupunto: 5, fine_amount: 2 } });
    const possibleFineParams = { id: String(company), orderId: String(possibleFine._id) };
    assert.equal((await invoke(recordCourierCollection, possibleFineParams, { pagador: "vendedor", receptor: "paqueteria", monto: 20, clave: "test-future-fine-00001" })).code, 200);
    assert.equal((await invoke(settleCourierOrder, possibleFineParams)).code, 409, "No se cierra anticipadamente una entrega con multa posible sin definir su tratamiento");
    console.log("Prueba de cobros, concurrencia y liquidación correcta");
  } finally {
    if (!/^codex_courier_test_[0-9a-f]{24}$/.test(dbName) || mongoose.connection.name !== dbName) throw new Error("La base temporal no coincide; no se elimina");
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
