import { resolveCatalogSaleName } from "../utils/catalogProductName";
import { IPedidoDocument } from "../entities/documents/IPedidoDocument";
import { PedidoModel } from "../entities/implements/PedidoSchema";
import { VentaExternaModel } from "../entities/implements/VentaExternaSchema";
import { VentaModel } from "../entities/implements/VentaSchema";
import { Types } from "mongoose";
import { SaleRepository } from "../repositories/sale.repository";
import { ShippingRepository } from "../repositories/shipping.repository";
import { SimplePackageRepository } from "../repositories/simplePackage.repository";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { CategoriaModel } from "../entities/implements/CategoriaSchema";
import { SaleService } from "./sale.service";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import dayjs from 'dayjs';
import moment from 'moment-timezone';
import { v4 as uuidv4 } from "uuid";
import { ShippingStatusHistoryModel } from "../entities/implements/ShippingStatusHistorySchema";
import { BoxCloseRepository } from "../repositories/boxClose.repository";
import { NotificationService } from "./notification.service";
import { ExternalSaleRepository } from "../repositories/external.repository";
import { ExternalSaleService } from "./external.service";
import { OrderGuideService } from "./orderGuide.service";
import { OrderGuideWhatsappService } from "./orderGuideWhatsapp.service";
import { getCourierReceivedByTuPunto, getVerifiedCourierBuyerPayment } from "../utils/courierCollections";
import { addLatePickupFeeToPayment, calculateLatePickupFee, resolveBranchPickupFeeStart } from "../utils/latePickupFee";
import { resolveBranchTransferInitialStatus } from "../utils/branchTransferStatus";
import { CatalogOrderIntegrationService } from "./catalogOrderIntegration.service";
import { InternalOrderReservationService } from "./internalOrderReservation.service";
import { assertEditableIfNotDeliveredOlderThanFiveDays } from "./deliveryEditGuard";
import { InventoryAuditActor } from "./inventoryAudit.service";
import { FinanceStatsAggregateService } from "./financeStatsAggregate.service";
import { AdelantoTuPuntoService } from "./adelantoTuPunto.service";
import { AdelantoTuPuntoModel } from "../entities/implements/AdelantoTuPuntoSchema";
import { BoxCloseService } from "./boxClose.service";

const getAllShippings = async () => {
  return await ShippingRepository.findAll();
};

const WAITING_RAW_STATUS = "En Espera";
const READY_FOR_PICKUP_VISUAL_STATUS = "LISTO PARA RECOGER";
const IN_TRANSIT_STATUS = "En camino";
const INTERNAL_SALE_STATUS = "interno";
const ALLOWED_DESTINATION_EDIT_ROLES = new Set(["admin", "operator", "superadmin"]);

let cachedTemporaryCategoryId = "";

const resolveTemporaryCategoryId = async () => {
  if (cachedTemporaryCategoryId && Types.ObjectId.isValid(cachedTemporaryCategoryId)) {
    return cachedTemporaryCategoryId;
  }

  const category = await CategoriaModel.findOne().sort({ createdAt: 1, _id: 1 }).select("_id").lean();
  const categoryId = String((category as any)?._id || "").trim();

  if (!categoryId) {
    throw new Error("No existe ninguna categoria registrada para crear el producto temporal del paquete");
  }

  cachedTemporaryCategoryId = categoryId;
  return categoryId;
};

const PAYMENT_TYPE_LABEL_BY_CODE: Record<string, string> = {
  "1": "Transferencia o QR",
  "2": "Efectivo",
  "3": "Pagado al dueño",
  "4": "Efectivo + QR",
  "5": "Correctivo"
};

const normalizePaymentType = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (PAYMENT_TYPE_LABEL_BY_CODE[trimmed]) return PAYMENT_TYPE_LABEL_BY_CODE[trimmed];

  const normalized = trimmed.toLowerCase();
  const existingLabel = Object.values(PAYMENT_TYPE_LABEL_BY_CODE).find(
    (label) => label.toLowerCase() === normalized
  );

  return existingLabel || trimmed;
};

const normalizeOrderPaymentData = (payload: any, currentShipping?: any) => {
  const normalizedType = normalizePaymentType(payload.tipo_de_pago ?? currentShipping?.tipo_de_pago);
  const nextStatus = payload.estado_pedido ?? currentShipping?.estado_pedido;
  const nextPaidStatus = payload.esta_pagado ?? currentShipping?.esta_pagado;

  if (nextPaidStatus === "adelanto_tu_punto") {
    const advance = Number(payload.adelanto_cliente ?? currentShipping?.adelanto_cliente ?? 0);
    const advanceCash = Number(payload.adelanto_tu_punto_efectivo ?? currentShipping?.adelanto_tu_punto_efectivo ?? 0);
    const advanceQr = Number(payload.adelanto_tu_punto_qr ?? currentShipping?.adelanto_tu_punto_qr ?? 0);

    if (!Number.isFinite(advance) || advance <= 0) {
      throw new Error("El adelanto a Tu Punto debe ser mayor a cero");
    }
    if (!Number.isFinite(advanceCash) || !Number.isFinite(advanceQr) || advanceCash < 0 || advanceQr < 0) {
      throw new Error("Los subtotales del adelanto a Tu Punto son invalidos");
    }
    if (Math.abs((advanceCash + advanceQr) - advance) > 0.01) {
      throw new Error("Efectivo y QR del adelanto a Tu Punto deben sumar el monto adelantado");
    }

    payload.adelanto_cliente = advance;
    payload.adelanto_tu_punto_efectivo = advanceCash;
    payload.adelanto_tu_punto_qr = advanceQr;
  }

  if (normalizedType) {
    payload.tipo_de_pago = normalizedType;
  }

  if (nextStatus === "Entregado" && nextPaidStatus === "si" && normalizedType !== PAYMENT_TYPE_LABEL_BY_CODE["5"]) {
    payload.tipo_de_pago = PAYMENT_TYPE_LABEL_BY_CODE["3"];
  }

  if ((payload.tipo_de_pago || normalizedType) === PAYMENT_TYPE_LABEL_BY_CODE["3"]) {
    payload.pagado_al_vendedor = true;
    payload.adelanto_cliente = 0;
    payload.subtotal_qr = 0;
    payload.subtotal_efectivo = 0;
    payload.subtotal_correctivo = 0;
  } else if ((payload.tipo_de_pago || normalizedType) === PAYMENT_TYPE_LABEL_BY_CODE["5"]) {
    payload.subtotal_qr = 0;
    payload.subtotal_efectivo = 0;
    payload.subtotal_correctivo = Number(
      payload.subtotal_correctivo ?? currentShipping?.subtotal_correctivo ?? 0
    ) || 0;
  } else if ("pagado_al_vendedor" in payload && nextPaidStatus !== "si") {
    payload.pagado_al_vendedor = false;
    if ("tipo_de_pago" in payload) payload.subtotal_correctivo = 0;
  }
};

const normalizeTextValue = (value: unknown): string => String(value ?? "").trim();
const normalizeTextLower = (value: unknown): string => normalizeTextValue(value).toLowerCase();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normalizeStatusValue = (value: unknown) => normalizeTextValue(value);
const normalizeBranchName = (value: unknown): string =>
  normalizeTextValue(value).toLowerCase().replace(/\s+/g, " ");

type DeliveryCutoffDayGroup = "weekdays" | "saturday" | "sunday";

const getDeliveryCutoffDayGroup = (date: moment.Moment): DeliveryCutoffDayGroup => {
  const day = date.day();
  if (day >= 1 && day <= 5) return "weekdays";
  if (day === 6) return "saturday";
  return "sunday";
};

const parseDeliveryTime = (value?: string | null) => {
  const [hoursRaw, minutesRaw] = String(value || "").split(":");
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw);

  return {
    hours: Number.isFinite(hours) ? hours : 0,
    minutes: Number.isFinite(minutes) ? minutes : 0,
  };
};

const buildMomentFromTime = (base: moment.Moment, value?: string | null) => {
  const { hours, minutes } = parseDeliveryTime(value);
  return base
    .clone()
    .hour(hours)
    .minute(minutes)
    .second(0)
    .millisecond(0);
};

const getBranchDeliveryCutoffConfig = (branch: any, date: moment.Moment) => {
  const dayGroup = getDeliveryCutoffDayGroup(date);
  const legacyRegistration = String(branch?.delivery_cutoff_start_time || branch?.delivery_cutoff_time || "").trim();
  const legacyClosing = String(branch?.delivery_cutoff_end_time || branch?.delivery_cutoff_time || "").trim();

  const configByGroup: Record<DeliveryCutoffDayGroup, { registrationTime: string; closingTime: string }> = {
    weekdays: {
      registrationTime: String(branch?.delivery_cutoff_weekdays_registration_time || legacyRegistration || "").trim(),
      closingTime: String(branch?.delivery_cutoff_weekdays_closing_time || legacyClosing || "").trim(),
    },
    saturday: {
      registrationTime: String(branch?.delivery_cutoff_saturday_registration_time || legacyRegistration || "").trim(),
      closingTime: String(branch?.delivery_cutoff_saturday_closing_time || legacyClosing || "").trim(),
    },
    sunday: {
      registrationTime: String(branch?.delivery_cutoff_sunday_registration_time || legacyRegistration || "").trim(),
      closingTime: String(branch?.delivery_cutoff_sunday_closing_time || legacyClosing || "").trim(),
    },
  };

  return {
    enabled: Boolean(branch?.delivery_cutoff_enabled),
    dayGroup,
    ...configByGroup[dayGroup],
  };
};

const resolveBranchId = (value: any): string => {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    return String(value?._id || value?.id_sucursal || value?.$oid || "");
  }
  return "";
};

const resolveShippingSaleOriginalPrice = (sale: any) => {
  const stored = Number(sale?.precio_original ?? 0);
  if (Number.isFinite(stored) && stored > 0) return stored;

  const product = sale?.producto;
  const branchId = resolveBranchId(sale?.sucursal);
  const saleVariantKey = String(sale?.variantKey || "").trim();
  const saleVariants = sale?.variantes || {};
  const branches = Array.isArray(product?.sucursales) ? product.sucursales : [];
  const candidateBranches = branchId
    ? branches.filter((branch: any) => resolveBranchId(branch?.id_sucursal) === branchId)
    : branches;

  for (const branch of candidateBranches) {
    const combinations = Array.isArray(branch?.combinaciones) ? branch.combinaciones : [];

    const byVariantKey = saleVariantKey
      ? combinations.find((combination: any) => String(combination?.variantKey || "").trim() === saleVariantKey)
      : null;
    if (byVariantKey?.precio !== undefined) return Number(byVariantKey.precio || 0);

    const byVariants = combinations.find((combination: any) => {
      const combinationVariants = combination?.variantes || {};
      const combinationEntries = Object.entries(combinationVariants);
      return combinationEntries.length > 0 && combinationEntries.every(([key, value]) => saleVariants?.[key] === value);
    });
    if (byVariants?.precio !== undefined) return Number(byVariants.precio || 0);
  }

  return Number(sale?.precio_unitario || 0);
};

const buildGoogleMapsSearchUrl = (query: string): string => {
  if (!query) return "";
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
};

const isDeliveryLikeShipping = (shipping: any) =>
  String(shipping?.tipo_destino || "").trim().toLowerCase() === "otro_lugar" ||
  (String(shipping?.tipo_destino || "").trim().toLowerCase() !== "sucursal" &&
  Boolean(
    shipping?.costo_delivery ||
      shipping?.cargo_delivery ||
      shipping?.quien_paga_delivery ||
      shipping?.delivery_spaces
  ));

const validateDeliveryCutoff = async (shipping: any) => {
  if (!isDeliveryLikeShipping(shipping)) return;

  const branchId = resolveBranchId(shipping?.lugar_origen) || resolveBranchId(shipping?.sucursal);
  if (!branchId || !Types.ObjectId.isValid(branchId)) return;

  const branch = await SucursalModel.findById(branchId)
    .select(
      "nombre delivery_cutoff_enabled delivery_cutoff_weekdays_registration_time delivery_cutoff_weekdays_closing_time delivery_cutoff_saturday_registration_time delivery_cutoff_saturday_closing_time delivery_cutoff_sunday_registration_time delivery_cutoff_sunday_closing_time delivery_cutoff_start_time delivery_cutoff_end_time delivery_cutoff_time"
    )
    .lean();

  if (!branch?.delivery_cutoff_enabled) return;
  const now = moment().tz("America/La_Paz");

  const scheduledDelivery = shipping?.hora_entrega_acordada
    ? moment.tz(shipping.hora_entrega_acordada, "America/La_Paz")
    : null;
  const deliveryDate = scheduledDelivery?.isValid() ? scheduledDelivery : now;
  const cutoff = getBranchDeliveryCutoffConfig(branch, deliveryDate);
  if (!cutoff.registrationTime && !cutoff.closingTime) return;

  const registrationLimit = buildMomentFromTime(deliveryDate, cutoff.registrationTime || cutoff.closingTime || "00:00");
  const closingLimit = buildMomentFromTime(deliveryDate, cutoff.closingTime || cutoff.registrationTime || "00:00");
  const selectedDateIsToday = deliveryDate.format("YYYY-MM-DD") === now.format("YYYY-MM-DD");

  if (selectedDateIsToday && now.isAfter(registrationLimit)) {
    throw new Error(
      `La sucursal ${String(branch.nombre || branchId)} ya cerró el registro para hoy. Solo permite programar entregas para fechas futuras.`
    );
  }

  if (
    scheduledDelivery?.isValid() &&
    scheduledDelivery.isAfter(closingLimit)
  ) {
    throw new Error(
      `La entrega programada no puede superar la hora de cierre operativo (${closingLimit.format("HH:mm")}) de la sucursal ${String(branch.nombre || branchId)}.`
    );
  }
};

