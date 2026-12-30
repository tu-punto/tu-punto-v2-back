import crypto from "crypto";
import moment from "moment-timezone";
import { ClientSession, Types } from "mongoose";
import { ExternalIntegrationModel, ExternalIntegrationDeliveryModel, ExternalIntegrationSkuModel, IntegrationRateLimitModel, ExternalIntegrationActivityModel } from "../entities/implements/ExternalIntegrationSchema";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { PedidoModel } from "../entities/implements/PedidoSchema";
import { VentaModel } from "../entities/implements/VentaSchema";
import { VentaExternaModel } from "../entities/implements/VentaExternaSchema";
import { InventoryAuditEventModel } from "../entities/implements/InventoryAuditEventSchema";
import { InventoryAuditMovementModel } from "../entities/implements/InventoryAuditMovementSchema";
import { CounterModel } from "../entities/implements/CounterSchema";
import { sellerHasSystemAccess } from "../helpers/sellerAccess";
import { createVariantKey } from "../utils/variantKey";
import { applySellerCommissionCap } from "../utils/commissionCap";
import { calculateSellerCommission } from "../utils/sellerCommission";
import { DeliveryInput, IntegrationError, fingerprintDelivery } from "../utils/externalDeliveryContract";
import { SimplePackageService } from "./simplePackage.service";
import { ShippingService } from "./shipping.service";
import { OrderGuideService } from "./orderGuide.service";
import { FinanceStatsAggregateService } from "./financeStatsAggregate.service";

const fail = (status: number, code: string, message: string): never => { throw new IntegrationError(status, code, message); };
const round = (value: number) => Math.round(value * 100) / 100;
const attributes = (value: any): Record<string, string> => value instanceof Map ? Object.fromEntries(value) : value || {};
export const enabledBranches = (seller: any, simple = false): string[] => (seller.pago_sucursales || [])
  .filter((row: any) => row.activo !== false && (!simple || Number(row.entrega_simple) > 0))
  .map((row: any) => String(row.id_sucursal?._id || row.id_sucursal));
export const stockBranches = (seller: any): string[] => (seller.pago_sucursales || [])
  .filter((row: any) => row.activo !== false && (Number(row.alquiler || 0) > 0 || Number(row.exhibicion || 0) > 0))
  .map((row: any) => String(row.id_sucursal?._id || row.id_sucursal));

export function assertSellerAccess(seller: any) {
  if (!seller || seller.is_external === true || !sellerHasSystemAccess(seller.fecha_vigencia)) fail(403, "SELLER_UNAVAILABLE", "El vendedor no tiene acceso habilitado");
}

export async function getOwnedVariant(sellerId: string, productId: string, variantKey: string, branchId: string, session?: ClientSession) {
  const product: any = await ProductoModel.findOne({ _id: productId, id_vendedor: sellerId, esTemporal: { $ne: true } }).session(session || null).lean();
  const branchIndex = product?.sucursales?.findIndex((row: any) => String(row.id_sucursal) === branchId) ?? -1;
  const branch = product?.sucursales?.[branchIndex];
  const combinationIndex = branch?.combinaciones?.findIndex((row: any) => (row.variantKey || createVariantKey(productId, attributes(row.variantes))) === variantKey && row.hidden_for_sellers !== true) ?? -1;
  if (!product || branchIndex < 0 || combinationIndex < 0) return fail(400, "INVALID_MAPPING", "Producto, variante o sucursal no disponibles para este vendedor");
  return { product, branchIndex, combinationIndex, combination: branch.combinaciones[combinationIndex] };
}

// Fixed windows are persisted, so rotating app instances cannot reset the quota.
export async function consumeIntegrationQuota(scope: string, maximum: number) {
  const bucket = Math.floor(Date.now() / 60000);
  const id = `${scope}:${bucket}`;
  let row;
  try {
    row = await IntegrationRateLimitModel.findOneAndUpdate({ _id: id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 2) * 60000) } }, { new: true, upsert: true }).lean();
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    row = await IntegrationRateLimitModel.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } }, { new: true }).lean();
  }
  if (!row || row.count > maximum) fail(429, "RATE_LIMITED", "Limite de solicitudes alcanzado; reintenta mas tarde");
}

