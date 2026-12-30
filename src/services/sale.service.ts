import { resolveCatalogSaleName } from "../utils/catalogProductName";
import { format } from "date-fns";
import { Types } from "mongoose";

import { SaleRepository } from "../repositories/sale.repository";
import { SellerService } from "./seller.service";
import { ProductService } from "./product.service";
import { PedidoModel } from "../entities/implements/PedidoSchema";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { SimplePackageRepository } from "../repositories/simplePackage.repository";
import { applySellerCommissionCap } from "../utils/commissionCap";
import { variantFingerprint, variantLabel } from "../utils/variantKey";
import { InventoryAuditActor, InventoryAuditService } from "./inventoryAudit.service";
import { FinanceStatsAggregateService } from "./financeStatsAggregate.service";
import { InternalOrderReservationService } from "./internalOrderReservation.service";

type VariantRecord = Record<string, string>;
type StockAdjustmentAudit = {
  productId: string;
  productNameSnapshot: string;
  variantKey?: string;
  variantAttributesSnapshot?: Record<string, string>;
  stockBefore: number;
  stockAfter: number;
  sellerId?: string;
  branchId?: string;
};

const getAllSales = async () => {
  return await SaleRepository.findAll();
};

const roundCurrency = (value: number): number => +Number(value || 0).toFixed(2);

const normalizeText = (value: unknown): string => String(value ?? "").trim();

const normalizeLabel = (value: string): string =>
  normalizeText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

const toVariantRecord = (variantes: unknown): VariantRecord | null => {
  if (!variantes) return null;

  const entries =
    variantes instanceof Map
      ? Array.from(variantes.entries())
      : Object.entries(variantes as Record<string, unknown>);

  const normalized = entries
    .map(([key, value]) => [normalizeText(key), normalizeText(value)] as [string, string])
    .filter(([key, value]) => key.length > 0 && value.length > 0);

  if (!normalized.length) return null;
  return Object.fromEntries(normalized);
};

const normalizeIdValue = (value: unknown): string => String(value ?? "").trim();

const resolveStoredOriginalPrice = (sale: any) => {
  const price = Number(sale?.precio_original ?? 0);
  return Number.isFinite(price) && price > 0 ? price : null;
};

const resolveOriginalPriceFromProduct = (sale: any) => {
  const product = sale?.producto;
  if (!product?.sucursales?.length) return null;

  const branchId = normalizeIdValue(
    sale?.sucursal ?? sale?.id_sucursal ?? sale?.sucursalId ?? sale?.idSucursal ?? sale?.pedido?.sucursal
  );
  const variantKey = normalizeText(sale?.variantKey || sale?.variant_key || "");
  const saleVariants = toVariantRecord(sale?.variantes);

  const candidateBranches = branchId
    ? (product.sucursales || []).filter((branch: any) => normalizeIdValue(branch?.id_sucursal) === branchId)
    : (product.sucursales || []);

  for (const branch of candidateBranches) {
    const combinations = Array.isArray(branch?.combinaciones) ? branch.combinaciones : [];

    const byVariantKey = variantKey
      ? combinations.find((combination: any) => normalizeText(combination?.variantKey || "") === variantKey)
      : null;
    if (byVariantKey) return Number(byVariantKey?.precio || 0);

    const byVariants = saleVariants
      ? combinations.find((combination: any) => {
          const combinationVariants = toVariantRecord(combination?.variantes);
          return variantFingerprint(combinationVariants || {}) === variantFingerprint(saleVariants || {});
        })
      : null;
    if (byVariants) return Number(byVariants?.precio || 0);
  }

  return null;
};

const resolveSaleOriginalPrice = (sale: any) => {
  const stored = resolveStoredOriginalPrice(sale);
  if (stored !== null) return stored;

  const inferred = resolveOriginalPriceFromProduct(sale);
  if (inferred !== null && Number.isFinite(inferred) && inferred > 0) return inferred;

  return Number(sale?.precio_unitario || sale?.precio || 0);
};

const getSaleProductId = (sale: any): string => {
  const raw =
    sale?.id_producto ??
    sale?.producto?._id ??
    sale?.producto?.id ??
    sale?.producto;
  if (!raw) throw new Error("No se pudo resolver id de producto para ajustar stock.");
  return normalizeIdValue(raw);
};

