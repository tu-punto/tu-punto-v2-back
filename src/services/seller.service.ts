import ExcelJS from "exceljs";
import { SellerRepository } from "../repositories/seller.repository";
import { ProductRepository } from "../repositories/product.repository";
import { FinanceFluxRepository } from "../repositories/financeFlux.repository";
import {
  calcPagoMensual,
  calcSellerDebt,
  canAccessSellerProductInfoByCommission,
  hasConfiguredCommissionService,
  hasConfiguredSimplePackageService,
  hasCommissionServiceEnabled,
  hasSimplePackageServiceEnabled,
} from "../utils";
import { IFlujoFinanciero } from "../entities/IFlujoFinanciero";
import { ClientSession, Types } from "mongoose";
import { SellerPdfService } from "../services/sellerPdf.service"; // Importar el servicio de generación de PDF
import dayjs from "dayjs";
import moment from "moment-timezone";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { PedidoModel } from "../entities/implements/PedidoSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { UserModel } from "../entities/implements/UserSchema";
import { SaleService } from "./sale.service";
import { calcPagoPendiente } from "../utils/seller.utils";
import { IVendedorDocument } from "../entities/documents/IVendedorDocument";
import { FinanceFluxService } from "./financeFlux.service";
import { IFinanceFlux } from "../entities/IFinanceFlux";
import { PaymentProofService } from "./paymentProof.service";
import { PaymentProofRepository } from "../repositories/paymentProof.repository";
import { getSellerLifecycleStatus } from "../helpers/sellerAccess";
import { SimplePackageService } from "./simplePackage.service";
import { uploadFileToAws } from "./bucket.service";
import { hashPassword } from "../helpers/auth";
import { ProductPromotionModel } from "../entities/implements/ProductPromotionSchema";
import { includesNormalized } from "../utils/search";
import { SellerPaymentLimitModel } from "../entities/implements/SellerPaymentLimitSchema";
import { buildToolCharges, getSellerToolsConfig, TOOL_FIELDS, TOOL_KEYS, validateToolPrices } from "./sellerTools.service";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { FlujoFinancieroModel } from "../entities/implements/FlujoFinancieroSchema";
const saveFlux = async (flux: IFlujoFinanciero) =>
  await FinanceFluxRepository.registerFinanceFlux(flux);

const toNumber = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const normalizeDiscountPercent = (value: unknown) =>
  Math.min(100, Math.max(0, toNumber(value)));

const applyDiscount = (amount: number, discountPercent: number) =>
  Number((amount * (1 - discountPercent / 100)).toFixed(2));
const roundMoney = (value: number) => Number(value.toFixed(2));

const getRawId = (value: any) => String(value?._id || value || "").trim();

const isMeaningfulText = (value: unknown) => {
  const text = String(value ?? "").trim();
  return text.length > 0 && text !== "0" && text.toLowerCase() !== "null" && text.toLowerCase() !== "undefined";
};

const resolveSellerBranches = async (
  branches: any[] = [],
  strict = false
) => {
  const branchIds = Array.from(
    new Set(
      branches
        .map((branch) => getRawId(branch?.id_sucursal))
        .filter((id) => Types.ObjectId.isValid(id))
    )
  );

  const branchDocs = branchIds.length
    ? await SucursalModel.find({ _id: { $in: branchIds } }).select("_id nombre").lean()
    : [];
  const branchNameById = new Map(
    branchDocs.map((branch: any) => [String(branch?._id || ""), String(branch?.nombre || "").trim()])
  );

  return branches.map((branch) => {
    const idSucursal = getRawId(branch?.id_sucursal);
    if (!idSucursal) {
      if (strict) {
        throw new Error("Cada sucursal debe tener una sucursal valida");
      }

      return {
        ...branch,
        id_sucursal: branch?.id_sucursal || "",
        sucursalName: isMeaningfulText(branch?.sucursalName) ? String(branch?.sucursalName).trim() : "Sucursal",
        alquiler: toNumber(branch?.alquiler),
        exhibicion: toNumber(branch?.exhibicion),
        comision_porcentual: toNumber(branch?.comision_porcentual),
        comision_fija: toNumber(branch?.comision_fija),
        delivery: 0,
        entrega_simple: toNumber(branch?.entrega_simple),
        activo: branch?.activo !== false,
      };
    }

    const resolvedName =
      [branch?.sucursalName, branch?.id_sucursal?.nombre, branchNameById.get(idSucursal)]
        .map((value) => String(value ?? "").trim())
        .find(isMeaningfulText) || "Sucursal";

    return {
      ...branch,
      id_sucursal: idSucursal,
      sucursalName: resolvedName,
      alquiler: toNumber(branch?.alquiler),
      exhibicion: toNumber(branch?.exhibicion),
      comision_porcentual: toNumber(branch?.comision_porcentual),
      comision_fija: toNumber(branch?.comision_fija),
      delivery: 0,
      entrega_simple: toNumber(branch?.entrega_simple),
      activo: branch?.activo !== false,
    };
  });
};

const applyBranchExitOnRenewal = (branches: any[] = [], finalVigencia?: Date) => {
  const today = dayjs().endOf("day");
  const renewalEnd = finalVigencia ? dayjs(finalVigencia).endOf("day") : null;
  return branches.map((branch) => {
    const exitDate = branch?.fecha_salida ? dayjs(branch.fecha_salida).endOf("day") : null;
    if (!today.isValid() || !exitDate?.isValid()) {
      return branch;
    }

    // Una sucursal que termina dentro del periodo renovado no debe volver a cobrarse
    // ni seguir apareciendo como activa en el desglose.
    const shouldDeactivate =
      exitDate.isSame(today, "day") ||
      exitDate.isBefore(today, "day") ||
      Boolean(renewalEnd && (exitDate.isSame(renewalEnd, "day") || exitDate.isBefore(renewalEnd, "day")));
    if (!shouldDeactivate) {
      return branch;
    }

    return {
      ...branch,
      activo: false,
    };
  });
};

const normalizeSellerBranchesForInput = async (seller: any) => {
  if (!seller || !Object.prototype.hasOwnProperty.call(seller, "pago_sucursales")) {
    return seller;
  }

  return {
    ...seller,
    pago_sucursales: Array.isArray(seller.pago_sucursales)
      ? await resolveSellerBranches(seller.pago_sucursales, true)
      : [],
  };
};

const buildServiceIncomeDetail = (pagoSucursales: any[] = [], discountPercent = 0) =>
  pagoSucursales
    .filter((pago) => pago?.activo !== false)
    .map((pago) => {
      const sucursalId = getRawId(pago?.id_sucursal);
      const alquiler = applyDiscount(toNumber(pago?.alquiler), discountPercent);
      const exhibicion = applyDiscount(toNumber(pago?.exhibicion), discountPercent);
      const entregaSimple = applyDiscount(toNumber(pago?.entrega_simple), discountPercent);
      const delivery = 0;
      const total = alquiler + exhibicion + entregaSimple + delivery;

      return {
        id_sucursal: Types.ObjectId.isValid(sucursalId)
          ? new Types.ObjectId(sucursalId)
          : undefined,
        sucursalName: isMeaningfulText(pago?.sucursalName) ? String(pago?.sucursalName).trim() : "Sucursal",
        alquiler,
        exhibicion,
        entrega_simple: entregaSimple,
        delivery,
        total,
      };
    })
    .filter((detail) => detail.total > 0);

const buildServiceIncomeFlux = ({
  pagoSucursales,
  baseAmount,
  discountPercent,
  concept,
  date,
  esDeuda,
  sellerId,
}: {
  pagoSucursales: any[];
  baseAmount: number;
  discountPercent: number;
  concept: string;
  date: Date;
  esDeuda: boolean;
  sellerId: any;
}): IFlujoFinanciero => {
  const detail = buildServiceIncomeDetail(pagoSucursales, discountPercent);

  return {
    tipo: "INGRESO",
    categoria: "SERVICIO",
    concepto: concept,
    monto: Number(detail.reduce((sum, item) => sum + item.total, 0).toFixed(2)),
    fecha: date,
    esDeuda,
    id_vendedor: new Types.ObjectId(String(sellerId)),
    detalle_servicios: detail,
    descuento_porcentaje: discountPercent,
    monto_sin_descuento: baseAmount,
  };
};

const buildToolDetails = buildToolCharges;

const buildToolFlux = (detail: any, sellerId: any, concept: string, date: Date, esDeuda: boolean): IFlujoFinanciero => ({
  tipo: "INGRESO", categoria: "SERVICIO", concepto: `${concept} — ${detail.name}`,
  monto: detail.total, fecha: date, esDeuda, id_vendedor: new Types.ObjectId(String(sellerId)),
});

type SellerListFilters = {
  sellerId?: string;
  q?: string;
  status?: "activo" | "debe_renovar" | "ya_no_es_cliente" | "declinando_servicio";
  pendingPayment?: "con_deuda" | "sin_deuda";
  branchIds?: string[];
  serviceTypes?: Array<"alquiler" | "exhibicion" | "entrega_simple">;
  assignedPaymentDay?: "sin_solicitud" | "8" | "18" | "28";
  assignedPaymentDate?: string;
  sortBy?:
    | "nombre"
    | "estado"
    | "pago_pendiente"
    | "fecha_vigencia"
    | "fecha_pago_asignada"
    | "pago_mensual"
    | "comision_porcentual"
    | "emite_factura";
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
};

const matchesSellerFullName = (sellerData: any, q?: string) => {
  const fullName = `${sellerData?.nombre || ""} ${sellerData?.apellido || ""}`.trim().toLowerCase();
  return includesNormalized(fullName, q);
};

