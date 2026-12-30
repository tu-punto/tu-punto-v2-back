import ExcelJS from "exceljs";
import moment from "moment-timezone";
import { Types } from "mongoose";
import { IVentaExterna, PackagePaymentMethod, PackageSize } from "../entities/IVentaExterna";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { PaqueteriaModel } from "../entities/implements/PaqueteriaSchema";
import { SellerRepository } from "../repositories/seller.repository";
import { FinanceFluxRepository } from "../repositories/financeFlux.repository";
import { SimplePackageBranchPriceRepository } from "../repositories/simplePackageBranchPrice.repository";
import { SimplePackageRepository } from "../repositories/simplePackage.repository";
import { PaymentProofRepository } from "../repositories/paymentProof.repository";
import { ShippingService } from "./shipping.service";
import { hasConfiguredSimplePackageService } from "../utils";
import { OrderGuideService } from "./orderGuide.service";
import { OrderGuideWhatsappService } from "./orderGuideWhatsapp.service";
import { PackageEscalationConfigService } from "./packageEscalationConfig.service";
import { TrackingFreezeService } from "./trackingFreeze.service";
import { assertEditableIfNotDeliveredOlderThanFiveDays } from "./deliveryEditGuard";
import { resolveBranchTransferInitialStatus } from "../utils/branchTransferStatus";
import { FinanceStatsAggregateService } from "./financeStatsAggregate.service";

const toTrimmed = (value: unknown): string => String(value ?? "").trim();

const toNumber = (value: unknown, fallback = 0): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const roundCurrency = (value: number) => +Number(value || 0).toFixed(2);

