import { ProductRepository } from "../repositories/product.repository";
import { FeatureRepository } from "../repositories/feature.repository";
import { ICaracteristicas } from "../entities/ICaracteristicas";
import { IProducto } from "../entities/IProducto";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { QRService } from "./qr.service"; 
import puppeteer from "puppeteer";
import ejs from "ejs";
import path from "path";
import fs from "fs/promises";
import { Buffer } from "buffer";
import { Types } from 'mongoose';
import ExcelJS from "exceljs";
import { IProductoDocument } from "../entities/documents/IProductoDocument";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { CategoriaModel } from "../entities/implements/CategoriaSchema";
import { ProductPromotionModel } from "../entities/implements/ProductPromotionSchema";
import { IngresoModel } from "../entities/implements/IngresoSchema";
import { ProductVariantKeyService } from "./productVariantKey.service";
import { createVariantKey } from "../utils/variantKey";
import { InventoryAuditActor, InventoryAuditService } from "./inventoryAudit.service";
import { NotificationService } from "./notification.service";
import { UserModel } from "../entities/implements/UserSchema";
import { CRITICAL_STOCK_THRESHOLD } from "../constants/stock";
import { getSellerToolsConfig, sellerToolEnabled } from "./sellerTools.service";

interface Feature {
  feature: string;
  values: string[];
}

const TEMPORARY_PRODUCT_CATEGORY = "Temporal";

