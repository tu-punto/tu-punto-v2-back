import { formatCatalogProductName } from "../utils/catalogProductName";
import { Types } from "mongoose";
import { PedidoModel } from "../entities/implements/PedidoSchema";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { CounterModel } from "../entities/implements/CounterSchema";
import { VentaModel } from "../entities/implements/VentaSchema";
import { SaleRepository } from "../repositories/sale.repository";
import { isCatalogSellerEligible } from "../utils/catalogSellerEligibility";
import { createVariantKey } from "../utils/variantKey";
import { InventoryAuditService } from "./inventoryAudit.service";

const READY_FOR_PICKUP_STATUS = "LISTO PARA RECOGER";

type CatalogOrderItem = {
  name: string;
  quantity: number;
  unitPrice: number;
  internalSellerId: string;
  internalProductId: string;
  internalVariantKey: string;
};

type CatalogOrderPayload = {
  orderId: string;
  customer: {
    name: string;
    phone?: string;
    ci?: string;
  };
  delivery: {
    method: "PICKUP" | "DELIVERY";
    internalBranchId?: string;
    pickupSlot?: string;
    address?: string;
    reference?: string;
  };
  currency: string;
  total: number;
  createdAt?: string;
  items: CatalogOrderItem[];
};

const text = (value: unknown) => String(value ?? "").trim();

type ReservedStockItem = {
  internalProductId: string;
  internalVariantKey: string;
  internalBranchId: string;
  quantity: number;
  currentStock: number;
  productNameSnapshot?: string;
  variantLabelSnapshot?: string;
  variantAttributesSnapshot?: Record<string, string>;
  sellerId?: string;
};

const findCombination = (
  product: any,
  variantKey: string,
  preferredBranchId?: string,
  minimumStock = 0
) => {
  const branches = [...(product?.sucursales || [])].sort((a: any, b: any) => {
    if (!preferredBranchId) return 0;
    return String(a?.id_sucursal) === preferredBranchId
      ? -1
      : String(b?.id_sucursal) === preferredBranchId
        ? 1
        : 0;
  });

  for (const branch of branches) {
    if (preferredBranchId && String(branch?.id_sucursal) !== preferredBranchId) continue;
    const branchIndex = (product.sucursales || []).indexOf(branch);
    const combinationIndex = (branch?.combinaciones || []).findIndex((combination: any) => {
      const resolvedKey =
        text(combination?.variantKey) ||
        createVariantKey(String(product._id), combination?.variantes);
      return resolvedKey === variantKey && Number(combination?.stock || 0) >= minimumStock;
    });
    if (combinationIndex >= 0) {
      return { branchIndex, combinationIndex, branchId: String(branch.id_sucursal) };
    }
  }
  return null;
};

const reserveItemStock = async (
  orderId: string,
  item: CatalogOrderItem,
  preferredBranchId?: string
): Promise<ReservedStockItem> => {
  const productId = text(item.internalProductId);
  const variantKey = text(item.internalVariantKey);
  const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
  if (!Types.ObjectId.isValid(productId) || !variantKey) {
    throw new Error(`Producto sin vinculacion interna: ${text(item.name)}`);
  }

  const product = await ProductoModel.findById(productId).lean();
  if (!product) throw new Error(`Producto no encontrado: ${text(item.name)}`);
  if (String((product as any).id_vendedor) !== text(item.internalSellerId)) {
    throw new Error(`El vendedor no corresponde al producto: ${text(item.name)}`);
  }
  const found = findCombination(product, variantKey, preferredBranchId, quantity);
  if (!found) throw new Error(`Variante no encontrada: ${text(item.name)}`);
  const selectedCombination =
    product?.sucursales?.[found.branchIndex]?.combinaciones?.[found.combinationIndex];

  const stockPath = `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.stock`;
  const keyPath = `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.variantKey`;
  const reservationsPath =
    `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.catalog_reservations`;
  const updated = await ProductoModel.updateOne(
    {
      _id: productId,
      [stockPath]: { $gte: quantity },
      [`${reservationsPath}.orderId`]: { $ne: orderId }
    },
    {
      $inc: { [stockPath]: -quantity },
      $set: { [keyPath]: variantKey },
      $push: {
        [reservationsPath]: { orderId, quantity, createdAt: new Date() }
      }
    }
  );

  if (updated.modifiedCount !== 1) {
    throw new Error(`Stock insuficiente para ${text(item.name)}`);
  }
  const refreshed = await ProductoModel.findById(productId).lean();
  const refreshedCombination = findCombination(refreshed, variantKey, found.branchId);
  return {
    internalProductId: productId,
    internalVariantKey: variantKey,
    internalBranchId: found.branchId,
    quantity,
    productNameSnapshot: text((product as any)?.nombre_producto || item.name),
    variantLabelSnapshot: text(item.name),
    variantAttributesSnapshot: selectedCombination?.variantes || {},
    sellerId: text((product as any)?.id_vendedor || item.internalSellerId),
    currentStock: Number(
      refreshed?.sucursales?.[refreshedCombination?.branchIndex ?? -1]?.combinaciones?.[
        refreshedCombination?.combinationIndex ?? -1
      ]?.stock || 0
    )
  };
};