const getSaleSucursalId = (sale: any): string => {
  const raw =
    sale?.sucursal ??
    sale?.id_sucursal ??
    sale?.sucursalId ??
    sale?.idSucursal ??
    sale?.pedido?.sucursal ??
    sale?.pedido?.id_sucursal;
  if (!raw) throw new Error("No se pudo resolver sucursal para ajustar stock.");
  return normalizeIdValue(raw);
};

const getSaleQuantity = (sale: any): number => {
  const qty = Number(sale?.cantidad ?? 0);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Cantidad invalida para la venta.");
  }
  return qty;
};

const buildVariantLabelCandidates = (
  nombreVariante: string | undefined,
  nombreProducto: string
): string[] => {
  const saleLabel = normalizeLabel(nombreVariante || "");
  if (!saleLabel) return [];

  const productLabel = normalizeLabel(nombreProducto || "");
  const candidates = new Set<string>();

  candidates.add(saleLabel);
  if (productLabel && saleLabel.startsWith(productLabel)) {
    const stripped = saleLabel.slice(productLabel.length).replace(/^[-:/\s]+/, "").trim();
    if (stripped) candidates.add(stripped);
  }

  return Array.from(candidates);
};

const findVariantIndexForSale = (product: any, sale: any): number => {
  const sucursalId = getSaleSucursalId(sale);
  const sucursal = product.sucursales.find((s: any) => {
    const branchId = normalizeIdValue(s?.id_sucursal?._id || s?.id_sucursal || s?.sucursal || "");
    return branchId === sucursalId;
  });
  if (!sucursal) {
    throw new Error(
      `Sucursal ${sucursalId} no encontrada en producto ${product.nombre_producto}`
    );
  }

  if (sucursal.combinaciones.length === 1) return 0;

  const variantKey = normalizeText(sale?.variantKey || sale?.variant_key || sale?.variant || "");
  const variantId = normalizeText(sale?.id_variante || sale?.variantId || sale?.variant_id || "");
  const variantLabelCandidate = normalizeText(sale?.nombre_variante || sale?.producto_nombre || "");

  if (variantKey) {
    const indexByKey = sucursal.combinaciones.findIndex((c: any) => {
      return [normalizeText(c.variantKey), normalizeText(c.variant_key), normalizeText(c.variant)].some(
        (value) => value === variantKey
      );
    });
    if (indexByKey >= 0) return indexByKey;
  }

  if (variantId) {
    const indexByVariantId = sucursal.combinaciones.findIndex((c: any) => {
      return [normalizeText(c._id), normalizeText(c.id_variante), normalizeText(c.variantId)].some(
        (value) => value === variantId
      );
    });
    if (indexByVariantId >= 0) return indexByVariantId;
  }

  const variantes = toVariantRecord(sale?.variantes);
  if (variantes) {
    const fingerprint = variantFingerprint(variantes);
    const indexByVariants = sucursal.combinaciones.findIndex(
      (c: any) => variantFingerprint(c.variantes as Record<string, string>) === fingerprint
    );
    if (indexByVariants >= 0) return indexByVariants;
  }

  const labelCandidates = buildVariantLabelCandidates(sale?.nombre_variante, product.nombre_producto);
  if (labelCandidates.length) {
    const indexByLabel = sucursal.combinaciones.findIndex((c: any) => {
      const comboLabel = variantLabel(c.variantes as Record<string, string>);
      const fullLabel = `${product.nombre_producto} - ${comboLabel}`;
      const normalizedCombo = normalizeLabel(comboLabel);
      const normalizedFull = normalizeLabel(fullLabel);

      return labelCandidates.some(
        (candidate) => candidate === normalizedCombo || candidate === normalizedFull
      );
    });
    if (indexByLabel >= 0) return indexByLabel;
  }

  const salePrice = Number(sale?.precio_unitario || sale?.precio || 0);
  if (Number.isFinite(salePrice) && salePrice > 0) {
    const indexesByPrice = sucursal.combinaciones
      .map((c: any, idx: number) => ({ idx, precio: Number(c.precio) || 0, comboLabel: variantLabel(c.variantes as Record<string, string>) }))
      .filter((item: any) => Math.abs(item.precio - salePrice) < 1e-9);

    if (indexesByPrice.length === 1) return indexesByPrice[0].idx;

    if (indexesByPrice.length > 1 && variantLabelCandidate) {
      const directLabelMatch = indexesByPrice.find((item: any) =>
        normalizeLabel(item.comboLabel).includes(normalizeLabel(variantLabelCandidate)) ||
        normalizeLabel(variantLabelCandidate).includes(normalizeLabel(item.comboLabel))
      );
      if (directLabelMatch) return directLabelMatch.idx;
    }
  }

  return -1;
};