const resolveTemporaryProductCategoryId = async () => {
  const category = await CategoriaModel.findOneAndUpdate(
    { categoria: TEMPORARY_PRODUCT_CATEGORY },
    { $setOnInsert: { categoria: TEMPORARY_PRODUCT_CATEGORY } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  return category._id;
};

const normalizeVariantsForEntry = (variants: any): Record<string, string> => {
  if (!variants) return {};
  if (variants instanceof Map) return Object.fromEntries(variants.entries());
  if (typeof variants.toObject === "function") return variants.toObject();
  return Object.fromEntries(
    Object.entries(variants).map(([key, value]) => [key, String(value ?? "")])
  );
};

const notifyCriticalStockIfNeeded = async (
  beforeProduct: any,
  afterProduct: any,
  productId: string,
  sucursalId: string
) => {
  if (!beforeProduct || !afterProduct) return;

  const sellerId = String(afterProduct?.id_vendedor || beforeProduct?.id_vendedor || "").trim();
  if (!sellerId || !Types.ObjectId.isValid(sellerId)) return;
  const [seller, toolsConfig] = await Promise.all([
    VendedorModel.findById(sellerId).select("can_access_stock_alerts seller_tools_offer_version").lean(),
    getSellerToolsConfig(),
  ]);
  if (!sellerToolEnabled(seller, toolsConfig, "alerts")) return;

  const beforeBranch = (beforeProduct.sucursales || []).find(
    (branch: any) => String(branch?.id_sucursal || "") === String(sucursalId || "")
  );
  const afterBranch = (afterProduct.sucursales || []).find(
    (branch: any) => String(branch?.id_sucursal || "") === String(sucursalId || "")
  );

  if (!beforeBranch || !afterBranch) return;

  const beforeCombinations = Array.isArray(beforeBranch.combinaciones) ? beforeBranch.combinaciones : [];
  const afterCombinations = Array.isArray(afterBranch.combinaciones) ? afterBranch.combinaciones : [];

  const recipients = await UserModel.find({
    role: "seller",
    vendedor: new Types.ObjectId(sellerId),
  })
    .select("_id")
    .lean();
  const userIds = recipients.map((user: any) => String(user?._id || "")).filter(Boolean);
  if (!userIds.length) return;

  for (const afterCombination of afterCombinations) {
    const stockAfter = Number(afterCombination?.stock || 0);
    if (stockAfter > CRITICAL_STOCK_THRESHOLD) continue;

    const variantKey = String(afterCombination?.variantKey || "").trim();
    const beforeCombination = beforeCombinations.find((candidate: any) => {
      if (variantKey && String(candidate?.variantKey || "").trim() === variantKey) return true;
      return (
        createVariantKey(productId, normalizeVariantsForEntry(candidate?.variantes)) ===
        createVariantKey(productId, normalizeVariantsForEntry(afterCombination?.variantes))
      );
    });
    const stockBefore = Number(beforeCombination?.stock || 0);
    if (stockBefore <= CRITICAL_STOCK_THRESHOLD) continue;

    const productName = String(afterProduct?.nombre_producto || beforeProduct?.nombre_producto || "Producto");
    const variantLabel = Object.values(afterCombination?.variantes || {}).filter(Boolean).join(" / ") || "Variante";
    const branchName = String(afterBranch?.id_sucursal?.nombre || afterBranch?.nombre || "");
    const tag = `critical-stock:${productId}:${sucursalId}:${variantKey || variantLabel}`;

    await NotificationService.notifyUsers({
      userIds,
      type: "critical_stock",
      title: stockAfter <= 0 ? "Stock agotado" : "Stock critico",
      body: `${productName} - ${variantLabel} quedo en ${stockAfter} unidades${branchName ? ` en ${branchName}` : ""}.`,
      role: "seller",
      data: {
        productId,
        sucursalId,
        variantKey,
        stock: stockAfter,
        threshold: CRITICAL_STOCK_THRESHOLD,
      },
      dedupeKey: tag,
      urlPath: "/stock",
      pushTag: tag,
    });
  }
};

const buildVariantEntryName = (productName: string, variants: Record<string, string>) => {
  const variantLabel = Object.values(variants).filter(Boolean).join(" / ");
  return variantLabel ? `${productName} - ${variantLabel}` : productName;
};

const buildVariantLabel = (variants: Record<string, string>) =>
  Object.values(normalizeVariantsForEntry(variants)).filter(Boolean).join(" / ");

const normalizeText = (value: unknown) => String(value ?? "").trim();

const buildInventoryVariantKey = (row: {
  productId?: unknown;
  _id?: unknown;
  variantKey?: unknown;
  variantes?: unknown;
  variantes_obj?: unknown;
}) => {
  const productId = normalizeText(row.productId || row._id);
  const variantKey = normalizeText(row.variantKey);
  if (variantKey) return `${productId}::${variantKey}`;

  const variants = normalizeVariantsForEntry(row.variantes || row.variantes_obj);
  return `${productId}::${JSON.stringify(variants)}`;
};

const roundMoney = (value: number) => Number(value.toFixed(2));

const getPriceChangeAlert = (row: any) => {
  const changedAt = row?.priceChangedAt ? new Date(row.priceChangedAt) : null;
  const previousPrice = Number(row?.previousPrice);
  const currentPrice = Number(row?.precio ?? row?.price);
  if (!changedAt || Number.isNaN(changedAt.getTime()) || !Number.isFinite(previousPrice) || !Number.isFinite(currentPrice)) return null;
  if (Date.now() - changedAt.getTime() > 7 * 24 * 60 * 60 * 1000) return null;
  return { previousPrice, currentPrice, changedAt: changedAt.toISOString() };
};

const normalizePromotionTiers = (tiers: any[] = []) =>
  tiers
    .map((tier) => ({
      minQuantity: Math.max(2, Math.floor(Number(tier?.minQuantity || 0))),
      unitPrice: roundMoney(Math.max(0, Number(tier?.unitPrice || 0)))
    }))
    .filter((tier) => tier.minQuantity >= 2 && tier.unitPrice > 0)
    .sort((left, right) => left.minQuantity - right.minQuantity);

const isPromotionPayloadInvalid = (simplePrice: number | null, tiers: any[] = []) =>
  simplePrice !== null && normalizePromotionTiers(tiers).length > 0;

const resolvePromotionPricing = (basePrice: number, promotion?: any, quantity = 1) => {
  const conditionalQuestion = String(promotion?.pregunta_condicional || "").trim();
  const simplePrice =
    promotion?.precio_simple === undefined || promotion?.precio_simple === null
      ? null
      : roundMoney(Math.max(0, Number(promotion.precio_simple)));
  const tiers = normalizePromotionTiers(promotion?.escalas || []);
  const safeQuantity = Math.max(1, Math.floor(Number(quantity || 1)));
  const matchedTier = [...tiers]
    .sort((left, right) => right.minQuantity - left.minQuantity)
    .find((tier) => safeQuantity >= tier.minQuantity);
  const effectivePrice = conditionalQuestion ? basePrice : matchedTier?.unitPrice ?? simplePrice ?? basePrice;
  const discountPercent =
    basePrice > 0 ? roundMoney(((basePrice - effectivePrice) / basePrice) * 100) : 0;

  return {
    basePrice: roundMoney(Math.max(0, Number(basePrice || 0))),
    effectivePrice: roundMoney(Math.max(0, Number(effectivePrice || 0))),
    discountPercent: Math.max(0, discountPercent),
    simplePrice,
    tiers,
    matchedTier,
    title: String(promotion?.titulo || "").trim() || null,
    conditionalQuestion: conditionalQuestion || null,
    startsAt: promotion?.fecha_inicio || null,
    endsAt: promotion?.fecha_fin || null,
    scope: promotion?.scope || null
  };
};

const enrichRowsWithPromotionPricing = async (rows: any[], quantity = 1) => {
  const safeRows = Array.isArray(rows) ? rows : [];
  if (!safeRows.length) return safeRows;

  const productIds = Array.from(
    new Set(
      safeRows
        .map((row) => normalizeText(row?.productId || row?._id || row?.id_producto))
        .filter(Boolean)
    )
  ).filter((id) => Types.ObjectId.isValid(id));
  const variantKeys = Array.from(
    new Set(
      safeRows
        .map((row) => normalizeText(row?.variantKey))
        .filter(Boolean)
    )
  );

  if (!productIds.length || !variantKeys.length) {
    return safeRows.map((row) => ({
      ...row,
      precio_original: Number(row?.precio || row?.price || 0),
      precio: Number(row?.precio || row?.price || 0),
      pricingPromotion: null,
      priceChangeAlert: getPriceChangeAlert(row)
    }));
  }

  const promotions = await ProductPromotionModel.find({
    id_producto: { $in: productIds.map((id) => new Types.ObjectId(id)) },
    variantKey: { $in: variantKeys },
    estado: "active",
    fecha_inicio: { $lte: new Date() },
    fecha_fin: { $gte: new Date() },
    scope: { $in: ["interno", "ambos"] }
  })
    .select("id_producto variantKey scope titulo pregunta_condicional precio_simple escalas fecha_inicio fecha_fin")
    .lean();

  const promotionMap = new Map(
    promotions
      .filter((promotion: any) => {
        const simplePrice =
          promotion?.precio_simple === undefined || promotion?.precio_simple === null
            ? null
            : roundMoney(Math.max(0, Number(promotion.precio_simple)));
        return !isPromotionPayloadInvalid(simplePrice, promotion?.escalas || []) || Boolean(promotion?.pregunta_condicional);
      })
      .map((promotion: any) => [
        `${String(promotion.id_producto)}::${String(promotion.variantKey)}`,
        promotion
      ])
  );

  return safeRows.map((row) => {
    const productId = normalizeText(row?.productId || row?._id || row?.id_producto);
    const variantKey = normalizeText(row?.variantKey);
    const promotion = promotionMap.get(`${productId}::${variantKey}`);
    const basePrice = Number(row?.precio ?? row?.price ?? 0);
    const pricing = promotion ? resolvePromotionPricing(basePrice, promotion, quantity) : null;

    return {
      ...row,
      precio_original: pricing?.basePrice ?? roundMoney(Math.max(0, basePrice)),
      precio: pricing?.effectivePrice ?? roundMoney(Math.max(0, basePrice)),
      discountPercent: pricing?.discountPercent ?? 0,
      pricingPromotion: pricing
        ? {
            label: pricing.title,
            startsAt: pricing.startsAt,
            endsAt: pricing.endsAt,
            tiers: pricing.tiers,
            simplePrice: pricing.simplePrice,
            effectivePrice: pricing.effectivePrice,
            discountPercent: pricing.discountPercent,
            matchedTier: pricing.matchedTier,
            scope: pricing.scope,
            pricingMode: pricing.conditionalQuestion ? "conditional" : (pricing.tiers.length > 0 ? "tiers" : "simple"),
            conditionalQuestion: pricing.conditionalQuestion
          }
        : null,
      priceChangeAlert: getPriceChangeAlert(row)
    };
  });
};

const getActiveSellerIdsForBranch = async (sucursalId: string) => {
  const sellers = await VendedorModel.find({})
    .select("nombre apellido marca fecha_vigencia pago_sucursales")
    .lean();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const activeSellers = sellers.filter((seller: any) => {
    const sellerValidUntil = seller?.fecha_vigencia ? new Date(seller.fecha_vigencia) : null;
    if (sellerValidUntil) sellerValidUntil.setHours(0, 0, 0, 0);
    if (sellerValidUntil && sellerValidUntil < today) return false;

    return (seller?.pago_sucursales || []).some((payment: any) => {
      const paymentBranchId = normalizeText(payment?.id_sucursal?._id || payment?.id_sucursal);
      if (paymentBranchId !== normalizeText(sucursalId)) return false;
      if (payment?.activo === false) return false;

      const rawExit = payment?.fecha_salida || seller?.fecha_vigencia;
      if (!rawExit) return true;
      const exit = new Date(rawExit);
      exit.setHours(0, 0, 0, 0);
      return exit >= today;
    });
  });

  const sellerNameById = new Map<string, string>();
  activeSellers.forEach((seller: any) => {
    const id = normalizeText(seller?._id);
    const brand = normalizeText(seller?.marca);
    const fullName = [seller?.nombre, seller?.apellido].map((part) => normalizeText(part)).filter(Boolean).join(" ");
    const name = [brand, fullName].filter(Boolean).join(" - ");
    sellerNameById.set(id, name || "Vendedor");
  });

  return {
    sellerIds: activeSellers.map((seller: any) => normalizeText(seller?._id)).filter(Boolean),
    sellerNameById
  };
};

const findBranchById = (product: any, branchId: string) =>
  (product?.sucursales || []).find(
    (branch: any) => String(branch?.id_sucursal?._id || branch?.id_sucursal || "") === String(branchId)
  );

const variantsEqualInsensitive = (left: Record<string, string>, right: Record<string, string>) => {
  const normalizedLeft = normalizeVariantsForEntry(left);
  const normalizedRight = normalizeVariantsForEntry(right);
  const leftKeys = Object.keys(normalizedLeft);
  const rightKeys = Object.keys(normalizedRight);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      String(normalizedLeft[key] || "").trim().toLowerCase() ===
      String(normalizedRight[key] || "").trim().toLowerCase()
  );
};

const findCombinationByVariants = (product: any, branchId: string, variants: Record<string, string>) => {
  const branch = findBranchById(product, branchId);
  if (!branch) return null;
  const normalizedVariants = normalizeVariantsForEntry(variants);
  const combination = (branch?.combinaciones || []).find((candidate: any) =>
    variantsEqualInsensitive(candidate?.variantes || {}, normalizedVariants)
  );
  return combination ? { branch, combination } : null;
};

const findCombinationByVariantKey = (product: any, branchId: string, variantKey: string) => {
  const branch = findBranchById(product, branchId);
  if (!branch) return null;
  const combination = (branch?.combinaciones || []).find((candidate: any) => {
    const resolvedKey = String(candidate?.variantKey || createVariantKey(String(product?._id || ""), candidate?.variantes || {}));
    return resolvedKey === String(variantKey);
  });
  return combination ? { branch, combination } : null;
};

const recordSingleProductAudit = async (params: {
  eventType: string;
  sourceModule: string;
  sourceId?: string;
  actor?: InventoryAuditActor;
  product: any;
  branchId: string;
  variantKey?: string;
  variants?: Record<string, string>;
  stockBefore: number;
  stockAfter: number;
  comment?: string;
  metadata?: Record<string, unknown>;
}) => {
  if (Number(params.stockBefore) === Number(params.stockAfter)) return;
  const variantAttributes = normalizeVariantsForEntry(params.variants || {});
  await InventoryAuditService.recordEventSafe({
    eventType: params.eventType,
    sourceModule: params.sourceModule,
    sourceId: params.sourceId,
    actor: params.actor,
    sellerId: normalizeText(params.product?.id_vendedor),
    branchId: normalizeText(params.branchId),
    comment: params.comment,
    metadata: params.metadata,
    movements: [
      {
        productId: normalizeText(params.product?._id),
        productNameSnapshot: normalizeText(params.product?.nombre_producto) || "Producto",
        variantKey:
          normalizeText(params.variantKey) ||
          createVariantKey(normalizeText(params.product?._id), variantAttributes),
        variantLabelSnapshot: buildVariantLabel(variantAttributes),
        variantAttributesSnapshot: variantAttributes,
        sellerId: normalizeText(params.product?.id_vendedor),
        branchId: normalizeText(params.branchId),
        stockBefore: Number(params.stockBefore || 0),
        stockAfter: Number(params.stockAfter || 0),
      },
    ],
  });
};

const recordMultiMovementAudit = async (params: {
  eventType: string;
  sourceModule: string;
  sourceId?: string;
  actor?: InventoryAuditActor;
  sellerId?: string;
  branchId?: string;
  comment?: string;
  metadata?: Record<string, unknown>;
  movements: Array<{
    productId: string;
    productNameSnapshot: string;
    variantKey?: string;
    variantAttributesSnapshot?: Record<string, string>;
    stockBefore: number;
    stockAfter: number;
    sellerId?: string;
    branchId?: string;
  }>;
}) => {
  const safeMovements = params.movements.filter(
    (movement) => Number(movement.stockBefore) !== Number(movement.stockAfter)
  );
  if (safeMovements.length === 0) return;
  await InventoryAuditService.recordEventSafe({
    eventType: params.eventType,
    sourceModule: params.sourceModule,
    sourceId: params.sourceId,
    actor: params.actor,
    sellerId: params.sellerId,
    branchId: params.branchId,
    comment: params.comment,
    metadata: params.metadata,
    movements: safeMovements.map((movement) => ({
      ...movement,
      variantLabelSnapshot: buildVariantLabel(movement.variantAttributesSnapshot || {}),
    })),
  });
};

const registerInitialStockEntries = async (product: IProductoDocument) => {
  if (product.esTemporal || !product.id_vendedor) return;

  const entriesToCreate = (product.sucursales || []).flatMap((sucursal: any) =>
    (sucursal.combinaciones || [])
      .filter((combination: any) => Number(combination?.stock || 0) > 0)
      .map((combination: any) => {
        const variants = normalizeVariantsForEntry(combination.variantes);
        return {
          fecha_ingreso: product.fecha_de_ingreso || new Date(),
          estado: "confirmado",
          cantidad_ingreso: Number(combination.stock || 0),
          nombre_variante: buildVariantEntryName(product.nombre_producto, variants),
          producto: product._id,
          vendedor: product.id_vendedor,
          sucursal: sucursal.id_sucursal,
          combinacion: variants,
        };
      })
  );

  if (!entriesToCreate.length) return;

  const createdEntries = await IngresoModel.insertMany(entriesToCreate);
  const entryIds = createdEntries.map((entry) => entry._id);
  product.ingreso = [...(product.ingreso || []), ...entryIds];
  await product.save();
  await VendedorModel.findByIdAndUpdate(product.id_vendedor, {
    $push: { ingreso: { $each: entryIds } },
  });
};

const getAllProducts = async () => {
  return await ProductRepository.findAll();
};
const getAllTemporaryProducts = async () => {
  return await ProductRepository.findAllTemporales();
};


const registerProduct = async (product: IProducto, auditActor?: InventoryAuditActor): Promise<any> => {
  console.log("🛠 Entrando a ProductService.registerProduct");
  
  try {
    console.log("📦 Datos de producto recibidos:", JSON.stringify(product, null, 2));

    if (product.esTemporal) {
      product.id_categoria = await resolveTemporaryProductCategoryId();
    }

    const nuevoProducto = await ProductRepository.registerProduct(product);
    console.log("✅ Producto guardado en DB con _id:", nuevoProducto._id);

    const variantKeysChanged = ProductVariantKeyService.applyVariantKeysToProduct(nuevoProducto);
    if (variantKeysChanged) {
      await nuevoProducto.save();
    }

    // Generar QR
    try {
      const { qrPath, productCode, productURL } = await QRService.generateAndSaveQR(
        nuevoProducto._id.toString()
      );
      nuevoProducto.qrCode = productCode;
      nuevoProducto.qrImagePath = qrPath;
      nuevoProducto.qrProductURL = productURL;
      await nuevoProducto.save();
      console.log(`✅ QR generado: ${productCode}`);
    } catch (qrError) {
      console.error('⚠️ Error generando QR para producto:', qrError);
    }

    // Asociar a vendedor
    if (nuevoProducto.id_vendedor) {
      console.log("🔍 Buscando vendedor con ID:", nuevoProducto.id_vendedor);
      await VendedorModel.findByIdAndUpdate(
        nuevoProducto.id_vendedor,
        { $push: { producto: nuevoProducto._id } }
      );

      const rawVendedor = await VendedorModel.findById(nuevoProducto.id_vendedor).lean();
      if (!rawVendedor) throw new Error("Vendedor no encontrado");

      console.log("✅ Vendedor encontrado:", rawVendedor);

      const vendedor = rawVendedor as unknown as { pago_sucursales: { id_sucursal: string | Types.ObjectId; activo?: boolean }[] };
      const sucursalesHabilitadas = (vendedor.pago_sucursales || []).filter((sucursal) => sucursal?.activo !== false);

      if (!nuevoProducto.esTemporal && sucursalesHabilitadas.length > 0 && nuevoProducto.sucursales?.length) {
        const combinacionesReferencia = nuevoProducto.sucursales[0]?.combinaciones || [];
        for (const sucursal of sucursalesHabilitadas) {
          const id_sucursal = new Types.ObjectId(sucursal.id_sucursal.toString());
          const yaExiste = nuevoProducto.sucursales.some(
            s => s.id_sucursal.toString() === id_sucursal.toString()
          );
          if (yaExiste) continue;
          nuevoProducto.sucursales.push({
            id_sucursal,
            combinaciones: combinacionesReferencia.map(c => ({
              variantes: c.variantes,
              variantKey: c.variantKey || createVariantKey(nuevoProducto._id.toString(), c.variantes),
              precio: c.precio,
              stock: 0
            }))
          });
        }
        await nuevoProducto.save();
      }
    }

    await registerInitialStockEntries(nuevoProducto);
    const initialStockMovements = (nuevoProducto.sucursales || []).flatMap((sucursal: any) =>
      (sucursal.combinaciones || [])
        .filter((combination: any) => Number(combination?.stock || 0) > 0)
        .map((combination: any) => ({
          productId: normalizeText(nuevoProducto._id),
          productNameSnapshot: normalizeText(nuevoProducto.nombre_producto),
          variantKey:
            normalizeText(combination?.variantKey) ||
            createVariantKey(normalizeText(nuevoProducto._id), normalizeVariantsForEntry(combination?.variantes)),
          variantAttributesSnapshot: normalizeVariantsForEntry(combination?.variantes),
          stockBefore: 0,
          stockAfter: Number(combination?.stock || 0),
          sellerId: normalizeText(nuevoProducto.id_vendedor),
          branchId: normalizeText(sucursal?.id_sucursal),
        }))
    );
    await recordMultiMovementAudit({
      eventType: "initial_stock_registered",
      sourceModule: "product.register",
      sourceId: normalizeText(nuevoProducto._id),
      actor: auditActor,
      sellerId: normalizeText(nuevoProducto.id_vendedor),
      movements: initialStockMovements,
      metadata: {
        source: "product.register",
      },
    });

    return nuevoProducto;
  } catch (err: any) {
    console.error("❌ Error exacto en ProductService.registerProduct:", err?.message || err);
    throw err;
  }
};

const regenerateProductQR = async (productId: string): Promise<{
  qrCode: string;
  qrImagePath: string;
  qrProductURL: string;
  qrBase64?: string;
}> => {
  const producto = await ProductRepository.findById(productId);
  if (!producto) throw new Error("Producto no encontrado");

  // Generar nuevo QR
  const { qrPath, productCode, productURL } = await QRService.generateAndSaveQR(productId);
  const { qrBase64 } = await QRService.generateQRBase64(productId, productCode);

  // Actualizar producto
  await ProductRepository.updateProduct(productId, {
    qrCode: productCode,
    qrImagePath: qrPath,
    qrProductURL: productURL
  });

  return {
    qrCode: productCode,
    qrImagePath: qrPath,
    qrProductURL: productURL,
    qrBase64
  };
};

const getProductQR = async (productId: string, format: 'path' | 'base64' = 'path') => {
  const producto = await ProductRepository.findById(productId);
  if (!producto) throw new Error("Producto no encontrado");

  if (!producto.qrCode) {
    // Si no tiene QR, generarlo
    return await regenerateProductQR(productId);
  }

  if (format === 'base64') {
    const { qrBase64 } = await QRService.generateQRBase64(productId, producto.qrCode);
    return {
      qrCode: producto.qrCode,
      qrImagePath: producto.qrImagePath,
      qrProductURL: producto.qrProductURL,
      qrBase64
    };
  }

  return {
    qrCode: producto.qrCode,
    qrImagePath: producto.qrImagePath,
    qrProductURL: producto.qrProductURL
  };
};

const findProductByQRCode = async (qrCode: string) => {
  return await ProductRepository.findByQRCode(qrCode);
};

const getFeaturesById = async (productId: string) => {
  const product = await ProductRepository.findById(productId);
  if (!product) throw new Error("Producto no encontrado");

  const features = await FeatureRepository.getFeaturesByProductId(product);

  return features.reduce((acc, cur) => {
    const existing = acc.find(f => f.feature === cur.feature);
    if (existing) {
      existing.values.push(cur.value);
    } else {
      acc.push({ feature: cur.feature, values: [cur.value] });
    }
    return acc;
  }, [] as Feature[]);
};

const addFeatureToProduct = async (productId: string, featureData: any) => {
  const product = await ProductRepository.findById(productId);
  if (!product) throw new Error("Producto no encontrado");

  const feature: ICaracteristicas = {
    ...featureData,
    product: product._id
  };

  return await FeatureRepository.registerFeature(feature);
};

const getProductById = async (productId: string) => {
  const product = await ProductRepository.findById(productId);
  if (!product) throw new Error("Producto no encontrado");
  return product;
};

const getAllProductsEntryAmountBySellerId = async (sellerId: string) => {
  const products = await ProductRepository.findBySellerId(sellerId);
  if (!products) throw new Error("No hay productos para ese vendedor");
  return products;
};

const getProductStock = async (productId: string, sucursalId: string) => {
  return await ProductRepository.getStockForSucursal(productId, sucursalId);
};

const getAllStockByProductId = async (productId: string) => {
  return await ProductRepository.getAllStockByProductId(productId);
};

const updateStockInSucursal = async (
  productId: string,
  sucursalId: string,
  variante: string,
  stock: number
) => {
  const before = await ProductoModel.findById(productId);
  const updated = await ProductRepository.updateStockInSucursal(productId, sucursalId, variante, stock);
  await notifyCriticalStockIfNeeded(before, updated, productId, sucursalId);
  return updated;
};

const updatePrice = async (
  updates:
  | {
    productId: string;
    variantKey?: string;
    variantes?: Record<string, string>;
    precio: number;
  }
  | {
    productId: string;
    variantKey?: string;
    variantes?: Record<string, string>;
    precio: number;
  }[]
) => {
  const normalizedUpdates = Array.isArray(updates) ? updates : [updates];
  const result = [];
  const byProduct = new Map<string, typeof normalizedUpdates>();

  for (const u of normalizedUpdates) {
    const group = byProduct.get(u.productId) || [];
    group.push(u);
    byProduct.set(u.productId, group);
  }
  for (const [productId, productUpdates] of byProduct) {
    const updated = await ProductRepository.updatePricesInSucursal(productId, productUpdates);
    result.push(updated);
  }

  return result;
};


const updateSubvariantStock = async (params: {
  productId: string;
  sucursalId: string;
  varianteNombre: string;
  subvarianteNombre: string;
  stock: number;
}) => {
  const before = await ProductoModel.findById(params.productId);
  const updated = await ProductRepository.updateStockOfSubvariant(
    params.productId,
    params.sucursalId,
    params.varianteNombre,
    params.subvarianteNombre,
    params.stock
  );
  await notifyCriticalStockIfNeeded(before, updated, params.productId, params.sucursalId);
  return updated;
};

const updateStockByVariantCombination = async ({
  productId,
  sucursalId,
  variantes,
  stock,
  stockMode,
  auditActor
}: {
  productId: string,
  sucursalId: string,
  variantes: Record<string, string>,
  stock: number,
  stockMode?: "absolute" | "delta",
  auditActor?: InventoryAuditActor
}) => {
  const productBefore = await ProductoModel.findById(productId);
  if (!productBefore) throw new Error("Producto no encontrado");

  const matchBefore = findCombinationByVariants(productBefore, sucursalId, variantes);
  if (!matchBefore) throw new Error("No se encontró la combinación");

  const stockBefore = Number(matchBefore.combination?.stock || 0);
  const normalizedStock = Number(stock || 0);
  if (!Number.isFinite(normalizedStock)) {
    throw new Error("El stock debe ser un numero valido");
  }

  const nextStock =
    stockMode === "delta"
      ? Math.max(0, stockBefore + Math.trunc(normalizedStock))
      : Math.max(0, Math.floor(normalizedStock));
  const updatedProduct = await ProductRepository.updateStockByVariantCombination(
    productId,
    sucursalId,
    variantes,
    nextStock
  );

  await notifyCriticalStockIfNeeded(productBefore, updatedProduct, productId, sucursalId);

  await recordSingleProductAudit({
    eventType: "manual_stock_adjustment",
    sourceModule: "product.update-subvariant-stock",
    sourceId: `${productId}:${sucursalId}:${matchBefore.combination?.variantKey || ""}`,
    actor: auditActor,
    product: productBefore,
    branchId: sucursalId,
    variantKey:
      normalizeText(matchBefore.combination?.variantKey) ||
      createVariantKey(productId, normalizeVariantsForEntry(matchBefore.combination?.variantes)),
    variants: normalizeVariantsForEntry(matchBefore.combination?.variantes),
    stockBefore,
    stockAfter: nextStock,
    metadata: {
      source: "stock-management",
    },
  });

  return updatedProduct;
};
const addVariantToProduct = async (
  productId: string,
  sucursalId: string,
  combinaciones: {
    variantes: Record<string, string>,
    precio: number,
    stock: number
  }[],
  auditActor?: InventoryAuditActor
): Promise<IProductoDocument | null> => {
  const producto = await ProductoModel.findById(productId);
  if (!producto) throw new Error("Producto no encontrado");

  const vendedor = await VendedorModel.findById(producto.id_vendedor).lean();
  if (!vendedor) throw new Error("Vendedor no encontrado");

  // 🔧 casting correcto
  const sucursalesHabilitadas =
    (vendedor.pago_sucursales as { id_sucursal: string | Types.ObjectId; activo?: boolean }[])?.filter(
      (sucursal) => sucursal?.activo !== false
    ) || [];

  const normalizedCombinaciones = combinaciones.map((c) => ({
    ...c,
    variantKey: (c as any).variantKey || createVariantKey(productId, c.variantes)
  }));
  const entriesToCreate: any[] = [];
  const auditMovements: Array<{
    productId: string;
    productNameSnapshot: string;
    variantKey?: string;
    variantAttributesSnapshot?: Record<string, string>;
    stockBefore: number;
    stockAfter: number;
    sellerId?: string;
    branchId?: string;
  }> = [];

  for (const sucursalPago of sucursalesHabilitadas) {
    const id_sucursal = sucursalPago.id_sucursal.toString();
    const isTargetBranch = sucursalId.toString() === id_sucursal;

    let sucursalProducto = producto.sucursales.find(
      s => (s as any).id_sucursal.toString() === id_sucursal
    );

    if (!sucursalProducto) {
      // Crear sucursal nueva
        producto.sucursales.push({
          id_sucursal: new Types.ObjectId(id_sucursal),
          combinaciones: normalizedCombinaciones.map(c => {
            const stock = isTargetBranch ? Number(c.stock || 0) : 0;
            if (isTargetBranch && stock > 0) {
              const variants = normalizeVariantsForEntry(c.variantes);
              entriesToCreate.push({
                fecha_ingreso: new Date(),
                estado: "confirmado",
                cantidad_ingreso: stock,
                nombre_variante: buildVariantEntryName(producto.nombre_producto, variants),
                producto: producto._id,
                vendedor: producto.id_vendedor,
                sucursal: new Types.ObjectId(id_sucursal),
                combinacion: variants,
              });
              auditMovements.push({
                productId: normalizeText(producto._id),
                productNameSnapshot: normalizeText(producto.nombre_producto),
                variantKey: normalizeText(c.variantKey),
                variantAttributesSnapshot: variants,
                stockBefore: 0,
                stockAfter: stock,
                sellerId: normalizeText(producto.id_vendedor),
                branchId: id_sucursal,
              });
            }
            return {
              variantes: c.variantes,
              variantKey: c.variantKey,
              precio: c.precio,
              stock
            };
          })
        });
      } else {
        // Agregar combinaciones faltantes
      for (const nueva of normalizedCombinaciones) {
        const yaExiste = sucursalProducto.combinaciones.some(c =>
          Object.keys(c.variantes).length === Object.keys(nueva.variantes).length &&
          Object.keys(nueva.variantes).every(
            key => c.variantes[key]?.toLowerCase?.() === nueva.variantes[key]?.toLowerCase?.()
          )
        );

        if (!yaExiste) {
          const stock = isTargetBranch ? Number(nueva.stock || 0) : 0;
          sucursalProducto.combinaciones.push({
            variantes: nueva.variantes,
            variantKey: nueva.variantKey,
            precio: nueva.precio,
            stock
          });
          if (isTargetBranch && stock > 0) {
            const variants = normalizeVariantsForEntry(nueva.variantes);
            entriesToCreate.push({
              fecha_ingreso: new Date(),
              estado: "confirmado",
              cantidad_ingreso: stock,
              nombre_variante: buildVariantEntryName(producto.nombre_producto, variants),
              producto: producto._id,
              vendedor: producto.id_vendedor,
              sucursal: new Types.ObjectId(id_sucursal),
              combinacion: variants,
            });
            auditMovements.push({
              productId: normalizeText(producto._id),
              productNameSnapshot: normalizeText(producto.nombre_producto),
              variantKey: normalizeText(nueva.variantKey),
              variantAttributesSnapshot: variants,
              stockBefore: 0,
              stockAfter: stock,
              sellerId: normalizeText(producto.id_vendedor),
              branchId: id_sucursal,
            });
          }
        }
      }
    }
  }

  const savedProduct = await producto.save();

  if (entriesToCreate.length) {
    const createdEntries = await IngresoModel.insertMany(entriesToCreate);
    const entryIds = createdEntries.map((entry) => entry._id);
    savedProduct.ingreso = [...(savedProduct.ingreso || []), ...entryIds];
    await savedProduct.save();
    await VendedorModel.findByIdAndUpdate(savedProduct.id_vendedor, {
      $push: { ingreso: { $each: entryIds } },
    });
  }

  await recordMultiMovementAudit({
    eventType: "variant_stock_initialized",
    sourceModule: "product.add-variant",
    sourceId: normalizeText(savedProduct?._id),
    actor: auditActor,
    sellerId: normalizeText(savedProduct?.id_vendedor),
    branchId: sucursalId,
    metadata: {
      source: "product.add-variant",
    },
    movements: auditMovements,
  });

  return savedProduct;
};


const updateProduct = async (productId: string, data: Partial<IProducto>) => {
  return await ProductRepository.updateProduct(productId, data);

}
const generateIngressPDF = async (data: any): Promise<Buffer> => {
  const templatePath = path.resolve(__dirname, "../templates/ingress-pdf.ejs");
  const logoPath = path.resolve(__dirname, "../../public/logo.png");

  const logoBuffer = await fs.readFile(logoPath);
  const logoBase64 = `data:image/png;base64,${logoBuffer.toString("base64")}`;

  // Transformar los ingresos (stockData)
  const stockData = (data.ingresos || []).map((item: any) => {
    const producto = item.product || {};
    return {
      nombre_producto: producto.nombre_producto || "-",
      variantes: Object.entries(producto.variantes || {}).map(([_, v]) => v).join(" / "),
      stock: producto.stock || "",
      precio: producto.precio || "",
      ingresos: item.newStock?.stock || "",
      categoria: producto.categoria || "Ropa"
    };
  });

  // Transformar las variantes nuevas
  const variantData = (data.variantes || []).flatMap((v: any) =>
    v.combinaciones.map((c: any) => ({
      nombre_producto: v.product?.nombre_producto || "-",
      variantes: Object.entries(c.variantes || {}).map(([k, v]) => `${k}: ${v}`).join(" / "),
      stock: c.stock,
      precio: c.precio
    }))
  );

  // Transformar los productos nuevos
  const productData = (data.productos || []).map((p: any) => ({
    nombre_producto: p.nombre_producto || "-",
    variantes: p.variantes || "-",
    stock: p.stock || "",
    precio: p.precio || ""
  }));

  const html: string = await ejs.renderFile(templatePath, {
    sellerName: data.sellerName || "Vendedor no definido",
    sucursal: data.sucursalNombre || "Sucursal desconocida",
    logoBase64,
    date: new Date().toLocaleString(),
    stockData,
    variantData,
    productData
  }) as string;

  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: "networkidle0" });

  const pdfBuffer = await page.pdf({ format: "A4", printBackground: true });
  await browser.close();

  return Buffer.from(pdfBuffer);
};
const getFlatProductList = async (params?: {
  sucursalId?: string;
  sellerId?: string;
  sellerIds?: string[];
  categoryId?: string;
  inStock?: boolean;
  q?: string;
}) => {
  const rows = await ProductRepository.findFlatProductList(params);
  return await enrichRowsWithPromotionPricing(rows);
};