const restoreReservedStock = async (orderId: string, items: ReservedStockItem[]) => {
  const restoredItems: ReservedStockItem[] = [];
  for (const item of items) {
    const product = await ProductoModel.findById(item.internalProductId).lean();
    if (!product) throw new Error(`Producto no encontrado al restaurar stock: ${item.internalProductId}`);
    const found = findCombination(product, item.internalVariantKey, item.internalBranchId);
    if (!found) throw new Error(`Variante no encontrada al restaurar stock: ${item.internalVariantKey}`);

    const stockPath = `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.stock`;
    const reservationsPath =
      `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.catalog_reservations`;
    await ProductoModel.updateOne(
      { _id: item.internalProductId, [`${reservationsPath}.orderId`]: orderId },
      {
        $inc: { [stockPath]: item.quantity },
        $pull: { [reservationsPath]: { orderId } }
      }
    );
    const refreshed = await ProductoModel.findById(item.internalProductId).lean();
    const refreshedCombination = findCombination(
      refreshed,
      item.internalVariantKey,
      item.internalBranchId
    );
    restoredItems.push({
      ...item,
      currentStock: Number(
        refreshed?.sucursales?.[refreshedCombination?.branchIndex ?? -1]?.combinaciones?.[
          refreshedCombination?.combinationIndex ?? -1
        ]?.stock || 0
      )
    });
  }
  return restoredItems;
};

// El stock se gestiona por la reserva de catálogo, no mediante la eliminación normal de ventas.
const removeCatalogSales = async (pedidoId: any) => {
  const sales = await VentaModel.find({ pedido: pedidoId }).select("_id vendedor").lean();
  const ids = sales.map((sale: any) => sale._id);
  if (!ids.length) return;
  await VendedorModel.updateMany({ venta: { $in: ids } }, { $pull: { venta: { $in: ids } } });
  await PedidoModel.updateOne({ _id: pedidoId }, { $pull: { venta: { $in: ids } } });
  await VentaModel.deleteMany({ _id: { $in: ids }, pedido: pedidoId });
};

const clearDeliveredReservationIndicators = async (pedido: any) => {
  const orderId = text(pedido?.catalog_order_id);
  const items = Array.isArray(pedido?.catalog_stock_items) ? pedido.catalog_stock_items : [];
  if (!orderId || !items.length) return;

  for (const item of items as ReservedStockItem[]) {
    try {
      const product = await ProductoModel.findById(item.internalProductId).lean();
      if (!product) continue;

      const found = findCombination(product, item.internalVariantKey, item.internalBranchId);
      if (!found) continue;

      const reservationsPath =
        `sucursales.${found.branchIndex}.combinaciones.${found.combinationIndex}.catalog_reservations`;
      await ProductoModel.updateOne(
        { _id: item.internalProductId },
        { $pull: { [reservationsPath]: { orderId } } }
      );
    } catch (error) {
      // El pedido ya fue entregado. No se debe bloquear ni revertir su estado si falla solo el indicador.
      console.error("No se pudo limpiar la reserva visual del pedido de catalogo entregado:", error);
    }
  }
};