const buildSaleSourceId = (sale: any, fallbackSaleId?: string) => {
  const saleId = normalizeText(fallbackSaleId || sale?._id || sale?.id_venta);
  const pedidoId = normalizeText(sale?.pedido?._id || sale?.pedido || sale?.id_pedido);
  return saleId || pedidoId || "";
};

const recordSaleAudit = async (params: {
  eventType: string;
  sourceModule: string;
  sourceId: string;
  actor?: InventoryAuditActor;
  sale: any;
  adjustment?: StockAdjustmentAudit | null;
  metadata?: Record<string, unknown>;
}) => {
  const adjustment = params.adjustment;
  if (!adjustment || Number(adjustment.stockBefore) === Number(adjustment.stockAfter)) return;

  await InventoryAuditService.recordEventSafe({
    eventType: params.eventType,
    sourceModule: params.sourceModule,
    sourceId: params.sourceId,
    actor: params.actor,
    sellerId: adjustment.sellerId,
    branchId: adjustment.branchId,
    metadata: {
      quantity: Number(params.sale?.cantidad || 0),
      pedidoId: normalizeText(params.sale?.pedido?._id || params.sale?.pedido || params.sale?.id_pedido),
      saleId: normalizeText(params.sale?._id || params.sale?.id_venta),
      ...params.metadata,
    },
    movements: [
      {
        productId: adjustment.productId,
        productNameSnapshot: adjustment.productNameSnapshot,
        variantKey: normalizeText(adjustment.variantKey),
        variantAttributesSnapshot: adjustment.variantAttributesSnapshot || {},
        stockBefore: adjustment.stockBefore,
        stockAfter: adjustment.stockAfter,
        sellerId: adjustment.sellerId,
        branchId: adjustment.branchId,
      },
    ],
  });
};

const adjustStockForSale = async (sale: any, delta: number) => {
  if (!delta) return null;

  const productId = getSaleProductId(sale);
  if (!Types.ObjectId.isValid(productId)) return null;

  const product = await ProductService.getProductById(productId);
  if (product.esTemporal) return null;

  const sucursalId = getSaleSucursalId(sale);
  const sucursal = product.sucursales.find((s: any) => s.id_sucursal?.toString() === sucursalId);
  if (!sucursal) {
    throw new Error(
      `Sucursal ${sucursalId} no encontrada en producto ${product.nombre_producto}`
    );
  }

  const index = findVariantIndexForSale(product, sale);
  if (index < 0) {
    throw new Error(
      `No se encontro combinacion de variante para ${product.nombre_producto}`
    );
  }

  const currentStock = Number(sucursal.combinaciones[index].stock || 0);
  const nextStock = currentStock + delta;

  if (nextStock < 0) {
    throw new Error("No hay stock suficiente para completar la operacion.");
  }

  // Compare-and-increment prevents panel operations from overwriting a stock
  // decrement committed concurrently by the external API.
  const branchIndex = product.sucursales.indexOf(sucursal);
  const stockPath = `sucursales.${branchIndex}.combinaciones.${index}.stock`;
  const changed = await ProductoModel.updateOne({ _id: productId, [stockPath]: currentStock, [`sucursales.${branchIndex}.id_sucursal`]: sucursalId,
    ...(sucursal.combinaciones[index].variantKey ? { [`sucursales.${branchIndex}.combinaciones.${index}.variantKey`]: sucursal.combinaciones[index].variantKey } : {}),
  }, { $inc: { [stockPath]: delta } });
  if (changed.modifiedCount !== 1) throw new Error("El stock cambio durante la operacion; vuelve a intentarlo");
  return {
    productId,
    productNameSnapshot: normalizeText(product.nombre_producto) || "Producto",
    variantKey: normalizeText(sucursal.combinaciones[index]?.variantKey),
    variantAttributesSnapshot: toVariantRecord(sucursal.combinaciones[index]?.variantes) || undefined,
    stockBefore: currentStock,
    stockAfter: nextStock,
    sellerId: normalizeIdValue(product?.id_vendedor || sale?.id_vendedor || sale?.vendedor),
    branchId: sucursalId,
  } as StockAdjustmentAudit;
};