const getFlatProductListPage = async (params?: {
  sucursalId?: string;
  sellerId?: string;
  categoryId?: string;
  inStock?: boolean;
  q?: string;
  page?: number;
  limit?: number;
}) => {
  const result = await ProductRepository.findFlatProductListPage(params);
  return {
    ...result,
    rows: await enrichRowsWithPromotionPricing(result.rows || [])
  };
};

const generateInventoryQRReport = async (params: {
  sucursalId: string;
  sucursalLabel?: string;
  rows: any[];
}) => {
  if (!Types.ObjectId.isValid(params.sucursalId)) {
    throw new Error("sucursalId invalido");
  }

  const { sellerIds, sellerNameById } = await getActiveSellerIdsForBranch(params.sucursalId);
  const activeProducts = sellerIds.length
    ? await enrichRowsWithPromotionPricing(await ProductRepository.findFlatProductList({
        sucursalId: params.sucursalId,
        sellerIds
      }))
    : [];

  const scannedRows = Array.isArray(params.rows) ? params.rows : [];
  const activeProductByKey = new Map<string, any>(
    activeProducts.map((product: any) => [buildInventoryVariantKey(product), product])
  );
  const scannedKeys = new Set(scannedRows.map((row) => buildInventoryVariantKey(row)).filter(Boolean));

  const toReportRow = (row: any, fallback?: any) => {
    const variants = normalizeVariantsForEntry(row?.variantes || row?.variantes_obj || fallback?.variantes_obj);
    const productId = normalizeText(row?.productId || row?._id || fallback?._id);
    const sellerId = normalizeText(row?.sellerId || row?.id_vendedor || fallback?.id_vendedor);
    const systemStock = Number(row?.systemStock ?? row?.stock ?? fallback?.stock ?? 0);
    const countedStock = Number(row?.countedStock ?? 0);

    return {
      Producto: normalizeText(row?.productName || row?.nombre_producto || fallback?.nombre_producto || "Producto"),
      Variante: normalizeText(row?.variantLabel || row?.variante || fallback?.variante || Object.values(variants).join(" / ")),
      Vendedor: sellerNameById.get(sellerId) || normalizeText(row?.sellerName || row?.vendedor || fallback?.vendedor || "Vendedor"),
      Categoria: normalizeText(row?.categoryName || row?.categoria || fallback?.categoria || "Sin categoria"),
      Sucursal: normalizeText(params.sucursalLabel || row?.sucursalLabel || "Sucursal"),
      "Stock sistema": systemStock,
      "Stock contado": countedStock,
      Diferencia: countedStock - systemStock,
      Precio: Number(row?.precio ?? fallback?.precio ?? 0),
      "ID producto": productId,
      "ID vendedor": sellerId,
      "Clave variante": normalizeText(row?.variantKey || fallback?.variantKey)
    };
  };

  const countedReportRows = scannedRows.map((row) => {
    const key = buildInventoryVariantKey(row);
    return toReportRow(row, activeProductByKey.get(key));
  });

  const missingReportRows = activeProducts
    .filter((product: any) => !scannedKeys.has(buildInventoryVariantKey(product)))
    .map((product: any) => {
      const sellerId = normalizeText(product?.id_vendedor);
      return {
        Producto: normalizeText(product?.nombre_producto || "Producto"),
        Variante: normalizeText(product?.variante || ""),
        Vendedor: sellerNameById.get(sellerId) || normalizeText(product?.vendedor || "Vendedor"),
        Categoria: normalizeText(product?.categoria || "Sin categoria"),
        Sucursal: normalizeText(params.sucursalLabel || "Sucursal"),
        "Stock sistema": Number(product?.stock ?? 0),
        Precio: Number(product?.precio ?? 0),
        "ID producto": normalizeText(product?._id),
        "ID vendedor": sellerId,
        "Clave variante": normalizeText(product?.variantKey)
      };
    });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Tu Punto";
  workbook.created = new Date();

  const addRowsSheet = (name: string, rows: Record<string, any>[]) => {
    const worksheet = workbook.addWorksheet(name);
    const headers = rows.length ? Object.keys(rows[0]) : [
      "Producto",
      "Variante",
      "Vendedor",
      "Categoria",
      "Sucursal",
      "Stock sistema",
      "Stock contado",
      "Diferencia",
      "Precio",
      "ID producto",
      "ID vendedor",
      "Clave variante"
    ];
    worksheet.columns = headers.map((header) => ({ header, key: header, width: Math.min(34, Math.max(14, header.length + 8)) }));
    rows.forEach((row) => worksheet.addRow(row));
    worksheet.getRow(1).font = { bold: true };
    worksheet.views = [{ state: "frozen", ySplit: 1 }];
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: Math.max(1, rows.length + 1), column: headers.length }
    };
    return worksheet;
  };

  addRowsSheet("Conteo_Escaneado", countedReportRows);
  addRowsSheet("Faltantes_Por_Escanear", missingReportRows);

  const buffer = await workbook.xlsx.writeBuffer();
  const filename = `inventario_qr_${normalizeText(params.sucursalLabel || params.sucursalId).replace(/[^\w-]+/g, "_")}_${Date.now()}.xlsx`;

  return {
    buffer: Buffer.from(buffer as ArrayBuffer),
    filename
  };
};