const expireOrder = async (catalogOrderId: string) => {
  const id = text(catalogOrderId);
  if (!id) throw new Error("orderId es requerido");
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const pedido = await PedidoModel.findOneAndUpdate(
    {
      catalog_order_id: id,
      origen_pedido: "catalogo",
      catalog_stock_status: "reserved",
      fecha_pedido: { $lte: cutoff },
      estado_pedido: { $nin: ["Entregado", "Rechazado", "Cancelado", "No entregado"] },
      $or: [{ catalog_operation_lock: { $exists: false } }, { catalog_operation_lock: "expiration" }]
    },
    { $set: { catalog_operation_lock: "expiration" } },
    { new: true }
  );
  if (!pedido) {
    const existing = await PedidoModel.findOne({ catalog_order_id: id }).lean();
    if (!existing) return { status: "missing" as const, stockItems: [] };
    if (existing.estado_pedido === "Entregado") return { status: "delivered" as const, stockItems: [] };
    return { status: "pending" as const, stockItems: [] };
  }
  const items = (pedido as any).catalog_stock_items;
  if (!Array.isArray(items) || !items.length) throw new Error("La reserva no tiene detalle de stock; requiere revision");
  const stockItems = await restoreReservedStock(id, items);
  await removeCatalogSales(pedido._id);
  await PedidoModel.deleteOne({ _id: pedido._id, catalog_operation_lock: "expiration" });
  return { status: "expired" as const, stockItems };
};