const registerSale = async (sale: any, options?: { auditActor?: InventoryAuditActor }) => {
  const salesArray = Array.isArray(sale) ? sale : [sale];
  const savedSales = [];

  for (const rawSale of salesArray) {
    const cantidad = getSaleQuantity(rawSale);
    const idProducto = getSaleProductId(rawSale);
    const idPedido = rawSale?.id_pedido ?? rawSale?.pedido;
    const idVendedor = rawSale?.id_vendedor ?? rawSale?.vendedor;
    const idSucursal = rawSale?.sucursal ?? rawSale?.id_sucursal;

    if (!idPedido || !idVendedor || !idSucursal) {
      throw new Error("Faltan campos requeridos para registrar la venta.");
    }

    const variantes = toVariantRecord(rawSale?.variantes);

    const saleData: any = {
      ...rawSale,
      cantidad,
      precio_original: Number(
        rawSale.precio_original ?? rawSale.originalPrice ?? rawSale.basePrice ?? rawSale.precio ?? rawSale.precio_unitario ?? 0
      ),
      producto: new Types.ObjectId(String(idProducto)),
      pedido: new Types.ObjectId(String(idPedido)),
      vendedor: new Types.ObjectId(String(idVendedor)),
      sucursal: new Types.ObjectId(String(idSucursal)),
      quien_paga_delivery: rawSale.quien_paga_delivery || "comprador",
      nombre_variante: rawSale.nombre_variante || "",
      ...(variantes ? { variantes } : {}),
      ...(rawSale.variantKey ? { variantKey: String(rawSale.variantKey) } : {}),
    };
    saleData.utilidad = applySellerCommissionCap(saleData.vendedor, Number(saleData.utilidad || 0));

    const adjustment = await adjustStockForSale(saleData, -cantidad);

    try {
      const saved = await SaleRepository.registerSale(saleData);
      savedSales.push(saved);

      await PedidoModel.findByIdAndUpdate(saleData.pedido, {
        $addToSet: { venta: saved._id },
      });
      await InternalOrderReservationService.syncOrderReservationsSafe(String(saleData.pedido));
      await VendedorModel.findByIdAndUpdate(saleData.vendedor, {
        $addToSet: { venta: saved._id },
      });
      await recordSaleAudit({
        eventType: "sale_registered",
        sourceModule: "sale.register",
        sourceId: buildSaleSourceId(saved, String(saved?._id || "")),
        actor: options?.auditActor,
        sale: saved,
        adjustment,
        metadata: {
          action: "register",
        },
      });
      const pedido = await PedidoModel.findById(saleData.pedido).select("fecha_pedido").lean();
      await FinanceStatsAggregateService.markDateDirty((pedido as any)?.fecha_pedido || new Date());
    } catch (error) {
      await adjustStockForSale(saleData, cantidad);
      throw error;
    }
  }

  return savedSales;
};

const registerMultipleSales = async (sales: any[], options?: { auditActor?: InventoryAuditActor }) => {
  const savedSales = [];
  for (const sale of sales) {
    const savedList = await SaleService.registerSale(sale, options);
    for (const saved of savedList) {
      savedSales.push(saved);
    }
  }
  return savedSales;
};