const getSellerProductInfoListPage = async (params: {
  sellerId: string;
  sucursalId?: string;
  categoryId?: string;
  inStock?: boolean;
  hasPromotion?: boolean;
  hasImages?: boolean;
  hasDescription?: boolean;
  q?: string;
  page?: number;
  limit?: number;
  sortOrder?: "asc" | "desc";
}) => {
  return await ProductRepository.findSellerProductInfoListPage(params);
};

const getSuperadminVariantInventoryPage = async (params: {
  sellerId: string;
  q?: string;
  inStock?: boolean;
  page?: number;
  limit?: number;
  sortOrder?: "asc" | "desc";
}) => {
  return await ProductRepository.findSuperadminVariantInventoryPage(params);
};

const updateVariantExtrasBySeller = async ({
  productId,
  sucursalId,
  variantKey,
  sellerId,
  descripcion,
  uso,
  promocion,
  imagenes
}: {
  productId: string;
  sucursalId?: string;
  variantKey: string;
  sellerId: string;
  descripcion?: string;
  uso?: string;
  promocion?: {
    titulo?: string;
    descripcion?: string;
    fechaInicio?: Date;
    fechaFin?: Date;
  };
  imagenes?: {
    url: string;
    key?: string;
  }[];
}) => {
  if (descripcion && descripcion.length > 500) {
    throw new Error("La descripcion no puede exceder 500 caracteres");
  }

  if (uso && uso.length > 500) {
    throw new Error("El uso no puede exceder 500 caracteres");
  }

  if (imagenes && imagenes.length > 4) {
    throw new Error("Solo se permiten máximo 4 imágenes");
  }

  if (promocion?.titulo && promocion.titulo.length > 60) {
    throw new Error("El título de la promoción no puede exceder 60 caracteres");
  }

  if (promocion?.descripcion && promocion.descripcion.length > 150) {
    throw new Error("La descripción de la promoción no puede exceder 150 caracteres");
  }

  if (promocion?.fechaInicio && promocion?.fechaFin) {
    const inicio = new Date(promocion.fechaInicio);
    const fin = new Date(promocion.fechaFin);

    if (fin < inicio) {
      throw new Error("La fechaFin no puede ser menor a la fechaInicio");
    }
  }

  return await ProductRepository.updateVariantExtrasBySeller({
    productId,
    sucursalId,
    variantKey,
    sellerId,
    descripcion,
    uso,
    promocion,
    imagenes
  });
};