const resolveSellerBranchesForSellers = async (sellers: any[] = []) => {
  const branchIds = Array.from(
    new Set(
      sellers.flatMap((seller) =>
        (Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [])
          .map((branch: any) => getRawId(branch?.id_sucursal))
          .filter((id: string) => Types.ObjectId.isValid(id))
      )
    )
  );
  const branchDocs = branchIds.length
    ? await SucursalModel.find({ _id: { $in: branchIds } }).select("_id nombre").lean()
    : [];
  const branchNameById = new Map(
    branchDocs.map((branch: any) => [String(branch?._id || ""), String(branch?.nombre || "").trim()])
  );

  return sellers.map((seller) => ({
    ...seller,
    pago_sucursales: Array.isArray(seller?.pago_sucursales)
      ? seller.pago_sucursales.map((branch: any) => {
          const idSucursal = getRawId(branch?.id_sucursal);
          return {
            ...branch,
            id_sucursal: idSucursal || branch?.id_sucursal || "",
            sucursalName:
              [branch?.sucursalName, branch?.id_sucursal?.nombre, branchNameById.get(idSucursal)]
                .map((value) => String(value ?? "").trim())
                .find(isMeaningfulText) || "Sucursal",
          };
        })
      : seller?.pago_sucursales,
  }));
};

const getSellerRecentActivityCount = (sellerData: any) => {
  const threshold = dayjs().subtract(30, "day");

  const salesCount = Array.isArray(sellerData?.sales)
    ? sellerData.sales.filter((sale: any) => {
        const saleDate = sale?.pedido?.hora_entrega_real || sale?.pedido?.fecha_pedido || sale?.pedido?.hora_entrega_acordada;
        return saleDate ? dayjs(saleDate).isValid() && !dayjs(saleDate).isBefore(threshold) : false;
      }).length
    : 0;

  const simplePackageCount = Array.isArray(sellerData?.simplePackageSales)
    ? sellerData.simplePackageSales.filter((row: any) => {
        const rowDate = row?.hora_entrega_real || row?.fecha_pedido;
        return rowDate ? dayjs(rowDate).isValid() && !dayjs(rowDate).isBefore(threshold) : false;
      }).length
    : 0;

  return salesCount + simplePackageCount;
};

const getAllSellers = async (params?: SellerListFilters) => {
  if (params?.page || params?.pageSize) {
    if (params?.sortBy === "pago_pendiente") {
      const paged = await SellerRepository.findWithDebtsAndSalesPage(params);
      return {
        ...paged,
        data: await resolveSellerBranchesForSellers(paged.data || []),
      };
    }

    const paged = await SellerRepository.findLightPage(params);
    return {
      ...paged,
      data: await resolveSellerBranchesForSellers(paged.data || []),
    };
  }

  const sellersWithData = await SellerRepository.findWithDebtsAndSales({
    sellerId: params?.sellerId,
    q: params?.q,
    status: params?.status,
    branchIds: params?.branchIds,
    serviceTypes: params?.serviceTypes,
    assignedPaymentDay: params?.assignedPaymentDay,
    assignedPaymentDate: params?.assignedPaymentDate,
  });

  const processedSellers = sellersWithData.map((sellerData: any) => {
    const metrics = calcPagoPendiente(
      sellerData.sales,
      sellerData.debts as IFinanceFlux[],
      sellerData.simplePackageSales
    );
    const pagoMensual = calcPagoMensual(sellerData);

    return {
      ...sellerData,
      ...metrics,
      pago_mensual: pagoMensual,
      activity_last_30_days_count: getSellerRecentActivityCount(sellerData),
    };
  });

  const sellersWithNormalizedBranches = await Promise.all(
    processedSellers.map(async (sellerData: any) => ({
      ...sellerData,
      pago_sucursales: Array.isArray(sellerData?.pago_sucursales)
        ? await resolveSellerBranches(sellerData.pago_sucursales)
        : sellerData?.pago_sucursales,
    }))
  );

  return sellersWithNormalizedBranches.filter((sellerData: any) => {
    if (!matchesSellerFullName(sellerData, params?.q)) {
      return false;
    }

    if (params?.status) {
      const lifecycleStatus = getSellerLifecycleStatus(
        sellerData?.fecha_vigencia,
        sellerData?.declinacion_servicio_fecha
      );
      if (lifecycleStatus !== params.status) {
        return false;
      }
    }

    if (params?.pendingPayment === "con_deuda") {
      return Number(sellerData?.pago_pendiente ?? 0) !== 0;
    }

    if (params?.pendingPayment === "sin_deuda") {
      return Number(sellerData?.pago_pendiente ?? 0) === 0;
    }

    return true;
  });
};

const getAllSellersBasic = async (params?: {
  sucursalId?: string;
  sellerId?: string;
  onlyProductInfoAccess?: boolean;
  onlySimplePackageAccess?: boolean;
  includeProductInfoStatus?: boolean;
  onlyActiveOrRenewal?: boolean;
}) => {
  const sellers = await SellerRepository.findAllBasic(params);
  const sellersWithProductInfoAccess = !params?.onlyProductInfoAccess
    ? sellers
    : sellers.filter((seller: any) =>
        canAccessSellerProductInfoByCommission({
          comision_porcentual: Number(seller?.comision_porcentual ?? 0),
          comision_fija: Number(seller?.comision_fija ?? 0),
          fecha_vigencia: seller?.fecha_vigencia,
        })
      );

  const sellersWithSimplePackageAccess = !params?.onlySimplePackageAccess
    ? sellersWithProductInfoAccess
    : sellersWithProductInfoAccess.filter((seller: any) => {
        const status = getSellerLifecycleStatus(seller?.fecha_vigencia);
        if (status !== "activo" && status !== "debe_renovar") return false;

        const payments = Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [];
        return payments.some((payment: any) => {
          const branchId = String(payment?.id_sucursal?._id || payment?.id_sucursal || "");
          if (payment?.activo === false) return false;
          const hasSimpleService = Number(payment?.entrega_simple ?? 0) > 0;
          if (!hasSimpleService) return false;
          if (!params?.sucursalId) return true;
          return String(branchId) === String(params.sucursalId);
        });
      });

  const filteredSellers = !params?.onlyActiveOrRenewal
    ? sellersWithSimplePackageAccess
    : sellersWithSimplePackageAccess.filter((seller: any) => {
        const status = getSellerLifecycleStatus(seller?.fecha_vigencia);
        return status === "activo" || status === "debe_renovar";
      });

  if (!params?.includeProductInfoStatus) {
    return await Promise.all(
      filteredSellers.map(async (seller: any) => ({
        ...seller,
        pago_sucursales: Array.isArray(seller?.pago_sucursales)
          ? await resolveSellerBranches(seller.pago_sucursales)
          : seller?.pago_sucursales,
      }))
    );
  }

  const sellerIds = filteredSellers.map((seller: any) => String(seller?._id || "")).filter(Boolean);
  const statusRows = await ProductRepository.findSellerProductInfoStatusBySellerIds(sellerIds);
  const statusBySellerId = new Map(
    statusRows.map((row) => [row.sellerId, row])
  );

  return Promise.all(
    filteredSellers.map(async (seller: any) => {
    const sellerId = String(seller?._id || "");
    const summary = statusBySellerId.get(sellerId) || {
      sellerId,
      totalVariants: 0,
      emptyCount: 0,
      partialCount: 0,
      completeCount: 0,
      productInfoStatus: "empty" as const,
    };

    return {
      ...seller,
      pago_sucursales: Array.isArray(seller?.pago_sucursales)
        ? await resolveSellerBranches(seller.pago_sucursales)
        : seller?.pago_sucursales,
      product_info_status: summary.productInfoStatus,
      product_info_summary: summary,
    };
    })
  );
};

const normalizeSellerServiceValues = async (seller: any) => {
  const hasCommissionService = hasConfiguredCommissionService({
    pago_sucursales: Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [],
  });
  const hasSimplePackageService = hasConfiguredSimplePackageService({
    pago_sucursales: Array.isArray(seller?.pago_sucursales) ? seller.pago_sucursales : [],
  });
  const normalizeOptionalAmount = (value: unknown, label: string) => {
    if (value === null || value === undefined || value === "") return null;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`${label} debe ser un monto valido mayor o igual a 0`);
    }
    return amount;
  };
  const amortizacion = hasSimplePackageService
    ? normalizeOptionalAmount(seller?.amortizacion, "La amortizacion")
    : null;
  const precioPaquete = hasSimplePackageService
    ? normalizeOptionalAmount(seller?.precio_paquete, "El precio por paquete")
    : null;

  if (
    hasSimplePackageService &&
    amortizacion !== null &&
    precioPaquete !== null &&
    amortizacion > precioPaquete
  ) {
    throw new Error("La amortizacion no puede ser mayor al precio por paquete");
  }

  const normalizedSeller = await normalizeSellerBranchesForInput(seller);

  return {
    ...normalizedSeller,
    comision_porcentual: hasCommissionService ? Number(seller?.comision_porcentual ?? 0) : 0,
    comision_fija: hasCommissionService ? Number(seller?.comision_fija ?? 0) : 0,
    amortizacion,
    precio_paquete: precioPaquete,
  };
};

const PAYMENT_TZ = "America/La_Paz";

const formatServiceDate = (date: Date | string | number) =>
  moment.tz(date, PAYMENT_TZ).format("DD/MM/YYYY");

const getAssignedPaymentDate = (date = new Date()) => {
  const base = moment.tz(date, PAYMENT_TZ).startOf("day");
  const day = base.date();
  const assignAtLocalNoon = (paymentDay: number) =>
    base.clone().date(paymentDay).hour(12).minute(0).second(0).millisecond(0).toDate();

  if (day <= 7) return assignAtLocalNoon(8);
  if (day <= 17) return assignAtLocalNoon(18);
  if (day <= 27) return assignAtLocalNoon(28);
  return base.clone().add(1, "month").date(8).hour(12).minute(0).second(0).millisecond(0).toDate();
};

const getSellerMetrics = async (sellerIds: string[]) => {
  const rows = await SellerRepository.findMetricsBySellerIds(sellerIds);
  return rows.map((row: any) => ({
    sellerId: String(row?._id || ""),
    pago_pendiente: Number(row?.pago_pendiente || 0),
  }));
};

const getSellersSummary = async (params?: SellerListFilters) =>
  SellerRepository.getSummary(params);