const getSalesByShippingId = async (pedidoId: string) => {
  const sales = await SaleRepository.findByPedidoId(pedidoId);
  const pedido = await PedidoModel.findById(pedidoId);

  if (!pedido) throw new Error("No existe el pedido");
  const isPickedUpBySeller = Boolean(
    (pedido as any)?.simple_package_order &&
    (pedido as any)?.mostrar_recogido_por_vendedor
  );

  const ventas = sales.map((sale) => ({
    key: sale.producto._id,
    producto: sale.producto.nombre_producto,
    nombre_variante: (pedido as any).origen_pedido === "catalogo"
      ? resolveCatalogSaleName(sale)
      : sale.nombre_variante,
    precio_unitario: sale.precio_unitario,
    // The original selling price remains stored for later restoration, but it
    // must not be presented as the active price while pickup is free.
    precio_original: isPickedUpBySeller ? Number(sale.precio_unitario || 0) : resolveSaleOriginalPrice(sale),
    precio_antes_recogido: (sale as any).precio_antes_recogido,
    cantidad: sale.cantidad,
    utilidad: sale.utilidad,
    id_venta: sale._id,
    id_vendedor: sale.producto.id_vendedor,
    id_pedido: pedidoId,
    id_producto: sale.producto._id,
    id_sucursal: sale.sucursal,
    quien_paga_delivery: sale.quien_paga_delivery,
    pricingPromotion: (sale as any).pricingPromotion || null,
    promoAccepted: Boolean((sale as any).promoAccepted),
    promoLabel: (sale as any).promoLabel || null,
    promoQuestion: (sale as any).promoQuestion || null,
  }));

  const temporales = (pedido.productos_temporales || []).map((prod, i) => ({
    key: `temp-${i}`,
      producto: prod.producto,
      cantidad: prod.cantidad,
      precio_unitario: prod.precio_unitario,
      precio_original: Number((prod as any).precio_original ?? prod.precio_unitario),
      precio_antes_recogido: (prod as any).precio_antes_recogido,
      utilidad: prod.utilidad,
      id_vendedor: prod.id_vendedor,
      id_pedido: pedidoId,
    id_sucursal: (pedido as any)?.sucursal ?? (pedido as any)?.lugar_origen ?? null,
    deposito_realizado: false,
    esTemporal: true,
  }));

  if ((pedido as any)?.simple_package_order && ventas.length > 0) {
    return ventas;
  }

  return [...ventas, ...temporales];
};

const getProductDetailsByProductId = async (productId: number) => {
  const sales = await SaleRepository.findByProductId(productId);

  if (sales.length === 0) throw new Error("No existen ventas con ese ID de producto");

  const products = sales.map((sale) => {
    const formattedDate = format(new Date(sale.pedido.fecha_pedido), "dd/MM/yyyy:HH:mm:ss");

    return {
      key: `${sale.producto._id}-${formattedDate}`,
      producto: sale.producto.nombre_producto,
      precio_unitario: sale.precio_unitario,
      precio_original: resolveSaleOriginalPrice(sale),
      cantidad: sale.cantidad,
      utilidad: sale.utilidad,
      id_venta: sale._id,
      id_vendedor: sale.producto.id_vendedor,
      id_pedido: sale.id_pedido,
      id_producto: sale.producto._id,
      id_sucursal: sale.sucursal,
      deposito_realizado: sale.deposito_realizado,
      cliente: sale.pedido.cliente,
      fecha_pedido: sale.pedido.fecha_pedido,
      nombre_vendedor: `${sale.vendedor.nombre} ${sale.vendedor.apellido} - ${sale.vendedor.marca}`,
      pricingPromotion: (sale as any).pricingPromotion || null,
      promoAccepted: Boolean((sale as any).promoAccepted),
      promoLabel: (sale as any).promoLabel || null,
      promoQuestion: (sale as any).promoQuestion || null,
    };
  });

  return products;
};