const getSellerVariantImages = async ({
  productId,
  variantKey,
  sellerId
}: {
  productId: string;
  variantKey: string;
  sellerId: string;
}) => {
  return await ProductRepository.findVariantImagesBySeller({
    productId,
    variantKey,
    sellerId
  });
};

const updateVariantStockByBranchForSuperadmin = async ({
  productId,
  sellerId,
  variantKey,
  sucursalId,
  stock,
  auditActor
}: {
  productId: string;
  sellerId: string;
  variantKey: string;
  sucursalId: string;
  stock: number;
  auditActor?: InventoryAuditActor;
}) => {
  if (!Number.isFinite(Number(stock)) || Number(stock) < 0) {
    throw new Error("El stock debe ser un número mayor o igual a 0");
  }

  const productBefore = await ProductoModel.findOne({
    _id: productId,
    id_vendedor: sellerId
  });
  if (!productBefore) {
    throw new Error("Producto no encontrado para el vendedor seleccionado");
  }

  const matchBefore = findCombinationByVariantKey(productBefore, sucursalId, variantKey);
  if (!matchBefore) {
    throw new Error("Variante no encontrada en la sucursal seleccionada");
  }

  const stockBefore = Number(matchBefore.combination?.stock || 0);
  const nextStock = Math.floor(Number(stock));
  const result = await ProductRepository.updateVariantStockByBranchForSuperadmin({
    productId,
    sellerId,
    variantKey,
    sucursalId,
    stock: nextStock
  });

  await recordSingleProductAudit({
    eventType: "superadmin_manual_stock_adjustment",
    sourceModule: "product.superadmin.variant-stock",
    sourceId: `${productId}:${sucursalId}:${variantKey}`,
    actor: auditActor,
    product: productBefore,
    branchId: sucursalId,
    variantKey,
    variants: normalizeVariantsForEntry(matchBefore.combination?.variantes),
    stockBefore,
    stockAfter: nextStock,
    metadata: {
      source: "superadmin-variants",
    },
  });

  return result;
};