export async function initializeExternalIntegration() {
  if (process.env.EXTERNAL_DELIVERY_API_ENABLED !== "true") return;
  const topology = await ExternalIntegrationModel.db.db!.admin().command({ hello: 1 });
  if (!topology.setName && topology.msg !== "isdbgrid") fail(503, "TRANSACTIONS_REQUIRED", "La API requiere MongoDB replica set o cluster con transacciones");
  for (const model of [ExternalIntegrationModel, ExternalIntegrationDeliveryModel, ExternalIntegrationSkuModel, IntegrationRateLimitModel, ExternalIntegrationActivityModel, CounterModel]) {
    await model.createIndexes();
  }
  // Reconcile the existing global guide counter without ever decreasing it.
  const order: any = await PedidoModel.findOne({ guia_sequence: { $gt: 0 } }).sort({ guia_sequence: -1 }).select("guia_sequence").lean();
  const pkg: any = await VentaExternaModel.findOne({ guia_sequence: { $gt: 0 } }).sort({ guia_sequence: -1 }).select("guia_sequence").lean();
  await CounterModel.updateOne({ key: "order_guide" }, { $max: { value: Math.max(Number(order?.guia_sequence || 0), Number(pkg?.guia_sequence || 0)) } }, { upsert: true });
}

export async function getDeliveryResult(integrationId: any, externalOrderId: string) {
  const row: any = await ExternalIntegrationDeliveryModel.findOne({ integrationId, externalOrderId }).lean();
  if (!row) return fail(404, "ORDER_NOT_FOUND", "Referencia externa no encontrada");
  if (row.status !== "success") return { externalOrderId, outcome: "failed", error: { code: row.errorCode || "LEGACY_FAILURE", message: row.error || "La solicitud fallo" } };
  // Legacy results have no snapshot; never reconstruct missing business data.
  const result = row.response || { externalOrderId, type: row.type, shippingId: String(row.shippingId || ""), ...(row.packageId ? { packageId: String(row.packageId) } : {}) };
  const shipping: any = row.shippingId ? await PedidoModel.findById(row.shippingId).select("estado_pedido").lean() : null;
  return { ...result, outcome: "success", currentStatus: shipping?.estado_pedido || null, deleted: !shipping };
}

async function createStock(input: DeliveryInput, integration: any, seller: any, session: ClientSession) {
  const { originBranchId, destinationBranchId } = input.delivery;
  const rows = [];
  const usedVariants = new Set<string>();
  for (const item of input.items!) {
    const mapping: any = await ExternalIntegrationSkuModel.findOne({ integrationId: integration._id, sku: item.sku }).session(session).lean();
    if (!mapping || String(mapping.branchId) !== originBranchId) fail(400, "UNKNOWN_SKU", "SKU no configurado para la sucursal de origen");
    const resolved = await getOwnedVariant(String(seller._id), String(mapping.productId), mapping.variantKey, originBranchId, session);
    const key = `${mapping.productId}:${mapping.variantKey}`;
    // Different external aliases for one variant are ambiguous for commissions.
    if (usedVariants.has(key)) fail(400, "DUPLICATE_VARIANT", "Usa un unico SKU por variante en cada pedido");
    usedVariants.add(key);
    if (Number(resolved.combination.stock) < item.quantity) fail(409, "INSUFFICIENT_STOCK", "Stock insuficiente");
    const price = Number(resolved.combination.precio);
    if (!Number.isFinite(price) || price < 0) fail(409, "PRICE_UNAVAILABLE", "Precio de producto no disponible");
    rows.push({ ...resolved, item, mapping, price });
  }
  let route;
  try { route = await SimplePackageService.resolveBranchRoutePricing(originBranchId, destinationBranchId); }
  catch { return fail(400, "ROUTE_UNAVAILABLE", "Ruta sin tarifa configurada"); }
  const shipping = new PedidoModel({
    cliente: input.customer.name, telefono_cliente: input.customer.phone,
    lugar_origen: originBranchId, sucursal: destinationBranchId, tipo_destino: "sucursal", lugar_entrega: route.destinationBranchName || "Sucursal",
    estado_pedido: "En Espera", esta_pagado: "no", pagado_al_vendedor: false, costo_delivery: 0, cargo_delivery: route.precio_entre_sucursal,
    observaciones: `Integracion externa: ${input.externalOrderId}`, origen_pedido: "interno", external_integration_id: integration._id, buyer_tracking_code: crypto.randomBytes(24).toString("hex"),
  });
  await ShippingService.prepareShippingForCreation(shipping);
  await OrderGuideService.assignOrderGuide(shipping, session);
  await shipping.save({ session });
  for (const row of rows) {
    const { product, combination, branchIndex, combinationIndex, mapping, item, price } = row;
    const stockBefore = Number(combination.stock);
    const stockPath = `sucursales.${branchIndex}.combinaciones.${combinationIndex}.stock`;
    const basePath = `sucursales.${branchIndex}.combinaciones.${combinationIndex}`;
    const changed = await ProductoModel.updateOne({ _id: product._id, id_vendedor: seller._id, [stockPath]: { $gte: item.quantity } }, {
      $inc: { [stockPath]: -item.quantity },
      $set: { [`${basePath}.variantKey`]: mapping.variantKey },
      $push: { [`${basePath}.internal_reservations`]: { orderId: String(shipping._id), quantity: item.quantity, createdAt: new Date() } },
    }, { session });
    if (changed.modifiedCount !== 1) fail(409, "INSUFFICIENT_STOCK", "Stock insuficiente");
    const sale = new VentaModel({
      producto: product._id, pedido: shipping._id, vendedor: seller._id, sucursal: originBranchId,
      cantidad: item.quantity, precio_unitario: price, precio_original: price,
      utilidad: applySellerCommissionCap(seller._id, round(calculateSellerCommission(seller, originBranchId, price * item.quantity))),
      comision: applySellerCommissionCap(seller._id, round(calculateSellerCommission(seller, originBranchId, price * item.quantity))),
      variantKey: mapping.variantKey, variantes: attributes(combination.variantes), nombre_variante: product.nombre_producto, quien_paga_delivery: "comprador",
    });
    await sale.save({ session });
    (shipping as any).venta.push(sale._id);
    await VendedorModel.updateOne({ _id: seller._id }, { $addToSet: { venta: sale._id } }, { session });
    const event = new InventoryAuditEventModel({ event_type: "sale_registered", source_module: "integration.delivery", source_id: String(sale._id), seller_id: seller._id, branch_id: originBranchId, actor_role: "integration", correlation_id: String(integration._id), movement_count: 1 });
    await event.save({ session });
    await new InventoryAuditMovementModel({ event_id: event._id, event_type: "sale_registered", source_module: "integration.delivery", source_id: String(sale._id), correlation_id: String(integration._id), product_id: product._id, product_name_snapshot: product.nombre_producto, variant_key: mapping.variantKey, variant_attributes_snapshot: attributes(combination.variantes), seller_id: seller._id, branch_id: originBranchId, stock_before: stockBefore, stock_delta: -item.quantity, stock_after: stockBefore - item.quantity, movement_direction: "out" }).save({ session });
  }
  await shipping.save({ session });
  return { shipping, packageId: undefined as string | undefined };
}