const isActiveSellerForAlert = (seller: any) => {
  const fechaVigencia = dayjs(seller?.fecha_vigencia);
  if (!fechaVigencia.isValid()) return false;

  const today = dayjs().startOf("day");
  const declinacion = seller?.declinacion_servicio_fecha ? dayjs(seller.declinacion_servicio_fecha) : null;
  if (declinacion?.isValid()) {
    return !today.isAfter(fechaVigencia.endOf("day").add(5, "day"));
  }

  return today.diff(fechaVigencia.endOf("day"), "day") <= 20;
};

const getSellerAlerts = async (includeRows = false) => {
  const sellers = (await getAllSellers()) as any[];
  const noSales = sellers.filter(
    (seller: any) => isActiveSellerForAlert(seller) && Number(seller?.activity_last_30_days_count || 0) === 0
  );
  const debt = sellers.filter((seller: any) => {
    const pagoMensual = Number(seller?.pago_mensual || 0);
    const pagoPendiente = Number(seller?.pago_pendiente ?? seller?.pagoTotalInt ?? 0);
    return pagoMensual > 0 && pagoPendiente <= -1.5 * pagoMensual;
  });

  return {
    noSalesCount: noSales.length,
    debtCount: debt.length,
    ...(includeRows ? { noSales, debt } : {}),
  };
};

const PAYMENT_LIMIT_KEY = "global";
const SELLER_VISIBLE_LIMIT_BUFFER = 30000;

const getSellerPaymentLimit = async () => {
  const config = await SellerPaymentLimitModel.findOne({ configKey: PAYMENT_LIMIT_KEY }).lean();
  const limit = Number(config?.limit);
  return Number.isFinite(limit) && limit >= 0 ? limit : null;
};

const nextPaymentDate = (date: Date) => {
  const base = moment.tz(date, PAYMENT_TZ).startOf("day");
  return getAssignedPaymentDate(base.add(1, "day").toDate());
};

const getPaymentRequestTotals = async () => {
  const rows = await SellerRepository.getActivePaymentRequestBalances();
  const totals = new Map<string, number>();
  rows.forEach((row: any) => {
    if (!row?.fecha_pago_asignada) return;
    const key = moment.tz(row.fecha_pago_asignada, PAYMENT_TZ).format("YYYY-MM-DD");
    totals.set(key, (totals.get(key) || 0) + Math.max(0, Number(row.pago_pendiente || 0)));
  });
  return totals;
};

const getNextAvailablePaymentDate = (limit: number | null, totals: Map<string, number>) => {
  let candidate = getAssignedPaymentDate();
  for (let index = 0; index < 120; index += 1) {
    const key = moment.tz(candidate, PAYMENT_TZ).format("YYYY-MM-DD");
    // El ultimo cobro puede exceder el limite: la fecha se bloquea despues de superarlo.
    if (limit === null || (totals.get(key) || 0) <= limit) return candidate;
    candidate = nextPaymentDate(candidate);
  }
  throw new Error("No se encontro una fecha de pago disponible");
};

const assignPaymentDateWithinLimit = async (_sellerId: string) => {
  const limit = await getSellerPaymentLimit();
  return getNextAvailablePaymentDate(limit, await getPaymentRequestTotals());
};

const getSellerPaymentLimitSummary = async (includeRealValues: boolean) => {
  const limit = await getSellerPaymentLimit();
  const requestedDays = await SellerRepository.getActivePaymentRequestDays();
  const totals = await getPaymentRequestTotals();
  const visibleLimit = limit === null ? null : limit + SELLER_VISIBLE_LIMIT_BUFFER;
  const nextAvailableDate = getNextAvailablePaymentDate(limit, totals);
  const nextAvailableKey = moment.tz(nextAvailableDate, PAYMENT_TZ).format("YYYY-MM-DD");
  const nextAvailableTotal = totals.get(nextAvailableKey) || 0;
  return {
    limit: includeRealValues ? limit : undefined,
    visibleLimit,
    visibleAvailableAmount: visibleLimit === null ? null : Math.max(0, visibleLimit - nextAvailableTotal),
    nextAvailableDate,
    occupiedDates: limit === null ? [] : Array.from(totals.entries())
      .filter(([, total]) => total > limit)
      .map(([date]) => date),
    availableDays: requestedDays,
    dates: Array.from(totals.entries()).map(([date, total]) => ({
      date,
      total: includeRealValues ? total : Math.max(0, total + SELLER_VISIBLE_LIMIT_BUFFER),
      remaining: limit === null ? null : Math.max(0, (includeRealValues ? limit : visibleLimit!) - (includeRealValues ? total : total + SELLER_VISIBLE_LIMIT_BUFFER)),
    })),
  };
};