const renameVariantForSuperadmin = async ({
  productId,
  sellerId,
  variantKey,
  sucursalId,
  scope,
  variantAttributes
}: {
  productId: string;
  sellerId: string;
  variantKey: string;
  sucursalId?: string;
  scope: "branch" | "all";
  variantAttributes: Record<string, string>;
}) => {
  if (scope === "branch" && !String(sucursalId || "").trim()) {
    throw new Error("La sucursal es requerida para editar solo una sucursal");
  }

  return await ProductRepository.renameVariantForSuperadmin({
    productId,
    sellerId,
    variantKey,
    sucursalId,
    scope,
    variantAttributes
  });
};

const deleteVariantForSuperadmin = async ({
  productId,
  sellerId,
  variantKey,
  sucursalId,
  scope
}: {
  productId: string;
  sellerId: string;
  variantKey: string;
  sucursalId?: string;
  scope: "branch" | "all";
}) => {
  if (scope === "branch" && !String(sucursalId || "").trim()) {
    throw new Error("La sucursal es requerida para eliminar solo una sucursal");
  }

  return await ProductRepository.deleteVariantForSuperadmin({
    productId,
    sellerId,
    variantKey,
    sucursalId,
    scope
  });
};

const deleteVariantForSeller = async ({
  productId,
  sellerId,
  variantKey,
  sucursalId,
  scope
}: {
  productId: string;
  sellerId: string;
  variantKey: string;
  sucursalId?: string;
  scope: "branch" | "all";
}) => {
  if (scope === "branch" && !String(sucursalId || "").trim()) {
    throw new Error("La sucursal es requerida para eliminar solo una sucursal");
  }

  return await ProductRepository.deleteVariantForSeller({
    productId,
    sellerId,
    variantKey,
    sucursalId,
    scope
  });
};