const createOrder = async (payload: CatalogOrderPayload) => {
  const orderId = text(payload?.orderId);
  if (!orderId) throw new Error("orderId es requerido");
  if (!Array.isArray(payload?.items) || payload.items.length === 0) {
    throw new Error("El pedido debe incluir productos");
  }

  const existing = await PedidoModel.findOne({ catalog_order_id: orderId });
  if (existing) {
    if ((existing as any).catalog_stock_status === "reserved") return existing;
    throw new Error("El pedido ya se esta procesando");
  }

  const invalidSeller = payload.items.find(
    (item) => !Types.ObjectId.isValid(text(item.internalSellerId))
  );
  if (invalidSeller) throw new Error("El pedido contiene un vendedor no valido");

  const sellers = await VendedorModel.find({ _id: { $in: payload.items.map((item) => item.internalSellerId) } })
    .select("comision_porcentual comision_fija fecha_vigencia declinacion_servicio_fecha").lean();
  const eligible = new Set(sellers.filter((seller: any) => isCatalogSellerEligible(seller)).map((seller: any) => String(seller._id)));
  if (payload.items.some((item) => !eligible.has(text(item.internalSellerId)))) {
    throw new Error("Uno de los vendedores ya no esta habilitado para el catalogo");
  }

  const branchId = text(payload.delivery?.internalBranchId);
  if (payload.delivery?.method !== "PICKUP" || !Types.ObjectId.isValid(branchId)) {
    throw new Error("Se requiere una sucursal valida para el recojo");
  }
  const pickupBranch = Types.ObjectId.isValid(branchId)
    ? await SucursalModel.findById(branchId).select("nombre").lean()
    : null;
  if (!pickupBranch) throw new Error("Sucursal de recojo no encontrada");
  const counter = await CounterModel.findOneAndUpdate(
    { key: "catalog_order_guide" }, { $inc: { value: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();
  const sequence = Number(counter?.value || 0);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 99999) {
    throw new Error("La numeracion de pedidos de catalogo alcanzo su limite");
  }
  const catalogGuide = `C-${String(sequence).padStart(5, "0")}-0`;
  const destination =
    payload.delivery?.method === "PICKUP"
      ? text((pickupBranch as any)?.nombre) || "Retiro en sucursal"
      : text(payload.delivery?.address) || "Direccion indicada en catalogo";

  const order = await PedidoModel.create({
    cliente: text(payload.customer?.name) || "Cliente catalogo",
    telefono_cliente: text(payload.customer?.phone),
    carnet_cliente: text(payload.customer?.ci),
    tipo_de_pago: "Pendiente - pedido de catalogo",
    fecha_pedido: payload.createdAt ? new Date(payload.createdAt) : new Date(),
    hora_entrega_acordada: new Date(),
    hora_entrega_real: new Date(),
    observaciones: [
      payload.delivery?.pickupSlot ? `Horario: ${text(payload.delivery.pickupSlot)}` : "",
      payload.delivery?.reference ? `Referencia: ${text(payload.delivery.reference)}` : ""
    ].filter(Boolean).join(" | "),
    lugar_origen: Types.ObjectId.isValid(branchId) ? new Types.ObjectId(branchId) : undefined,
    sucursal: Types.ObjectId.isValid(branchId) ? new Types.ObjectId(branchId) : undefined,
    tipo_destino: payload.delivery?.method === "PICKUP" ? "sucursal" : "otro_lugar",
    lugar_entrega: destination,
    costo_delivery: 0,
    cargo_delivery: 0,
    // Los pedidos del catálogo ya tienen el stock validado y reservado en Tu Punto.
    // Se comportan como los pedidos internos creados para entrega: listos desde su creación.
    estado_pedido: READY_FOR_PICKUP_STATUS,
    public_tracking_ready_for_pickup_at: new Date(),
    esta_pagado: "no",
    adelanto_cliente: 0,
    pagado_al_vendedor: false,
    subtotal_qr: 0,
    subtotal_efectivo: 0,
    origen_pedido: "catalogo",
    catalog_order_id: orderId,
    numero_guia: catalogGuide,
    catalog_status_sync: "synced",
    catalog_stock_status: "pending"
  });

  const reservedItems: ReservedStockItem[] = [];
  let reservationCommitted = false;
  try {
    for (const item of payload.items) {
      const reserved = await reserveItemStock(orderId, item, branchId || undefined);
      reservedItems.push(reserved);
      const sale = await SaleRepository.registerSale({
        producto: new Types.ObjectId(reserved.internalProductId),
        pedido: order._id,
        vendedor: new Types.ObjectId(item.internalSellerId),
        sucursal: new Types.ObjectId(branchId),
        cantidad: reserved.quantity,
        precio_unitario: Math.max(0, Number(item.unitPrice) || 0),
        precio_original: Math.max(0, Number(item.unitPrice) || 0),
        utilidad: 0,
        deposito_realizado: false,
        nombre_variante: formatCatalogProductName(reserved.productNameSnapshot, reserved.variantAttributesSnapshot, reserved.variantLabelSnapshot),
        variantes: reserved.variantAttributesSnapshot,
        variantKey: reserved.internalVariantKey
      } as any);
      await PedidoModel.updateOne({ _id: order._id }, { $addToSet: { venta: sale._id } });
      await VendedorModel.updateOne({ _id: item.internalSellerId }, { $addToSet: { venta: sale._id } });
    }
    (order as any).catalog_stock_items = reservedItems;
    (order as any).catalog_stock_status = "reserved";
    await order.save();
    reservationCommitted = true;
    await InventoryAuditService.recordEventSafe({
      eventType: "catalog_stock_reserved",
      sourceModule: "catalog.order.reserve",
      sourceId: String(order._id),
      branchId: branchId || undefined,
      metadata: {
        catalogOrderId: orderId,
        origin: "catalog",
        itemCount: reservedItems.length,
      },
      movements: reservedItems.map((item) => ({
        productId: item.internalProductId,
        productNameSnapshot: item.productNameSnapshot || item.variantLabelSnapshot || "Producto",
        variantKey: item.internalVariantKey,
        variantLabelSnapshot: item.variantLabelSnapshot || "",
        variantAttributesSnapshot: item.variantAttributesSnapshot || {},
        sellerId: item.sellerId,
        branchId: item.internalBranchId,
        stockBefore: Number(item.currentStock || 0) + Number(item.quantity || 0),
        stockAfter: Number(item.currentStock || 0),
      })),
    });
    // Refleja el estado inmediatamente en el pedido local del catálogo. Si el callback
    // falla, el pedido interno conserva el estado correcto y queda marcado para reintento.
    await syncOrderStatus(order);
    return order;
  } catch (error) {
    if (reservationCommitted) throw error;
    await restoreReservedStock(orderId, reservedItems);
    await removeCatalogSales(order._id);
    await PedidoModel.deleteOne({ _id: order._id, catalog_stock_status: "pending" });
    throw error;
  }
};

const notifyCatalogRejected = async (
  catalogOrderId: string,
  reason: string,
  stockItems: ReservedStockItem[]
) => {
  const baseUrl = text(process.env.CATALOG_API_URL).replace(/\/+$/, "");
  const token = text(process.env.CATALOG_INTEGRATION_TOKEN);
  if (!baseUrl || !token) {
    console.warn("[catalog-integration] callback omitido: no configurado");
    return;
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(
        `${baseUrl}/integration/internal-catalog/orders/${encodeURIComponent(catalogOrderId)}/reject`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-catalog-integration-token": token
          },
          body: JSON.stringify({ reason, stockItems })
        }
      );
      if (!response.ok) throw new Error(`Catalogo respondio ${response.status}`);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("No se pudo notificar al catalogo");
};

const notifyCatalogStatus = async (catalogOrderId: string, status: string) => {
  const baseUrl = text(process.env.CATALOG_API_URL).replace(/\/+$/, "");
  const token = text(process.env.CATALOG_INTEGRATION_TOKEN);
  if (!baseUrl || !token) {
    console.warn("[catalog-integration] callback omitido: no configurado");
    return;
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(
        `${baseUrl}/integration/internal-catalog/orders/${encodeURIComponent(catalogOrderId)}/status`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-catalog-integration-token": token
          },
          body: JSON.stringify({ status })
        }
      );
      if (!response.ok) throw new Error(`Catalogo respondio ${response.status}`);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("No se pudo actualizar el estado en catalogo");
};