const updateSellerPaymentLimit = async (limitValue: unknown, actorUserId: string) => {
  const limit = Number(limitValue);
  if (!Number.isFinite(limit) || limit < 0) throw new Error("El limite debe ser un numero igual o mayor a cero");
  await SellerPaymentLimitModel.findOneAndUpdate(
    { configKey: PAYMENT_LIMIT_KEY },
    { $set: { limit, updatedBy: Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : undefined }, $setOnInsert: { configKey: PAYMENT_LIMIT_KEY } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return getSellerPaymentLimitSummary(true);
};

const buildSellerMetricsBreakdown = (sales: any[], simplePackageSales: any[], debts: IFinanceFlux[]) => {
  const pedidosProcesados = new Set<string>();
  const simplePackagePedidoIds = new Set(
    (simplePackageSales || [])
      .map((row: any) => String(row?.pedido_ref?._id || row?.pedido_ref || row?._id || "").trim())
      .filter(Boolean)
  );

  const regularSales = (sales || []).flatMap((sale: any) => {
    const status = String(sale?.pedido?.estado_pedido || "").trim().toLowerCase();
    const pedidoId = String(sale?.pedido?._id || "").trim();
    if (
      !sale?.pedido ||
      sale?.deposito_realizado ||
      (status !== "entregado" && status !== "interno") ||
      sale?.pedido?.simple_package_order === true ||
      (pedidoId && simplePackagePedidoIds.has(pedidoId))
    ) {
      return [];
    }

    const subtotal = Number(sale?.cantidad || 0) * Number(sale?.precio_unitario || 0);
    const utilidad = Number(sale?.utilidad || 0);
    let contribution = sale?.pedido?.pagado_al_vendedor ? -utilidad : subtotal - utilidad;
    const normalizedPedidoId = String(sale?.pedido?._id || "");
    const orderDiscount =
      normalizedPedidoId && !pedidosProcesados.has(normalizedPedidoId)
        ? Number(sale?.pedido?.adelanto_cliente || 0) + Number(sale?.pedido?.cargo_delivery || 0)
        : 0;

    if (normalizedPedidoId) pedidosProcesados.add(normalizedPedidoId);
    contribution -= orderDiscount;

    return [{
      source: "sale",
      pedido_id: normalizedPedidoId,
      fecha: sale?.pedido?.fecha_pedido ?? sale?.fecha_pedido ?? null,
      producto: sale?.nombre_variante || sale?.producto?.nombre_producto || "Producto",
      estado_pedido: sale?.pedido?.estado_pedido || "",
      subtotal,
      utilidad,
      adelanto_cliente: Number(sale?.pedido?.adelanto_cliente || 0),
      cargo_delivery: Number(sale?.pedido?.cargo_delivery || 0),
      contribution,
    }];
  });

  const simplePackages = (simplePackageSales || []).flatMap((row: any) => {
    const status = String(row?.estado_pedido || "").trim().toLowerCase();
    if (row?.deposito_realizado || (status !== "entregado" && status !== "interno")) {
      return [];
    }

    return [{
      source: "simple_package",
      pedido_id: String(row?.pedido_ref?._id || row?.pedido_ref || row?._id || ""),
      fecha: row?.fecha_pedido ?? null,
      producto: row?.descripcion_paquete || "Paquete simple",
      estado_pedido: row?.estado_pedido || "",
      saldo_por_paquete: Number(row?.saldo_por_paquete || 0),
      amortizacion_vendedor: Number(row?.amortizacion_vendedor || 0),
      deuda_comprador: Number(row?.deuda_comprador || 0),
      contribution: Number(row?.saldo_por_paquete || 0),
    }];
  });

  const debtRows = (debts || [])
    .filter((debt) => debt?.esDeuda)
    .map((debt: any) => ({
      source: "debt",
      fecha: debt?.fecha ?? null,
      concepto: debt?.concepto || "",
      monto: Number(debt?.monto || 0),
    }));

  const saldoPendiente = [...regularSales, ...simplePackages].reduce(
    (sum, row: any) => sum + Number(row?.contribution || 0),
    0
  );
  const deuda = debtRows.reduce((sum, row) => sum + Number(row.monto || 0), 0);

  return {
    regularSales,
    simplePackages,
    debts: debtRows,
    totals: {
      saldo_pendiente: saldoPendiente,
      deuda,
      pago_pendiente: saldoPendiente - deuda,
    },
  };
};

const getSeller = async (sellerId: string) => {
  const seller = await SellerRepository.findById(sellerId);
  if (!seller) {
    console.error(`Seller with id ${sellerId} not found`);
    return null;
  }
  const sellerUser = seller?.user
    ? await UserModel.findById(seller.user).select("last_login_at").lean()
    : await UserModel.findOne({
        $or: [
          { vendedor: (seller as any)._id },
          { email: (seller as any).mail },
        ],
      })
        .select("last_login_at")
        .lean();
  const sales = await SaleService.getRawSalesBySellerId(sellerId);
  const simplePackageSales = await SimplePackageService.getSellerAccountingSimplePackages(sellerId);
  const fluxes = await FinanceFluxService.getSellerInfoById(sellerId);
  const debts = fluxes.filter((f) => f.esDeuda);
  const metrics = calcPagoPendiente(sales, debts as IFinanceFlux[], simplePackageSales);
  const metrics_breakdown = buildSellerMetricsBreakdown(sales, simplePackageSales, debts as IFinanceFlux[]);
  const normalizedSeller = await normalizeSellerBranchesForInput(seller);

  return {
    ...normalizedSeller,
    last_login_at: (sellerUser as any)?.last_login_at || null,
    pago_mensual: calcPagoMensual(normalizedSeller),
    ...metrics,
    metrics_breakdown,
  };
};

const buildInitialSellerPassword = (seller: any) => {
  const carnet = String(seller?.carnet || "").trim();
  if (carnet.length >= 6) return carnet;

  const telefono = String(seller?.telefono || "").trim();
  if (telefono.length >= 6) return telefono;

  return "123456";
};

const createOrLinkSellerUser = async (seller: any, session?: ClientSession) => {
  const email = String(seller?.mail || "").trim().toLowerCase();
  if (!email) {
    throw new Error("El vendedor debe tener un mail para crear su usuario");
  }

  const existingUser = await UserModel.findOne({ email }).session(session || null);
  const sellerId = new Types.ObjectId(seller._id);

  if (existingUser) {
    if (String(existingUser.role || "").toLowerCase() !== "seller") {
      throw new Error("Ya existe un usuario con ese mail y no es vendedor");
    }

    if (existingUser.vendedor && String(existingUser.vendedor) !== String(seller._id)) {
      throw new Error("Ya existe un usuario vendedor con ese mail asociado a otro vendedor");
    }

    existingUser.vendedor = sellerId;
    await existingUser.save({ session });
    await VendedorModel.updateOne({ _id: seller._id }, { $set: { user: existingUser._id } }, { session });
    return existingUser;
  }

  const password = await hashPassword(buildInitialSellerPassword(seller));
  const user = new UserModel({
    email,
    password,
    role: "seller",
    vendedor: sellerId,
    must_change_password: true,
  });
  await user.save({ session });
  await VendedorModel.updateOne({ _id: seller._id }, { $set: { user: user._id } }, { session });
  return user;
};

const registerSeller = async (seller: any & { esDeuda: boolean }) => {
  const normalizedSeller = await normalizeSellerServiceValues(seller);
  const toolsConfig = await getSellerToolsConfig();
  normalizedSeller.seller_tools_offer_version = TOOL_KEYS.some(key => normalizedSeller[TOOL_FIELDS[key]] === true)
    ? Number(toolsConfig.version || 0) : 0;
  normalizedSeller.seller_tools_prices = validateToolPrices(normalizedSeller.seller_tools_prices || {}, true);
  const montoTotal = calcSellerDebt(normalizedSeller);
  const discountPercent = normalizeDiscountPercent(normalizedSeller.descuento_porcentaje);
  const toolDetails = buildToolDetails(normalizedSeller, toolsConfig, discountPercent);
  const montoConDescuento = buildServiceIncomeDetail(
    normalizedSeller.pago_sucursales,
    discountPercent
  ).reduce((sum, item) => sum + item.total, 0) + toolDetails.reduce((sum, item) => sum + item.total, 0);
  const deuda = normalizedSeller.esDeuda ? montoConDescuento : 0;
  const email = String(normalizedSeller?.mail || "").trim().toLowerCase();
  if (!email) {
    throw new Error("El vendedor debe tener un mail para crear su usuario");
  }

  const existingUser = await UserModel.findOne({ email }).lean();
  if (existingUser && String(existingUser.role || "").toLowerCase() !== "seller") {
    throw new Error("Ya existe un usuario con ese mail y no es vendedor");
  }
  if (existingUser?.vendedor) {
    throw new Error("Ya existe un usuario vendedor con ese mail");
  }

  let nuevo: any;
  const register = async (session?: ClientSession) => {
      nuevo = new VendedorModel({ ...normalizedSeller, mail: email, deuda });
      await nuevo.save({ session });
      await createOrLinkSellerUser(nuevo, session);
      const date = new Date();
      const concept = `Alta hasta el ${dayjs(new Date(nuevo.fecha_vigencia)).format("DD/MM/YYYY")}`;
      await new FlujoFinancieroModel(buildServiceIncomeFlux({
      pagoSucursales: normalizedSeller.pago_sucursales,
      baseAmount: montoTotal,
      discountPercent,
      concept, date,
      esDeuda: normalizedSeller.esDeuda,
      sellerId: nuevo._id,
      })).save({ session });
      for (const detail of toolDetails) {
        await new FlujoFinancieroModel(buildToolFlux(detail, nuevo._id, concept, date, normalizedSeller.esDeuda)).save({ session });
      }
  };
  if (toolDetails.length) {
    const session = await VendedorModel.db.startSession();
    try { await session.withTransaction(() => register(session)); }
    finally { await session.endSession(); }
  } else {
    await register();
  }

  return nuevo;
};

const updateSeller = async (id: string, data: any) => {
  const vendedor = await SellerRepository.findById(id);
  if (!vendedor) throw new Error(`Seller with id ${id} doesn't exist`);

  const normalizedData = await normalizeSellerServiceValues(data.newData);
  const hasPickupField = Object.prototype.hasOwnProperty.call(
    normalizedData,
    "declinacion_servicio_retiro_realizado"
  );
  const updatePayload: any = { ...normalizedData };
  delete updatePayload.seller_tools_offer_version;
  if (Object.prototype.hasOwnProperty.call(updatePayload, "seller_tools_prices")) {
    updatePayload.seller_tools_prices = validateToolPrices(updatePayload.seller_tools_prices, true);
  }

  if (hasPickupField) {
    if (normalizedData.declinacion_servicio_retiro_realizado) {
      updatePayload.declinacion_servicio_retiro_fecha =
        normalizedData.declinacion_servicio_retiro_fecha || new Date();
    } else {
      delete updatePayload.declinacion_servicio_retiro_fecha;
    }
  }

  const previousBranches = vendedor.pago_sucursales || [];
  const nextBranches = updatePayload.pago_sucursales || [];

  if (updatePayload.pago_sucursales) {
    await handleSucursalRemovals(id, previousBranches, nextBranches);
  }

  const actualizado = hasPickupField && !normalizedData.declinacion_servicio_retiro_realizado
    ? await SellerRepository.updateSeller(id, {
        $set: updatePayload,
        $unset: {
          declinacion_servicio_retiro_fecha: "",
        },
      } as any)
    : await SellerRepository.updateSeller(id, updatePayload);

  const nuevasSucursales = getNewSellerBranches(previousBranches, nextBranches);
  if (nuevasSucursales.length > 0) {
    await syncSellerProductBranches(id, nuevasSucursales);
  }

  return actualizado;
};
const syncSellerProductBranches = async (
  sellerId: string,
  nuevasSucursales: any[]
) => {
  const productos = await ProductoModel.find({ id_vendedor: sellerId });

  if (!productos.length) return; // No hay productos, no hay que hacer nada

  for (const producto of productos) {
    const sucursalesExistentes = (producto.sucursales || []).map((s) =>
      s.id_sucursal.toString()
    );
    const sucursalReferencia = producto.sucursales?.[0];

    if (!sucursalReferencia) continue; // nada que clonar

    for (const nuevaSucursal of nuevasSucursales) {
      const nuevaId = nuevaSucursal.id_sucursal.toString();

      if (sucursalesExistentes.includes(nuevaId)) continue; // ya existe, skip

      producto.sucursales.push({
        id_sucursal: nuevaSucursal.id_sucursal,
        combinaciones: [],
      });
    }

    await producto.save(); // guardar cambios en producto
  }
};
const canRemoveSucursalFromSeller = async (
  sellerId: string,
  idSucursal: string,
  session?: ClientSession
): Promise<boolean> => {
  const productos = await ProductoModel.find({ id_vendedor: sellerId }).session(session || null);

  for (const producto of productos) {
    const sucursal = producto.sucursales?.find(
      (s) => s.id_sucursal.toString() === idSucursal
    );
    if (!sucursal) continue;

    const tieneStock = sucursal.combinaciones?.some((c) => c.stock > 0);
    if (tieneStock) return false;
  }

  return true;
};
const handleSucursalRemovals = async (
  sellerId: string,
  anteriores: any[],
  actuales: any[],
  session?: ClientSession
) => {
  const eliminadas = anteriores.filter(
    (prev) =>
      !actuales.some(
        (curr: any) =>
          curr.id_sucursal.toString() === prev.id_sucursal.toString()
      )
  );

  const sucursalesConStock: string[] = [];

  for (const sucursal of eliminadas) {
    const idSucursal = sucursal.id_sucursal.toString();
    const puedeEliminar = await canRemoveSucursalFromSeller(
      sellerId,
      idSucursal,
      session
    );

    if (!puedeEliminar) {
      sucursalesConStock.push(sucursal.sucursalName || "Sucursal sin nombre");
    }
  }

  if (sucursalesConStock.length > 0) {
    throw {
      status: 400,
      msg: `No se pueden eliminar las siguientes sucursales porque aún tienen productos con stock: ${sucursalesConStock.join(
        ", "
      )}`,
    };
  }

  for (const sucursal of eliminadas) {
    const idSucursal = sucursal.id_sucursal.toString();
    await ProductoModel.updateMany(
      { id_vendedor: sellerId },
      { $pull: { sucursales: { id_sucursal: idSucursal } } },
      { session }
    );
  }
};

const getNewSellerBranches = (anteriores: any[] = [], actuales: any[] = []) =>
  actuales.filter(
    (curr: any) =>
      !anteriores.some(
        (prev: any) => prev.id_sucursal.toString() === curr.id_sucursal.toString()
      )
  );

const renewSeller = async (id: string, data: any & { esDeuda?: boolean }) => {
  const vendedor = await SellerRepository.findById(id);
  if (!vendedor) throw new Error(`Seller with id ${id} doesn't exist`);

  let nuevaDeuda = vendedor.deuda ?? 0;
  let montoNuevo = 0;

  if (data.pago_sucursales) {
    data.pago_sucursales = await resolveSellerBranches(data.pago_sucursales);
    montoNuevo = calcSellerDebt(data);
    nuevaDeuda = data.esDeuda ? nuevaDeuda + montoNuevo : nuevaDeuda;
    data.deuda = nuevaDeuda;
  }

  const previousBranches = vendedor.pago_sucursales || [];
  const nextBranches = data.pago_sucursales || [];

  if (data.pago_sucursales) {
    await handleSucursalRemovals(id, previousBranches, nextBranches);
  }

  const actualizado = await SellerRepository.updateSeller(id, data);

  if (montoNuevo > 0 && actualizado) {
    await saveFlux({
      tipo: "INGRESO",
      categoria: "SERVICIO",
      concepto: `Renovación hasta el ${formatServiceDate(actualizado.fecha_vigencia)}`,
      monto: montoNuevo,
      fecha: new Date(),
      esDeuda: data.esDeuda ?? true,
      id_vendedor: actualizado._id,
      detalle_servicios: buildServiceIncomeDetail(data.pago_sucursales),
    });
  }
  const nuevasSucursales = getNewSellerBranches(previousBranches, nextBranches);
  if (nuevasSucursales.length > 0) {
    await syncSellerProductBranches(id, nuevasSucursales);
  }

  return actualizado;
};

const renewSellerWithMonths = async (id: string, data: any & { esDeuda?: boolean }) => {
  const vendedor = await SellerRepository.findById(id);
  if (!vendedor) throw new Error(`Seller with id ${id} doesn't exist`);

  const sellerStatus = getSellerLifecycleStatus(
    vendedor.fecha_vigencia,
    (vendedor as any).declinacion_servicio_fecha
  );
  if (sellerStatus === "ya_no_es_cliente") {
    const error: any = new Error("No se puede renovar un vendedor que ya no es cliente");
    error.status = 400;
    throw error;
  }

  let nuevaDeuda = vendedor.deuda ?? 0;
  let montoNuevo = 0;
  const monthsToRenew = Math.max(1, Math.floor(toNumber(data.meses_renovacion || 1)));
  const discountPercent = normalizeDiscountPercent(data.descuento_porcentaje);
  const renewalStart = moment.tz(vendedor.fecha_vigencia, PAYMENT_TZ).startOf("day");
  const finalVigencia = renewalStart.clone().add(monthsToRenew, "month").toDate();
  const toolsConfig = await getSellerToolsConfig();
  const toolDetails = buildToolDetails(vendedor, toolsConfig, discountPercent);
  const monthlyToolCharge = toolDetails.reduce((sum, item) => sum + item.total, 0);

  if (data.pago_sucursales) {
    data.pago_sucursales = applyBranchExitOnRenewal(
      await resolveSellerBranches(data.pago_sucursales),
      finalVigencia
    );
    montoNuevo = calcSellerDebt(data);
    const discountedMonthlyAmount = buildServiceIncomeDetail(
      data.pago_sucursales,
      discountPercent
    ).reduce((sum, item) => sum + item.total, 0);
    nuevaDeuda = data.esDeuda
      ? nuevaDeuda + discountedMonthlyAmount * monthsToRenew
      : nuevaDeuda;
    data.deuda = nuevaDeuda;
  }

  if (monthlyToolCharge > 0 && data.esDeuda) {
    nuevaDeuda = roundMoney(nuevaDeuda + monthlyToolCharge * monthsToRenew);
    data.deuda = nuevaDeuda;
  }

  const previousBranches = vendedor.pago_sucursales || [];
  const nextBranches = data.pago_sucursales || [];

  const updateData = {
    ...data,
    fecha_vigencia: finalVigencia,
  };
  delete (updateData as any).meses_renovacion;
  delete (updateData as any).descuento_porcentaje;

  let actualizado: any;
  const applyRenewal = async (session?: ClientSession) => {
      if (data.pago_sucursales) await handleSucursalRemovals(id, previousBranches, nextBranches, session);
      actualizado = await VendedorModel.findOneAndUpdate(
        { _id: id, fecha_vigencia: vendedor.fecha_vigencia,
          can_access_seller_dashboard: (vendedor as any).can_access_seller_dashboard ?? null,
          can_access_personal_inventory: (vendedor as any).can_access_personal_inventory ?? null,
          can_access_stock_alerts: (vendedor as any).can_access_stock_alerts ?? null,
          seller_tools_offer_version: (vendedor as any).seller_tools_offer_version ?? null,
          "seller_tools_prices.dashboard": (vendedor as any).seller_tools_prices?.dashboard ?? null,
          "seller_tools_prices.inventory": (vendedor as any).seller_tools_prices?.inventory ?? null,
          "seller_tools_prices.alerts": (vendedor as any).seller_tools_prices?.alerts ?? null,
          ...(vendedor.deuda == null ? { $or: [{ deuda: null }, { deuda: { $exists: false } }] } : { deuda: vendedor.deuda }) },
        { $set: updateData, $unset: {
          declinacion_servicio_fecha: "", declinacion_servicio_fecha_limite_retiro: "", declinacion_servicio_retiro_fecha: "",
        } }, { new: true, session }
      );
      if (!actualizado) {
        const error: any = new Error("El vendedor cambió durante la renovación. Vuelve a intentarlo.");
        error.status = 409;
        throw error;
      }
      if (montoNuevo > 0 || monthlyToolCharge > 0) {
        for (let i = 0; i < monthsToRenew; i++) {
          const periodStart = renewalStart.clone().add(i, "month");
          const periodEnd = renewalStart.clone().add(i + 1, "month");
          const flux = buildServiceIncomeFlux({
            pagoSucursales: data.pago_sucursales || [], baseAmount: montoNuevo,
            discountPercent, concept: `Renovación hasta el ${periodEnd.format("DD/MM/YYYY")}`,
            date: periodStart.toDate(), esDeuda: data.esDeuda ?? true, sellerId: actualizado._id,
          });
          if (montoNuevo > 0) await new FlujoFinancieroModel(flux).save({ session });
          for (const detail of toolDetails) {
            await new FlujoFinancieroModel(buildToolFlux(detail, actualizado._id, `Renovación hasta el ${periodEnd.format("DD/MM/YYYY")}`, periodStart.toDate(), data.esDeuda ?? true)).save({ session });
          }
        }
      }
  };
  if (monthlyToolCharge > 0) {
    const session = await VendedorModel.db.startSession();
    try { await session.withTransaction(() => applyRenewal(session)); }
    finally { await session.endSession(); }
  } else {
    await applyRenewal();
  }

  const nuevasSucursales = getNewSellerBranches(previousBranches, nextBranches);
  if (nuevasSucursales.length > 0) {
    await syncSellerProductBranches(id, nuevasSucursales);
  }

  return actualizado;
};

const autoRenewSellers = async () => {
  const sellers = await SellerRepository.findAll();
  const renewalCutoff = moment.tz(PAYMENT_TZ).startOf("day").add(1, "day");
  const results = {
    renewed: 0,
    skipped: 0,
    errors: [] as { sellerId: string; error: string }[],
  };

  for (const seller of sellers as any[]) {
    const sellerId = String((seller as any)?._id || "");
    const vigencia = seller?.fecha_vigencia
      ? moment.tz(seller.fecha_vigencia, PAYMENT_TZ).startOf("day")
      : null;

    if (!sellerId || !vigencia?.isValid() || vigencia.isAfter(renewalCutoff)) {
      results.skipped += 1;
      continue;
    }

    if ((seller as any).declinacion_servicio_fecha) {
      results.skipped += 1;
      continue;
    }

    try {
      const status = getSellerLifecycleStatus(
        seller.fecha_vigencia,
        (seller as any).declinacion_servicio_fecha
      );
      if (status === "ya_no_es_cliente" || status === "declinando_servicio") {
        results.skipped += 1;
        continue;
      }

      await renewSellerWithMonths(sellerId, {
        pago_sucursales: Array.isArray(seller.pago_sucursales) ? seller.pago_sucursales : [],
        esDeuda: true,
        meses_renovacion: 1,
        descuento_porcentaje: 0,
      });
      results.renewed += 1;
    } catch (error: any) {
      results.errors.push({
        sellerId,
        error: error?.message || "Error renovando vendedor",
      });
    }
  }

  return results;
};

let autoRenewalSchedulerStarted = false;

const startAutoRenewalScheduler = () => {
  if (autoRenewalSchedulerStarted) return;
  autoRenewalSchedulerStarted = true;

  const run = async () => {
    try {
      const result = await autoRenewSellers();
      if (result.renewed > 0 || result.errors.length > 0) {
        console.log("[seller-auto-renewal]", result);
      }
    } catch (error) {
      console.error("[seller-auto-renewal] Error:", error);
    }
  };

  run();
  setInterval(run, 24 * 60 * 60 * 1000);
};

const paySellerDebt = async (id: string, payAll: boolean) => {
  const seller = await SellerRepository.findById(id);
  if (!seller) return null;

  const update: any = {
    $set: {
      saldo_pendiente: 0,
    },
    $unset: {
      fecha_solicitud_pago: "",
      fecha_pago_asignada: "",
    },
  };
  if (payAll) update.$set.deuda = 0;

  if (payAll) {
    await FinanceFluxRepository.markFinanceFluxAsPaid(id);
  }
  await SellerRepository.markSalesAsDeposited(id);
  await SimplePackageService.markSellerAccountingSimplePackagesDeposited(id);

  const updatedSeller = await SellerRepository.updateSeller(id, update);
  if (!updateSeller) {
    return;
    throw new Error(`Error al actualizar las deudas del vendedor ${id}`);
  }

  console.log(`Deuda pagada para el vendedor ${updatedSeller!.nombre}`);
  return updatedSeller;
};

const requestSellerPayment = async (
  id: string,
  file?: Express.Multer.File
) => {
  const seller = await SellerRepository.findById(id);
  if (!seller) {
    const error: any = new Error("Vendedor no encontrado");
    error.status = 404;
    throw error;
  }

  const currentQrUrl = String((seller as any).qr_pago_url || "").trim();
  if (!file && !currentQrUrl) {
    const error: any = new Error("Debes cargar un QR para solicitar el cobro");
    error.status = 400;
    throw error;
  }

  const update: any = {
    fecha_solicitud_pago: new Date(),
    fecha_pago_asignada: await assignPaymentDateWithinLimit(id),
  };

  if (file) {
    const safeOriginalName = String(file.originalname || "qr-pago.png")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(-80);
    const key = `seller-payment-qr/${id}/${Date.now()}-${safeOriginalName}`;
    update.qr_pago_url = await uploadFileToAws(
      file.buffer,
      key,
      file.mimetype || "image/png"
    );
    update.qr_pago_key = key;
  }

  const updatedSeller = await SellerRepository.updateSeller(id, update);
  return {
    seller: updatedSeller,
    fecha_pago_asignada: update.fecha_pago_asignada,
  };
};

const cancelSellerPaymentRequest = async (id: string) => {
  const seller = await SellerRepository.findById(id);
  if (!seller) {
    const error: any = new Error("Vendedor no encontrado");
    error.status = 404;
    throw error;
  }

  if (!seller.fecha_pago_asignada) {
    const error: any = new Error("El vendedor no tiene una solicitud de pago asignada");
    error.status = 400;
    throw error;
  }

  return await SellerRepository.updateSeller(id, {
    $unset: {
      fecha_solicitud_pago: "",
      fecha_pago_asignada: "",
    },
  } as any);
};

const declineSellerService = async (
  id: string,
  options?: {
    ignoreDeadline?: boolean;
    reason?: string;
    origin?: "seller" | "admin";
    motivo_principal?: string;
    motivo_principal_otro?: string;
    probabilidad_retorno?: string;
    omitir_motivo_principal?: boolean;
    omitir_probabilidad_retorno?: boolean;
  }
) => {
  const seller = await SellerRepository.findById(id);
  if (!seller) {
    const error: any = new Error("Vendedor no encontrado");
    error.status = 404;
    throw error;
  }

  if ((seller as any).declinacion_servicio_fecha) {
    return seller;
  }

  const vigencia = dayjs(seller.fecha_vigencia).endOf("day");
  if (!vigencia.isValid()) {
    const error: any = new Error("El vendedor no tiene una fecha de vigencia valida");
    error.status = 400;
    throw error;
  }

  if (!options?.ignoreDeadline) {
    const today = dayjs().startOf("day");
    const deadline = vigencia.subtract(5, "day").endOf("day");
    if (today.isAfter(deadline)) {
      const error: any = new Error("La declinacion solo esta habilitada hasta 5 dias antes de la vigencia");
      error.status = 400;
      throw error;
    }
  }

  return await SellerRepository.updateSeller(id, {
    declinacion_servicio_fecha: new Date(),
    declinacion_servicio_fecha_limite_retiro: vigencia.add(5, "day").toDate(),
    declinacion_servicio_origen: options?.origin || undefined,
    declinacion_servicio_motivo_principal: String(options?.motivo_principal || options?.reason || "").trim() || undefined,
    declinacion_servicio_motivo_principal_otro: String(options?.motivo_principal_otro || "").trim() || undefined,
    declinacion_servicio_probabilidad_retorno: String(options?.probabilidad_retorno || "").trim() || undefined,
    declinacion_servicio_omitir_motivo_principal: options?.omitir_motivo_principal === true,
    declinacion_servicio_omitir_probabilidad_retorno: options?.omitir_probabilidad_retorno === true,
    declinacion_servicio_retiro_realizado: false,
    declinacion_servicio_retiro_observaciones: "",
    declinacion_servicio_retiro_fecha: undefined,
  } as any);
};

const cancelSellerServiceDecline = async (id: string) => {
  const seller = await SellerRepository.findById(id);
  if (!seller) {
    const error: any = new Error("Vendedor no encontrado");
    error.status = 404;
    throw error;
  }

  return await SellerRepository.updateSeller(id, {
    $unset: {
      declinacion_servicio_fecha: "",
      declinacion_servicio_fecha_limite_retiro: "",
      declinacion_servicio_retiro_fecha: "",
      declinacion_servicio_origen: "",
      declinacion_servicio_motivo_principal: "",
      declinacion_servicio_motivo_principal_otro: "",
      declinacion_servicio_probabilidad_retorno: "",
      declinacion_servicio_omitir_motivo_principal: "",
      declinacion_servicio_omitir_probabilidad_retorno: "",
      declinacion_servicio_retiro_realizado: "",
      declinacion_servicio_retiro_observaciones: "",
    },
  } as any);
};

const getSellerDebts = async (sellerId: string) => {
  const sellerDebts = await SellerRepository.findDebtsBySeller(sellerId);
  return sellerDebts;
};

const createSellerRecoveryCharge = async (
  sellerId: string,
  payload: { monto?: unknown; concepto?: unknown; fecha?: unknown }
) => {
  const seller = await SellerRepository.findById(sellerId);
  if (!seller) {
    const error: any = new Error("Vendedor no encontrado");
    error.status = 404;
    throw error;
  }

  const monto = Number(payload?.monto ?? 0);
  if (!Number.isFinite(monto) || monto <= 0) {
    const error: any = new Error("El monto debe ser mayor a 0");
    error.status = 400;
    throw error;
  }

  const concepto = String(payload?.concepto || "").trim();
  if (!concepto) {
    const error: any = new Error("El concepto es obligatorio");
    error.status = 400;
    throw error;
  }

  const fecha = payload?.fecha ? new Date(String(payload.fecha)) : new Date();
  if (Number.isNaN(fecha.getTime())) {
    const error: any = new Error("La fecha no es valida");
    error.status = 400;
    throw error;
  }

  const charge = await saveFlux({
    tipo: "INGRESO",
    categoria: "RECUPERACION",
    concepto,
    monto: Number(monto.toFixed(2)),
    fecha,
    esDeuda: true,
    id_vendedor: new Types.ObjectId(sellerId),
    visible_en_flujo_general: false,
    clase_cobro: "RECUPERACION",
  });

  await SellerRepository.incrementDebt(sellerId, Number(monto.toFixed(2)));
  return charge;
};

const updateSellerSaldo = async (sellerId: any, addSaldo: number) => {
  const seller = await SellerRepository.findById(sellerId);
  if (!seller) throw new Error(`Seller with id ${sellerId} not found`);
  const newSaldo = (seller.saldo_pendiente || 0) + addSaldo;
  return await SellerRepository.updateSeller(sellerId, {
    saldo_pendiente: newSaldo,
  });
};

const getServicesSummary = async () => {
  const sellers = await SellerRepository.findAll();

  const resumen: Record<string, Record<string, number>> = {};

  // Comparación por día (evita que un vendedor “caduque” por la hora)
  const today = dayjs().startOf("day");

  for (const seller of sellers) {
    // ✅ NUEVO: validar vigencia del vendedor
    const vigencia = seller.fecha_vigencia ? dayjs(seller.fecha_vigencia).endOf("day") : null;

    // Si no tiene fecha_vigencia o ya venció, no cuenta en el resumen
    if (!vigencia || vigencia.isBefore(today)) continue;

    for (const pago of seller.pago_sucursales || []) {
      const start = pago.fecha_ingreso ? dayjs(pago.fecha_ingreso).startOf("day") : null;
      const end = pago.fecha_salida ? dayjs(pago.fecha_salida).endOf("day") : null;

      const fueraDeRango =
        (start && start.isAfter(today)) ||
        (end && end.isBefore(today));

      if (pago.activo === false || fueraDeRango) continue;

      const sucursal = isMeaningfulText(pago.sucursalName)
        ? String(pago.sucursalName).trim()
        : "Sin sucursal";

      if (!resumen[sucursal]) {
        resumen[sucursal] = {
          Almacenamiento: 0,
          Exhibición: 0,
          "Entregas Simples": 0,
          Delivery: 0,
          TOTAL: 0,
        };
      }

      const montoAlmacenamiento = pago.alquiler || 0;
      const montoExhibicion = pago.exhibicion || 0;
      const montoEntrega = pago.entrega_simple || 0;
      const montoDelivery = 0;

      resumen[sucursal].Almacenamiento += montoAlmacenamiento;
      resumen[sucursal].Exhibición += montoExhibicion;
      resumen[sucursal]["Entregas Simples"] += montoEntrega;
      resumen[sucursal].Delivery += montoDelivery;

      const totalSucursal =
        montoAlmacenamiento + montoExhibicion + montoEntrega + montoDelivery;

      resumen[sucursal].TOTAL += totalSucursal;

      if (!resumen.TOTAL) {
        resumen.TOTAL = {
          Almacenamiento: 0,
          Exhibición: 0,
          "Entregas Simples": 0,
          Delivery: 0,
          TOTAL: 0,
        };
      }

      resumen.TOTAL.Almacenamiento += montoAlmacenamiento;
      resumen.TOTAL.Exhibición += montoExhibicion;
      resumen.TOTAL["Entregas Simples"] += montoEntrega;
      resumen.TOTAL.Delivery += montoDelivery;
      resumen.TOTAL.TOTAL += totalSucursal;
    }
  }

  return resumen;
};

const getRenewalMonthlyPaymentSummary = async () => {
  const sellers = await SellerRepository.findAll();
  const sellersToRenew = sellers.filter(
    (seller: any) =>
      getSellerLifecycleStatus(
        seller?.fecha_vigencia,
        seller?.declinacion_servicio_fecha
      ) === "debe_renovar"
  );

  return {
    sellers_to_renew: sellersToRenew.length,
    monthly_payment_total: Number(
      sellersToRenew
        .reduce((total, seller) => total + calcPagoMensual(seller), 0)
        .toFixed(2)
    ),
  };
};

const getClientsStatusList = async () => {
  const sellers = await SellerRepository.findAllForClientStatus();
  const today = dayjs().startOf("day");

  const rows: any[] = [];

  for (const seller of sellers as any[]) {
    const vigencia = seller.fecha_vigencia
      ? dayjs(seller.fecha_vigencia).endOf("day")
      : null;
    const vendedorActivo = !!vigencia && !vigencia.isBefore(today);

    const pagos = Array.isArray(seller.pago_sucursales) ? seller.pago_sucursales : [];

    for (const pago of pagos) {
      const start = pago?.fecha_ingreso ? dayjs(pago.fecha_ingreso).startOf("day") : null;
      const end = pago?.fecha_salida ? dayjs(pago.fecha_salida).endOf("day") : null;

      const fueraDeRango =
        (start && start.isAfter(today)) ||
        (end && end.isBefore(today));

      const activoSucursal = vendedorActivo && pago?.activo !== false && !fueraDeRango;

      rows.push({
        id_vendedor: String(seller._id || ""),
        vendedor: `${seller.nombre || ""} ${seller.apellido || ""}`.trim(),
        mail: seller.mail || "",
        telefono: seller.telefono || "",
        fecha_vigencia: seller.fecha_vigencia || null,
        id_sucursal: pago?.id_sucursal ? String(pago.id_sucursal) : "",
        sucursal: isMeaningfulText(pago?.sucursalName) ? String(pago.sucursalName).trim() : "",
        fecha_ingreso: pago?.fecha_ingreso || null,
        fecha_salida: pago?.fecha_salida || null,
        activo: !!activoSucursal,
      });
    }
  }

  return rows;
};


const getSellerPaymentProofs = async (sellerId: string) => {
  try {
    const comprobantes =
      PaymentProofService.getComprobantesByVendedor(sellerId);

    return comprobantes;
  } catch (error) {
    console.error("Error en getSellerPaymentProofs:", error);
    throw error;
  }
};

const getSimplePackageClientsList = async () => {
  const sellers = await SellerRepository.findSimplePackageClients();

  return await Promise.all(
    (sellers || []).map(async (seller: any) => {
      const branches = Array.isArray(seller?.pago_sucursales)
        ? await resolveSellerBranches(seller.pago_sucursales)
        : [];
      const simplePackageBranches = branches.filter(
        (branch: any) => Number(branch?.entrega_simple ?? 0) > 0
      );

      return {
        sellerId: String(seller?._id || ""),
        sellerName: `${String(seller?.nombre || "").trim()} ${String(seller?.apellido || "").trim()}`.trim(),
        sellerBrand: String(seller?.marca || "").trim(),
        sellerDisplayName:
          [String(seller?.marca || "").trim(), `${String(seller?.nombre || "").trim()} ${String(seller?.apellido || "").trim()}`.trim()]
            .filter(Boolean)
            .join(" - ") || "Vendedor",
        phone: String(seller?.telefono || "").trim(),
        email: String(seller?.mail || "").trim(),
        fechaVigencia: seller?.fecha_vigencia || null,
        fechaSolicitudPago: seller?.fecha_solicitud_pago || null,
        fechaPagoAsignada: seller?.fecha_pago_asignada || null,
        saldoPendiente: Number(seller?.saldo_pendiente || 0),
        deuda: Number(seller?.deuda || 0),
        emiteFactura: seller?.emite_factura === true,
        simplePackageBranchCount: simplePackageBranches.length,
        totalEntregaSimple: Number(
          simplePackageBranches.reduce(
            (sum: number, branch: any) => sum + Number(branch?.entrega_simple || 0),
            0
          ).toFixed(2)
        ),
        branches: simplePackageBranches.map((branch: any) => ({
          branchId: String(branch?.id_sucursal || ""),
          branchName: String(branch?.sucursalName || "Sucursal"),
          entregaSimple: Number(branch?.entrega_simple || 0),
          activo: branch?.activo !== false,
          fechaIngreso: branch?.fecha_ingreso || null,
          fechaSalida: branch?.fecha_salida || null,
          comentario: String(branch?.comentario || "").trim(),
        })),
      };
    })
  );
};

const getPaymentRequestClientsSinceJuly2026 = async () => {
  const from = moment.tz("2026-07-01 00:00:00", PAYMENT_TZ).toDate();
  const to = moment.tz(PAYMENT_TZ).endOf("day").toDate();
  const proofs = await PaymentProofRepository.findByDateRange({ from, to });
  const grouped = new Map<
    string,
    {
      sellerId: string;
      sellerName: string;
      proofCount: number;
      proofs: Array<{
        paymentProofId: string;
        fechaEmision: Date | null;
        fecha: string;
        hora: string;
        metodoPago: string;
        pdfUrl: string;
      }>;
    }
  >();

  for (const proof of proofs || []) {
    const sellerData: any = proof?.vendedor || {};
    const sellerId = String(sellerData?._id || proof?.vendedor || "").trim();
    const sellerName = `${String(sellerData?.nombre || "").trim()} ${String(sellerData?.apellido || "").trim()}`.trim() || "Vendedor";
    const issuedAt = (proof as any)?.fecha_emision || (proof as any)?.createdAt || null;
    const current = grouped.get(sellerId) || {
      sellerId,
      sellerName,
      proofCount: 0,
      proofs: [],
    };

    current.proofCount += 1;
    current.proofs.push({
      paymentProofId: String((proof as any)?._id || "").trim(),
      fechaEmision: issuedAt,
      fecha: issuedAt ? moment.tz(issuedAt, PAYMENT_TZ).format("YYYY-MM-DD") : "",
      hora: issuedAt ? moment.tz(issuedAt, PAYMENT_TZ).format("HH:mm:ss") : "",
      metodoPago: String((proof as any)?.metodo_pago || "").trim() || "No registrado",
      pdfUrl: String((proof as any)?.comprobante_entrada_pdf || "").trim(),
    });
    grouped.set(sellerId, current);
  }

  const summaryRows = Array.from(grouped.values())
    .map((item) => ({
      sellerId: item.sellerId,
      sellerName: item.sellerName,
      proofCount: item.proofCount,
    }))
    .sort((a, b) => b.proofCount - a.proofCount || a.sellerName.localeCompare(b.sellerName, "es"));

  const detailRows = Array.from(grouped.values())
    .flatMap((item) =>
      item.proofs.map((proof, index) => ({
        sellerId: item.sellerId,
        sellerName: item.sellerName,
        proofCountForSeller: item.proofCount,
        proofSequenceForSeller: index + 1,
        paymentProofId: proof.paymentProofId,
        fechaEmision: proof.fechaEmision,
        fecha: proof.fecha,
        hora: proof.hora,
        metodoPago: proof.metodoPago,
        pdfUrl: proof.pdfUrl,
      }))
    )
    .sort((a, b) => {
      const sellerCompare = a.sellerName.localeCompare(b.sellerName, "es");
      if (sellerCompare !== 0) return sellerCompare;
      return String(a.fechaEmision || "").localeCompare(String(b.fechaEmision || ""));
    });

  return {
    source: "payment_proofs",
    dateRange: {
      from: "2026-07-01",
      to: moment.tz(PAYMENT_TZ).format("YYYY-MM-DD"),
    },
    totalSellers: summaryRows.length,
    totalProofs: detailRows.length,
    summaryRows,
    detailRows,
  };
};

const generatePaymentRequestClientsSinceJuly2026Workbook = async () => {
  const report = await getPaymentRequestClientsSinceJuly2026();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Codex";
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet("Resumen");
  summarySheet.columns = [
    { header: "sellerId", key: "sellerId", width: 28 },
    { header: "sellerName", key: "sellerName", width: 36 },
    { header: "proofCount", key: "proofCount", width: 16 },
  ];
  summarySheet.addRows(report.summaryRows);
  summarySheet.getRow(1).font = { bold: true };
  summarySheet.views = [{ state: "frozen", ySplit: 1 }];
  summarySheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, report.summaryRows.length + 1), column: summarySheet.columns.length },
  };

  const detailSheet = workbook.addWorksheet("Detalle");
  detailSheet.columns = [
    { header: "sellerId", key: "sellerId", width: 28 },
    { header: "sellerName", key: "sellerName", width: 36 },
    { header: "proofCountForSeller", key: "proofCountForSeller", width: 18 },
    { header: "proofSequenceForSeller", key: "proofSequenceForSeller", width: 18 },
    { header: "paymentProofId", key: "paymentProofId", width: 28 },
    { header: "fecha", key: "fecha", width: 14 },
    { header: "hora", key: "hora", width: 12 },
    { header: "metodoPago", key: "metodoPago", width: 16 },
    { header: "pdfUrl", key: "pdfUrl", width: 80 },
  ];
  detailSheet.addRows(report.detailRows);
  detailSheet.getRow(1).font = { bold: true };
  detailSheet.views = [{ state: "frozen", ySplit: 1 }];
  detailSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, report.detailRows.length + 1), column: detailSheet.columns.length },
  };

  const buffer = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(buffer as ArrayBuffer),
    filename: `seller_payment_proofs_since_2026-07-01_${report.dateRange.to}.xlsx`,
    report,
  };
};