const normalizeDestinationType = (value: unknown): "sucursal" | "otro_lugar" =>
  value === "sucursal" || value === "esta_sucursal" ? "sucursal" : "otro_lugar";

const findBranchByName = async (value: unknown) => {
  const normalizedName = normalizeBranchName(value);
  if (!normalizedName) return null;

  const branches = await SucursalModel.find({}, { _id: 1, nombre: 1 }).lean();
  return (
    branches.find((branch: any) => normalizeBranchName(branch?.nombre) === normalizedName) ||
    null
  );
};

const resolvePaymentBranchId = (shipping: any): string =>
  resolveBranchId(shipping?.sucursal) || resolveBranchId(shipping?.lugar_origen);

const resolveOriginBranchId = (shipping: any): string => resolveBranchId(shipping?.lugar_origen);

const resolveBranchReferenceId = async (value?: string | null): Promise<string> => {
  const safeValue = normalizeTextValue(value);
  if (!safeValue) return "";
  if (Types.ObjectId.isValid(safeValue)) return safeValue;
  const branchByName = await findBranchByName(safeValue);
  return resolveBranchId(branchByName?._id);
};

const resolveDeliveryBranchId = async (shipping: any): Promise<string> => {
  const simplePackageSourceId = String(shipping?.simple_package_source_id || "").trim();
  if (simplePackageSourceId) {
    const simplePackage = await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
    const simplePackageDestinationId = resolveBranchId(
      (simplePackage as any)?.destino_sucursal?._id ?? (simplePackage as any)?.destino_sucursal
    );
    if (simplePackageDestinationId) return simplePackageDestinationId;
  }

  return resolvePaymentBranchId(shipping);
};

const getSimplePackageSource = async (shipping: any) => {
  const simplePackageSourceId = String(
    shipping?.simple_package_source_id?._id || shipping?.simple_package_source_id || ""
  ).trim();
  if (!simplePackageSourceId) return null;
  return await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
};

const resolveSimplePackageDestination = async (shipping: any) => {
  const simplePackage = await getSimplePackageSource(shipping);
  if (!simplePackage) return null;

  const destinationBranchId = resolveBranchId(
    (simplePackage as any)?.destino_sucursal?._id ?? (simplePackage as any)?.destino_sucursal
  );
  const destinationBranchName = normalizeTextValue(
    (simplePackage as any)?.destino_sucursal?.nombre ?? (simplePackage as any)?.lugar_entrega
  );

  if (!destinationBranchId) return null;
  return {
    id: destinationBranchId,
    name: destinationBranchName,
  };
};

const canMarkDeliveredFromBranch = async (shipping: any, branchId?: string | null): Promise<boolean> => {
  const currentBranchId = await resolveBranchReferenceId(branchId);
  if (!currentBranchId) return true;
  const deliveryBranchId = await resolveDeliveryBranchId(shipping);
  return !deliveryBranchId || deliveryBranchId === currentBranchId;
};

const isBranchTransferShipping = async (shipping: any): Promise<boolean> => {
  const originId = resolveOriginBranchId(shipping);
  const destinationId = await resolveDeliveryBranchId(shipping);
  return Boolean(originId && destinationId && originId !== destinationId);
};

const resolveStorageFeeStartForShipping = async (shipping: any) => {
  if (!(await isBranchTransferShipping(shipping))) return shipping?.fecha_pedido;
  if (shipping?.public_tracking_frozen === true) return null;
  return resolveBranchPickupFeeStart(shipping);
};

const resolveLatePickupFeeForShippingDelivery = async (shipping: any, pickedUpAt: unknown) => {
  if (shipping?.public_tracking_frozen === true) {
    return roundCurrency(Number(shipping?.late_pickup_fee || 0));
  }

  return calculateLatePickupFee({
    startAt: await resolveStorageFeeStartForShipping(shipping),
    pickedUpAt: pickedUpAt || new Date(),
  });
};

const getSimplePackageMethodFromShipping = (shipping: any): "" | "efectivo" | "qr" => {
  if (Number(shipping?.subtotal_qr || 0) > 0) return "qr";
  if (Number(shipping?.subtotal_efectivo || 0) > 0) return "efectivo";
  const normalizedType = String(shipping?.tipo_de_pago || "").trim().toLowerCase();
  if (normalizedType === "1" || normalizedType === "transferencia o qr") return "qr";
  if (normalizedType === "2" || normalizedType === "efectivo") return "efectivo";
  return "";
};

const roundCurrency = (value: number): number => +Number(value || 0).toFixed(2);
const isSameBusinessDay = (value: unknown) => {
  const date = moment.tz(value as any, "America/La_Paz");
  return date.isValid() && date.isSame(moment.tz("America/La_Paz"), "day");
};

const getExternalBuyerChargeAmount = (sale: any): number =>
  roundCurrency(
    Number(
      sale?.deuda_comprador ??
        sale?.monto_paga_comprador ??
        sale?.saldo_cobrar ??
        0
    )
  );

const getExternalDeliveredPaymentTotals = (sale: any) => {
  const verifiedCourierPayment = getVerifiedCourierBuyerPayment(sale);
  if (verifiedCourierPayment) return verifiedCourierPayment;
  const buyerAmount = getExternalBuyerChargeAmount(sale);
  const subtotalQr = roundCurrency(Number(sale?.subtotal_qr || 0));
  const subtotalEfectivo = roundCurrency(Number(sale?.subtotal_efectivo || 0));

  if (subtotalQr > 0 || subtotalEfectivo > 0) {
    return {
      subtotalQr,
      subtotalEfectivo,
      montoTotal: roundCurrency(subtotalQr + subtotalEfectivo),
    };
  }

  return {
    subtotalQr: 0,
    subtotalEfectivo: buyerAmount,
    montoTotal: buyerAmount,
  };
};

const getExternalSellerPaymentTotals = (sale: any) => {
  if (String(sale?.service_origin || "").trim() === "simple_package" && sale?.is_external !== true) {
    return {
      subtotalQr: 0,
      subtotalEfectivo: 0,
      montoTotal: 0,
      tipoDePago: "No pagado",
    };
  }

  const recordedCourierAmount = getCourierReceivedByTuPunto(sale, "vendedor");
  const amount = recordedCourierAmount === null ? roundCurrency(Number(sale?.monto_paga_vendedor || sale?.amortizacion_vendedor || 0)) : recordedCourierAmount;
  const method = String(sale?.metodo_pago || "").trim().toLowerCase();

  if (amount <= 0 || !method) {
    return {
      subtotalQr: 0,
      subtotalEfectivo: 0,
      montoTotal: 0,
      tipoDePago: "No pagado",
    };
  }

  if (method === "qr") {
    return {
      subtotalQr: amount,
      subtotalEfectivo: 0,
      montoTotal: amount,
      tipoDePago: "Pago vendedor QR",
    };
  }

  return {
    subtotalQr: 0,
    subtotalEfectivo: amount,
    montoTotal: amount,
    tipoDePago: "Pago vendedor efectivo",
  };
};

const isDateInSalesHistoryRange = (
  value: any,
  periodStart: Date,
  periodEnd: Date,
  exclusiveStart: boolean
) => {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  return (exclusiveStart ? date > periodStart : date >= periodStart) && date <= periodEnd;
};

const getSimplePackageBalanceToApply = async (
  shipping: any
): Promise<{ sellerId: string; amount: number } | null> => {
  const simplePackageSourceId = String(
    shipping?.simple_package_source_id?._id ||
      shipping?.simple_package_source_id ||
      ""
  ).trim();

  if (!simplePackageSourceId) return null;

  const simplePackage = await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
  if (!simplePackage) return null;

  const sellerId = String((simplePackage as any)?.id_vendedor || "").trim();
  const amount = roundCurrency(Number((simplePackage as any)?.amortizacion_vendedor || 0));

  if (!sellerId || amount <= 0) return null;

  return { sellerId, amount };
};

const attachSimplePackageFieldsToShipping = async (shipping: any) => {
  if (!shipping) return shipping;

  const simplePackageSourceId = String(
    shipping?.simple_package_source_id?._id ||
      shipping?.simple_package_source_id ||
      ""
  ).trim();

  if (!simplePackageSourceId) return shipping;

  const simplePackage = await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
  if (!simplePackage) return shipping;

  const base =
    typeof shipping?.toObject === "function"
      ? shipping.toObject()
      : { ...shipping };

  return {
    ...base,
    precio_paquete: Number((simplePackage as any)?.precio_paquete || 0),
    saldo_por_paquete: Number((simplePackage as any)?.saldo_por_paquete || 0),
    precio_entre_sucursal: Number((simplePackage as any)?.precio_entre_sucursal || 0),
    amortizacion_vendedor: Number((simplePackage as any)?.amortizacion_vendedor || 0),
    deuda_comprador: Number((simplePackage as any)?.deuda_comprador || 0),
    vendedor: (simplePackage as any)?.vendedor || "",
    telefono_vendedor: (simplePackage as any)?.telefono_vendedor || "",
    carnet_vendedor: (simplePackage as any)?.carnet_vendedor || "",
  };
};

const attachSimplePackageFieldsToShippings = async (rows: any[]) => {
  if (!Array.isArray(rows) || !rows.length) return rows;

  const packageIds = rows
    .map((row: any) =>
      String(row?.simple_package_source_id?._id || row?.simple_package_source_id || "").trim()
    )
    .filter(Boolean);

  if (!packageIds.length) return rows;

  const simplePackages = await SimplePackageRepository.getSimplePackagesByIDs(packageIds);
  const packageMap = new Map(
    simplePackages.map((row: any) => [String(row?._id || ""), row])
  );

  return rows.map((shipping: any) => {
    const simplePackageSourceId = String(
      shipping?.simple_package_source_id?._id ||
        shipping?.simple_package_source_id ||
        ""
    ).trim();

    if (!simplePackageSourceId) return shipping;

    const simplePackage = packageMap.get(simplePackageSourceId);
    if (!simplePackage) return shipping;

    const base =
      typeof shipping?.toObject === "function"
        ? shipping.toObject()
        : { ...shipping };

    return {
      ...base,
      precio_paquete: Number((simplePackage as any)?.precio_paquete || 0),
      saldo_por_paquete: Number((simplePackage as any)?.saldo_por_paquete || 0),
      precio_entre_sucursal: Number((simplePackage as any)?.precio_entre_sucursal || 0),
      amortizacion_vendedor: Number((simplePackage as any)?.amortizacion_vendedor || 0),
      deuda_comprador: Number((simplePackage as any)?.deuda_comprador || 0),
      vendedor: (simplePackage as any)?.vendedor || "",
    };
  });
};

type ShippingDashboardTab = "todos" | "En Espera" | "para_enviar" | "en_camino" | "entregado";
type ShippingDashboardCategory = "all" | "externos" | "paquetes";

type ShippingDashboardParams = {
  page?: number;
  limit?: number;
  tab?: ShippingDashboardTab;
  category?: ShippingDashboardCategory;
  from?: Date;
  to?: Date;
  currentBranchId?: string;
  ignoreBranchVisibility?: boolean;
  sellerId?: string;
  client?: string;
  guide?: string;
  externalSellerSearch?: string;
  destinationMode?: "any" | "branch" | "other";
  destinationQuery?: string;
  includeGlobalVendorIds?: boolean;
};

const ACCENT_INSENSITIVE_CHARACTERS: Record<string, string> = {
  a: "aáàäâãå",
  e: "eéèëê",
  i: "iíìïî",
  o: "oóòöôõ",
  u: "uúùüû",
  n: "nñ",
  c: "cç",
};

const buildAccentInsensitiveRegex = (value: string) => {
  const pattern = Array.from(value).map((character) => {
    const normalizedCharacter = character.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const alternatives = ACCENT_INSENSITIVE_CHARACTERS[normalizedCharacter];
    return alternatives ? `[${alternatives}]` : escapeRegex(character);
  }).join("");

  return new RegExp(pattern, "i");
};

const getGlobalShippingVendorIds = async () => {
  const rows = await PedidoModel.aggregate([
    { $match: { estado_pedido: { $ne: INTERNAL_SALE_STATUS } } },
    { $project: { saleIds: "$venta", temporarySellerIds: "$productos_temporales.id_vendedor" } },
    {
      $lookup: {
        from: "Venta",
        localField: "saleIds",
        foreignField: "_id",
        pipeline: [{ $project: { vendedor: 1 } }],
        as: "sales",
      },
    },
    {
      $project: {
        sellerIds: {
          $concatArrays: [
            { $ifNull: ["$temporarySellerIds", []] },
            { $ifNull: ["$sales.vendedor", []] },
          ],
        },
      },
    },
    { $unwind: "$sellerIds" },
    { $match: { sellerIds: { $ne: null } } },
    { $group: { _id: "$sellerIds" } },
  ]);

  return rows.map((row: any) => normalizeTextValue(row?._id)).filter(Boolean);
};

const resolveInternalOriginBranchId = (row: any) =>
  normalizeTextValue(row?.lugar_origen?._id || row?.lugar_origen || row?.origen_sucursal?._id || row?.origen_sucursal);

const resolveInternalDestinationBranchId = (row: any) =>
  normalizeTextValue(row?.sucursal?._id || row?.sucursal || row?.destino_sucursal?._id || row?.destino_sucursal);

const resolveExternalOriginBranchId = (row: any) =>
  normalizeTextValue(row?.origen_paqueteria?._id || row?.origen_paqueteria || row?.origen_sucursal?._id || row?.origen_sucursal || row?.sucursal?._id || row?.sucursal);