const getProductsBySellerId = async (sellerId: string) => {
  const sales = await SaleRepository.findBySellerId(sellerId);
  if (!sales || sales.length === 0) {
    return [];
  }

  const products = sales.map((sale) => {
    let product;
    if (sale.producto) {
      product = {
        key: sale.producto._id,
        producto: sale.producto.nombre_producto,
        id_producto: sale.producto._id,
        esTemporal: Boolean(sale.producto.esTemporal),
      };
    }

    const base = {
      nombre_variante: sale.nombre_variante,
      variantes: sale.variantes ?? null,
      variantKey: sale.variantKey || "",
      precio_unitario: sale.precio_unitario,
      precio_original: resolveSaleOriginalPrice(sale),
      cantidad: sale.cantidad,
      utilidad: sale.utilidad,
      id_venta: sale._id,
      id_vendedor: sellerId,
      id_pedido: sale.pedido,
      id_sucursal: sale.sucursal,
      deposito_realizado: sale.deposito_realizado,
      cliente: sale.pedido?.cliente ?? null,
      fecha_pedido: sale.pedido?.fecha_pedido ?? null,
      fecha_creacion: sale.pedido?.fecha_pedido ?? null,
      fecha_entrega: sale.pedido?.hora_entrega_real ?? sale.pedido?.hora_entrega_acordada ?? null,
      esTemporal: Boolean(sale.producto?.esTemporal),
      pricingPromotion: (sale as any).pricingPromotion || null,
      promoAccepted: Boolean((sale as any).promoAccepted),
      promoLabel: (sale as any).promoLabel || null,
      promoQuestion: (sale as any).promoQuestion || null,
    };

    if (product) {
      return { ...product, ...base };
    }

    return {
      product: "No encontrado",
      ...base,
    };
  });

  return products;
};

const updateProducts = async (shippingId: any, prods: any[], auditActor?: InventoryAuditActor) => {
  const sales = await SaleRepository.findByPedidoId(shippingId);
  if (!sales || sales.length === 0) {
    throw new Error(`Shipping with id ${shippingId} doesn't exist`);
  }

  const updated: any[] = [];
  const shippingPricingState = await PedidoModel.findById(shippingId)
    .select("simple_package_order mostrar_recogido_por_vendedor")
    .lean();
  const shippingIsPickedUpBySeller = Boolean(
    (shippingPricingState as any)?.simple_package_order &&
    (shippingPricingState as any)?.mostrar_recogido_por_vendedor
  );

  for (const prod of prods) {
    const saleId = String(prod?._id || prod?.id_venta || "");
    if (!saleId) continue;

    const fieldsToUpdate: any = {};
    if ("cantidad" in prod) fieldsToUpdate.cantidad = Number(prod.cantidad);
    if ("precio_unitario" in prod) fieldsToUpdate.precio_unitario = shippingIsPickedUpBySeller ? 0 : Number(prod.precio_unitario);
    if ("utilidad" in prod) fieldsToUpdate.utilidad = Number(prod.utilidad);
    if ("deposito_realizado" in prod) {
      fieldsToUpdate.deposito_realizado = prod.deposito_realizado;
    }
    if ("quien_paga_delivery" in prod) {
      fieldsToUpdate.quien_paga_delivery = prod.quien_paga_delivery;
    }
    if ("id_producto" in prod) fieldsToUpdate.id_producto = prod.id_producto;

    const updatedSale = await updateSaleById(saleId, fieldsToUpdate, auditActor);
    if (updatedSale) updated.push(updatedSale);
  }

  const pedido = await PedidoModel.findById(shippingId)
    .select("simple_package_source_id productos_temporales")
    .lean();
  const simplePackageSourceId = String(
    (pedido as any)?.simple_package_source_id?._id || (pedido as any)?.simple_package_source_id || ""
  ).trim();

  if (simplePackageSourceId) {
    const refreshedSales = await SaleRepository.findByPedidoId(shippingId);
    let nextSaldoPorPaquete: number | null = null;

    if (refreshedSales.length === 1) {
      const sourceSale = refreshedSales[0];
      nextSaldoPorPaquete = roundCurrency(
        Number(sourceSale?.precio_unitario || 0) * Number(sourceSale?.cantidad || 0)
      );
    } else if (refreshedSales.length === 0) {
      const temporaryProducts = Array.isArray((pedido as any)?.productos_temporales)
        ? (pedido as any).productos_temporales
        : [];

      if (temporaryProducts.length === 1) {
        const sourceProduct = temporaryProducts[0];
        nextSaldoPorPaquete = roundCurrency(
          Number(sourceProduct?.precio_unitario || 0) * Number(sourceProduct?.cantidad || 0)
        );
      }
    }

    if (nextSaldoPorPaquete !== null) {
      const simplePackage = await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
      if (simplePackage) {
        const currentBuyerDebt = roundCurrency(
          Number((simplePackage as any)?.deuda_comprador ?? (simplePackage as any)?.monto_paga_comprador ?? 0)
        );

        await SimplePackageRepository.updateSimplePackageByID(simplePackageSourceId, {
          saldo_por_paquete: nextSaldoPorPaquete,
          saldo_cobrar: roundCurrency(currentBuyerDebt + nextSaldoPorPaquete),
        });
      }
    }
  }

  return updated;
};