const syncOrderStatus = async (pedido: any) => {
  if (pedido?.origen_pedido !== "catalogo" || !pedido?.catalog_order_id) return;
  const statusMap: Record<string, string> = {
    "En Espera": "PENDING_REVIEW",
    "LISTO PARA RECOGER": "READY_FOR_PICKUP",
    "En camino": "SHIPPED",
    "Entregado": "COMPLETED",
    "Rechazado": "REJECTED",
    "Cancelado": "REJECTED",
    "No entregado": "REJECTED"
  };
  const catalogStatus = statusMap[text(pedido.estado_pedido)];
  if (!catalogStatus || catalogStatus === "REJECTED") return;
  try {
    await notifyCatalogStatus(text(pedido.catalog_order_id), catalogStatus);
    await PedidoModel.updateOne(
      { _id: pedido._id },
      { $set: { catalog_status_sync: "synced", catalog_status_sync_error: "" } }
    );
  } catch (error: any) {
    await PedidoModel.updateOne(
      { _id: pedido._id },
      {
        $set: {
          catalog_status_sync: "failed",
          catalog_status_sync_error: text(error?.message)
        }
      }
    );
  }
};

const rejectOrder = async (shippingId: string, reason: string, rejectedBy: string) => {
  const pedido = await PedidoModel.findById(shippingId);
  if (!pedido) throw new Error("Pedido no encontrado");
  if ((pedido as any).origen_pedido !== "catalogo" || !(pedido as any).catalog_order_id) {
    throw new Error("Solo se pueden rechazar pedidos originados en el catalogo");
  }
  const operationLock = new Types.ObjectId().toString();
  if (pedido.estado_pedido === "Entregado") throw new Error("El pedido ya fue entregado");
  const locked = await PedidoModel.updateOne(
    { _id: pedido._id, estado_pedido: pedido.estado_pedido, catalog_operation_lock: { $exists: false } },
    { $set: { catalog_operation_lock: operationLock } }
  );
  if (!locked.modifiedCount) throw new Error("El pedido esta siendo procesado. Intenta nuevamente.");
  let releaseLock = true;
  try {
  if (pedido.estado_pedido === "Rechazado") {
    if ((pedido as any).catalog_status_sync !== "synced") {
      try {
        await notifyCatalogRejected(
          (pedido as any).catalog_order_id,
          (pedido as any).motivo_rechazo,
          Array.isArray((pedido as any).catalog_stock_items) ? (pedido as any).catalog_stock_items : []
        );
        (pedido as any).catalog_status_sync = "synced";
        (pedido as any).catalog_status_sync_error = "";
        await pedido.save();
      } catch (error: any) {
        (pedido as any).catalog_status_sync = "failed";
        (pedido as any).catalog_status_sync_error = text(error?.message);
        await pedido.save();
      }
    }
    return pedido;
  }

  if ((pedido as any).catalog_stock_status === "reserved") {
    if (!Array.isArray((pedido as any).catalog_stock_items) || !(pedido as any).catalog_stock_items.length) {
      throw new Error("La reserva no tiene detalle de stock; requiere revision");
    }
    releaseLock = false;
    const restoredItems = await restoreReservedStock(
      String((pedido as any).catalog_order_id),
      Array.isArray((pedido as any).catalog_stock_items) ? (pedido as any).catalog_stock_items : []
    );
    (pedido as any).catalog_stock_items = restoredItems;
    (pedido as any).catalog_stock_status = "restored";
    await InventoryAuditService.recordEventSafe({
      eventType: "catalog_stock_restored",
      sourceModule: "catalog.order.reject",
      sourceId: String(pedido._id),
      metadata: {
        catalogOrderId: String((pedido as any).catalog_order_id || ""),
        origin: "catalog",
        itemCount: restoredItems.length,
      },
      movements: restoredItems.map((item) => ({
        productId: item.internalProductId,
        productNameSnapshot: item.productNameSnapshot || item.variantLabelSnapshot || "Producto",
        variantKey: item.internalVariantKey,
        variantLabelSnapshot: item.variantLabelSnapshot || "",
        variantAttributesSnapshot: item.variantAttributesSnapshot || {},
        sellerId: item.sellerId,
        branchId: item.internalBranchId,
        stockBefore: Number(item.currentStock || 0) - Number(item.quantity || 0),
        stockAfter: Number(item.currentStock || 0),
      })),
    });
  }
  pedido.estado_pedido = "Rechazado";
  await removeCatalogSales(pedido._id);
  (pedido as any).venta = [];
  (pedido as any).motivo_rechazo = text(reason) || "Pedido rechazado por Tu Punto";
  (pedido as any).rechazado_en = new Date();
  (pedido as any).rechazado_por = rejectedBy;
  (pedido as any).catalog_status_sync = "pending";
  await pedido.save();
  releaseLock = true;

  try {
    await notifyCatalogRejected(
      (pedido as any).catalog_order_id,
      (pedido as any).motivo_rechazo,
      Array.isArray((pedido as any).catalog_stock_items) ? (pedido as any).catalog_stock_items : []
    );
    (pedido as any).catalog_status_sync = "synced";
    (pedido as any).catalog_status_sync_error = "";
  } catch (error: any) {
    (pedido as any).catalog_status_sync = "failed";
    (pedido as any).catalog_status_sync_error = text(error?.message);
  }
  await pedido.save();
  return pedido;
  } finally {
    if (releaseLock) await PedidoModel.updateOne(
      { _id: pedido._id, catalog_operation_lock: operationLock },
      { $unset: { catalog_operation_lock: 1 } }
    );
  }
};

export const CatalogOrderIntegrationService = {
  createOrder,
  expireOrder,
  rejectOrder,
  syncOrderStatus,
  clearDeliveredReservationIndicators
};