const resolveExternalDestinationBranchId = (row: any) =>
  normalizeTextValue(row?.destino_paqueteria?._id || row?.destino_paqueteria || row?.destino_sucursal?._id || row?.destino_sucursal || row?.sucursal?._id || row?.sucursal);

const isSimplePackageLike = (row: any) =>
  Boolean(row?.simple_package_order || row?.simple_package_source_id || normalizeTextLower(row?.service_origin) === "simple_package");

const matchesDashboardCategory = (
  row: any,
  source: "shipping" | "external",
  category: ShippingDashboardCategory
) => {
  if (category === "all") return true;
  if (source === "external") {
    return category === "externos";
  }
  const isPackage = isSimplePackageLike(row);
  if (category === "paquetes") return isPackage;
  return !isPackage;
};

const matchesDestinationFilter = (row: any, params: ShippingDashboardParams, knownBranchNames: Set<string>) => {
  const mode = params.destinationMode || "any";
  const query = normalizeTextLower(params.destinationQuery);
  const destination = normalizeTextValue(row?.lugar_entrega);
  const normalizedDestination = normalizeTextLower(destination);
  const destinationType = normalizeTextLower(row?.tipo_destino);

  if (mode === "any") return true;
  if (mode === "branch") {
    if (!query) return true;
    return normalizedDestination.includes(query);
  }

  if (destinationType === "sucursal") return false;
  if (destinationType === "otro_lugar") {
    if (!query) return true;
    return normalizedDestination.includes(query);
  }

  const isKnownBranch = knownBranchNames.has(normalizedDestination);
  if (isKnownBranch) return false;
  if (!query) return true;
  return normalizedDestination.includes(query);
};

const classifyDashboardRow = (
  row: any,
  source: "shipping" | "external",
  currentBranchId: string,
  now: moment.Moment,
  ignoreBranchVisibility = false
) => {
  const isExternal = source === "external";
  const status = normalizeStatusValue(row?.estado_pedido);
  const isAnnulled = isExternal && (Boolean(row?.anulado) || status === "Anulado");
  const delivered = isAnnulled || status === "Entregado";
  const originId = isExternal ? resolveExternalOriginBranchId(row) : resolveInternalOriginBranchId(row);
  const destinationId = isExternal ? resolveExternalDestinationBranchId(row) : resolveInternalDestinationBranchId(row);
  const related = ignoreBranchVisibility
    ? true
    : Boolean(
        currentBranchId &&
        (originId === currentBranchId || destinationId === currentBranchId)
      );
  const interbranch = Boolean(originId && destinationId && originId !== destinationId);
  const deliveryLike = isDeliveryLikeShipping(row);
  const branchTransferManaged = interbranch && !deliveryLike;
  const pendingSend =
    !isAnnulled &&
    status === SEND_TO_BRANCH_STATUS &&
    branchTransferManaged &&
    (ignoreBranchVisibility || related);
  const inTransit =
    !isAnnulled &&
    !pendingSend &&
    status === IN_TRANSIT_STATUS &&
    branchTransferManaged &&
    (ignoreBranchVisibility
      ? true
      : currentBranchId
        ? destinationId === currentBranchId || originId === currentBranchId
        : true);
  const ready =
    !isAnnulled &&
    !delivered &&
    !pendingSend &&
    !inTransit &&
    !deliveryLike &&
    (status === WAITING_RAW_STATUS || status === READY_FOR_PICKUP_VISUAL_STATUS);
  const visibleInAll = !isAnnulled && !delivered && (ignoreBranchVisibility || related);

  return {
    source,
    rowId: String(row?._id || ""),
    related,
    delivered,
    pendingSend,
    inTransit,
    ready,
    all: visibleInAll,
    sortAt: (row?.hora_entrega_acordada || row?.fecha_pedido || row?.hora_entrega_real || new Date()).toString(),
    isExternal,
  };
};

const mapExternalRowToShippingShape = (externalSale: any) => {
  const estaPagado =
    externalSale?.esta_pagado === "mixto"
      ? "mixto"
      : externalSale?.esta_pagado === "si"
      ? "si"
      : "no";
  const precioPaquete = Number(externalSale?.precio_paquete ?? externalSale?.precio_total ?? 0);
  const pagaComprador = Number(externalSale?.monto_paga_comprador ?? 0);
  const fechaBase = externalSale?.fecha_pedido || new Date().toISOString();
  const sucursalOrigen =
    externalSale?.origen_paqueteria && typeof externalSale.origen_paqueteria === "object"
      ? externalSale.origen_paqueteria
      : typeof externalSale?.origen_sucursal === "object"
      ? externalSale.origen_sucursal
      : typeof externalSale?.sucursal === "object"
      ? externalSale.sucursal
      : null;
  const destinationLabel =
    externalSale?.lugar_entrega ||
    externalSale?.destino_sucursal?.nombre ||
    sucursalOrigen?.nombre ||
    (externalSale?.service_origin === "simple_package" ? "Simple" : "Externo");

  return {
    ...externalSale,
    key: `external-${externalSale._id}`,
    is_external: true,
    cliente: externalSale?.comprador || "Sin comprador",
    telefono_cliente: externalSale?.telefono_comprador || "",
    carnet_cliente: externalSale?.carnet_comprador || "",
    hora_entrega_acordada: fechaBase,
    hora_entrega_real: externalSale?.hora_entrega_real || fechaBase,
    lugar_origen: sucursalOrigen,
    lugar_entrega: destinationLabel,
    id_sucursal: sucursalOrigen?._id || externalSale?.origen_sucursal || externalSale?.sucursal || externalSale?.id_sucursal,
    sucursal: sucursalOrigen,
    estado_pedido: externalSale?.anulado
      ? "Anulado"
      : normalizeStatusValue(externalSale?.estado_pedido || (externalSale?.delivered ? "Entregado" : WAITING_RAW_STATUS)),
    esta_pagado: estaPagado,
    saldo_cobrar: Number(
      externalSale?.deuda_comprador ??
        externalSale?.saldo_cobrar ??
        (estaPagado === "si" ? 0 : estaPagado === "mixto" ? pagaComprador : precioPaquete)
    ),
    numero_guia: externalSale?.numero_guia || "",
    observaciones: externalSale?.descripcion_paquete || "",
    venta: [],
    productos_temporales: [],
  };
};

const normalizeShippingBranches = async (payload: any, currentShipping?: any) => {
  const originId = resolveBranchId(
    payload?.lugar_origen ?? currentShipping?.lugar_origen
  );
  const requestedDestinationBranchId = resolveBranchId(
    payload?.destino_sucursal_id ?? payload?.destino_sucursal
  );
  const requestedPaymentBranchId = resolveBranchId(
    payload?.sucursal ?? payload?.id_sucursal ?? currentShipping?.sucursal
  );
  const lugarEntrega = normalizeTextValue(
    payload?.lugar_entrega ?? currentShipping?.lugar_entrega
  );
  const ubicacionLinkRaw = normalizeTextValue(
    payload?.ubicacion_link ?? currentShipping?.ubicacion_link
  );
  const storedDestinationType = payload?.tipo_destino ?? currentShipping?.tipo_destino;
  const matchedBranchByName = await findBranchByName(lugarEntrega);
  const legacyDestinationBranchId = resolveBranchId(matchedBranchByName?._id);
  const destinationType = storedDestinationType
    ? normalizeDestinationType(storedDestinationType)
    : (requestedDestinationBranchId || (requestedPaymentBranchId && requestedPaymentBranchId !== originId) || legacyDestinationBranchId
      ? "sucursal"
      : "otro_lugar");
  const destinationBranchId =
    destinationType === "sucursal"
      ? (
        requestedDestinationBranchId ||
        (requestedPaymentBranchId && requestedPaymentBranchId !== originId
          ? requestedPaymentBranchId
          : "") ||
        legacyDestinationBranchId ||
        requestedPaymentBranchId ||
        originId
      )
      : originId;
  const resolvedLugarEntrega: string =
    destinationType === "sucursal"
      ? normalizeTextValue(matchedBranchByName?.nombre) || lugarEntrega
      : lugarEntrega;

  payload.tipo_destino = destinationType;
  payload.lugar_entrega = resolvedLugarEntrega;
  payload.ubicacion_link =
    ubicacionLinkRaw ||
    (destinationType === "otro_lugar" ? buildGoogleMapsSearchUrl(resolvedLugarEntrega) : "");

  if (originId) {
    payload.lugar_origen = originId;
  }

  if (destinationType === "sucursal" && destinationBranchId) {
    payload.sucursal = destinationBranchId;
    return;
  }

  if (originId) {
    payload.sucursal = originId;
  }
};

const getShippingsList = async (params: {
  page?: number;
  limit?: number;
  status?: string;
  from?: Date;
  to?: Date;
  originId?: string;
  branchContextId?: string;
  sellerId?: string;
  client?: string;
  guide?: string;
}) => {
  const result = await ShippingRepository.findList(params);
  return {
    ...result,
    rows: await attachSimplePackageFieldsToShippings(result.rows || []),
  };
};