async function createSimple(input: DeliveryInput, integration: any, seller: any, session: ClientSession) {
  const monthStart = moment().tz("America/La_Paz").startOf("month").toDate();
  const filter = { id_vendedor: seller._id, service_origin: "simple_package" };
  const monthlyPackageCount = await VentaExternaModel.countDocuments({ ...filter, fecha_pedido: { $gte: monthStart } }).session(session);
  const last: any = await VentaExternaModel.findOne(filter).sort({ numero_paquete: -1 }).select("numero_paquete").session(session).lean();
  let record;
  try {
    record = await SimplePackageService.buildPackageRecord({ seller, sellerId: String(seller._id), originBranchId: input.delivery.originBranchId, index: 0, packageNumber: Number(last?.numero_paquete || 0) + 1, monthlyPackageCount,
      row: { comprador: input.customer.name, telefono_comprador: input.customer.phone, descripcion_paquete: input.package!.description, destino_sucursal_id: input.delivery.destinationBranchId, package_size: input.package!.size, delivery_spaces: input.package!.spaces, saldo_por_paquete: input.package!.collectionAmount },
    });
  } catch { return fail(400, "SIMPLE_SERVICE_UNAVAILABLE", "Servicio simple o tarifa no disponibles para esta ruta; revisa la configuracion del vendedor"); }
  const pkg = new VentaExternaModel(record);
  const shipping = new PedidoModel({ ...SimplePackageService.buildShippingPayload(pkg), estado_pedido: "En Espera", external_integration_id: integration._id, public_tracking_received_at: undefined, observaciones: `Integracion externa: ${input.externalOrderId}`, buyer_tracking_code: crypto.randomBytes(24).toString("hex") });
  await ShippingService.prepareShippingForCreation(shipping);
  await OrderGuideService.assignOrderGuide(shipping, session);
  // A temporary product keeps the existing operational sale/edit/delete flow.
  const category = await ProductoModel.db.collection("Categoria").findOne({}, { session, projection: { _id: 1 } });
  if (!category) fail(503, "SETUP_REQUIRED", "Configuracion operativa incompleta; contacta a administracion");
  const temporary = new ProductoModel({ nombre_producto: input.package!.description, id_vendedor: seller._id, id_categoria: category!._id, categoria: category!._id, esTemporal: true, sucursales: [{ id_sucursal: input.delivery.originBranchId, combinaciones: [{ variantes: { Variante: "Temporal" }, precio: input.package!.collectionAmount, stock: 1 }] }] });
  await temporary.save({ session });
  const sale = new VentaModel({ ...SimplePackageService.buildSalePayload(pkg), producto: temporary._id, pedido: shipping._id, vendedor: seller._id, comision: applySellerCommissionCap(seller._id, round(calculateSellerCommission(seller, input.delivery.originBranchId, input.package!.collectionAmount))) });
  await sale.save({ session });
  (shipping as any).venta = [sale._id];
  await shipping.save({ session });
  await VendedorModel.updateOne({ _id: seller._id }, { $addToSet: { venta: sale._id } }, { session });
  pkg.set({ is_external: true, pedido_ref: shipping._id, estado_pedido: "En Espera", seller_debt_applied: true, numero_guia: (shipping as any).numero_guia, guia_sequence: (shipping as any).guia_sequence });
  await pkg.save({ session });
  return { shipping, packageId: String(pkg._id) };
}