const normalizeDate = (value?: unknown) => {
  if (value) {
    return moment.tz(value as string, "America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  return moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
};

const normalizePackageSize = (value: unknown): PackageSize =>
  String(value || "").trim().toLowerCase() === "grande" ? "grande" : "estandar";

const normalizePaidStatus = (value: unknown): "si" | "no" => {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (
    value === true ||
    normalized === "si" ||
    normalized === "sí" ||
    normalized === "pagado" ||
    normalized === "paid"
  ) {
    return "si";
  }
  return "no";
};

const normalizePaymentMethod = (value: unknown): PackagePaymentMethod => {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "efectivo" || normalized === "qr") return normalized;
  return "";
};

const toObjectIdOrUndefined = (value?: string) =>
  value && Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : undefined;

const ensureBuyerIdentity = (row: any) => {
  const buyerPhone = toTrimmed(row?.telefono_comprador);
  if (!buyerPhone) {
    throw new Error("Cada paquete debe tener celular del comprador");
  }
};

const ensureDescription = (row: any) => {
  if (!toTrimmed(row?.descripcion_paquete)) {
    throw new Error("Cada paquete debe tener descripcion");
  }
};

const resolveSeller = async (sellerId: string) => {
  if (!Types.ObjectId.isValid(sellerId)) {
    throw new Error("No se pudo identificar al vendedor");
  }

  const seller = await SellerRepository.findById(sellerId);
  if (!seller) {
    throw new Error("Vendedor no encontrado");
  }

  if (
    !hasConfiguredSimplePackageService({
      pago_sucursales: Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [],
    })
  ) {
    throw new Error("El vendedor no tiene habilitado el servicio por paquete");
  }

  return seller;
};

const getSellerSimpleBranchIds = (seller: any) =>
  new Set(
    (Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [])
      .filter((payment: any) => payment?.activo !== false && Number(payment?.entrega_simple ?? 0) > 0)
      .map((payment: any) => String(payment?.id_sucursal?._id || payment?.id_sucursal || "").trim())
      .filter(Boolean)
  );

const ensureSellerSimpleBranch = (seller: any, branchId?: string, label = "La sucursal") => {
  const normalizedBranchId = toTrimmed(branchId);
  if (!normalizedBranchId) {
    throw new Error(`${label} es obligatoria`);
  }

  const allowedBranches = getSellerSimpleBranchIds(seller);
  if (!allowedBranches.has(normalizedBranchId)) {
    throw new Error(`${label} no esta habilitada para entregas simples en este vendedor`);
  }
};

const resolveBranchRoutePricing = async (originBranchId?: string, destinationBranchId?: string) => {
  if (!originBranchId || !destinationBranchId) {
    return {
      precio_entre_sucursal: 0,
      originBranchName: "",
      destinationBranchName: "",
    };
  }

  if (String(originBranchId) === String(destinationBranchId)) {
    const route = await SimplePackageBranchPriceRepository.findPriceByRoute(originBranchId, destinationBranchId);
    const branch = await SucursalModel.findById(originBranchId).select("nombre").lean();
    const originBranchName = String((branch as any)?.nombre || "").trim();

    return {
      precio_entre_sucursal: 0,
      originBranchName,
      destinationBranchName: originBranchName,
      routeId: String((route as any)?._id || ""),
    };
  }

  const route = await SimplePackageBranchPriceRepository.findPriceByRoute(originBranchId, destinationBranchId);
  if (!route) {
    throw new Error("No existe un precio configurado entre las sucursales seleccionadas");
  }

  return {
    precio_entre_sucursal: roundCurrency(Number((route as any)?.precio || 0)),
    originBranchName: String((route as any)?.origen_sucursal?.nombre || "").trim(),
    destinationBranchName: String((route as any)?.destino_sucursal?.nombre || "").trim(),
    routeId: String((route as any)?._id || ""),
  };
};

const buildPackagePricing = (
  smallPackagePrice: number,
  amortizacion: number,
  saldoPorPaquete: number,
  packageSize: PackageSize,
  branchRoutePrice = 0,
  deliverySpaces = 1
) => {
  const precioPaqueteUnitario = roundCurrency(smallPackagePrice);
  const precioPaquete = roundCurrency(smallPackagePrice);
  const precioEntreSucursal = roundCurrency(branchRoutePrice);
  const precioTotal = roundCurrency(precioPaquete + precioEntreSucursal);
  const deudaVendedor = roundCurrency(Math.min(Math.max(0, amortizacion), precioTotal));
  const deudaComprador = roundCurrency(Math.max(0, precioTotal - deudaVendedor));

  return {
    precio_paquete_unitario: precioPaqueteUnitario,
    amortizacion_vendedor: deudaVendedor,
    saldo_por_paquete: roundCurrency(saldoPorPaquete),
    precio_paquete: precioPaquete,
    precio_entre_sucursal: precioEntreSucursal,
    delivery_spaces: Math.max(1, Number(deliverySpaces || 1)),
    precio_total: precioTotal,
    cargo_delivery: precioEntreSucursal,
    costo_delivery: 0,
    deuda_comprador: deudaComprador,
    monto_paga_vendedor: deudaVendedor,
    monto_paga_comprador: deudaComprador,
  };
};

const buildAccountingAmount = (row: any) =>
  roundCurrency(
    Number(
      row?.seller_balance_applied_amount ??
      row?.amortizacion_vendedor ??
      0
    )
  );

const buildTotalAmountToCharge = (row: any) =>
  roundCurrency(
    Math.max(
      0,
      Number(row?.precio_total ?? Number(row?.precio_paquete || 0) + Number(row?.precio_entre_sucursal || row?.cargo_delivery || 0)) -
        Number(row?.amortizacion_vendedor || 0)
    ) + Number(row?.saldo_por_paquete || 0)
  );

const resolveSimplePackagePaymentPayload = (row: any) => {
  const method = normalizePaymentMethod(row?.metodo_pago);
  const sellerDebtAmount = roundCurrency(
    Math.min(
      Math.max(0, Number(row?.amortizacion_vendedor || 0)),
      Math.max(
        0,
        Number(row?.precio_total ?? Number(row?.precio_paquete || 0) + Number(row?.precio_entre_sucursal || row?.cargo_delivery || 0))
      )
    )
  );

  if (!method) {
    return {
      esta_pagado: "no" as const,
      tipo_de_pago: "",
      subtotal_qr: 0,
      subtotal_efectivo: 0,
    };
  }

  return {
    esta_pagado: "no" as const,
    tipo_de_pago: method === "qr" ? "1" : "2",
    subtotal_qr: method === "qr" ? sellerDebtAmount : 0,
    subtotal_efectivo: method === "efectivo" ? sellerDebtAmount : 0,
  };
};

const registerSimplePackageSellerPayment = async (params: {
  row: any;
  paymentMethod: PackagePaymentMethod;
  recordedAt: Date;
}) => {
  const paymentMethod = normalizePaymentMethod(params.paymentMethod);
  const amount = roundCurrency(
    Math.min(
      Math.max(0, Number(params.row?.amortizacion_vendedor || 0)),
      Math.max(0, Number(params.row?.precio_total || 0))
    )
  );
  if (!paymentMethod || amount <= 0) return null;

  const packageId = String(params.row?._id || "").trim();
  if (!packageId) throw new Error("No se pudo identificar el paquete simple para registrar el pago del vendedor");

  const sourceKey = `simple-package-seller-payment:${packageId}`;
  const existing = await FinanceFluxRepository.findBySourceKey(sourceKey);
  if (existing) {
    return { fluxId: existing._id, sourceKey, recordedAt: existing.fecha || params.recordedAt };
  }

  const originBranchId = String(
    (params.row?.origen_sucursal as any)?._id ?? params.row?.origen_sucursal ?? params.row?.sucursal ?? ""
  ).trim();
  const sellerId = String(params.row?.id_vendedor || "").trim();
  const created = await FinanceFluxRepository.registerFinanceFlux({
    tipo: "INGRESO",
    categoria: "SERVICIO",
    concepto: `Cobro inicial vendedor - paquete simple (${paymentMethod === "qr" ? "QR" : "Efectivo"})`,
    monto: amount,
    fecha: params.recordedAt,
    esDeuda: false,
    visible_en_flujo_general: true,
    source_key: sourceKey,
    id_vendedor: Types.ObjectId.isValid(sellerId) ? new Types.ObjectId(sellerId) : undefined,
    id_sucursal: Types.ObjectId.isValid(originBranchId) ? new Types.ObjectId(originBranchId) : undefined,
  });
  await FinanceStatsAggregateService.markDateDirty(params.recordedAt);

  return { fluxId: created._id, sourceKey, recordedAt: params.recordedAt };
};

const buildSimplePackageShippingPayload = (row: any, orderCreatedAt?: unknown) => {
  const buyerName = toTrimmed(row?.comprador) || `Paquete ${String(row?.numero_paquete || "").trim() || "simple"}`;
  const originBranchId = toTrimmed((row?.origen_sucursal as any)?._id ?? row?.origen_sucursal ?? row?.sucursal);
  const destinationBranchId = toTrimmed((row?.destino_sucursal as any)?._id ?? row?.destino_sucursal);
  const destinationBranchName = toTrimmed((row?.destino_sucursal as any)?.nombre ?? row?.lugar_entrega) || "Sucursal";
  const paymentData = resolveSimplePackagePaymentPayload(row);
  const tempProductPrice = roundCurrency(Number(row?.saldo_por_paquete || 0));
  const createdAt = normalizeDate(orderCreatedAt ?? row?.fecha_pedido);

  return {
    cliente: buyerName,
    telefono_cliente: toTrimmed(row?.telefono_comprador),
    carnet_cliente: "",
    tipo_de_pago: paymentData.tipo_de_pago,
    fecha_pedido: createdAt,
    hora_entrega_acordada: createdAt,
    observaciones: "",
    lugar_origen: originBranchId || undefined,
    tipo_destino: "sucursal",
    sucursal: destinationBranchId || originBranchId || undefined,
    lugar_entrega: destinationBranchName,
    ubicacion_link: "",
    costo_delivery: 0,
    cargo_delivery: roundCurrency(Number(row?.precio_entre_sucursal ?? row?.cargo_delivery ?? 0)),
    estado_pedido: resolveBranchTransferInitialStatus(originBranchId, destinationBranchId),
    public_tracking_received_at: new Date(),
    adelanto_cliente: 0,
    esta_pagado: paymentData.esta_pagado,
    pagado_al_vendedor: false,
    subtotal_qr: paymentData.subtotal_qr,
    subtotal_efectivo: paymentData.subtotal_efectivo,
    simple_package_order: true,
    pricing_version: "package-pricing-v2",
    simple_package_source_id: row?._id,
    numero_guia: row?.numero_guia || undefined,
    guia_sequence: row?.guia_sequence || undefined,
    productos_temporales: [
      {
        producto: toTrimmed(row?.descripcion_paquete) || "Paquete simple",
        cantidad: 1,
        precio_unitario: tempProductPrice,
        utilidad: 0,
        id_vendedor: row?.id_vendedor,
      },
    ],
    venta: [],
  };
};

const buildSimplePackageSalePayload = (row: any) => {
  const description = toTrimmed(row?.descripcion_paquete) || "Paquete simple";
  const originBranchId = toTrimmed((row?.origen_sucursal as any)?._id ?? row?.origen_sucursal ?? row?.sucursal);

  return {
    producto: description,
    nombre_variante: description,
    cantidad: 1,
    precio_unitario: roundCurrency(Number(row?.saldo_por_paquete || 0)),
    utilidad: 0,
    id_vendedor: String(row?.id_vendedor || ""),
    sucursal: originBranchId,
    id_sucursal: originBranchId,
  };
};

const buildSimplePackageRecord = async (params: {
  row: any;
  index: number;
  packageNumber: number;
  seller: any;
  sellerId: string;
  originBranchId?: string;
  deliveryEscalationSpaces?: number;
  allowManualBranchPrice?: boolean;
  monthlyPackageCount: number;
}) => {
  const {
    row,
    index,
    packageNumber,
    seller,
    sellerId,
    originBranchId,
    deliveryEscalationSpaces,
    allowManualBranchPrice,
    monthlyPackageCount,
  } = params;
  ensureBuyerIdentity(row);
  ensureDescription(row);
  ensureSellerSimpleBranch(seller, originBranchId, "La sucursal de origen");

  const saldoPorPaquete = roundCurrency(Math.max(0, toNumber(row?.saldo_por_paquete ?? 0)));
  const destinationBranchId = toTrimmed(row?.destino_sucursal_id ?? row?.destino_sucursal);
  if (!destinationBranchId) {
    throw new Error(`Paquete ${index + 1}: debe seleccionar una sucursal destino`);
  }
  ensureSellerSimpleBranch(seller, destinationBranchId, "La sucursal destino");

  const branchRoutePricing = await resolveBranchRoutePricing(originBranchId, destinationBranchId);
  const requestedDeliverySpaces = Math.max(1, toNumber(row?.delivery_spaces ?? 1, 1));
  const effectiveDeliverySpaces = requestedDeliverySpaces;
  const packageSize = await PackageEscalationConfigService.resolvePackageSizeBySpaces({
    routeId: branchRoutePricing.routeId,
    deliverySpaces: effectiveDeliverySpaces,
    fallbackSize: normalizePackageSize(row?.package_size ?? row?.tamano),
  }) as PackageSize;
  const deliveryPricing =
    String(originBranchId || "") === String(destinationBranchId || "")
      ? { total: 0, spaces: effectiveDeliverySpaces }
      : await PackageEscalationConfigService.getDeliveryPricing({
          routeId: branchRoutePricing.routeId,
          packageCount: index + 1,
          packageSize,
          deliverySpaces: effectiveDeliverySpaces,
          escalationSpaces: deliveryEscalationSpaces || effectiveDeliverySpaces,
          fallbackRoutePrice: branchRoutePricing.precio_entre_sucursal,
        });
  const branchRoutePrice =
    String(originBranchId || "") === String(destinationBranchId || "")
      ? 0
      : allowManualBranchPrice &&
          row?.precio_entre_sucursal !== undefined &&
          row?.precio_entre_sucursal !== null &&
          String(row?.precio_entre_sucursal).trim() !== ""
        ? roundCurrency(Math.max(0, toNumber(row?.precio_entre_sucursal, deliveryPricing.total)))
        : deliveryPricing.total;
  const hasFixedPackagePrice = seller?.precio_paquete !== null && seller?.precio_paquete !== undefined;
  const precioPaquete = hasFixedPackagePrice
    ? roundCurrency(Math.max(0, Number(seller.precio_paquete)) * (packageSize === "grande" ? 2 : 1))
    : await PackageEscalationConfigService.getSimpleUnitPriceForPosition({
        routeId: branchRoutePricing.routeId,
        position: monthlyPackageCount + index + 1,
        packageSize,
      });
  const precioPaqueteUnitario = precioPaquete;
  const amortizacionVendedor = roundCurrency(toNumber(row?.amortizacion_vendedor ?? seller?.amortizacion ?? 0));
  if (amortizacionVendedor < 0) {
    throw new Error(`Paquete ${index + 1}: el monto que cubrira el vendedor no puede ser menor a 0`);
  }
  const pricing = buildPackagePricing(
    precioPaqueteUnitario,
    amortizacionVendedor,
    saldoPorPaquete,
    packageSize,
    branchRoutePrice,
    effectiveDeliverySpaces
  );

  const paymentMethod = normalizePaymentMethod(row?.metodo_pago);
  const sellerFullName = `${seller?.nombre || ""} ${seller?.apellido || ""}`.trim();
  const sellerBrand = toTrimmed(seller?.marca);
  const displaySellerName = sellerBrand && sellerFullName
    ? `${sellerBrand} - ${sellerFullName}`
    : sellerBrand || sellerFullName;

  return {
    id_vendedor: new Types.ObjectId(sellerId),
    carnet_vendedor: toTrimmed(seller?.carnet ?? row?.carnet_vendedor ?? "SN"),
    vendedor: displaySellerName || toTrimmed(row?.vendedor || "Vendedor"),
    telefono_vendedor: toTrimmed(seller?.telefono ?? row?.telefono_vendedor) || undefined,
    numero_paquete: packageNumber,
    comprador: toTrimmed(row?.comprador) || undefined,
    descripcion_paquete: toTrimmed(row?.descripcion_paquete),
    telefono_comprador: toTrimmed(row?.telefono_comprador) || undefined,
    fecha_pedido: normalizeDate(row?.fecha_pedido) as unknown as Date,
    service_origin: "simple_package" as const,
    pricing_version: "package-pricing-v2" as const,
    package_size: packageSize,
    metodo_pago: paymentMethod,
    esta_pagado: "no",
    saldo_cobrar: buildTotalAmountToCharge(pricing),
    estado_pedido: "En Espera",
    delivered: false,
    is_external: false,
    seller_balance_applied: false,
    sucursal: toObjectIdOrUndefined(originBranchId),
    origen_sucursal: toObjectIdOrUndefined(originBranchId),
    destino_sucursal: toObjectIdOrUndefined(destinationBranchId),
    lugar_entrega: branchRoutePricing.destinationBranchName || "Paquete simple",
    ...pricing,
  } satisfies IVentaExterna;
};

const adjustSellerSaldoPendiente = async (sellerId: string, delta: number) => {
  if (!sellerId || !Number.isFinite(delta) || delta === 0) return;
  const seller = await SellerRepository.findById(sellerId);
  if (!seller) return;
  await SellerRepository.updateSeller(sellerId, {
    saldo_pendiente: roundCurrency(Number(seller?.saldo_pendiente || 0) + delta),
  });
};

const registerSimplePackages = async (params: {
  sellerId: string;
  paquetes: any[];
  originBranchId?: string;
  role?: string;
}) => {
  const { sellerId, paquetes, originBranchId, role } = params;
  if (!Array.isArray(paquetes) || !paquetes.length) {
    throw new Error("Debe enviar al menos un paquete");
  }

  const seller = await resolveSeller(sellerId);
  const monthlyPackageCount = await SimplePackageRepository.countSimplePackagesForSellerInCurrentMonth(sellerId);
  const startPackageNumber = await SimplePackageRepository.getNextPackageNumberForSeller(sellerId);
  const totalDeliverySpaces = paquetes.reduce((sum, row) => {
    const destinationBranchId = toTrimmed(row?.destino_sucursal_id ?? row?.destino_sucursal);
    if (!destinationBranchId || String(originBranchId || "") === String(destinationBranchId)) return sum;
    const spaces = Math.max(1, toNumber(row?.delivery_spaces ?? 1, 1));
    return roundCurrency(sum + spaces);
  }, 0);
  const rows = await Promise.all(
    paquetes.map((row, index) =>
      buildSimplePackageRecord({
        row,
        index,
        packageNumber: startPackageNumber + index,
        seller,
        sellerId,
        originBranchId,
        deliveryEscalationSpaces: totalDeliverySpaces,
        monthlyPackageCount,
        allowManualBranchPrice: role === "admin" || role === "operator" || role === "superadmin",
      })
    )
  );

  const created = await SimplePackageRepository.registerSimplePackages(rows);
  return created;
};

const createSimplePackageOrders = async (params: {
  packageIds: string[];
  role: string;
  currentBranchId?: string;
  paymentMethod?: "efectivo" | "qr" | "";
  skipGuideNotification?: boolean;
}) => {
  const role = String(params.role || "").toLowerCase();
  const paymentMethod = normalizePaymentMethod(params.paymentMethod || "");
  const skipGuideNotification = params.skipGuideNotification === true && role === "superadmin";
  const rows = await SimplePackageRepository.getSimplePackagesByIDs(params.packageIds || []);
  const pendingRows = rows.filter((row: any) => !row?.is_external);
  if (!pendingRows.length) {
    throw new Error("No hay paquetes pendientes para crear");
  }

  if (!skipGuideNotification) {
    const missingPrintedLabel = pendingRows.filter((row: any) => !row?.qr_impreso || !row?.numero_guia);
    if (missingPrintedLabel.length) {
      throw new Error("Debe imprimir las etiquetas antes de crear los pedidos simples");
    }
  }

  if (
    (role === "admin" || role === "operator") &&
    params.currentBranchId &&
    pendingRows.some((row: any) => String((row?.origen_sucursal as any)?._id || row?.origen_sucursal || "") !== String(params.currentBranchId))
  ) {
    throw new Error("Solo puedes crear pedidos de paquetes de tu sucursal actual");
  }

  const shippingResults: any[] = [];
  const orderCreatedAt = normalizeDate(new Date());

  for (const row of pendingRows as any[]) {
    const shippingPayload = {
      ...buildSimplePackageShippingPayload(row, orderCreatedAt),
      ...(await TrackingFreezeService.getFreezeFieldsForOrder({
        originBranchId: (row?.origen_sucursal as any)?._id ?? row?.origen_sucursal ?? row?.sucursal,
        destinationBranchId: (row?.destino_sucursal as any)?._id ?? row?.destino_sucursal,
      })),
    };
    const salePayload = buildSimplePackageSalePayload(row);
    const createdShipping = await ShippingService.registerShipping(shippingPayload);

    try {
      await ShippingService.processSalesForShipping(String(createdShipping._id), [salePayload]);
      const sellerPayment = await registerSimplePackageSellerPayment({
        row,
        paymentMethod,
        recordedAt: new Date(orderCreatedAt),
      });

      const updatedRow = await SimplePackageRepository.updateSimplePackageByID(String(row._id), {
        is_external: true,
        pedido_ref: createdShipping._id,
        estado_pedido: createdShipping.estado_pedido,
        delivered: createdShipping.estado_pedido === "Entregado",
        seller_balance_applied: false,
        seller_balance_applied_amount: 0,
        public_tracking_ready_for_pickup_at:
          String(createdShipping.estado_pedido || "").trim() === "LISTO PARA RECOGER"
            ? orderCreatedAt
            : (row as any)?.public_tracking_ready_for_pickup_at,
        seller_debt_applied: !paymentMethod,
        ...(sellerPayment
          ? {
              seller_payment_source_key: sellerPayment.sourceKey,
              seller_payment_method: paymentMethod,
              seller_payment_flux_id: sellerPayment.fluxId,
              seller_payment_recorded_at: sellerPayment.recordedAt,
            }
          : {}),
        esta_pagado: "no",
        metodo_pago: paymentMethod,
        fecha_pedido: orderCreatedAt as unknown as Date,
        numero_guia: (createdShipping as any).numero_guia || row?.numero_guia || "",
        guia_sequence: (createdShipping as any).guia_sequence || row?.guia_sequence,
        shipping_qr_code: (createdShipping as any).shipping_qr_code || row?.shipping_qr_code || "",
        shipping_qr_payload: (createdShipping as any).shipping_qr_payload || row?.shipping_qr_payload || "",
        shipping_qr_image_path: (createdShipping as any).shipping_qr_image_path || row?.shipping_qr_image_path || "",
      } as any);

      shippingResults.push({
        packageId: row._id,
        shippingId: createdShipping._id,
        row: updatedRow,
      });
    } catch (error) {
      await ShippingService.deleteShippingById(String(createdShipping._id));
      throw error;
    }
  }

  if (!skipGuideNotification) {
    const rowsToNotify = shippingResults.map((result: any) => result.row).filter(Boolean);
    void OrderGuideWhatsappService.sendForRowsBestEffort(rowsToNotify, "simple-package-guide-whatsapp")
      .then(() => undefined)
      .catch((error) => {
        console.error("[simple-package-service] whatsapp-dispatch:error", {
          packageIds: shippingResults.map((result: any) => String(result?.packageId || "")).filter(Boolean),
          error: error?.message || String(error),
        });
      });
  }

  return shippingResults;
};

const printSimplePackageGuides = async (params: {
  packageIds: string[];
  role: string;
  authSellerId?: string;
  currentBranchId?: string;
}) => {
  const packageIds = (params.packageIds || []).map((id) => String(id || "").trim()).filter(Boolean);
  if (!packageIds.length) return [];

  const role = String(params.role || "").toLowerCase();
  const rows = await SimplePackageRepository.getSimplePackagesByIDs(packageIds);
  const pendingRows = rows.filter((row: any) => !row?.is_external);

  if (!pendingRows.length) return [];

  if (
    role === "seller" &&
    pendingRows.some((row: any) => String(row?.id_vendedor || "") !== String(params.authSellerId || ""))
  ) {
    throw new Error("No autorizado para imprimir estos paquetes");
  }

  if (
    (role === "admin" || role === "operator") &&
    params.currentBranchId &&
    pendingRows.some((row: any) => String((row?.origen_sucursal as any)?._id || row?.origen_sucursal || "") !== String(params.currentBranchId))
  ) {
    throw new Error("Solo puedes imprimir etiquetas de paquetes de tu sucursal actual");
  }

  const rowsToPrint = pendingRows.filter((row: any) => !row?.qr_impreso || !row?.numero_guia);

  const printedRows = [];
  for (const row of rowsToPrint as any[]) {
    const packageId = String(row._id);
    const guideData: any =
      typeof row?.toObject === "function"
        ? row.toObject()
        : { ...row };

    await OrderGuideService.assignOrderGuide(guideData);

    const updated = await SimplePackageRepository.updateSimplePackageByID(packageId, {
      numero_guia: guideData.numero_guia,
      guia_sequence: guideData.guia_sequence,
      qr_impreso: true,
      qr_impreso_at: new Date(),
    } as Partial<IVentaExterna>);

    if (updated) printedRows.push(updated);
  }

  return printedRows;
};

const getSimplePackagesList = async (params: {
  sellerId: string;
  originBranchId?: string;
  from?: Date;
  to?: Date;
}) => {
  return await SimplePackageRepository.getSimplePackagesList(params);
};

const getUploadedSimplePackageSellers = async (originBranchId?: string) => {
  return await SimplePackageRepository.getUploadedSimplePackageSellers(originBranchId);
};

const getSellerAccountingSimplePackages = async (sellerId: string) => {
  const rows = await SimplePackageRepository.getSellerAccountingSimplePackages(sellerId);

  return rows.map((row: any) => ({
    ...row,
    accounting_amount: buildAccountingAmount(row),
  }));
};

const getSellerHistorySimplePackages = async (sellerId: string) => {
  return await SimplePackageRepository.getSellerHistorySimplePackages(sellerId);
};

const getSimplePackageBranchPrices = async (originBranchId?: string) => {
  return await SimplePackageBranchPriceRepository.listBranchPrices(originBranchId);
};

const upsertSimplePackageBranchPrice = async (params: {
  originBranchId: string;
  originType?: string;
  destinationId: string;
  destinationType?: string;
  precio: number;
}) => {
  const originBranchId = toTrimmed(params.originBranchId);
  const destinationId = toTrimmed(params.destinationId);
  const destinationType = toTrimmed(params.destinationType).toLowerCase() === "paqueteria" ? "paqueteria" : "sucursal";
  const originType = toTrimmed(params.originType).toLowerCase() === "paqueteria" ? "paqueteria" : "sucursal";
  if (!Types.ObjectId.isValid(originBranchId) || !Types.ObjectId.isValid(destinationId)) {
    throw new Error("Debe seleccionar una sucursal de origen y un destino validos");
  }

  if (originType === "paqueteria" && destinationType === "paqueteria") throw new Error("La ruta debe incluir una sucursal de Tu Punto");
  const origin = originType === "paqueteria" ? await PaqueteriaModel.exists({ _id: originBranchId, activo: { $ne: false }, tipo: { $ne: "externa" } }) : await SucursalModel.exists({ _id: originBranchId });
  if (!origin) throw new Error("El origen no existe o no está activo");

  if (destinationType === "paqueteria") {
    const courier = await PaqueteriaModel.exists({ _id: destinationId, activo: { $ne: false }, tipo: { $ne: "externa" } });
    if (!courier) throw new Error("La paqueteria de destino no existe o esta inactiva");
  } else {
    const destination = await SucursalModel.exists({ _id: destinationId });
    if (!destination) throw new Error("La sucursal de destino no existe");
  }
  const precio = roundCurrency(toNumber(params.precio, 0));
  if (precio < 0) {
    throw new Error("El precio entre sucursales no puede ser negativo");
  }

  const route = await SimplePackageBranchPriceRepository.upsertBranchPrice(
    originBranchId,
    destinationId,
    precio,
    destinationType,
    originType
  );

  if ((destinationType === "paqueteria" || originType === "paqueteria") && route?._id) {
    await PaqueteriaModel.updateOne(
      { _id: destinationType === "paqueteria" ? destinationId : originBranchId },
      { $addToSet: { rutas_habilitadas: route._id } }
    );
  }

  return route;
};

const updateSimplePackageByID = async (params: {
  id: string;
  payload: any;
  role: string;
  authSellerId?: string;
}) => {
  const existing = await SimplePackageRepository.getSimplePackageByID(params.id);
  if (!existing) return null;
  assertEditableIfNotDeliveredOlderThanFiveDays(existing as any);

  const role = String(params.role || "").toLowerCase();
  const existingSellerId = String(existing.id_vendedor || "");
  if (role === "seller" && existingSellerId !== String(params.authSellerId || "")) {
    throw new Error("No autorizado para este paquete");
  }

  const isPrivileged = role === "admin" || role === "operator" || role === "superadmin";
  const payloadKeys = Object.keys(params.payload || {});
  const isPaymentOnlyEdit = isPrivileged &&
    payloadKeys.length > 0 &&
    payloadKeys.every((key) => key === "esta_pagado" || key === "metodo_pago");
  if (isPaymentOnlyEdit) {
    return await SimplePackageRepository.updateSimplePackageByID(params.id, {
      esta_pagado: "no",
      metodo_pago: normalizePaymentMethod(params.payload?.metodo_pago ?? existing.metodo_pago),
    });
  }
  const finishUpdate = async (updatePayload: Partial<IVentaExterna>) => {
    const updated = await SimplePackageRepository.updateSimplePackageByID(params.id, updatePayload);
    if (!updated || String((updated as any)?.estado_pedido || "").trim() !== "Entregado") return updated;

    const previousApplied = roundCurrency(Number((existing as any)?.seller_balance_applied_amount || 0));
    const nextApplied = roundCurrency(Number((updated as any)?.amortizacion_vendedor || 0));
    const delta = roundCurrency(nextApplied - previousApplied);
    if (delta !== 0) await adjustSellerSaldoPendiente(existingSellerId, delta);
    return await SimplePackageRepository.updateSimplePackageByID(params.id, {
      seller_balance_applied: nextApplied > 0,
      seller_balance_applied_amount: nextApplied,
      deposito_realizado: false,
    });
  };
  const isDebtOnlyUpdate = isPrivileged && payloadKeys.length > 0 &&
    payloadKeys.every((key) => key === "deuda_comprador" || key === "amortizacion_vendedor") &&
    (params.payload?.deuda_comprador != null || params.payload?.amortizacion_vendedor != null);
  if (isDebtOnlyUpdate) {
    const total = roundCurrency(Math.max(0, Number(existing.precio_total ??
      (Number(existing.precio_paquete || 0) + Number(existing.precio_entre_sucursal || (existing as any).cargo_delivery || 0)))));
    const buyerDebt = params.payload.deuda_comprador != null
      ? roundCurrency(Math.max(0, Math.min(total, toNumber(params.payload.deuda_comprador, 0))))
      : roundCurrency(total - Math.max(0, Math.min(total, toNumber(params.payload.amortizacion_vendedor, 0))));
    const sellerDebt = roundCurrency(total - buyerDebt);
    return await finishUpdate({
      amortizacion_vendedor: sellerDebt,
      deuda_comprador: buyerDebt,
      monto_paga_vendedor: sellerDebt,
      monto_paga_comprador: buyerDebt,
      saldo_cobrar: roundCurrency(buyerDebt + Number(existing.saldo_por_paquete || 0)),
    });
  }
  const seller = await resolveSeller(existingSellerId);
  const nextOriginBranchId = toTrimmed(
    params.payload?.origen_sucursal_id ??
      params.payload?.origen_sucursal ??
      (existing as any)?.origen_sucursal?._id ??
      existing.origen_sucursal ??
      (existing as any)?.sucursal?._id ??
      existing.sucursal
  );
  const nextDestinationBranchId = toTrimmed(
    params.payload?.destino_sucursal_id ??
      params.payload?.destino_sucursal ??
      (existing as any)?.destino_sucursal?._id ??
      existing.destino_sucursal
  );
  ensureSellerSimpleBranch(seller, nextOriginBranchId, "La sucursal de origen");
  ensureSellerSimpleBranch(seller, nextDestinationBranchId, "La sucursal destino");
  const canEditDebtAmounts = role === "seller" || isPrivileged;
  const nextSaldoPorPaquete = roundCurrency(
    Math.max(
      0,
      toNumber(
        role === "seller" ? params.payload?.saldo_por_paquete ?? existing.saldo_por_paquete : existing.saldo_por_paquete,
        0
      )
    )
  );
  const manualBranchRoutePriceRaw = isPrivileged ? params.payload?.precio_entre_sucursal : undefined;
  const hasManualBranchRoutePrice =
    manualBranchRoutePriceRaw !== undefined &&
    manualBranchRoutePriceRaw !== null &&
    String(manualBranchRoutePriceRaw).trim() !== "";
  const resolvedBranchRoutePricing = await resolveBranchRoutePricing(nextOriginBranchId, nextDestinationBranchId);
  const nextDeliverySpaces = Math.max(1, toNumber(params.payload?.delivery_spaces ?? (existing as any).delivery_spaces ?? 1, 1));
  const effectiveNextDeliverySpaces = nextDeliverySpaces;
  const nextPackageSize = await PackageEscalationConfigService.resolvePackageSizeBySpaces({
    routeId: resolvedBranchRoutePricing.routeId,
    deliverySpaces: effectiveNextDeliverySpaces,
    fallbackSize: normalizePackageSize(params.payload?.package_size ?? existing.package_size),
  }) as PackageSize;
  const nextDeliveryPricing =
    String(nextOriginBranchId) === String(nextDestinationBranchId)
      ? { total: 0, spaces: effectiveNextDeliverySpaces }
      : await PackageEscalationConfigService.getDeliveryPricing({
          routeId: resolvedBranchRoutePricing.routeId,
          packageCount: Number((existing as any)?.numero_paquete || 1),
          packageSize: nextPackageSize,
          deliverySpaces: effectiveNextDeliverySpaces,
          fallbackRoutePrice: resolvedBranchRoutePricing.precio_entre_sucursal,
        });
  const nextBranchRoutePrice =
    String(nextOriginBranchId) === String(nextDestinationBranchId)
      ? 0
      : roundCurrency(
          hasManualBranchRoutePrice
            ? Math.max(0, toNumber(manualBranchRoutePriceRaw, Number(existing.precio_entre_sucursal || 0)))
            : nextDeliveryPricing.total
        );
  const branchRoutePricing =
    String(nextOriginBranchId) === String(nextDestinationBranchId)
      ? resolvedBranchRoutePricing
      : hasManualBranchRoutePrice
        ? {
            ...resolvedBranchRoutePricing,
            precio_entre_sucursal: nextBranchRoutePrice,
          }
        : { ...resolvedBranchRoutePricing, precio_entre_sucursal: nextBranchRoutePrice };
  const currentPackageSize = normalizePackageSize(existing.package_size);
  const currentPackagePrice = roundCurrency(toNumber(existing.precio_paquete, existing.precio_paquete_unitario || 0));
  const currentOriginBranchId = toTrimmed((existing as any)?.origen_sucursal?._id ?? existing.origen_sucursal ?? (existing as any)?.sucursal?._id ?? existing.sucursal);
  const currentDestinationBranchId = toTrimmed((existing as any)?.destino_sucursal?._id ?? existing.destino_sucursal);
  const preservePackagePrice = nextPackageSize === currentPackageSize &&
    nextOriginBranchId === currentOriginBranchId && nextDestinationBranchId === currentDestinationBranchId;
  const useSameBranchRoutePackagePricing =
    String(nextOriginBranchId || "") === String(nextDestinationBranchId || "") &&
    Boolean(resolvedBranchRoutePricing.routeId);
  const hasFixedPackagePrice = seller?.precio_paquete !== null && seller?.precio_paquete !== undefined;
  const packagePositionInMonth = useSameBranchRoutePackagePricing && !hasFixedPackagePrice
    ? await SimplePackageRepository.countSimplePackagesForSellerInMonthUntil(
        existingSellerId,
        existing.fecha_pedido,
        params.id
      )
    : 1;
  const nextPrecioPaquete =
    preservePackagePrice
      ? currentPackagePrice
      : hasFixedPackagePrice
      ? roundCurrency(Number(seller.precio_paquete) * (nextPackageSize === "grande" ? 2 : 1))
      : useSameBranchRoutePackagePricing
      ? await PackageEscalationConfigService.getSimpleUnitPriceForPosition({
          routeId: resolvedBranchRoutePricing.routeId,
          position: packagePositionInMonth,
          packageSize: nextPackageSize,
        })
      : nextPackageSize === currentPackageSize
      ? currentPackagePrice
      : await PackageEscalationConfigService.getSimpleUnitPriceForSizeChange({
          routeId: resolvedBranchRoutePricing.routeId,
          currentPrice: currentPackagePrice,
          currentSize: currentPackageSize,
          nextSize: nextPackageSize,
          fallbackFixedPrice: seller?.precio_paquete,
        });
  const requestedBuyerDebtRaw = canEditDebtAmounts ? params.payload?.deuda_comprador : undefined;
  const hasRequestedBuyerDebt =
    requestedBuyerDebtRaw !== undefined &&
    requestedBuyerDebtRaw !== null &&
    String(requestedBuyerDebtRaw).trim() !== "";
  const requestedSellerDebtRaw = canEditDebtAmounts
    ? params.payload?.amortizacion_vendedor
    : existing.amortizacion_vendedor;
  const hasRequestedSellerDebt =
    requestedSellerDebtRaw !== undefined &&
    requestedSellerDebtRaw !== null &&
    String(requestedSellerDebtRaw).trim() !== "";
  const nextAmortizacionVendedor = roundCurrency(
    hasRequestedBuyerDebt
      ? Math.max(
          0,
          nextPrecioPaquete +
            nextBranchRoutePrice -
            toNumber(requestedBuyerDebtRaw, Number(existing.deuda_comprador || 0))
        )
      : toNumber(
          requestedSellerDebtRaw ?? existing.amortizacion_vendedor,
          Number(existing.amortizacion_vendedor || 0)
        )
  );
  if (nextAmortizacionVendedor < 0) {
    throw new Error("El monto que cubrira el vendedor no puede ser menor a 0");
  }
  const pricing = buildPackagePricing(
    nextPrecioPaquete,
    nextAmortizacionVendedor,
    nextSaldoPorPaquete,
    nextPackageSize,
    nextBranchRoutePrice,
    effectiveNextDeliverySpaces
  );
  const nextDeudaComprador = roundCurrency(
    hasRequestedBuyerDebt
      ? Math.max(
          0,
          Math.min(
            Number(pricing.precio_total || 0),
            toNumber(requestedBuyerDebtRaw, Number(existing.deuda_comprador || 0))
          )
        )
      : Number(pricing.deuda_comprador || 0)
  );
  const isDebtOnlyEdit =
    canEditDebtAmounts &&
    (hasRequestedBuyerDebt || hasRequestedSellerDebt) &&
    params.payload?.package_size === undefined &&
    params.payload?.destino_sucursal === undefined &&
    params.payload?.destino_sucursal_id === undefined &&
    params.payload?.delivery_spaces === undefined &&
    params.payload?.precio_entre_sucursal === undefined;

  const updatePayload: Partial<IVentaExterna> = {
    package_size: nextPackageSize,
    sucursal: toObjectIdOrUndefined(nextOriginBranchId),
    origen_sucursal: toObjectIdOrUndefined(nextOriginBranchId),
    destino_sucursal: toObjectIdOrUndefined(nextDestinationBranchId),
    lugar_entrega: branchRoutePricing.destinationBranchName || existing.lugar_entrega,
    ...pricing,
  };

  if (role === "seller") {
    const nextBuyer = toTrimmed(params.payload?.comprador ?? existing.comprador);
    const nextPhone = toTrimmed(params.payload?.telefono_comprador ?? existing.telefono_comprador);
    if (!nextPhone) {
      throw new Error("Debe ingresar el celular del comprador");
    }
    const nextDescription = toTrimmed(params.payload?.descripcion_paquete ?? existing.descripcion_paquete);
    if (!nextDescription) {
      throw new Error("La descripcion del paquete es obligatoria");
    }

    updatePayload.comprador = nextBuyer || undefined;
    updatePayload.telefono_comprador = nextPhone || undefined;
    updatePayload.descripcion_paquete = nextDescription;
    updatePayload.amortizacion_vendedor = pricing.amortizacion_vendedor;
    updatePayload.saldo_por_paquete = nextSaldoPorPaquete;
  }

  if (isPrivileged) {
    const method = normalizePaymentMethod(params.payload?.metodo_pago ?? existing.metodo_pago);
    updatePayload.esta_pagado = "no";
    updatePayload.metodo_pago = method;
    updatePayload.saldo_cobrar = roundCurrency(nextDeudaComprador + nextSaldoPorPaquete);
    updatePayload.precio_entre_sucursal = pricing.precio_entre_sucursal;
    updatePayload.amortizacion_vendedor = pricing.amortizacion_vendedor;
    updatePayload.deuda_comprador = nextDeudaComprador;
    updatePayload.monto_paga_vendedor = pricing.amortizacion_vendedor;
    updatePayload.monto_paga_comprador = nextDeudaComprador;
    if (typeof params.payload?.is_external === "boolean") {
      updatePayload.is_external = params.payload.is_external;
    }
  }

  if (isDebtOnlyEdit) {
    delete (updatePayload as any).precio_paquete_unitario;
    delete (updatePayload as any).precio_paquete;
    delete (updatePayload as any).precio_entre_sucursal;
    delete (updatePayload as any).precio_total;
    delete (updatePayload as any).cargo_delivery;
    delete (updatePayload as any).costo_delivery;
    delete (updatePayload as any).delivery_spaces;
    delete (updatePayload as any).package_size;
    delete (updatePayload as any).sucursal;
    delete (updatePayload as any).origen_sucursal;
    delete (updatePayload as any).destino_sucursal;
    delete (updatePayload as any).lugar_entrega;
  }

  return await finishUpdate(updatePayload);
};

const deleteSimplePackageByID = async (params: {
  id: string;
  role: string;
  authSellerId?: string;
}) => {
  const existing = await SimplePackageRepository.getSimplePackageByID(params.id);
  if (!existing) return null;
  assertEditableIfNotDeliveredOlderThanFiveDays(existing as any);
  if ((existing as any).is_external) {
    throw new Error("No se puede eliminar un paquete que ya fue convertido");
  }

  const role = String(params.role || "").toLowerCase();
  const existingSellerId = String(existing.id_vendedor || "");
  if (role === "seller" && existingSellerId !== String(params.authSellerId || "")) {
    throw new Error("No autorizado para este paquete");
  }

  const deleted = await SimplePackageRepository.deleteSimplePackageByID(params.id);
  if (deleted) {
    if (existing.seller_balance_applied) {
      await adjustSellerSaldoPendiente(existingSellerId, -roundCurrency(Number(existing.saldo_por_paquete || 0)));
    }
  }
  return deleted;
};

const markSellerAccountingSimplePackagesDeposited = async (sellerId: string) => {
  return await SimplePackageRepository.markSellerAccountingSimplePackagesDeposited(sellerId);
};

const getSellerPaymentAuditSimplePackagesReport = async (params?: {
  sellerId?: string;
  from?: Date;
  to?: Date;
  includeResolved?: boolean;
}) => {
  const rows = await SimplePackageRepository.getSellerPaymentAuditSimplePackages(params);
  const sellerIds = Array.from(
    new Set(
      (rows || [])
        .map((row: any) => String((row?.id_vendedor as any)?._id || row?.id_vendedor || "").trim())
        .filter(Boolean)
    )
  );

  const proofs = await PaymentProofRepository.findByVendedores(sellerIds);
  const proofsBySellerId = new Map<string, any[]>();

  (proofs || []).forEach((proof: any) => {
    const sellerId = String((proof?.vendedor as any)?._id || proof?.vendedor || "").trim();
    if (!sellerId) return;
    const list = proofsBySellerId.get(sellerId) || [];
    list.push(proof);
    proofsBySellerId.set(sellerId, list);
  });

  proofsBySellerId.forEach((list) => {
    list.sort((left: any, right: any) => {
      const leftTime = new Date(left?.fecha_emision || left?.createdAt || 0).getTime();
      const rightTime = new Date(right?.fecha_emision || right?.createdAt || 0).getTime();
      return leftTime - rightTime;
    });
  });

  const reportRows = (rows || []).map((row: any) => {
    const sellerId = String((row?.id_vendedor as any)?._id || row?.id_vendedor || "").trim();
    const sellerProofs = proofsBySellerId.get(sellerId) || [];
    const deliveredAtRaw = row?.hora_entrega_real || row?.fecha_pedido || null;
    const deliveredAt = deliveredAtRaw ? new Date(deliveredAtRaw) : null;
    const proofsAfterDelivery = sellerProofs.filter((proof: any) => {
      const emittedAt = new Date(proof?.fecha_emision || proof?.createdAt || 0);
      if (!deliveredAt || Number.isNaN(deliveredAt.getTime())) return true;
      return !Number.isNaN(emittedAt.getTime()) && emittedAt.getTime() >= deliveredAt.getTime();
    });
    const firstProofAfterDelivery = proofsAfterDelivery[0] || null;
    const lastProofAfterDelivery = proofsAfterDelivery[proofsAfterDelivery.length - 1] || null;
    const currentVisibleInUnpaidList =
      row?.deposito_realizado !== true &&
      row?.is_external === true &&
      (row?.delivered === true || String(row?.estado_pedido || "").trim().toLowerCase() === "entregado");
    const hasPaymentProofAfterDelivery = proofsAfterDelivery.length > 0;
    const suspectRepeatedPayment = proofsAfterDelivery.length > 1;
    const riskLevel = suspectRepeatedPayment
      ? "high"
      : hasPaymentProofAfterDelivery && currentVisibleInUnpaidList
        ? "medium"
        : currentVisibleInUnpaidList
          ? "low"
          : "resolved";

    return {
      simplePackageId: String(row?._id || ""),
      sellerId,
      sellerName: String(
        (row?.id_vendedor as any)?.marca
          ? `${String((row?.id_vendedor as any)?.marca || "").trim()} - ${String((row?.id_vendedor as any)?.nombre || "").trim()} ${String((row?.id_vendedor as any)?.apellido || "").trim()}`
          : `${String((row?.id_vendedor as any)?.nombre || "").trim()} ${String((row?.id_vendedor as any)?.apellido || "").trim()}`
      ).trim() || String(row?.vendedor || "Vendedor"),
      sellerPhone: String((row?.id_vendedor as any)?.telefono || row?.telefono_vendedor || "").trim(),
      sellerEmail: String((row?.id_vendedor as any)?.mail || "").trim(),
      packageNumber: Number(row?.numero_paquete || 0),
      buyerName: String(row?.comprador || "").trim(),
      buyerPhone: String(row?.telefono_comprador || "").trim(),
      packageDescription: String(row?.descripcion_paquete || "").trim(),
      guideNumber: String(row?.numero_guia || row?.pedido_ref?.numero_guia || "").trim(),
      pedidoRefId: String((row?.pedido_ref as any)?._id || row?.pedido_ref || "").trim(),
      buyerTrackingCode: String((row?.pedido_ref as any)?.buyer_tracking_code || "").trim(),
      deliveredAt: deliveredAtRaw,
      orderedAt: row?.fecha_pedido || null,
      status: String(row?.estado_pedido || "").trim(),
      deposited: row?.deposito_realizado === true,
      sellerBalanceApplied: row?.seller_balance_applied === true,
      sellerBalanceAppliedAmount: roundCurrency(Number(row?.seller_balance_applied_amount || 0)),
      sellerAmortization: roundCurrency(Number(row?.amortizacion_vendedor || 0)),
      sellerPendingAmount: roundCurrency(Number(row?.saldo_por_paquete || 0)),
      buyerDebtAmount: roundCurrency(Number(row?.deuda_comprador || 0)),
      totalToCharge: roundCurrency(Number(row?.saldo_cobrar || 0)),
      sellerPaymentMethod: String(row?.metodo_pago || "").trim(),
      orderPaidToSeller: row?.pedido_ref?.pagado_al_vendedor === true,
      orderPaidStatus: String(row?.pedido_ref?.esta_pagado || "").trim(),
      orderSubtotalQr: roundCurrency(Number(row?.pedido_ref?.subtotal_qr || 0)),
      orderSubtotalCash: roundCurrency(Number(row?.pedido_ref?.subtotal_efectivo || 0)),
      originBranchName: String((row?.origen_sucursal as any)?.nombre || (row?.sucursal as any)?.nombre || "").trim(),
      destinationBranchName: String((row?.destino_sucursal as any)?.nombre || row?.lugar_entrega || "").trim(),
      currentVisibleInUnpaidList,
      paymentProofsAfterDeliveryCount: proofsAfterDelivery.length,
      firstPaymentProofAfterDeliveryAt: firstProofAfterDelivery?.fecha_emision || firstProofAfterDelivery?.createdAt || null,
      lastPaymentProofAfterDeliveryAt: lastProofAfterDelivery?.fecha_emision || lastProofAfterDelivery?.createdAt || null,
      paymentProofIdsAfterDelivery: proofsAfterDelivery.map((proof: any) => String(proof?._id || "")),
      hasPaymentProofAfterDelivery,
      suspectRepeatedPayment,
      riskLevel,
      auditReason: suspectRepeatedPayment
        ? "Hay varios comprobantes posteriores a la entrega y el paquete sigue/requiere revision."
        : hasPaymentProofAfterDelivery && currentVisibleInUnpaidList
          ? "Hay comprobante posterior a la entrega, pero el paquete sigue apareciendo como no depositado."
          : currentVisibleInUnpaidList
            ? "Paquete simple entregado que sigue pendiente de deposito."
            : "Sin inconsistencia activa.",
    };
  });

  const summary = reportRows.reduce(
    (acc, row) => {
      acc.total += 1;
      if (row.currentVisibleInUnpaidList) acc.currentlyVisibleUnpaid += 1;
      if (row.hasPaymentProofAfterDelivery) acc.withProofAfterDelivery += 1;
      if (row.suspectRepeatedPayment) acc.suspectedRepeatedPayment += 1;
      acc.totalSellerPendingAmount = roundCurrency(acc.totalSellerPendingAmount + Number(row.sellerPendingAmount || 0));
      return acc;
    },
    {
      total: 0,
      currentlyVisibleUnpaid: 0,
      withProofAfterDelivery: 0,
      suspectedRepeatedPayment: 0,
      totalSellerPendingAmount: 0,
    }
  );

  return {
    generatedAt: new Date().toISOString(),
    filters: {
      sellerId: params?.sellerId || null,
      from: params?.from || null,
      to: params?.to || null,
      includeResolved: params?.includeResolved === true,
    },
    summary,
    rows: reportRows,
  };
};

const generateSellerPaymentAuditSimplePackagesWorkbook = async (params?: {
  sellerId?: string;
  from?: Date;
  to?: Date;
  includeResolved?: boolean;
}) => {
  const report = await getSellerPaymentAuditSimplePackagesReport(params);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Tu Punto";
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet("Resumen");
  summarySheet.columns = [
    { header: "Campo", key: "field", width: 32 },
    { header: "Valor", key: "value", width: 28 },
  ];
  summarySheet.addRows([
    { field: "Generado en", value: report.generatedAt },
    { field: "Filtro sellerId", value: report.filters.sellerId || "" },
    { field: "Filtro from", value: report.filters.from ? new Date(report.filters.from).toISOString() : "" },
    { field: "Filtro to", value: report.filters.to ? new Date(report.filters.to).toISOString() : "" },
    { field: "Incluye resueltos", value: report.filters.includeResolved ? "si" : "no" },
    { field: "Total filas", value: report.summary.total },
    { field: "Visibles en no pagadas", value: report.summary.currentlyVisibleUnpaid },
    { field: "Con comprobante posterior", value: report.summary.withProofAfterDelivery },
    { field: "Sospecha reproceso", value: report.summary.suspectedRepeatedPayment },
    { field: "Monto pendiente vendedor", value: report.summary.totalSellerPendingAmount },
  ]);
  summarySheet.getRow(1).font = { bold: true };

  const detailSheet = workbook.addWorksheet("Detalle");
  detailSheet.columns = [
    { header: "simplePackageId", key: "simplePackageId", width: 26 },
    { header: "sellerId", key: "sellerId", width: 26 },
    { header: "sellerName", key: "sellerName", width: 28 },
    { header: "sellerPhone", key: "sellerPhone", width: 18 },
    { header: "sellerEmail", key: "sellerEmail", width: 28 },
    { header: "packageNumber", key: "packageNumber", width: 14 },
    { header: "buyerName", key: "buyerName", width: 24 },
    { header: "buyerPhone", key: "buyerPhone", width: 18 },
    { header: "packageDescription", key: "packageDescription", width: 28 },
    { header: "guideNumber", key: "guideNumber", width: 18 },
    { header: "pedidoRefId", key: "pedidoRefId", width: 26 },
    { header: "buyerTrackingCode", key: "buyerTrackingCode", width: 22 },
    { header: "orderedAt", key: "orderedAt", width: 24 },
    { header: "deliveredAt", key: "deliveredAt", width: 24 },
    { header: "status", key: "status", width: 16 },
    { header: "deposited", key: "deposited", width: 12 },
    { header: "sellerBalanceApplied", key: "sellerBalanceApplied", width: 18 },
    { header: "sellerBalanceAppliedAmount", key: "sellerBalanceAppliedAmount", width: 20 },
    { header: "sellerAmortization", key: "sellerAmortization", width: 18 },
    { header: "sellerPendingAmount", key: "sellerPendingAmount", width: 18 },
    { header: "buyerDebtAmount", key: "buyerDebtAmount", width: 18 },
    { header: "totalToCharge", key: "totalToCharge", width: 18 },
    { header: "sellerPaymentMethod", key: "sellerPaymentMethod", width: 18 },
    { header: "orderPaidToSeller", key: "orderPaidToSeller", width: 18 },
    { header: "orderPaidStatus", key: "orderPaidStatus", width: 16 },
    { header: "orderSubtotalQr", key: "orderSubtotalQr", width: 16 },
    { header: "orderSubtotalCash", key: "orderSubtotalCash", width: 18 },
    { header: "originBranchName", key: "originBranchName", width: 24 },
    { header: "destinationBranchName", key: "destinationBranchName", width: 24 },
    { header: "currentVisibleInUnpaidList", key: "currentVisibleInUnpaidList", width: 24 },
    { header: "paymentProofsAfterDeliveryCount", key: "paymentProofsAfterDeliveryCount", width: 24 },
    { header: "firstPaymentProofAfterDeliveryAt", key: "firstPaymentProofAfterDeliveryAt", width: 26 },
    { header: "lastPaymentProofAfterDeliveryAt", key: "lastPaymentProofAfterDeliveryAt", width: 26 },
    { header: "paymentProofIdsAfterDelivery", key: "paymentProofIdsAfterDelivery", width: 42 },
    { header: "hasPaymentProofAfterDelivery", key: "hasPaymentProofAfterDelivery", width: 24 },
    { header: "suspectRepeatedPayment", key: "suspectRepeatedPayment", width: 22 },
    { header: "riskLevel", key: "riskLevel", width: 12 },
    { header: "auditReason", key: "auditReason", width: 64 },
  ];
  detailSheet.addRows(
    report.rows.map((row) => ({
      ...row,
      paymentProofIdsAfterDelivery: Array.isArray(row.paymentProofIdsAfterDelivery)
        ? row.paymentProofIdsAfterDelivery.join(", ")
        : "",
    }))
  );
  detailSheet.getRow(1).font = { bold: true };
  detailSheet.views = [{ state: "frozen", ySplit: 1 }];
  detailSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, report.rows.length + 1), column: detailSheet.columns.length },
  };

  const buffer = await workbook.xlsx.writeBuffer();
  const suffix = params?.sellerId ? `seller_${params.sellerId}` : "all";
  const filename = `simple_package_payment_audit_${suffix}_${Date.now()}.xlsx`;

  return {
    buffer: Buffer.from(buffer as ArrayBuffer),
    filename,
    report,
  };
};

export const SimplePackageService = {
  // Shared builders: external integrations supply trusted seller data and persist
  // the result in their transaction; they never bypass the panel's print gate.
  buildPackageRecord: buildSimplePackageRecord,
  buildShippingPayload: buildSimplePackageShippingPayload,
  buildSalePayload: buildSimplePackageSalePayload,
  resolveBranchRoutePricing,
  registerSimplePackages,
  getSimplePackagesList,
  getUploadedSimplePackageSellers,
  getSellerAccountingSimplePackages,
  createSimplePackageOrders,
  printSimplePackageGuides,
  getSimplePackageBranchPrices,
  upsertSimplePackageBranchPrice,
  updateSimplePackageByID,
  deleteSimplePackageByID,
  markSellerAccountingSimplePackagesDeposited,
  getSellerPaymentAuditSimplePackagesReport,
  generateSellerPaymentAuditSimplePackagesWorkbook,
  getSellerHistorySimplePackages,
};