const getShippingDashboardList = async (params: ShippingDashboardParams) => {
  const safePage = Math.max(1, Number(params.page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(params.limit) || 30));
  const currentBranchId = normalizeTextValue(params.currentBranchId);
  const category = (params.category || "all") as ShippingDashboardCategory;
  const ignoreBranchVisibility = Boolean(params.ignoreBranchVisibility);
  const debugSeller = ignoreBranchVisibility || Boolean(params.sellerId);
  const now = moment().tz("America/La_Paz");
  const tab = (params.tab || "todos") as ShippingDashboardTab;
  const knownBranchNames = new Set(
    (
      await SucursalModel.find({}, { nombre: 1 }).lean()
    ).map((row: any) => normalizeTextLower(row?.nombre)).filter(Boolean)
  );

  const internalFilter: any = {
    estado_pedido: { $ne: INTERNAL_SALE_STATUS },
  };
  const externalFilter: any = {
    $or: [
      { service_origin: { $exists: false } },
      { service_origin: "external" },
    ],
  };

  if (params.from || params.to) {
    internalFilter.hora_entrega_acordada = {};
    externalFilter.fecha_pedido = {};
    if (params.from) {
      internalFilter.hora_entrega_acordada.$gte = params.from;
      externalFilter.fecha_pedido.$gte = params.from;
    }
    if (params.to) {
      internalFilter.hora_entrega_acordada.$lte = params.to;
      externalFilter.fecha_pedido.$lte = params.to;
    }
  }

  if (!ignoreBranchVisibility && currentBranchId && Types.ObjectId.isValid(currentBranchId)) {
    const branchObjectId = new Types.ObjectId(currentBranchId);
    internalFilter.$and = [
      ...(internalFilter.$and || []),
      {
        $or: [
          { lugar_origen: branchObjectId },
          { sucursal: branchObjectId },
        ],
      },
    ];
    externalFilter.$and = [
      ...(externalFilter.$and || []),
      {
        $or: [
          { origen_sucursal: branchObjectId },
          { destino_sucursal: branchObjectId },
          { sucursal: branchObjectId },
        ],
      },
    ];
  }

  if (params.client) {
    const searchRegex = buildAccentInsensitiveRegex(params.client);
    const clientMatch = {
      $or: [
        { cliente: searchRegex },
        { telefono_cliente: searchRegex },
        { carnet_cliente: searchRegex },
        { numero_guia: searchRegex },
      ],
    };
    internalFilter.$and = [...(internalFilter.$and || []), clientMatch];
    externalFilter.$and = [
      ...(externalFilter.$and || []),
      {
        $or: [
          { comprador: searchRegex },
          { telefono_comprador: searchRegex },
          { carnet_comprador: searchRegex },
          { numero_guia: searchRegex },
        ],
      },
    ];
  }

  if (params.guide) {
    const guideRegex = new RegExp(escapeRegex(params.guide), "i");
    internalFilter.$and = [...(internalFilter.$and || []), { numero_guia: guideRegex }];
    externalFilter.$and = [...(externalFilter.$and || []), { numero_guia: guideRegex }];
  }

  const sellerId = normalizeTextValue(params.sellerId);
  let salesPedidoIds: any[] = [];
  if (sellerId === "__EXTERNO__") {
    internalFilter.$and = [...(internalFilter.$and || []), { _id: { $in: [] } }];
  } else if (sellerId && Types.ObjectId.isValid(sellerId)) {
    const sellerObjectId = new Types.ObjectId(sellerId);
    const pedidoIdsBySales = await VentaModel.find({
      $or: [
        { vendedor: sellerObjectId },
        { id_vendedor: sellerObjectId },
      ],
    }).select("pedido").lean();
    salesPedidoIds = pedidoIdsBySales.map((item: any) => item.pedido).filter(Boolean);
    internalFilter.$and = [
      ...(internalFilter.$and || []),
      {
        $or: [
          { _id: { $in: salesPedidoIds } },
          { "productos_temporales.id_vendedor": sellerObjectId },
        ],
      },
    ];
    externalFilter.$and = [...(externalFilter.$and || []), { _id: { $in: [] } }];
  }

  const externalSellerSearch = normalizeTextValue(params.externalSellerSearch);
  if (sellerId === "__EXTERNO__" && externalSellerSearch) {
    const externalSellerRegex = new RegExp(escapeRegex(externalSellerSearch), "i");
    externalFilter.$and = [
      ...(externalFilter.$and || []),
      {
        $or: [
          { vendedor: externalSellerRegex },
          { telefono_vendedor: externalSellerRegex },
          { carnet_vendedor: externalSellerRegex },
        ],
      },
    ];
  }

  const [internalRowsLight, externalRowsLight, globalVendorIds] = await Promise.all([
    PedidoModel.find(internalFilter)
      .select("_id estado_pedido hora_entrega_acordada fecha_pedido lugar_origen sucursal simple_package_order simple_package_source_id lugar_entrega venta.vendedor venta.id_vendedor productos_temporales.id_vendedor")
      .sort({ hora_entrega_acordada: -1, _id: -1 })
      .lean(),
    VentaExternaModel.find(externalFilter)
      .select("_id estado_pedido anulado fecha_pedido hora_entrega_real origen_sucursal origen_paqueteria destino_sucursal destino_paqueteria sucursal service_origin lugar_entrega")
      .sort({ fecha_pedido: -1, _id: -1 })
      .lean(),
    params.includeGlobalVendorIds ? getGlobalShippingVendorIds() : Promise.resolve([]),
  ]);

  if (debugSeller) {
    console.log("[shipping-dashboard][service][input]", {
      sellerId,
      currentBranchId,
      ignoreBranchVisibility,
      category,
      tab,
      from: params.from || null,
      to: params.to || null,
      destinationMode: params.destinationMode || "any",
      destinationQuery: params.destinationQuery || "",
      client: params.client || "",
      guide: params.guide || "",
      salesPedidoIdsCount: salesPedidoIds.length,
      salesPedidoIdsSample: salesPedidoIds.slice(0, 10).map((id: any) => String(id)),
      internalRowsLight: internalRowsLight.length,
      externalRowsLight: externalRowsLight.length,
      globalVendorIdsCount: globalVendorIds.length,
    });
  }

  const classifiedInternal = internalRowsLight
    .filter((row: any) => matchesDashboardCategory(row, "shipping", category))
    .filter((row: any) => matchesDestinationFilter(row, params, knownBranchNames))
    .map((row: any) => classifyDashboardRow(row, "shipping", currentBranchId, now, ignoreBranchVisibility));
  const classifiedExternal = externalRowsLight
    .filter((row: any) => matchesDashboardCategory(row, "external", category))
    .filter((row: any) => matchesDestinationFilter(row, params, knownBranchNames))
    .map((row: any) => classifyDashboardRow(row, "external", currentBranchId, now, ignoreBranchVisibility));
  const allClassified = [...classifiedInternal, ...classifiedExternal]
    .filter((row) => ignoreBranchVisibility || row.related)
    .sort((a, b) => new Date(b.sortAt).getTime() - new Date(a.sortAt).getTime());

  const counts = {
    todos: allClassified.filter((row) => row.all).length,
    listo_para_recoger: allClassified.filter((row) => row.ready).length,
    para_enviar: allClassified.filter((row) => row.pendingSend).length,
    en_camino: allClassified.filter((row) => row.inTransit).length,
    entregado: allClassified.filter((row) => row.delivered).length,
  };

  const tabRows = allClassified.filter((row) => {
    if (tab === "todos") return row.all;
    if (tab === "En Espera") return row.ready;
    if (tab === "para_enviar") return row.pendingSend;
    if (tab === "en_camino") return row.inTransit;
    return row.delivered;
  });
  const pageSlice = tabRows.slice((safePage - 1) * safeLimit, safePage * safeLimit);
  const pageInternalIds = pageSlice.filter((row) => row.source === "shipping").map((row) => row.rowId);
  const pageExternalIds = pageSlice.filter((row) => row.source === "external").map((row) => row.rowId);

  const [internalFullRows, externalFullRows] = await Promise.all([
    pageInternalIds.length
      ? attachSimplePackageFieldsToShippings(await ShippingRepository.findByIds(pageInternalIds))
      : Promise.resolve([]),
    pageExternalIds.length
      ? VentaExternaModel.find({ _id: { $in: pageExternalIds.map((id) => new Types.ObjectId(id)) } })
          .populate({ path: "sucursal", select: "_id nombre" })
          .populate({ path: "origen_sucursal", select: "_id nombre" })
          .populate({ path: "origen_paqueteria", select: "_id nombre" })
          .populate({ path: "destino_sucursal", select: "_id nombre" })
          .lean()
      : Promise.resolve([]),
  ]);

  const rowMap = new Map<string, any>();
  internalFullRows.forEach((row: any) => {
    const base =
      typeof row?.toObject === "function"
        ? row.toObject()
        : { ...row };

    rowMap.set(`shipping:${String(row?._id)}`, {
      ...base,
      key: String(row?._id || ""),
      is_external: false,
    });
  });
  externalFullRows.forEach((row: any) => {
    rowMap.set(`external:${String(row?._id)}`, mapExternalRowToShippingShape(row));
  });

  const rows = pageSlice
    .map((row) => rowMap.get(`${row.source}:${row.rowId}`))
    .filter(Boolean);

  if (debugSeller) {
    console.log("[shipping-dashboard][service][classified]", {
      classifiedInternal: classifiedInternal.length,
      classifiedExternal: classifiedExternal.length,
      allClassified: allClassified.length,
      counts,
      globalVendorIdsCount: globalVendorIds.length,
      tabRows: tabRows.length,
      pageSlice: pageSlice.length,
      pageInternalIds: pageInternalIds.length,
      pageExternalIds: pageExternalIds.length,
      pageRowIds: pageSlice.map((row) => `${row.source}:${row.rowId}`),
      finalRows: rows.length,
      finalRowIds: rows.map((row: any) => String(row?.key || row?._id || "")),
    });
  }

  return {
    rows,
    counts,
    globalVendorIds,
    total: tabRows.length,
    page: safePage,
    limit: safeLimit,
    pages: Math.max(1, Math.ceil(tabRows.length / safeLimit)),
  };
};

const getShippingsByDateRange = async (from?: Date, to?: Date, sucursalIds?: string[]) => {
  const rows = await ShippingRepository.findByDateRange(from, to, sucursalIds);
  return await attachSimplePackageFieldsToShippings(rows);
};

const getShippingByIds = async (shippingIds: string[]) => {
  const shippings = await ShippingRepository.findByIds(shippingIds);
  if (!shippings.length)
    throw new Error(`No shippings found for the provided IDs`);
  return await attachSimplePackageFieldsToShippings(shippings);
};