const getSellerDashboard = async (sellerId: string, options?: { months?: number; sucursalIds?: string[] }) => {
  const seller = await SellerRepository.findById(sellerId);
  if (!seller) {
    throw new Error("Vendedor no encontrado");
  }

  const availableBranches = await resolveSellerBranches((seller as any)?.pago_sucursales || []);
  const branchNameById = new Map(
    availableBranches.map((branch: any) => [String(branch?.id_sucursal || ""), String(branch?.sucursalName || "Sucursal")])
  );
  const availableBranchIds = availableBranches
    .map((branch: any) => String(branch?.id_sucursal || "").trim())
    .filter(Boolean);
  const selectedBranchIds = Array.from(
    new Set(
      (options?.sucursalIds || [])
        .map((branchId) => String(branchId || "").trim())
        .filter((branchId) => availableBranchIds.includes(branchId))
    )
  );
  const branchFilterSet = new Set(selectedBranchIds);
  const shouldFilterBranches = branchFilterSet.size > 0 && branchFilterSet.size < availableBranchIds.length;
  const isBranchAllowed = (branchId: string) => !shouldFilterBranches || branchFilterSet.has(branchId);
  const resolveBranchId = (...values: any[]) => {
    for (const value of values) {
      const branchId = String((value as any)?._id || value || "").trim();
      if (branchId) return branchId;
    }
    return "";
  };

  const months = Math.max(1, Math.min(12, Number(options?.months || 6)));
  const startDate = dayjs().startOf("month").subtract(months - 1, "month").toDate();
  const endDate = dayjs().endOf("month").toDate();
  const monthKeys = Array.from({ length: months }, (_, index) =>
    dayjs(startDate).add(index, "month").format("YYYY-MM")
  );

  const sales = await SaleService.getRawSalesBySellerId(sellerId);
  const internalRows = (sales || []).filter((sale: any) => {
    const date = sale?.pedido?.fecha_pedido ? new Date(sale.pedido.fecha_pedido) : null;
    return date && date >= startDate && date <= endDate;
  });

  const catalogOrders = await PedidoModel.find({
    origen_pedido: "catalogo",
    fecha_pedido: { $gte: startDate, $lte: endDate },
    "productos_temporales.id_vendedor": new Types.ObjectId(sellerId)
  })
    .select("fecha_pedido lugar_origen productos_temporales")
    .lean();

  const monthlyMap = new Map<string, { internalRevenue: number; catalogRevenue: number; units: number }>();
  monthKeys.forEach((key) => monthlyMap.set(key, { internalRevenue: 0, catalogRevenue: 0, units: 0 }));

  const productMap = new Map<string, { productName: string; units: number; revenue: number; channels: Set<string> }>();
  const branchMap = new Map<string, { branchId: string; branchName: string; revenue: number; units: number }>();

  let internalRevenue = 0;
  let catalogRevenue = 0;
  let internalUnits = 0;
  let catalogUnits = 0;

  for (const sale of internalRows as any[]) {
    const resolvedBranchId = resolveBranchId(
      sale?.sucursal,
      sale?.id_sucursal,
      sale?.sucursalId,
      sale?.idSucursal,
      sale?.pedido?.sucursal,
      sale?.pedido?.id_sucursal
    );
    if (shouldFilterBranches && !resolvedBranchId) continue;
    if (resolvedBranchId && !isBranchAllowed(resolvedBranchId)) continue;

    const quantity = Math.max(0, Number(sale?.cantidad || 0));
    const revenue = roundMoney(quantity * Number(sale?.precio_unitario || 0));
    const date = sale?.pedido?.fecha_pedido ? dayjs(sale.pedido.fecha_pedido) : null;
    const monthKey = date?.isValid() ? date.format("YYYY-MM") : null;
    if (monthKey && monthlyMap.has(monthKey)) {
      const row = monthlyMap.get(monthKey)!;
      row.internalRevenue += revenue;
      row.units += quantity;
    }
    internalRevenue += revenue;
    internalUnits += quantity;

    const productName = String(sale?.producto?.nombre_producto || sale?.nombre_variante || "Producto");
    const productKey = `${String(sale?.producto?._id || sale?._id || productName)}::internal`;
    const productRow = productMap.get(productKey) || {
      productName,
      units: 0,
      revenue: 0,
      channels: new Set<string>()
    };
    productRow.units += quantity;
    productRow.revenue += revenue;
    productRow.channels.add("interno");
    productMap.set(productKey, productRow);

    const branchLabel = String(
      branchNameById.get(resolvedBranchId) ||
        (sale?.pedido as any)?.sucursal_name ||
        (sale?.pedido as any)?.sucursal?.nombre ||
        resolvedBranchId ||
        "Sin sucursal"
    );
    const branchKey = resolvedBranchId || branchLabel;
    const branchRow =
      branchMap.get(branchKey) || { branchId: resolvedBranchId || branchKey, branchName: branchLabel, revenue: 0, units: 0 };
    branchRow.revenue += revenue;
    branchRow.units += quantity;
    branchMap.set(branchKey, branchRow);
  }

  for (const order of catalogOrders as any[]) {
    const resolvedBranchId = resolveBranchId(order?.lugar_origen, order?.sucursal, order?.id_sucursal);
    if (shouldFilterBranches && !resolvedBranchId) continue;
    if (resolvedBranchId && !isBranchAllowed(resolvedBranchId)) continue;

    const date = order?.fecha_pedido ? dayjs(order.fecha_pedido) : null;
    const monthKey = date?.isValid() ? date.format("YYYY-MM") : null;
    const branchLabel = String(
      branchNameById.get(resolvedBranchId) ||
        order?.lugar_origen_name ||
        order?.sucursal_name ||
        (resolvedBranchId ? "Sucursal" : "Sin sucursal")
    );
    const branchKey = resolvedBranchId || branchLabel;
    const branchRow =
      branchMap.get(branchKey) || { branchId: resolvedBranchId || branchKey, branchName: branchLabel, revenue: 0, units: 0 };

    for (const item of Array.isArray(order?.productos_temporales) ? order.productos_temporales : []) {
      if (String(item?.id_vendedor || "") !== sellerId) continue;
      const quantity = Math.max(0, Number(item?.cantidad || 0));
      const revenue = roundMoney(quantity * Number(item?.precio_unitario || 0));
      if (monthKey && monthlyMap.has(monthKey)) {
        const row = monthlyMap.get(monthKey)!;
        row.catalogRevenue += revenue;
        row.units += quantity;
      }
      catalogRevenue += revenue;
      catalogUnits += quantity;

      const productName = String(item?.producto || "Producto catalogo");
      const productKey = `${productName}::catalogo`;
      const productRow = productMap.get(productKey) || {
        productName,
        units: 0,
        revenue: 0,
        channels: new Set<string>()
      };
      productRow.units += quantity;
      productRow.revenue += revenue;
      productRow.channels.add("catalogo");
      productMap.set(productKey, productRow);

      branchRow.revenue += revenue;
      branchRow.units += quantity;
    }
    branchMap.set(branchKey, branchRow);
  }

  const activePromotions = await ProductPromotionModel.find({
    id_vendedor: sellerId,
    estado: "active",
    fecha_inicio: { $lte: new Date() },
    fecha_fin: { $gte: new Date() }
  })
    .sort({ fecha_fin: 1 })
    .limit(8)
    .lean();

  const productsById = activePromotions.length
    ? await ProductoModel.find({
        _id: {
          $in: activePromotions
            .map((promotion: any) => promotion?.id_producto)
            .filter(Boolean)
        }
      })
        .select("nombre_producto")
        .lean()
    : [];
  const productNameById = new Map(
    productsById.map((product: any) => [String(product._id), String(product.nombre_producto || "Producto")])
  );

  const monthlySeries = monthKeys.map((key) => {
    const row = monthlyMap.get(key)!;
    return {
      month: key,
      internalRevenue: roundMoney(row.internalRevenue),
      catalogRevenue: roundMoney(row.catalogRevenue),
      totalRevenue: roundMoney(row.internalRevenue + row.catalogRevenue),
      units: row.units
    };
  });

  const totalRevenue = roundMoney(internalRevenue + catalogRevenue);
  const totalUnits = internalUnits + catalogUnits;

  return {
    sellerId,
    sellerName: `${String((seller as any)?.nombre || "").trim()} ${String((seller as any)?.apellido || "").trim()}`.trim(),
    range: {
      from: startDate,
      to: endDate,
      months
    },
    totals: {
      totalRevenue,
      totalUnits,
      ticketAverage: totalUnits > 0 ? roundMoney(totalRevenue / totalUnits) : 0,
      internalRevenue: roundMoney(internalRevenue),
      catalogRevenue: roundMoney(catalogRevenue),
      internalUnits,
      catalogUnits
    },
    monthlySeries,
    topProducts: Array.from(productMap.values())
      .sort((left, right) => right.revenue - left.revenue)
      .slice(0, 6)
      .map((row) => ({
        productName: row.productName,
        units: row.units,
        revenue: roundMoney(row.revenue),
        channels: Array.from(row.channels)
      })),
    channelBreakdown: [
      { channel: "interno", revenue: roundMoney(internalRevenue), units: internalUnits },
      { channel: "catalogo", revenue: roundMoney(catalogRevenue), units: catalogUnits }
    ],
    branchBreakdown: Array.from(branchMap.values())
      .sort((left, right) => right.revenue - left.revenue)
      .slice(0, 6)
      .map((row) => ({
        branchId: row.branchId,
        branchName: row.branchName,
        revenue: roundMoney(row.revenue),
        units: row.units
      })),
    availableBranches: availableBranches.map((branch: any) => ({
      id: String(branch?.id_sucursal || ""),
      name: String(branch?.sucursalName || "Sucursal"),
      active: branch?.activo !== false,
    })),
    activePromotions: activePromotions.map((promotion: any) => ({
      id: String(promotion._id),
      productName: productNameById.get(String(promotion.id_producto)) || "Producto",
      variantKey: String(promotion.variantKey || ""),
      scope: String(promotion.scope || ""),
      title: String(promotion.titulo || "").trim(),
      endsAt: promotion.fecha_fin,
      simplePrice:
        promotion.precio_simple === undefined || promotion.precio_simple === null
          ? null
          : roundMoney(Number(promotion.precio_simple)),
      tiers: Array.isArray(promotion.escalas) ? promotion.escalas : []
    }))
  };
};

export const SellerService = {
  getAllSellers,
  getSellerMetrics,
  getSellersSummary,
  getSellerAlerts,
  getAllSellersBasic,
  getSeller,
  registerSeller,
  updateSeller,
  renewSeller: renewSellerWithMonths,
  autoRenewSellers,
  startAutoRenewalScheduler,
  paySellerDebt,
  requestSellerPayment,
  cancelSellerPaymentRequest,
  getSellerPaymentLimitSummary,
  updateSellerPaymentLimit,
  declineSellerService,
  cancelSellerServiceDecline,
  createSellerRecoveryCharge,
  getSellerDebts,
  updateSellerSaldo,
  getServicesSummary,
  getRenewalMonthlyPaymentSummary,
  getClientsStatusList,
  getSellerPaymentProofs,
  getSimplePackageClientsList,
  getPaymentRequestClientsSinceJuly2026,
  generatePaymentRequestClientsSinceJuly2026Workbook,
  getSellerDashboard,
};