const duplicateVariantForSuperadmin = async ({
  productId,
  sellerId,
  sourceVariantKey,
  sucursalId,
  scope,
  variantAttributes,
  price,
  stock,
}: {
  productId: string;
  sellerId: string;
  sourceVariantKey: string;
  sucursalId?: string;
  scope: "branch" | "all";
  variantAttributes: Record<string, string>;
  price?: number;
  stock?: number;
}) => {
  if (scope === "branch" && !String(sucursalId || "").trim()) {
    throw new Error("La sucursal es requerida para duplicar solo una sucursal");
  }

  return await ProductRepository.duplicateVariantForSuperadmin({
    productId,
    sellerId,
    sourceVariantKey,
    sucursalId,
    scope,
    variantAttributes,
    price,
    stock,
  });
};

type MissingBranchVariantPlan = {
  product: any;
  missingByBranch: Map<string, any[]>;
};

const getVariantIdentity = (productId: string, combination: any) => {
  const variantKey = String(combination?.variantKey || "").trim();
  return variantKey || createVariantKey(productId, normalizeVariantsForEntry(combination?.variantes));
};

const cloneCombinationForEmptyStock = (combination: any) => {
  const source = typeof combination?.toObject === "function" ? combination.toObject() : combination || {};

  return {
    variantes: normalizeVariantsForEntry(source.variantes),
    ...(source.variantKey ? { variantKey: String(source.variantKey) } : {}),
    ...(source.hidden_for_sellers !== undefined ? { hidden_for_sellers: Boolean(source.hidden_for_sellers) } : {}),
    precio: Number(source.precio || 0),
    stock: 0,
    ...(Array.isArray(source.imagenes)
      ? { imagenes: source.imagenes.map((image: any) => ({ url: String(image?.url || ""), ...(image?.key ? { key: String(image.key) } : {}) })) }
      : {}),
    ...(source.descripcion !== undefined ? { descripcion: String(source.descripcion) } : {}),
    ...(source.uso !== undefined ? { uso: String(source.uso) } : {}),
    ...(source.promocion ? { promocion: source.promocion } : {})
  };
};