export async function createExternalDelivery(integration: any, input: DeliveryInput) {
  const fingerprint = fingerprintDelivery(input);
  const identity = { integrationId: integration._id, externalOrderId: input.externalOrderId };
  const session = await ExternalIntegrationModel.db.startSession();
  let result: any;
  let duplicate = false;
  try {
    await session.withTransaction(async () => {
      // This write serializes requests with key revocation and this seller's
      // other external creates. The second request retries with a fresh snapshot.
      const active = await ExternalIntegrationModel.findOneAndUpdate({ _id: integration._id, active: true, keyHash: integration.keyHash }, { $set: { lastUsedAt: new Date() } }, { new: true, session });
      if (!active) fail(401, "INVALID_API_KEY", "Clave invalida o desactivada");
      const seller: any = await VendedorModel.findOneAndUpdate({ _id: integration.sellerId }, { $inc: { external_api_revision: 1 } }, { new: true, session }).lean();
      assertSellerAccess(seller);
      const previous: any = await ExternalIntegrationDeliveryModel.findOne(identity).session(session).lean();
      if (previous?.status === "success") {
        if (previous.fingerprint !== fingerprint) fail(409, "ORDER_CONFLICT", "externalOrderId ya fue usado con datos distintos");
        result = previous.response || { externalOrderId: input.externalOrderId, shippingId: String(previous.shippingId), ...(previous.packageId ? { packageId: String(previous.packageId) } : {}) };
        duplicate = true; return;
      }
      if (previous && previous.fingerprint !== fingerprint) fail(409, "ORDER_CONFLICT", "La referencia tiene otro contenido; usa una nueva referencia");
      const allowed = enabledBranches(seller, input.type === "simple");
      if (!allowed.includes(input.delivery.originBranchId) || !allowed.includes(input.delivery.destinationBranchId)) fail(403, "BRANCH_NOT_ALLOWED", "La ruta no esta habilitada para este vendedor");
      if (input.type === "stock" && !stockBranches(seller).includes(input.delivery.originBranchId)) fail(403, "STOCK_SERVICE_UNAVAILABLE", "El vendedor no tiene servicio de stock habilitado en origen");
      const branchCount = await SucursalModel.countDocuments({ _id: { $in: [...new Set(Object.values(input.delivery))] } }).session(session);
      if (branchCount !== new Set(Object.values(input.delivery)).size) fail(400, "ROUTE_UNAVAILABLE", "Sucursal no disponible");
      const created = input.type === "stock" ? await createStock(input, integration, seller, session) : await createSimple(input, integration, seller, session);
      const shipping: any = created.shipping;
      result = { externalOrderId: input.externalOrderId, type: input.type, shippingId: String(shipping._id), ...(created.packageId ? { packageId: created.packageId } : {}), status: shipping.estado_pedido, guide: shipping.numero_guia, trackingCode: shipping.buyer_tracking_code, currency: "BOB", deliveryCharge: shipping.cargo_delivery };
      await ExternalIntegrationDeliveryModel.updateOne(identity, { $set: { fingerprint, type: input.type, shippingId: shipping._id, packageId: created.packageId, response: result, status: "success", error: "", errorCode: "" } }, { upsert: true, session });
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
  } catch (error: any) {
    // Only persist known business failures after an aborted transaction. Unknown
    // commit outcomes must be recovered by retry/query, never recorded as failed.
    if (error instanceof IntegrationError && ![401, 409].includes(error.status)) {
      await ExternalIntegrationDeliveryModel.updateOne(identity, { $setOnInsert: { fingerprint, type: input.type, status: "failed", error: error.message, errorCode: error.code } }, { upsert: true }).catch(() => undefined);
    }
    if (error?.code === 20 || error?.codeName === "IllegalOperation") fail(503, "TRANSACTIONS_REQUIRED", "La API requiere MongoDB con transacciones habilitadas");
    if (error?.code === 11000) fail(409, "ORDER_BUSY", "Referencia en proceso; consulta el resultado y reintenta con los mismos datos");
    throw error;
  } finally { await session.endSession(); }
  if (!duplicate) {
    // Aggregates are repairable; no message/payment is sent by this adapter.
    await FinanceStatsAggregateService.markDateDirty(new Date()).catch(() => undefined);
  }
  return { ...result, duplicate };
}