const updateSales = async (sales: any[]) => {
  const updatedSales = [];
  for (const sale of sales) {
    const isSale = await SaleRepository.findById(sale.id_venta);
    if (isSale) {
      const saleUpdate = {
        id_venta: sale.id_venta,
        cantidad: sale.cantidad,
        precio_unitario: sale.precio_unitario,
        utilidad: sale.utilidad,
        deposito_realizado: sale.deposito_realizado,
        ...(sale.id_producto && { id_producto: sale.id_producto }),
      };
      const updatedSale = await SaleRepository.updateSale(saleUpdate as any);
      updatedSales.push(updatedSale);
    } else {
      throw new Error(`No sale found with that saleId ${sale.id_venta}`);
    }
  }
  return updatedSales;
};

const updateSalesOfProducts = async (stockData: any[]) => {
  return await SaleRepository.updateSalesOfProducts(stockData);
};

const deleteProducts = async (shippingId: any, prods: any[]) => {
  const sale = await SaleRepository.findByPedidoId(shippingId);
  if (sale.length === 0) throw new Error(`No sales found for shippingId ${shippingId}`);
  return await SaleRepository.deleteProducts(sale, prods);
};

const deleteSalesByIdsAndPullFromPedido = async (
  pedidoId: string,
  ventaIds: string[],
  auditActor?: InventoryAuditActor
) => {
  for (const ventaId of ventaIds) {
    await deleteSaleById(String(ventaId), undefined, auditActor);
  }

  await PedidoModel.findByIdAndUpdate(pedidoId, {
    $pull: { venta: { $in: ventaIds.map((id) => new Types.ObjectId(id)) } },
  });

  return ventaIds;
};

const deleteSalesByIds = async (saleIds: string[], auditActor?: InventoryAuditActor): Promise<any> => {
  for (const saleId of saleIds) {
    await deleteSaleById(String(saleId), undefined, auditActor);
  }
};

const deleteSalesOfProducts = async (stockData: any[], auditActor?: InventoryAuditActor) => {
  const ids = stockData
    .map((item) => String(item?._id || item?.id_venta || ""))
    .filter((id: string) => id.length > 0);

  for (const id of ids) {
    await deleteSaleById(id, undefined, auditActor);
  }

  return ids;
};

const getDataPaymentProof = async (sellerId: number) => {
  const data = await SaleRepository.getDataPaymentProof(sellerId);

  const products = data.map((venta) => ({
    producto: venta.producto.nombre_producto,
    unitario: venta.precio_unitario,
    original: Number(venta.precio_original ?? venta.precio_unitario),
    cantidad: venta.cantidad,
    total: venta.precio_unitario * venta.cantidad,
    pricingPromotion: (venta as any).pricingPromotion || null,
    promoAccepted: Boolean((venta as any).promoAccepted),
    promoLabel: (venta as any).promoLabel || null,
    promoQuestion: (venta as any).promoQuestion || null,
  }));

  const payments = data
    .filter((venta) => venta.pedido.adelanto_cliente !== 0)
    .map((venta) => ({
      date: venta.pedido.fecha_pedido.toLocaleDateString(),
      client: venta.pedido.adelanto_cliente,
    }));

  return { products, payments };
};