const buildMissingBranchVariantsPlan = async (sellerId: string, session?: any) => {
  if (!Types.ObjectId.isValid(sellerId)) {
    throw new Error("Vendedor invÃ¡lido");
  }

  const sellerQuery = VendedorModel.findById(sellerId).select("pago_sucursales");
  if (session) sellerQuery.session(session);
  const seller = await sellerQuery.lean();
  if (!seller) {
    throw new Error("Vendedor no encontrado");
  }

  const enabledBranchIds = (Array.isArray((seller as any).pago_sucursales) ? (seller as any).pago_sucursales : [])
    .filter((branch: any) => branch?.activo !== false && Types.ObjectId.isValid(branch?.id_sucursal))
    .map((branch: any) => String(branch.id_sucursal));

  if (!enabledBranchIds.length) {
    throw new Error("El vendedor no tiene sucursales habilitadas");
  }

  const productsQuery = ProductoModel.find({
    id_vendedor: sellerId,
    esTemporal: { $ne: true }
  });
  if (session) productsQuery.session(session);
  const products = await productsQuery;
  const plans: MissingBranchVariantPlan[] = [];
  let variantsToCreate = 0;
  let productsToUpdate = 0;

  for (const product of products) {
    const productId = String(product._id);
    const branches = Array.isArray(product.sucursales) ? product.sucursales : [];
    const branchById = new Map(branches.map((branch: any) => [String(branch?.id_sucursal || ""), branch]));
    const canonicalVariants = new Map<string, any>();

    for (const branchId of enabledBranchIds) {
      const branch = branchById.get(branchId);
      for (const combination of Array.isArray(branch?.combinaciones) ? branch.combinaciones : []) {
        const identity = getVariantIdentity(productId, combination);
        if (!canonicalVariants.has(identity)) canonicalVariants.set(identity, combination);
      }
    }

    if (!canonicalVariants.size) continue;

    const missingByBranch = new Map<string, any[]>();
    for (const branchId of enabledBranchIds) {
      const presentKeys = new Set(
        (Array.isArray(branchById.get(branchId)?.combinaciones) ? branchById.get(branchId).combinaciones : [])
          .map((combination: any) => getVariantIdentity(productId, combination))
      );
      const missing = [...canonicalVariants.entries()]
        .filter(([identity]) => !presentKeys.has(identity))
        .map(([, combination]) => cloneCombinationForEmptyStock(combination));

      if (missing.length) {
        missingByBranch.set(branchId, missing);
        variantsToCreate += missing.length;
      }
    }

    if (missingByBranch.size) {
      productsToUpdate += 1;
      plans.push({ product, missingByBranch });
    }
  }

  return { plans, variantsToCreate, productsToUpdate, enabledBranches: enabledBranchIds.length };
};

const previewMissingBranchVariantsForSuperadmin = async (sellerId: string) => {
  const result = await buildMissingBranchVariantsPlan(sellerId);
  return {
    variantsToCreate: result.variantsToCreate,
    productsToUpdate: result.productsToUpdate,
    enabledBranches: result.enabledBranches
  };
};

const completeMissingBranchVariantsForSuperadmin = async (sellerId: string) => {
  const applyPlan = async (plan: Awaited<ReturnType<typeof buildMissingBranchVariantsPlan>>, session?: any) => {
    for (const { product, missingByBranch } of plan.plans) {
      for (const [branchId, combinations] of missingByBranch) {
        const existingBranch = product.sucursales.find(
          (branch: any) => String(branch?.id_sucursal || "") === branchId
        );
        if (existingBranch) {
          existingBranch.combinaciones.push(...combinations);
        } else {
          product.sucursales.push({
            id_sucursal: new Types.ObjectId(branchId),
            combinaciones: combinations
          } as any);
        }
      }
      await product.save(session ? { session } : undefined);
    }

    return {
      variantsToCreate: plan.variantsToCreate,
      productsToUpdate: plan.productsToUpdate,
      enabledBranches: plan.enabledBranches
    };
  };

  const session = await ProductoModel.db.startSession();
  try {
    let result = { variantsToCreate: 0, productsToUpdate: 0, enabledBranches: 0 };

    await session.withTransaction(async () => {
      const plan = await buildMissingBranchVariantsPlan(sellerId, session);
      result = await applyPlan(plan, session);
    });

    return result;
  } catch (error: any) {
    const message = String(error?.message || "");
    const transactionsUnavailable = /Transaction numbers are only allowed|replica set member|mongos/i.test(message);
    if (!transactionsUnavailable) throw error;

    // Mongo standalone no admite transacciones. El plan se vuelve a calcular antes
    // de persistir para evitar usar datos leÃ­dos antes de que la transacciÃ³n fallara.
    const plan = await buildMissingBranchVariantsPlan(sellerId);
    return await applyPlan(plan);
  } finally {
    await session.endSession();
  }
};

export const ProductService = {
  getAllProducts,
  registerProduct,
  getFeaturesById,
  getAllProductsEntryAmountBySellerId,
  addFeatureToProduct,
  getProductById,
  getProductStock,
  getAllStockByProductId,
  updateStockInSucursal,
  updatePrice,
  updateSubvariantStock,
  updateStockByVariantCombination,
  addVariantToProduct,
  updateProduct,
  generateIngressPDF,
  getAllTemporaryProducts,
  getFlatProductList,
  getFlatProductListPage,
  generateInventoryQRReport,
  getSellerProductInfoListPage,
  getSuperadminVariantInventoryPage,
  regenerateProductQR,
  getProductQR,
  findProductByQRCode,
  updateVariantExtrasBySeller,
  getSellerVariantImages,
  updateVariantStockByBranchForSuperadmin,
  renameVariantForSuperadmin,
  deleteVariantForSuperadmin,
  deleteVariantForSeller,
  duplicateVariantForSuperadmin,
  previewMissingBranchVariantsForSuperadmin,
  completeMissingBranchVariantsForSuperadmin
};