const prepareShippingForCreation = async (shipping: any) => {
  if (shipping?.simple_package_order === true && !normalizeTextValue(shipping?.telefono_cliente)) {
    throw new Error("Debe ingresar el celular del comprador");
  }

  normalizeOrderPaymentData(shipping);
  await normalizeShippingBranches(shipping);
  await validateDeliveryCutoff(shipping);

  if (shipping.fecha_pedido) {
    shipping.fecha_pedido = moment.tz(shipping.fecha_pedido, "America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  if (shipping.hora_entrega_real) {
    shipping.hora_entrega_real = moment.tz(shipping.hora_entrega_real, "America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  if (shipping.hora_entrega_acordada) {
    shipping.hora_entrega_acordada = moment.tz(shipping.hora_entrega_acordada, "America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  
  if (!shipping.fecha_pedido) {
    shipping.fecha_pedido = moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  if (!shipping.hora_entrega_acordada) {
    shipping.hora_entrega_acordada = moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  if (!shipping.hora_entrega_real) {
    shipping.hora_entrega_real = moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss");
  }
  return shipping;
};

const registerShipping = async (shipping: any) => {
  await prepareShippingForCreation(shipping);
  if (shipping?.simple_package_order === true) await OrderGuideService.assignOrderGuide(shipping);
  const savedShipping = await ShippingRepository.registerShipping(shipping);
  await AdelantoTuPuntoService.syncForShipping(savedShipping);
  await BoxCloseService.syncDeliveryCostBoxCloseOperation(savedShipping).catch((error) => {
    console.error("[shipping-service] delivery-cost-box-close:error", error);
  });
  const trackingCode = await NotificationService.ensureBuyerTrackingCode(savedShipping);

  if (savedShipping && !(savedShipping as any).buyer_tracking_code) {
    (savedShipping as any).buyer_tracking_code = trackingCode;
  }

  void NotificationService.handleShippingCreated(
    typeof (savedShipping as any)?.toObject === "function"
      ? (savedShipping as any).toObject()
      : savedShipping
  );

  await FinanceStatsAggregateService.markDateDirty(savedShipping.fecha_pedido || shipping.fecha_pedido || new Date());

  return savedShipping;
};
const getShippingById = async (id: string) => {
  const shipping = await ShippingRepository.findById(id);
  const withSimplePackage = await attachSimplePackageFieldsToShipping(shipping);
  if (!withSimplePackage) return withSimplePackage;

  const base =
    typeof (withSimplePackage as any)?.toObject === "function"
      ? (withSimplePackage as any).toObject()
      : { ...withSimplePackage };

  base.venta = Array.isArray(base.venta)
    ? base.venta.map((sale: any) => ({
        ...sale,
        precio_original: resolveShippingSaleOriginalPrice(sale),
        ...(base.origen_pedido === "catalogo" ? {
          nombre_variante: resolveCatalogSaleName(sale),
        } : {}),
      }))
    : [];

  base.productos_temporales = Array.isArray(base.productos_temporales)
    ? base.productos_temporales.map((item: any) => ({
        ...item,
        precio_original: Number(item?.precio_original ?? item?.precio_unitario ?? 0),
      }))
    : [];

  return base;
};

const SHIPPING_QR_PREFIX = "TP|v1|SHIP|";

const buildShippingQRCode = (shippingId: string): string => {
  const suffix = uuidv4().replace(/-/g, "").slice(0, 10).toUpperCase();
  return `SHIP-${shippingId.slice(-6)}-${suffix}`;
};

const buildShippingQRPayload = (shippingCode: string): string => {
  return `${SHIPPING_QR_PREFIX}${shippingCode}`;
};

const extractShippingCodeFromPayload = (payload: string): string | null => {
  const value = payload?.trim();
  if (!value) return null;

  if (value.startsWith(SHIPPING_QR_PREFIX)) {
    return value.replace(SHIPPING_QR_PREFIX, "");
  }

  try {
    const url = new URL(value);
    const pathMatch = url.pathname.match(/\/shipping\/qr\/([^/?#]+)/i);
    if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);

    const codeInQuery = url.searchParams.get("ship") || url.searchParams.get("shipping");
    if (codeInQuery) return codeInQuery;
  } catch {
    // no-op
  }

  return value;
};

const resolveShippingByCodeOrId = async (codeOrId: string) => {
  const byCode = await PedidoModel.findOne({ shipping_qr_code: codeOrId });
  if (byCode) return byCode;

  if (Types.ObjectId.isValid(codeOrId)) {
    return PedidoModel.findById(codeOrId);
  }

  return null;
};

const READY_FOR_PICKUP_STATUS = "LISTO PARA RECOGER";
const SEND_TO_BRANCH_STATUS = "PARA ENVIAR A OTRA SUCURSAL";

const allowedShippingTransitions: Record<string, string[]> = {
  "En Espera": ["En camino", READY_FOR_PICKUP_STATUS, "Entregado", "No entregado", "Cancelado"],
  [READY_FOR_PICKUP_STATUS]: ["Entregado", "Cancelado"],
  [SEND_TO_BRANCH_STATUS]: ["En camino", "Cancelado"],
  "En camino": [READY_FOR_PICKUP_STATUS, "Entregado", "No entregado", "Cancelado"],
  "No entregado": ["En camino", "Cancelado"],
  "Cancelado": [],
  "Entregado": []
};

const actualizarSaldoVendedor = async (
  ventas: {
    id_vendedor: string;
    utilidad: number;
    id_pedido?: string;
    subtotal: number;
    pagado_al_vendedor: boolean;
    quien_paga_delivery?: string;
    cargo_delivery?: number;
  }[]
) => {

  const vendedoresMap = new Map<string, number>();
  const pedidosProcesados = new Set();

  for (const venta of ventas) {
    const { id_vendedor, utilidad, id_pedido, subtotal, pagado_al_vendedor } = venta;
    let saldoPendiente = 0;
    if (!id_pedido) {
      throw new Error("id_pedido is required for calculating saldo pendiente");
    }

    const pedido = await PedidoModel.findById(id_pedido)
      .select("adelanto_cliente cargo_delivery pagado_al_vendedor")
      .lean();

    if (!pedido) {
      console.error(`❌ Pedido con id ${id_pedido} no encontrado`);
      continue;
    }


    if (pedido.pagado_al_vendedor) {
      saldoPendiente = -utilidad;
      console.log(`→ Pagado al vendedor: saldoPendiente = -utilidad (${-utilidad})`);
    } else {
      saldoPendiente = subtotal - utilidad;
      console.log(`→ No pagado: saldoPendiente = subtotal - utilidad (${subtotal} - ${utilidad} = ${saldoPendiente})`);
    }

    if (!pedidosProcesados.has(id_pedido.toString())) {
      const adelanto = pedido.adelanto_cliente || 0;
      const delivery = venta.quien_paga_delivery === "vendedor"
        ? Number(venta.cargo_delivery ?? pedido.cargo_delivery ?? 0)
        : 0;
      saldoPendiente -= adelanto;
      saldoPendiente -= delivery;
      pedidosProcesados.add(id_pedido.toString());
    }

    const currentSaldo = vendedoresMap.get(id_vendedor) || 0;
    vendedoresMap.set(id_vendedor, currentSaldo + saldoPendiente);
    console.log(`→ Updated vendedor ${id_vendedor} accumulated saldo: ${currentSaldo + saldoPendiente}`);
  }

  // Actualizar el saldo pendiente de cada vendedor
  for (const [id_vendedor, saldoTotal] of vendedoresMap.entries()) {
  if (!id_vendedor || typeof id_vendedor !== "string" || id_vendedor.length !== 24) {
    console.error(`❌ ID de vendedor inválido: ${id_vendedor}`);
    continue;
  }

  const vendedorBefore = await VendedorModel.findById(id_vendedor).lean();
  console.log(`→ Current saldo_pendiente: ${vendedorBefore?.saldo_pendiente}`);

  await VendedorModel.findByIdAndUpdate(id_vendedor, {
    $inc: { saldo_pendiente: saldoTotal },
  });

  const vendedorAfter = await VendedorModel.findById(id_vendedor).lean();
  console.log(`→ New saldo_pendiente: ${vendedorAfter?.saldo_pendiente}`);
}

};

const registerSaleToShipping = async (
  shippingId: string,
  saleWithoutShippingId: any,
  auditActor?: InventoryAuditActor
) => {
  const shipping = await ShippingRepository.findById(shippingId);
  if (!shipping)
    throw new Error(`Shipping with id ${shippingId} doesn't exist`);
  const payload = {
    ...saleWithoutShippingId,
    id_pedido: shipping._id,
    sucursal: saleWithoutShippingId.sucursal || saleWithoutShippingId.id_sucursal,
  };

  const created = await SaleService.registerSale(payload, { auditActor });
  return created[0];
};

const updateShipping = async (
  newData: any,
  shippingId: string,
  options?: {
    currentBranchId?: string | null;
    source?: "qr" | "manual" | "system";
    changedBy?: string;
    note?: string;
    actorRole?: string;
    advanceRegisteredBy?: string;
  }
) => {
  const shipping = await ShippingRepository.findById(shippingId);
  if (!shipping)
    throw new Error(`Shipping with id ${shippingId} doesn't exist`);
  const catalogOperationLock = (shipping as any).origen_pedido === "catalogo" ? new Types.ObjectId().toString() : null;
  if (catalogOperationLock) {
    const locked = await PedidoModel.updateOne(
      { _id: shippingId, estado_pedido: shipping.estado_pedido, catalog_operation_lock: { $exists: false } },
      { $set: { catalog_operation_lock: catalogOperationLock } }
    );
    if (!locked.modifiedCount) throw new Error("El pedido esta siendo procesado. Intenta nuevamente.");
  }
  try {
  assertEditableIfNotDeliveredOlderThanFiveDays(shipping as any);
  if (
    (shipping as any)?.origen_pedido === "catalogo" &&
    ["Rechazado", "Cancelado", "No entregado"].includes(String(newData?.estado_pedido || ""))
  ) {
    throw new Error("Los pedidos de catalogo deben rechazarse con la accion Rechazar");
  }

  const isSimplePackageOrder =
    Boolean((shipping as any)?.simple_package_order) ||
    Boolean((shipping as any)?.simple_package_source_id);
  const paidDeliveryOnly = newData?.solo_entrega_pagada === true;
  if (paidDeliveryOnly) {
    if (!(shipping as any)?.pagado_al_vendedor || !["LISTO PARA RECOGER", "En camino"].includes(String(shipping.estado_pedido)) || newData.estado_pedido !== "Entregado") {
      throw new Error("Solo se puede registrar la entrega de un pedido pendiente pagado al vendedor");
    }
    if (isSimplePackageOrder) {
      throw new Error("La entrega de paquetes simples debe procesarse por su flujo habitual");
    }
    newData = {
      estado_pedido: "Entregado",
      hora_entrega_real: moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss"),
    };
  }
  const simplePackageDestinationEditRequested =
    isSimplePackageOrder &&
    (
      Object.prototype.hasOwnProperty.call(newData, "destino_sucursal_id") ||
      Object.prototype.hasOwnProperty.call(newData, "destino_sucursal")
    );

  const actorRole = String(options?.actorRole || "").trim().toLowerCase();
  if (simplePackageDestinationEditRequested && !ALLOWED_DESTINATION_EDIT_ROLES.has(actorRole)) {
    throw new Error("No tienes permiso para cambiar la sucursal destino");
  }

  const explicitRequestedStatus = normalizeStatusValue(newData?.estado_pedido);
  if (!paidDeliveryOnly) normalizeOrderPaymentData(newData, shipping);
  if (
    String((shipping as any)?.esta_pagado || "") !== "adelanto_tu_punto" &&
    String(newData?.esta_pagado || "") === "adelanto_tu_punto" &&
    options?.advanceRegisteredBy
  ) {
    newData.adelanto_tu_punto_registrado_por = options.advanceRegisteredBy;
  }
  if (
    String(newData?.estado_pedido || "") === "Cancelado" &&
    String((shipping as any)?.esta_pagado || "") === "adelanto_tu_punto"
  ) {
    newData.adelanto_cliente = 0;
    newData.adelanto_tu_punto_efectivo = 0;
    newData.adelanto_tu_punto_qr = 0;
    newData.esta_pagado = "no";
  }
  if (!paidDeliveryOnly) await normalizeShippingBranches(newData, shipping);
  const simplePackageDestination = isSimplePackageOrder
    ? simplePackageDestinationEditRequested
      ? null
      : await resolveSimplePackageDestination(shipping)
    : null;

  if (simplePackageDestinationEditRequested) {
    const nextOriginBranchId = resolveOriginBranchId(shipping) || resolvePaymentBranchId(shipping);
    const nextDestinationBranchId = resolveBranchId(newData?.destino_sucursal_id ?? newData?.destino_sucursal) || nextOriginBranchId;
    const recalculatedStatus = resolveBranchTransferInitialStatus(nextOriginBranchId, nextDestinationBranchId);
    const nextStatus = explicitRequestedStatus || recalculatedStatus;
    const alreadyReady = String((shipping as any)?.estado_pedido || "") === READY_FOR_PICKUP_STATUS;
    const existingReadyAt = (shipping as any)?.public_tracking_ready_for_pickup_at;
    newData.estado_pedido = nextStatus;
    newData.public_tracking_ready_for_pickup_at =
      nextStatus === READY_FOR_PICKUP_STATUS
        ? alreadyReady && existingReadyAt
          ? existingReadyAt
          : moment().tz("America/La_Paz").toDate()
        : null;
  }

  if (simplePackageDestination?.id) {
    newData.tipo_destino = "sucursal";
    newData.sucursal = simplePackageDestination.id;
    newData.lugar_entrega = simplePackageDestination.name || newData.lugar_entrega;
  }

  if ('fecha_pedido' in newData) {
    delete newData.fecha_pedido;
  }

  if (newData.hora_entrega_acordada) {
    newData.hora_entrega_acordada = moment
      .tz(newData.hora_entrega_acordada, "America/La_Paz")
      .format("YYYY-MM-DD HH:mm:ss");
  }

  if (newData.hora_entrega_rango_final) {
    newData.hora_entrega_rango_final = moment
      .tz(newData.hora_entrega_rango_final, "America/La_Paz")
      .format("YYYY-MM-DD HH:mm:ss");
  }

  if (!newData.hora_entrega_real && newData.hora_entrega_acordada) {
    newData.hora_entrega_real = newData.hora_entrega_acordada;
  }

  if (newData.hora_entrega_real) {
    newData.hora_entrega_real = moment
      .tz(newData.hora_entrega_real, "America/La_Paz")
      .format("YYYY-MM-DD HH:mm:ss");
  }

  const wasDelivered = shipping.estado_pedido === "Entregado";
  const willBeDelivered = newData.estado_pedido === "Entregado";
  const wasPickedUpBySeller = isSimplePackageOrder && (shipping as any)?.mostrar_recogido_por_vendedor === true;
  const willBePickedUpBySeller = isSimplePackageOrder && newData?.mostrar_recogido_por_vendedor === true;
  const fromStatus = shipping.estado_pedido || "En Espera";
  const toStatus = newData.estado_pedido || fromStatus;
  const nextShippingState = {
    ...(typeof (shipping as any)?.toObject === "function" ? (shipping as any).toObject() : shipping),
    ...newData,
  };

  if (willBeDelivered && !(await canMarkDeliveredFromBranch(nextShippingState, options?.currentBranchId))) {
    throw new Error("Solo la sucursal destino puede marcar este pedido como entregado");
  }

  // A seller pickup is financially free. Keep an isolated backup so old orders,
  // and the regular precio_original business field, are never repurposed.
  if (willBePickedUpBySeller && !wasPickedUpBySeller) {
    const sales = await SaleService.getSalesByShippingId(shippingId);
    for (const sale of sales) {
      const backup = (sale as any).precio_antes_recogido;
      const saleId = (sale as any)._id || (sale as any).id_venta;
      if (!saleId) continue;
      await VentaModel.findByIdAndUpdate(saleId, {
        $set: {
          precio_unitario: 0,
          ...(backup === undefined || backup === null ? { precio_antes_recogido: Number(sale.precio_unitario || 0) } : {}),
        },
      });
    }
    if (Array.isArray((shipping as any)?.productos_temporales)) {
      newData.productos_temporales = (shipping as any).productos_temporales.map((product: any) => ({
        ...product,
        precio_unitario: 0,
        ...(product.precio_antes_recogido === undefined || product.precio_antes_recogido === null
          ? { precio_antes_recogido: Number(product.precio_unitario || 0) }
          : {}),
      }));
    }
  }

  if (wasPickedUpBySeller && willBeDelivered && !willBePickedUpBySeller) {
    const sales = await SaleService.getSalesByShippingId(shippingId);
    for (const sale of sales) {
      const backup = (sale as any).precio_antes_recogido;
      if (backup === undefined || backup === null) continue;
      const saleId = (sale as any)._id || (sale as any).id_venta;
      if (!saleId) continue;
      await VentaModel.findByIdAndUpdate(saleId, {
        $set: { precio_unitario: Number(backup) },
        $unset: { precio_antes_recogido: 1 },
      });
    }
    if (Array.isArray((shipping as any)?.productos_temporales)) {
      newData.productos_temporales = (shipping as any).productos_temporales.map((product: any) => {
        if (product.precio_antes_recogido === undefined || product.precio_antes_recogido === null) return product;
        const { precio_antes_recogido, ...rest } = product;
        return { ...rest, precio_unitario: Number(precio_antes_recogido) };
      });
    }
  }

  let latePickupFee = 0;
  if (willBeDelivered && !wasDelivered && isSimplePackageOrder && (shipping as any)?.pricing_version !== "package-pricing-v2") {
    latePickupFee = await resolveLatePickupFeeForShippingDelivery(
      nextShippingState,
      newData.hora_entrega_real || new Date()
    );

    if (latePickupFee > 0) {
      const adjustedPayment = addLatePickupFeeToPayment({
        fee: latePickupFee,
        paymentType: newData.tipo_de_pago,
        subtotalQr: newData.subtotal_qr,
        subtotalEfectivo: newData.subtotal_efectivo,
      });
      newData.subtotal_qr = roundCurrency(adjustedPayment.subtotalQr);
      newData.subtotal_efectivo = roundCurrency(adjustedPayment.subtotalEfectivo);
      newData.late_pickup_fee = latePickupFee;
    }
  }

  if (willBeDelivered && !wasDelivered) {
    const sales = await SaleService.getSalesByShippingId(shippingId);
    const fallbackTemporarySales = (Array.isArray((shipping as any)?.productos_temporales) ? (shipping as any).productos_temporales : [])
      .filter((prod: any) => prod?.id_vendedor)
      .map((prod: any, index: number) => ({
        key: `fallback-temp-${index}`,
        producto: prod.producto,
        cantidad: Number(prod.cantidad || 1),
        precio_unitario: Number(prod.precio_unitario || 0),
        utilidad: Number(prod.utilidad || 0),
        id_vendedor: prod.id_vendedor,
        id_pedido: shippingId,
        id_sucursal: simplePackageDestination?.id ?? (shipping as any)?.sucursal ?? (shipping as any)?.lugar_origen ?? null,
        deposito_realizado: false,
        esTemporal: true,
      }));
    const salesForBalance = sales.length > 0 ? sales : fallbackTemporarySales;

    if (isSimplePackageOrder) {
      const balanceToApply = await getSimplePackageBalanceToApply(shipping);
      const simplePackageSource = await getSimplePackageSource(shipping);
      const previousApplied = roundCurrency(Number((simplePackageSource as any)?.seller_balance_applied_amount || 0));
      const nextApplied =
        balanceToApply && !newData.pagado_al_vendedor
          ? roundCurrency(Number(balanceToApply.amount || 0))
          : 0;
      const delta = roundCurrency(nextApplied - previousApplied);

      if (balanceToApply?.sellerId && delta !== 0) {
        await VendedorModel.findByIdAndUpdate(balanceToApply.sellerId, {
          $inc: { saldo_pendiente: delta },
        });
      }
    } else {
      // Regular packages: update using the standard balance calculation
      const salesToUpdateSaldo: any = [];
      
      salesForBalance.forEach((sale: any) => {
        if (!sale?.id_vendedor) {
          return;
        }
        const subtotal = sale.cantidad * sale.precio_unitario;
        salesToUpdateSaldo.push({
          id_vendedor: sale.id_vendedor.toString(),
          utilidad: sale.utilidad,
          id_pedido: sale.id_pedido || shippingId,
          subtotal: (newData.pagado_al_vendedor ?? (shipping as any).pagado_al_vendedor) ? 0 : subtotal,
          pagado_al_vendedor: !!(newData.pagado_al_vendedor ?? (shipping as any).pagado_al_vendedor),
          quien_paga_delivery: String(newData.quien_paga_delivery ?? sale.quien_paga_delivery ?? "comprador").toLowerCase(),
          cargo_delivery: Number(newData.cargo_delivery ?? (shipping as any).cargo_delivery ?? 0),
        });
      });

      if (salesToUpdateSaldo.length > 0) {
        await actualizarSaldoVendedor(salesToUpdateSaldo);
      }
    }
  }

  if (isSimplePackageOrder && wasDelivered && !willBeDelivered) {
    const simplePackageSource = await getSimplePackageSource(shipping);
    const previousApplied = roundCurrency(Number((simplePackageSource as any)?.seller_balance_applied_amount || 0));
    const sellerId = String((simplePackageSource as any)?.id_vendedor || "").trim();

    if (sellerId && previousApplied > 0) {
      await VendedorModel.findByIdAndUpdate(sellerId, {
        $inc: { saldo_pendiente: -previousApplied },
      });
    }
  }

  const resShip = await ShippingRepository.updateShipping(newData, shippingId);
  if (resShip) {
    const removedAdvance =
      String((shipping as any)?.esta_pagado || "") === "adelanto_tu_punto" &&
      String((resShip as any)?.esta_pagado || "") !== "adelanto_tu_punto";
    await AdelantoTuPuntoService.syncForShipping(resShip, removedAdvance
      ? { reverted: true, reason: String(newData?.estado_pedido || "") === "Cancelado" ? "Pedido cancelado" : "Adelanto retirado del pedido" }
      : undefined);
    await BoxCloseService.syncDeliveryCostBoxCloseOperation(resShip).catch((error) => {
      console.error("[shipping-service] delivery-cost-box-close:error", error);
    });
    if (
      (shipping as any)?.origen_pedido === "catalogo" &&
      fromStatus !== "Entregado" &&
      toStatus === "Entregado"
    ) {
      await CatalogOrderIntegrationService.clearDeliveredReservationIndicators(resShip);
    }
    if ((shipping as any)?.origen_pedido !== "catalogo" && fromStatus !== toStatus) {
      await InternalOrderReservationService.syncOrderReservationsSafe(String((resShip as any)._id));
    }
    void CatalogOrderIntegrationService.syncOrderStatus(
      typeof (resShip as any).toObject === "function" ? (resShip as any).toObject() : resShip
    );
  }

  if (resShip && toStatus === READY_FOR_PICKUP_STATUS && toStatus !== fromStatus && !(shipping as any)?.public_tracking_ready_for_pickup_whatsapp_sent_at) {
    try {
      await OrderGuideWhatsappService.sendPickupReadyMessage(resShip);
      await ShippingRepository.updateShipping(
        {
          public_tracking_ready_for_pickup_whatsapp_sent_at: moment().tz("America/La_Paz").toDate(),
        } as any,
        shippingId
      );
    } catch (error) {
      console.error("[shipping-service] pickup-whatsapp:error", {
        shippingId,
        error: (error as any)?.message || String(error),
      });
    }
  }

  const simplePackageSourceId = String(
    (resShip as any)?.simple_package_source_id ||
    (shipping as any)?.simple_package_source_id ||
    ""
  ).trim();

  if (resShip && simplePackageSourceId) {
    const nextStatus = String((resShip as any).estado_pedido || "").trim();
    const existingSource = await SimplePackageRepository.getSimplePackageByID(simplePackageSourceId);
    const sellerAppliedAmount =
      nextStatus === "Entregado"
        ? roundCurrency(Number((existingSource as any)?.amortizacion_vendedor || 0))
        : 0;
    const packagePriceRestore = Number((existingSource as any)?.saldo_por_paquete_antes_recogido);
    const packagePickupPricePatch = willBePickedUpBySeller && !wasPickedUpBySeller
      ? {
          saldo_por_paquete: 0,
          ...((existingSource as any)?.saldo_por_paquete_antes_recogido === undefined || (existingSource as any)?.saldo_por_paquete_antes_recogido === null
            ? { saldo_por_paquete_antes_recogido: Number((existingSource as any)?.saldo_por_paquete || 0) }
            : {}),
        }
      : wasPickedUpBySeller && willBeDelivered && !willBePickedUpBySeller && !Number.isNaN(packagePriceRestore)
        ? { saldo_por_paquete: packagePriceRestore, saldo_por_paquete_antes_recogido: undefined }
        : {};
    const destinationBranchId = resolveBranchId((resShip as any).sucursal);
    const simplePackageUpdatePayload = {
      estado_pedido: (resShip as any).estado_pedido,
      delivered: nextStatus === "Entregado",
      seller_balance_applied: nextStatus === "Entregado" && sellerAppliedAmount > 0,
      seller_balance_applied_amount: sellerAppliedAmount,
      esta_pagado: (String((resShip as any).esta_pagado || "").trim().toLowerCase() === "si" ? "si" : "no") as "si" | "no",
      metodo_pago: getSimplePackageMethodFromShipping(resShip),
      hora_entrega_real: (resShip as any).hora_entrega_real,
      public_tracking_ready_for_pickup_at:
        nextStatus === READY_FOR_PICKUP_STATUS
          ? (resShip as any).public_tracking_ready_for_pickup_at || moment().tz("America/La_Paz").format("YYYY-MM-DD HH:mm:ss")
          : (resShip as any).public_tracking_ready_for_pickup_at,
      retirado_por_vendedor: (resShip as any).retirado_por_vendedor === true,
      seller_withdrawn_at: (resShip as any).seller_withdrawn_at,
      mostrar_recogido_por_vendedor: (resShip as any).mostrar_recogido_por_vendedor === true,
      producto_cubierto_por_recojo_vendedor: (resShip as any).producto_cubierto_por_recojo_vendedor === true,
      late_pickup_fee: (resShip as any).late_pickup_fee || 0,
      numero_guia: (resShip as any).numero_guia || "",
      guia_sequence: (resShip as any).guia_sequence,
      shipping_qr_code: (resShip as any).shipping_qr_code || "",
      shipping_qr_payload: (resShip as any).shipping_qr_payload || "",
      shipping_qr_image_path: (resShip as any).shipping_qr_image_path || "",
      ...packagePickupPricePatch,
      ...(simplePackageDestinationEditRequested && destinationBranchId
        ? {
            destino_sucursal: Types.ObjectId.isValid(destinationBranchId)
              ? new Types.ObjectId(destinationBranchId)
              : undefined,
            lugar_entrega: (resShip as any).lugar_entrega || "",
          }
        : {}),
    };
    const lateFee = (resShip as any)?.pricing_version === "package-pricing-v2"
      ? 0
      : roundCurrency(Number((resShip as any).late_pickup_fee || 0));
    const simplePackageFinancialPatch =
      lateFee > 0
        ? {
            deuda_comprador: roundCurrency(Number((existingSource as any)?.deuda_comprador || 0) + lateFee),
            monto_paga_comprador: roundCurrency(Number((existingSource as any)?.monto_paga_comprador || 0) + lateFee),
            saldo_cobrar: roundCurrency(Number((existingSource as any)?.saldo_cobrar || 0) + lateFee),
          }
        : {};
    await SimplePackageRepository.updateSimplePackageByID(simplePackageSourceId, {
      ...simplePackageUpdatePayload,
      ...simplePackageFinancialPatch,
    });
  }

  if (resShip && toStatus !== fromStatus) {
    await ShippingStatusHistoryModel.create({
      shippingId: shipping._id,
      fromStatus,
      toStatus,
      changedBy: options?.changedBy,
      note: options?.note,
      source: options?.source || "manual",
    });

    void NotificationService.handleShippingStatusChange({
      before:
        typeof (shipping as any)?.toObject === "function"
          ? (shipping as any).toObject()
          : shipping,
      after:
        typeof (resShip as any)?.toObject === "function"
          ? (resShip as any).toObject()
          : resShip,
    });
  }

  await FinanceStatsAggregateService.markDateDirty((shipping as any)?.fecha_pedido || (resShip as any)?.fecha_pedido || new Date());

  return resShip;
  } finally {
    if (catalogOperationLock) await PedidoModel.updateOne(
      { _id: shippingId, catalog_operation_lock: catalogOperationLock },
      { $unset: { catalog_operation_lock: 1 } }
    );
  }
};

const getShippingsBySellerService = async (sellerId: string) => {
  const salesBySeller = await SaleRepository.findBySellerId(sellerId);

  const uniqueShippings: IPedidoDocument[] = [];
  const checkedShippings: { [key: string]: boolean } = {};

  for (const sale of salesBySeller) {
    const pedidoPopulado = await sale.populate("pedido");
    const pedidoId = pedidoPopulado.pedido?._id?.toString();

    if (pedidoId && !checkedShippings[pedidoId]) {
      checkedShippings[pedidoId] = true;
      uniqueShippings.push(pedidoPopulado.pedido as IPedidoDocument);
    }
  }

  return uniqueShippings;
};

const addTemporaryProductsToShipping = async (
  shippingId: string,
  productosTemporales: any[]
) => {
  const shipping = await ShippingRepository.findById(shippingId);
  if (!shipping)
    throw new Error(`Shipping with id ${shippingId} doesn't exist`);
  assertEditableIfNotDeliveredOlderThanFiveDays(shipping as any);

  await PedidoModel.findByIdAndUpdate(shippingId, {
    $set: {
      productos_temporales: productosTemporales,
    },
  });
};

const deleteShippingById = async (id: string, auditActor?: InventoryAuditActor) => {
  const pedido = await PedidoModel.findById(id);
  if (!pedido) throw new Error("Pedido no encontrado");
  assertEditableIfNotDeliveredOlderThanFiveDays(pedido as any);

  if ((pedido as any).origen_pedido === "catalogo" && (pedido as any).catalog_order_id) {
    await CatalogOrderIntegrationService.rejectOrder(id, "Entrega eliminada desde Tu Punto", String(auditActor?.userId || ""));
    return { success: true };
  }

  if (pedido.venta && pedido.venta.length > 0) {
    for (const ventaId of pedido.venta) {
      await SaleService.deleteSaleById(String(ventaId), undefined, auditActor);
    }
  }

  if (pedido.external_integration_id && (pedido as any).simple_package_source_id) {
    await VentaExternaModel.updateOne({ _id: (pedido as any).simple_package_source_id, pedido_ref: pedido._id }, { $set: { anulado: true, anulado_en: new Date(), estado_pedido: "Cancelado", delivered: false } });
  }
  await ShippingRepository.deleteById(id);
  await FinanceStatsAggregateService.markDateDirty((pedido as any)?.fecha_pedido || new Date());
  return { success: true };
};

const processSalesForShipping = async (
  shippingId: string,
  sales: any[],
  options?: { auditActor?: InventoryAuditActor }
) => {
  const savedSales = [];
  const salesToUpdateSaldo = [];

  for (let sale of sales) {
    const rawProductId =
      sale?.id_producto ??
      sale?.producto?._id ??
      sale?.producto?.id ??
      sale?.producto;
    let productId = String(rawProductId || "").trim();

    if (!Types.ObjectId.isValid(productId)) {
      const temporaryCategoryId = await resolveTemporaryCategoryId();
      const nuevoProducto = await ProductoModel.create({
        nombre_producto: sale.nombre_variante || sale.producto,
        id_vendedor: sale.id_vendedor,
        id_categoria: sale.id_categoria || temporaryCategoryId,
        categoria: sale.id_categoria || temporaryCategoryId,
        esTemporal: true,
        sucursales: [{
          id_sucursal: sale.sucursal,
          combinaciones: [{
            variantes: {
              Variante: "Temporal" 
            },
            precio: sale.precio_unitario,
            stock: sale.cantidad || 1
          }]
        }]
      });

      productId = String(nuevoProducto._id);
    }

    const venta = await registerSaleToShipping(shippingId, {
      ...sale,
      id_producto: productId,
      producto: productId,
      sucursal: sale.sucursal || sale.id_sucursal,
    }, options?.auditActor);

    savedSales.push(venta);

    const pedido = await PedidoModel.findById(shippingId).lean();

    if (pedido?.estado_pedido === "Entregado" || pedido?.estado_pedido === "interno") {
      const subtotal = venta.cantidad * venta.precio_unitario;
      salesToUpdateSaldo.push({
        id_vendedor: String(venta.vendedor),
        utilidad: venta.utilidad,
        id_pedido: shippingId,
        subtotal: pedido.pagado_al_vendedor ? 0 : subtotal,
        pagado_al_vendedor: pedido.pagado_al_vendedor,
        quien_paga_delivery: String(sale.quien_paga_delivery || "comprador").toLowerCase(),
      });
    }
  }

  await actualizarSaldoVendedor(salesToUpdateSaldo);

  return { success: true, ventas: savedSales };
};
const getDailySalesHistory = async (
  date: string | undefined,
  sucursalId: string,
  fromLastClose = false,
  periodEndISO?: string
) => {
  const parseRawDate = (value?: string) => {
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return new Date(`${value}T00:00:00.000Z`);
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  const startOfRawDay = (value: Date) =>
    new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), 0, 0, 0, 0));
  const endOfRawDay = (value: Date) =>
    new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), 23, 59, 59, 999));

  const now = new Date();
  const baseDate = parseRawDate(date) || now;

  if (Number.isNaN(baseDate.getTime())) {
    throw new Error("Invalid date received for sales history");
  }

  const startOfDay = startOfRawDay(baseDate);
  const endOfSelectedDay = endOfRawDay(baseDate);
  const explicitPeriodEnd = parseRawDate(periodEndISO);
  const periodEnd = explicitPeriodEnd || (date ? endOfSelectedDay : now);

  const filter: any = {};
  let periodStart = startOfDay;

  const getHistoryDate = (pedido: any): Date => {
    const estado = String(pedido?.estado_pedido || "").trim().toLowerCase();
    if (estado === "interno") return pedido?.fecha_pedido;
    if (estado === "entregado") return pedido?.hora_entrega_real || pedido?.fecha_pedido;
    return pedido?.hora_entrega_acordada || pedido?.fecha_pedido;
  };

  const getExternalHistoryDate = (sale: any): Date => {
    const estado = String(sale?.estado_pedido || "").trim().toLowerCase();
    if (estado === "entregado" || sale?.delivered === true) {
      return sale?.hora_entrega_real || sale?.fecha_pedido;
    }
    return sale?.fecha_pedido;
  };
  const getExternalOriginBranchId = (sale: any): string =>
    String((sale?.sucursal as any)?._id || sale?.sucursal || (sale?.origen_sucursal as any)?._id || sale?.origen_sucursal || "").trim();
  const getExternalDestinationBranchId = (sale: any): string =>
    String((sale?.destino_sucursal as any)?._id || sale?.destino_sucursal || (sale?.sucursal as any)?._id || sale?.sucursal || "").trim();

  if (fromLastClose) {
    const lastClose = await BoxCloseRepository.findLatestBySucursalBefore(
      sucursalId,
      periodEnd
    );

    const lastCloseDate = lastClose?.closed_at || lastClose?.created_at
      ? new Date((lastClose?.closed_at || lastClose?.created_at) as Date)
      : null;
    periodStart = lastCloseDate && lastCloseDate > startOfDay
      ? lastCloseDate
      : startOfDay;

    filter.$and = [
      {
        $or: [
          {
            estado_pedido: "interno",
            fecha_pedido: { $gt: periodStart, $lte: periodEnd },
          },
          {
            estado_pedido: "Entregado",
            hora_entrega_real: { $gt: periodStart, $lte: periodEnd },
          },
        ],
      },
    ];
  } else if (date) {
    filter.$or = [
      {
        estado_pedido: "interno",
        fecha_pedido: { $gte: startOfDay, $lte: periodEnd },
      },
      {
        estado_pedido: "Entregado",
        hora_entrega_real: { $gte: startOfDay, $lte: periodEnd },
      },
    ];
  } else {
    filter.$or = [
      {
        estado_pedido: "interno",
        fecha_pedido: { $lte: new Date() },
      },
      {
        estado_pedido: "Entregado",
        hora_entrega_real: { $lte: new Date() },
      },
    ];
  }

  const pedidos = await PedidoModel.find(filter)
    .populate({
      path: 'venta',
      populate: [
        { path: 'vendedor', select: 'nombre apellido' },
        { path: 'producto', select: 'nombre_producto' }
      ]
    })
    .sort({ hora_entrega_real: -1, fecha_pedido: -1 })
    .lean();

  const pedidosWithSimplePackageDestination = await Promise.all(
    pedidos.map(async (pedido: any) => ({
      pedido,
      simplePackageDestination: (pedido as any)?.simple_package_order || (pedido as any)?.simple_package_source_id
        ? await resolveSimplePackageDestination(pedido)
        : null,
    }))
  );

  const pedidosFiltrados = pedidosWithSimplePackageDestination.filter(({ pedido, simplePackageDestination }) => {
    const estado = String(pedido?.estado_pedido || "").trim().toLowerCase();
    const paymentBranchId = simplePackageDestination?.id || resolvePaymentBranchId(pedido);
    const originBranchId = resolveOriginBranchId(pedido);

    if (estado === "interno") {
      return paymentBranchId === sucursalId || originBranchId === sucursalId;
    }

    return paymentBranchId === sucursalId;
  }).map(({ pedido }) => pedido);

  const simpleSellerPaymentCandidates = await SimplePackageRepository.getSellerPaymentHistoryRows({
    from: fromLastClose ? periodStart : (date ? startOfDay : undefined),
    to: periodEnd,
    originBranchId: sucursalId,
  });
  const simpleSellerPaymentRows = simpleSellerPaymentCandidates.filter((row: any) => {
    const recordedAt = row?.seller_payment_recorded_at ? new Date(row.seller_payment_recorded_at) : null;
    if (!recordedAt || Number.isNaN(recordedAt.getTime())) return false;
    if (fromLastClose) return recordedAt > periodStart && recordedAt <= periodEnd;
    if (date) return recordedAt >= startOfDay && recordedAt <= periodEnd;
    return true;
  });

  const externalCandidates = await ExternalSaleRepository.getExternalSalesHistoryCandidates(
    fromLastClose ? periodStart : (date ? startOfDay : undefined),
    periodEnd,
    sucursalId ? [sucursalId] : undefined
  );

  const externalFiltrados = externalCandidates.filter((sale: any) => {
    const currentBranchId = String(sucursalId || "").trim();
    const sellerPaymentBranchId = getExternalOriginBranchId(sale);
    const buyerPaymentBranchId = getExternalDestinationBranchId(sale);
    const sellerBranchMatches = sellerPaymentBranchId === currentBranchId;
    const buyerBranchMatches = buyerPaymentBranchId === currentBranchId;
    if (!sellerBranchMatches && !buyerBranchMatches) return false;

    const sellerPayment = getExternalSellerPaymentTotals(sale);
    const hasSellerPayment = sellerPayment.montoTotal > 0;
    const isDelivered = String(sale?.estado_pedido || "").trim().toLowerCase() === "entregado" || sale?.delivered === true;
    if (!(isDelivered && buyerBranchMatches) && !(hasSellerPayment && sellerBranchMatches)) return false;

    if (fromLastClose) {
      const deliveredDate = sale?.hora_entrega_real ? new Date(sale.hora_entrega_real) : null;
      const sellerPaymentDate = sale?.fecha_pedido ? new Date(sale.fecha_pedido) : null;
      if (sellerBranchMatches && hasSellerPayment && sellerPaymentDate && sellerPaymentDate > periodStart && sellerPaymentDate <= periodEnd) return true;
      if (buyerBranchMatches && isDelivered && deliveredDate && deliveredDate > periodStart && deliveredDate <= periodEnd) return true;

      const orderDate = sale?.fecha_pedido ? new Date(sale.fecha_pedido) : null;
      return buyerBranchMatches && isDelivered && !!orderDate && orderDate > periodStart && orderDate <= periodEnd;
    }

    if (date) {
      return (
        (sellerBranchMatches && hasSellerPayment && isDateInSalesHistoryRange(sale?.fecha_pedido, startOfDay, periodEnd, false)) ||
        (buyerBranchMatches && isDelivered && isDateInSalesHistoryRange(getExternalHistoryDate(sale), startOfDay, periodEnd, false))
      );
    }

    return true;
  });

  const buildHistorySearchText = (...values: unknown[]) => {
    const items = values
      .flatMap((value) => (Array.isArray(value) ? value : [value]))
      .map((value) => String(value ?? "").trim())
      .filter(Boolean);

    return Array.from(new Set(items)).join(" | ");
  };

  // Un Adelanto a Tu Punto es un cobro en sí mismo: se lista por su fecha de
  // recepción, no por la fecha en que se entrega el pedido.
  const advanceDateFilter: any = {
    sucursal: sucursalId,
    estado: "activo",
  };
  if (fromLastClose) {
    advanceDateFilter.created_at = { $gt: periodStart, $lte: periodEnd };
  } else if (date) {
    advanceDateFilter.created_at = { $gte: startOfDay, $lte: periodEnd };
  }
  const independentAdvances = await AdelantoTuPuntoModel.find(advanceDateFilter)
    .populate("pedido", "cliente telefono_cliente numero_guia")
    .sort({ created_at: -1 })
    .lean();
  // Esta lista no se restringe por fecha: evita volver a contar el adelanto
  // dentro de la fila de entrega cuando ambos cobros ocurren en días distintos.
  const allActiveAdvanceOrders = await AdelantoTuPuntoModel.find({ sucursal: sucursalId, estado: "activo" })
    .select("pedido")
    .lean();
  const independentAdvanceOrderIds = new Set(allActiveAdvanceOrders.map((advance: any) => String(advance.pedido || "")));

  const resumenPedidos = pedidosFiltrados.map(p => {
    const ventasNormales = (Array.isArray(p.venta) ? p.venta : []).filter((v: any) =>
      v && typeof v === 'object' &&
      typeof v.precio_unitario === 'number' &&
      typeof v.cantidad === 'number'
    );

    const ventasTemporales = (Array.isArray(p.productos_temporales) ? p.productos_temporales : []).filter((v: any) =>
      v && typeof v === 'object' &&
      typeof v.precio_unitario === 'number' &&
      typeof v.cantidad === 'number'
    );

    const ventasParaMontoTotal =
      (p as any)?.simple_package_order && ventasNormales.length > 0
        ? ventasNormales
        : [...ventasNormales, ...ventasTemporales];

    const montoBase = ventasParaMontoTotal.reduce(
      (acc: number, v: any) => acc + (v.precio_unitario * v.cantidad), 0
    );
    const montoTotal =
      (p as any)?.simple_package_order
        ? Number((p as any)?.subtotal_qr || 0) + Number((p as any)?.subtotal_efectivo || 0) + Number((p as any)?.subtotal_correctivo || 0)
        : montoBase;

    const productosBusqueda = buildHistorySearchText(
      ventasNormales.map((v: any) => v?.producto?.nombre_producto || v?.nombre_producto || v?.nombre_variante || v?.producto || v?.productNameSnapshot || v?.variantLabelSnapshot || ""),
      ventasTemporales.map((v: any) => v?.producto || v?.nombre_producto || v?.nombre_variante || v?.productNameSnapshot || v?.variantLabelSnapshot || "")
    );
    const busquedaGlobal = buildHistorySearchText(
      p?.cliente,
      p?.telefono_cliente,
      p?.carnet_cliente,
      p?.numero_guia,
      p?.lugar_entrega,
      p?.estado_pedido,
      p?.tipo_de_pago,
      p?.sucursal?.nombre,
      p?.sucursalName,
      productosBusqueda,
      montoTotal,
      p?.subtotal_efectivo,
      p?.subtotal_qr,
      p?.subtotal_correctivo
    );

    const hasIndependentAdvance = independentAdvanceOrderIds.has(String(p._id));
    const legacyAdvanceCash = hasIndependentAdvance ? 0 : Number(p.adelanto_tu_punto_efectivo || 0);
    const legacyAdvanceQr = hasIndependentAdvance ? 0 : Number(p.adelanto_tu_punto_qr || 0);
    const advanceAmount = hasIndependentAdvance ? Number(p.adelanto_cliente || 0) : 0;
    const amountCollectedOnDelivery = hasIndependentAdvance
      ? Math.max(0, Number((montoTotal - advanceAmount).toFixed(2)))
      : montoTotal;
    const paymentMethod = String(p.tipo_de_pago || "").trim() || "Sin método";

    return {
      _id: p._id,
      fecha: getHistoryDate(p),
      hora: dayjs(getHistoryDate(p)).format("HH:mm"),
      tipo_de_pago: hasIndependentAdvance ? `Saldo de pedido · ${paymentMethod}` : p.tipo_de_pago,
      monto_total: amountCollectedOnDelivery,
      monto_pedido_original: hasIndependentAdvance ? montoTotal : undefined,
      subtotal_efectivo: Number(p.subtotal_efectivo || 0) + legacyAdvanceCash,
      subtotal_qr: Number(p.subtotal_qr || 0) + legacyAdvanceQr,
      subtotal_correctivo: p.subtotal_correctivo || 0,
      adelanto_tu_punto_efectivo: p.adelanto_tu_punto_efectivo || 0,
      adelanto_tu_punto_qr: p.adelanto_tu_punto_qr || 0,
      esta_pagado: p.esta_pagado,
      productos_busqueda: productosBusqueda,
      busqueda_global: busquedaGlobal,
    };
  });

  const resumenAdelantosTuPunto = independentAdvances.map((advance: any) => {
    const recordedAt = advance.created_at || advance.updated_at || new Date();
    const order = advance.pedido || {};
    const amount = Number(advance.monto || 0);
    const cash = Number(advance.efectivo || 0);
    const qr = Number(advance.qr || 0);
    const productosBusqueda = "Adelanto a Tu Punto";
    return {
      _id: `${advance._id}-tu-punto-advance`,
      pedido_id: order?._id || advance.pedido,
      payment_kind: "tu_punto_advance",
      fecha: recordedAt,
      hora: dayjs(recordedAt).format("HH:mm"),
      tipo_de_pago: "Adelanto a Tu Punto",
      monto_total: amount,
      subtotal_efectivo: cash,
      subtotal_qr: qr,
      subtotal_correctivo: 0,
      adelanto_tu_punto_efectivo: cash,
      adelanto_tu_punto_qr: qr,
      esta_pagado: "adelanto_tu_punto",
      productos_busqueda: productosBusqueda,
      busqueda_global: buildHistorySearchText("Adelanto a Tu Punto", order?.cliente, order?.telefono_cliente, order?.numero_guia, amount),
    };
  });

  const resumenExternas = externalFiltrados.flatMap((sale: any) => {
    const currentBranchId = String(sucursalId || "").trim();
    const sellerBranchMatches = getExternalOriginBranchId(sale) === currentBranchId;
    const buyerBranchMatches = getExternalDestinationBranchId(sale) === currentBranchId;
    const paymentTotals = getExternalDeliveredPaymentTotals(sale);
    const buyerAmount = paymentTotals.montoTotal;
    const sellerPaymentTotals = getExternalSellerPaymentTotals(sale);
    const isDelivered = String(sale?.estado_pedido || "").trim().toLowerCase() === "entregado" || sale?.delivered === true;
    const tipoDePago =
      String(sale?.tipo_de_pago || "").trim() ||
      (paymentTotals.subtotalQr > 0 && paymentTotals.subtotalEfectivo > 0
        ? "Efectivo + QR"
        : paymentTotals.subtotalQr > 0
          ? "Transferencia o QR"
          : "Efectivo");

    const rows: any[] = [];
    const shouldIncludeSellerPayment =
      sellerBranchMatches &&
      sellerPaymentTotals.montoTotal > 0 &&
      (fromLastClose
        ? isDateInSalesHistoryRange(sale?.fecha_pedido, periodStart, periodEnd, true)
        : date
          ? isDateInSalesHistoryRange(sale?.fecha_pedido, startOfDay, periodEnd, false)
          : true);
    const shouldIncludeBuyerPayment =
      buyerBranchMatches &&
      isDelivered &&
      buyerAmount > 0 &&
      (fromLastClose
        ? isDateInSalesHistoryRange(getExternalHistoryDate(sale), periodStart, periodEnd, true)
        : date
          ? isDateInSalesHistoryRange(getExternalHistoryDate(sale), startOfDay, periodEnd, false)
          : true);

    if (shouldIncludeSellerPayment) {
      const productosBusqueda = buildHistorySearchText(
        sale?.productNameSnapshot,
        sale?.variantLabelSnapshot,
        sale?.title,
        sale?.name,
        Array.isArray(sale?.items)
          ? sale.items.map((item: any) => item?.name || item?.productName || item?.variantLabel || item?.title || "")
          : []
        );
      const busquedaGlobal = buildHistorySearchText(
        sale?.comprador,
        sale?.vendedor,
        sale?.cliente,
        sale?.productNameSnapshot,
        sale?.variantLabelSnapshot,
        sale?.title,
        sale?.name,
        sale?.estado_pedido,
        sale?.tipo_de_pago,
        sale?.origen_sucursal?.nombre,
        sale?.destino_sucursal?.nombre,
        productosBusqueda,
        sellerPaymentTotals.montoTotal
      );

      rows.push({
        _id: `${sale._id}-seller-payment`,
        external_sale_id: sale._id,
        payment_kind: "seller",
        fecha: sale.fecha_pedido,
        hora: dayjs(sale.fecha_pedido).format("HH:mm"),
        tipo_de_pago: sellerPaymentTotals.tipoDePago,
        monto_total: sellerPaymentTotals.montoTotal,
        subtotal_efectivo: sellerPaymentTotals.subtotalEfectivo,
        subtotal_qr: sellerPaymentTotals.subtotalQr,
        // Seller payments for courier orders are already recorded as service
        // income; keep the history row but avoid adding it twice to the close.
        exclude_from_box_close: Boolean(sale?.paqueteria) && !(sale?.creado_por_paqueteria && sale?.origen_sucursal),
        esta_pagado: sale.esta_pagado,
        is_external: true,
        productos_busqueda: productosBusqueda,
        busqueda_global: busquedaGlobal,
      });
    }

    if (shouldIncludeBuyerPayment) {
      const productosBusqueda = buildHistorySearchText(
        sale?.productNameSnapshot,
        sale?.variantLabelSnapshot,
        sale?.title,
        sale?.name,
        Array.isArray(sale?.items)
          ? sale.items.map((item: any) => item?.name || item?.productName || item?.variantLabel || item?.title || "")
          : []
      );
      const busquedaGlobal = buildHistorySearchText(
        sale?.comprador,
        sale?.vendedor,
        sale?.cliente,
        sale?.productNameSnapshot,
        sale?.variantLabelSnapshot,
        sale?.title,
        sale?.name,
        sale?.estado_pedido,
        sale?.tipo_de_pago,
        sale?.origen_sucursal?.nombre,
        sale?.destino_sucursal?.nombre,
        productosBusqueda,
        buyerAmount
      );

      rows.push({
        _id: `${sale._id}-buyer-payment`,
        external_sale_id: sale._id,
        payment_kind: "buyer",
        fecha: getExternalHistoryDate(sale),
        hora: dayjs(getExternalHistoryDate(sale)).format("HH:mm"),
        tipo_de_pago: tipoDePago,
        monto_total: buyerAmount,
        subtotal_efectivo: paymentTotals.subtotalEfectivo,
        subtotal_qr: paymentTotals.subtotalQr,
        esta_pagado: sale.esta_pagado,
        is_external: true,
        productos_busqueda: productosBusqueda,
        busqueda_global: busquedaGlobal,
      });
    }

    return rows;
  });

  const resumenPagosVendedorSimples = simpleSellerPaymentRows.map((row: any) => {
    const amount = roundCurrency(Number(row?.amortizacion_vendedor || 0));
    const method = String(row?.seller_payment_method || "").trim().toLowerCase();
    const isQr = method === "qr";
    const productosBusqueda = buildHistorySearchText(row?.descripcion_paquete);
    const busquedaGlobal = buildHistorySearchText(
      row?.comprador,
      row?.vendedor,
      row?.descripcion_paquete,
      row?.numero_guia,
      row?.origen_sucursal?.nombre,
      row?.destino_sucursal?.nombre,
      amount
    );

    return {
      _id: `${row._id}-simple-seller-payment`,
      simple_package_id: row._id,
      payment_kind: "seller",
      fecha: row.seller_payment_recorded_at,
      hora: dayjs(row.seller_payment_recorded_at).format("HH:mm"),
      tipo_de_pago: isQr ? "Pago vendedor QR" : "Pago vendedor efectivo",
      monto_total: amount,
      subtotal_efectivo: isQr ? 0 : amount,
      subtotal_qr: isQr ? amount : 0,
      esta_pagado: "si",
      is_simple_package_seller_payment: true,
      exclude_from_box_close: true,
      productos_busqueda: productosBusqueda,
      busqueda_global: busquedaGlobal,
    };
  });

  const resumen = [...resumenPedidos, ...resumenAdelantosTuPunto, ...resumenExternas, ...resumenPagosVendedorSimples].sort(
    (a: any, b: any) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime()
  );

  const totales = resumen.reduce((acc: { efectivo: number; qr: number; correctivo: number; adelantoTuPuntoEfectivo: number; adelantoTuPuntoQr: number }, curr: any) => {
    acc.efectivo += curr.subtotal_efectivo;
    acc.qr += curr.subtotal_qr;
    acc.correctivo += Number(curr.subtotal_correctivo || 0);
    acc.adelantoTuPuntoEfectivo += Number(curr.adelanto_tu_punto_efectivo || 0);
    acc.adelantoTuPuntoQr += Number(curr.adelanto_tu_punto_qr || 0);
    return acc;
  }, { efectivo: 0, qr: 0, correctivo: 0, adelantoTuPuntoEfectivo: 0, adelantoTuPuntoQr: 0 });

  const totalesCierre = resumen.reduce((acc: { efectivo: number; qr: number; correctivo: number; adelantoTuPuntoEfectivo: number; adelantoTuPuntoQr: number }, curr: any) => {
    if (curr.exclude_from_box_close) return acc;
    acc.efectivo += curr.subtotal_efectivo;
    acc.qr += curr.subtotal_qr;
    acc.correctivo += Number(curr.subtotal_correctivo || 0);
    acc.adelantoTuPuntoEfectivo += Number(curr.adelanto_tu_punto_efectivo || 0);
    acc.adelantoTuPuntoQr += Number(curr.adelanto_tu_punto_qr || 0);
    return acc;
  }, { efectivo: 0, qr: 0, correctivo: 0, adelantoTuPuntoEfectivo: 0, adelantoTuPuntoQr: 0 });

  return { resumen, totales, totales_cierre: totalesCierre };
};

const saveQRCode = async (shippingId: string, qrCode: string) => {
  return await PedidoModel.findByIdAndUpdate(
    shippingId,
    { $set: { qr_code: qrCode } },
    { new: true }
  );
};

const generateShippingQR = async (shippingId: string, forceRegenerate = false) => {
  const shipping = await ShippingRepository.findById(shippingId);
  if (!shipping) {
    throw new Error("Pedido no encontrado");
  }

  return {
    shippingId,
    shippingQrCode: shipping.shipping_qr_code || "",
    shippingQrPayload: shipping.shipping_qr_payload || "",
    shippingQrImagePath: shipping.shipping_qr_image_path || ""
  };
};

const getShippingDetailsForQR = async (shippingCodeOrId: string) => {
  const shipping = await resolveShippingByCodeOrId(shippingCodeOrId);
  if (!shipping) return null;

  const detailedShipping = await PedidoModel.findById(shipping._id)
    .populate([
      {
        path: 'venta',
        populate: [
          {
            path: 'vendedor',
            select: 'nombre apellido',
          },
          {
            path: 'producto',
            select: 'nombre_producto precio'
          }
        ]
      },
      'sucursal',
      'trabajador'
    ])
    .lean();
  return await attachSimplePackageFieldsToShipping(detailedShipping);
};

const resolveShippingByQRPayload = async (payload: string) => {
  const code = extractShippingCodeFromPayload(payload);
  if (!code) return null;
  return getShippingDetailsForQR(code);
};

const transitionShippingStatusByQR = async (params: {
  payload?: string;
  shippingCode?: string;
  shippingId?: string;
  toStatus: string;
  currentBranchId?: string;
  changedBy?: string;
  note?: string;
}) => {
  const resolvedCode =
    (params.payload && extractShippingCodeFromPayload(params.payload)) ||
    params.shippingCode ||
    params.shippingId;

  if (!resolvedCode) {
    throw new Error("No se recibió payload/código/id para resolver el pedido");
  }

  const shipping = await resolveShippingByCodeOrId(resolvedCode);
  if (!shipping) {
    throw new Error("Pedido no encontrado para el QR proporcionado");
  }

  const fromStatus = shipping.estado_pedido || "En Espera";
  const toStatus = params.toStatus;

  if (fromStatus === toStatus) {
    return {
      changed: false,
      shipping: await getShippingDetailsForQR(String(shipping._id))
    };
  }

  const allowed = allowedShippingTransitions[fromStatus] || [];
  if (allowed.length > 0 && !allowed.includes(toStatus)) {
    throw new Error(`Transición inválida: ${fromStatus} -> ${toStatus}`);
  }

  const updateData: Record<string, unknown> = {
    estado_pedido: toStatus
  };

  if (toStatus === READY_FOR_PICKUP_STATUS) {
    updateData.public_tracking_ready_for_pickup_at = moment()
      .tz("America/La_Paz")
      .format("YYYY-MM-DD HH:mm:ss");
  }

  if (toStatus === "Entregado") {
    updateData.hora_entrega_real = moment()
      .tz("America/La_Paz")
      .format("YYYY-MM-DD HH:mm:ss");
  }

  await updateShipping(updateData, String(shipping._id), {
    currentBranchId: params.currentBranchId,
    source: "qr",
    changedBy: params.changedBy,
    note: params.note,
  });

  return {
    changed: true,
    shipping: await getShippingDetailsForQR(String(shipping._id))
  };
};

const getShippingStatusHistory = async (shippingId: string) => {
  return await ShippingStatusHistoryModel.find({
    shippingId: new Types.ObjectId(shippingId)
  })
    .sort({ createdAt: -1 })
    .lean();
};

const markSellerWithdrawal = async (params: {
  shippingIds?: string[];
  externalSaleIds?: string[];
  withdrawnAt?: unknown;
  currentBranchId?: string;
  changedBy?: string;
}) => {
  const withdrawnAt = moment
    .tz(params.withdrawnAt as any || new Date(), "America/La_Paz")
    .format("YYYY-MM-DD HH:mm:ss");
  const shippingIds = (params.shippingIds || []).filter((id) => Types.ObjectId.isValid(id));
  const externalSaleIds = (params.externalSaleIds || []).filter((id) => Types.ObjectId.isValid(id));
  const results = {
    shippings: { updated: 0, failed: [] as { id: string; message: string }[] },
    externalSales: { updated: 0, failed: [] as { id: string; message: string }[] },
  };

  for (const shippingId of shippingIds) {
    try {
      await updateShipping(
        {
          estado_pedido: "Entregado",
          hora_entrega_real: withdrawnAt,
          retirado_por_vendedor: true,
          seller_withdrawn_at: withdrawnAt,
          mostrar_recogido_por_vendedor: true,
        },
        shippingId,
        {
          currentBranchId: params.currentBranchId,
          source: "manual",
          changedBy: params.changedBy,
          note: "Vendedor retiro el paquete",
        }
      );
      results.shippings.updated += 1;
    } catch (error: any) {
      results.shippings.failed.push({
        id: shippingId,
        message: error?.message || "No se pudo marcar el pedido",
      });
    }
  }

  for (const externalSaleId of externalSaleIds) {
    try {
      await ExternalSaleService.updateExternalSaleByID(externalSaleId, {
        estado_pedido: "Entregado",
        delivered: true,
        hora_entrega_real: withdrawnAt,
        retirado_por_vendedor: true,
        seller_withdrawn_at: withdrawnAt,
        mostrar_recogido_por_vendedor: true,
      });
      results.externalSales.updated += 1;
    } catch (error: any) {
      results.externalSales.failed.push({
        id: externalSaleId,
        message: error?.message || "No se pudo marcar la entrega externa",
      });
    }
  }

  return {
    success: results.shippings.failed.length === 0 && results.externalSales.failed.length === 0,
    updatedCount: results.shippings.updated + results.externalSales.updated,
    failedCount: results.shippings.failed.length + results.externalSales.failed.length,
    results,
  };
};

export const ShippingService = {
  prepareShippingForCreation,
  getAllShippings,
  getShippingDashboardList,
  getShippingsList,
  getShippingsByDateRange,
  getShippingByIds,
  registerShipping,
  registerSaleToShipping,
  updateShipping,
  getShippingById,
  getShippingsBySellerService,
  addTemporaryProductsToShipping,
  deleteShippingById,
  processSalesForShipping,
  getDailySalesHistory,
  saveQRCode,
  getShippingDetailsForQR,
  generateShippingQR,
  resolveShippingByQRPayload,
  transitionShippingStatusByQR,
  getShippingStatusHistory,
  markSellerWithdrawal
};