const updateSaleById = async (id: string, fields: any, auditActor?: InventoryAuditActor) => {
  const venta = await SaleRepository.findById(id);
  if (!venta) {
    return null;
  }

  const { id_sucursal, cantidad, precio_unitario, utilidad, ...others } = fields;

  const nextCantidad = cantidad !== undefined ? Number(cantidad) : Number(venta.cantidad);
  const nextPrecioUnitario =
    precio_unitario !== undefined ? Number(precio_unitario) : Number(venta.precio_unitario);
  const rawNextUtilidad = utilidad !== undefined ? Number(utilidad) : Number(venta.utilidad);
  const nextUtilidad = applySellerCommissionCap(venta.vendedor, rawNextUtilidad);

  if (!Number.isFinite(nextCantidad) || nextCantidad <= 0) {
    throw new Error("Cantidad invalida para actualizar la venta.");
  }

  const stockAdjustment = Number(venta.cantidad) - nextCantidad;
  const adjustment = await adjustStockForSale(venta, stockAdjustment);

  const oldSubtotal = Number(venta.cantidad) * Number(venta.precio_unitario);
  const newSubtotal = nextCantidad * nextPrecioUnitario;

  let addPendingSaldo = 0;
  if (venta.pedido.pagado_al_vendedor) {
    addPendingSaldo = Number(venta.utilidad) - nextUtilidad;
  } else {
    addPendingSaldo =
      -(oldSubtotal - Number(venta.utilidad)) + (newSubtotal - nextUtilidad);
  }

  const updatedSale = await SaleRepository.updateSale({
    _id: id as any,
    cantidad: nextCantidad,
    precio_unitario: nextPrecioUnitario,
    utilidad: nextUtilidad,
    ...others,
  } as any);
  await InternalOrderReservationService.syncOrderReservationsSafe(String(venta.pedido?._id || venta.pedido));

  const pendingExternal = venta.pedido?.external_integration_id && !["Entregado", "interno"].includes(String(venta.pedido.estado_pedido));
  if (!pendingExternal) await SellerService.updateSellerSaldo(venta.vendedor, addPendingSaldo);
  await FinanceStatsAggregateService.markDateDirty(venta?.pedido?.fecha_pedido || new Date());
  await recordSaleAudit({
    eventType: "sale_stock_adjusted",
    sourceModule: "sale.update",
    sourceId: buildSaleSourceId(venta, id),
    actor: auditActor,
    sale: venta,
    adjustment,
    metadata: {
      action: "update",
      nextCantidad,
    },
  });
  return updatedSale;
};

const deleteSaleById = async (id: string, id_sucursal?: string, auditActor?: InventoryAuditActor) => {
  const venta = await SaleRepository.findById(id);
  if (!venta) return null;

  const adjustment = await adjustStockForSale(venta, Number(venta.cantidad));

  const subtotal = Number(venta.cantidad) * Number(venta.precio_unitario);
  const addPendingSaldo = venta.pedido.pagado_al_vendedor
    ? -Number(venta.utilidad)
    : subtotal - Number(venta.utilidad);

  const pendingExternal = venta.pedido?.external_integration_id && !["Entregado", "interno"].includes(String(venta.pedido.estado_pedido));
  const resSaldo = pendingExternal ? true : await SellerService.updateSellerSaldo(venta.vendedor, -addPendingSaldo);
  if (!resSaldo) {
    return null;
  }

  await PedidoModel.findByIdAndUpdate(venta.pedido, {
    $pull: { venta: venta._id },
  });
  await VendedorModel.findByIdAndUpdate(venta.vendedor, {
    $pull: { venta: venta._id },
  });

  const deleted = await SaleRepository.deleteSaleById(id);
  await InternalOrderReservationService.syncOrderReservationsSafe(String(venta.pedido?._id || venta.pedido));
  await FinanceStatsAggregateService.markDateDirty(venta?.pedido?.fecha_pedido || new Date());
  await recordSaleAudit({
    eventType: "sale_deleted_stock_restored",
    sourceModule: "sale.delete",
    sourceId: buildSaleSourceId(venta, id),
    actor: auditActor,
    sale: venta,
    adjustment,
    metadata: {
      action: "delete",
    },
  });
  return deleted;
};

const getRawSalesBySellerId = async (sellerId: string) => {
  const sales = await SaleRepository.findBySellerId(sellerId);
  if (!sales || sales.length === 0) {
    return [];
  }
  return sales;
};

export const SaleService = {
  getAllSales,
  registerSale,
  registerMultipleSales,
  getSalesByShippingId,
  getProductDetailsByProductId,
  updateProducts,
  deleteProducts,
  getProductsBySellerId,
  updateSales,
  deleteSalesByIds,
  getDataPaymentProof,
  updateSalesOfProducts,
  deleteSalesOfProducts,
  updateSaleById,
  deleteSaleById,
  deleteSalesByIdsAndPullFromPedido,
  getRawSalesBySellerId,
};
