import { IVentaExterna } from "../entities/IVentaExterna";
import { ExternalSaleRepository } from "../repositories/external.repository";
import { SimplePackageRepository } from "../repositories/simplePackage.repository";
import { SucursalRepository } from "../repositories/sucursal.repository";
import { sendTemplateMessage } from "../api/whatsapp/whatsapp";
import { READY_FOR_PICKUP_STATUS } from "../utils/branchTransferStatus";

type SendAttempt = {
  type: "seller" | "buyer";
  template?: string;
  orderId?: string;
  guide?: string;
  phone?: string;
  success: boolean;
  skipped?: boolean;
  reason?: string;
  status?: number;
  response?: any;
};

const DEFAULT_BUYER_PICKUP_TEMPLATE = "recojo_de_sucursal";
const DEFAULT_EXTERNAL_PICKUP_TEMPLATE = "order_pedido";
const DEFAULT_SELLER_TEMPLATE = "paquetes_entregados_sucursal";
const GUIDE_WHATSAPP_MESSAGES_DISABLED = process.env.W_DISABLE_GUIDE_WHATSAPP_MESSAGES !== undefined;

const logGuideWhatsapp = (context: string, event: string, payload?: Record<string, any>) => {
  if (process.env.NODE_ENV !== "production") {
    console.log(`[${context}] ${event}`, payload || {});
  }
};

const BRANCH_LOCATION_LINKS = [
  {
    matches: ["cocha", "cochabamba"],
    url: "https://maps.app.goo.gl/FY8Vq7GXRhqFfTkd6?g_st=aw",
    buttonValue: "FY8Vq7GXRhqFfTkd6",
  },
  {
    matches: ["el alto", "alto"],
    url: "https://maps.app.goo.gl/duiU5jLPo6T8qKKB7?g_st=aw",
    buttonValue: "duiU5jLPo6T8qKKB7",
  },
  {
    matches: ["zona sur", "sur"],
    url: "https://maps.app.goo.gl/1hVSnso3suMxmfcP6?g_st=aw",
    buttonValue: "1hVSnso3suMxmfcP6",
  },
  {
    matches: ["santa", "santa cruz"],
    url: "https://maps.app.goo.gl/FbnHrTAK4D7EBwmL9?g_st=aw",
    buttonValue: "FbnHrTAK4D7EBwmL9",
  },
  {
    matches: ["el prado", "prado"],
    url: "https://maps.app.goo.gl/Yc3QL4FdZXyz2qqp7?g_st=aw",
    buttonValue: "Yc3QL4FdZXyz2qqp7",
  },
];

const toTrimmed = (value: unknown) => String(value ?? "").trim();
const sanitizeTemplateText = (value: unknown) =>
  toTrimmed(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ");
const templateParam = (value: unknown) => ({ type: "text" as const, text: sanitizeTemplateText(value) });

const normalizeWhatsAppPhone = (value: unknown): string => {
  const raw = toTrimmed(value);
  if (!raw) return "";

  const hasPlus = raw.startsWith("+");
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";

  if (hasPlus) return digits;
  if (digits.length === 8) return `591${digits}`;
  return digits;
};

const normalizeName = (value: unknown): string =>
  toTrimmed(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");

const getBranchName = (value: any, fallback = "") =>
  toTrimmed(value?.nombre ?? fallback);

const getOriginName = (row: any) =>
  getBranchName(row?.origen_sucursal, getBranchName(row?.sucursal, "la sucursal de origen"));

const getDestinationName = (row: any) =>
  getBranchName(row?.destino_sucursal, toTrimmed(row?.lugar_entrega) || "la sucursal de destino");

const getBranchId = (value: any): string => toTrimmed(value?._id ?? value);
const getOriginId = (row: any) => getBranchId(row?.origen_sucursal) || getBranchId(row?.sucursal);
const getDestinationId = (row: any) => getBranchId(row?.destino_sucursal) || getBranchId(row?.sucursal);
const isSameBranchDelivery = (row: any) => {
  const originId = getOriginId(row);
  const destinationId = getDestinationId(row);
  if (originId && destinationId) return originId === destinationId;
  return normalizeName(getOriginName(row)) === normalizeName(getDestinationName(row));
};

const getGuide = (row: any) => toTrimmed(row?.numero_guia);

const sameExternalSellerIdentity = (left: any, right: any) => {
  const leftCarnet = toTrimmed(left?.carnet_vendedor);
  const rightCarnet = toTrimmed(right?.carnet_vendedor);
  if (leftCarnet && rightCarnet) return leftCarnet === rightCarnet;

  const leftPhone = normalizeWhatsAppPhone(left?.telefono_vendedor);
  const rightPhone = normalizeWhatsAppPhone(right?.telefono_vendedor);
  if (leftPhone && rightPhone) return leftPhone === rightPhone;

  const leftName = normalizeName(left?.vendedor);
  const rightName = normalizeName(right?.vendedor);
  return Boolean(leftName && rightName && leftName === rightName);
};

const getBranchLocationButtonValue = (branchName: string) => {
  const normalized = normalizeName(branchName);
  const matchedValue = BRANCH_LOCATION_LINKS.find((entry) =>
    entry.matches.some((match) => normalized.includes(normalizeName(match)))
  )?.buttonValue;

  if (matchedValue) return matchedValue;

  return toTrimmed(process.env.W_DEFAULT_BRANCH_LOCATION_BUTTON_VALUE) || BRANCH_LOCATION_LINKS[0].buttonValue;
};

const getBranchLocationUrl = (branchName: string) => {
  const normalized = normalizeName(branchName);
  const matchedUrl = BRANCH_LOCATION_LINKS.find((entry) =>
    entry.matches.some((match) => normalized.includes(normalizeName(match)))
  )?.url;
  return matchedUrl || toTrimmed(process.env.W_DEFAULT_BRANCH_LOCATION_URL) || BRANCH_LOCATION_LINKS[0].url;
};

const isExternalWithLatePickupFee = (row: any) =>
  row?.is_external === true && Number.isFinite(Number(row?.external_pricing_snapshot?.weekly_fee));

const formatAmount = (value: unknown) => {
  const amount = Math.max(0, Number(value) || 0);
  return String(Math.round(amount * 100) / 100);
};

const getBuyerPickupAmount = (row: any) =>
  Number(row?.precio_paquete || 0) +
  Number(row?.precio_entre_sucursal ?? row?.cargo_delivery ?? 0) -
  Number(row?.monto_paga_vendedor ?? row?.amortizacion_vendedor ?? 0);

const getBranchPickupSchedule = (branch: any) => {
  const legacyWeekdaysOpen = toTrimmed(branch?.delivery_cutoff_weekdays_registration_time);
  const legacyWeekdaysClose = toTrimmed(branch?.delivery_cutoff_weekdays_closing_time);
  const legacySaturdayOpen = toTrimmed(branch?.delivery_cutoff_saturday_registration_time);
  const legacySaturdayClose = toTrimmed(branch?.delivery_cutoff_saturday_closing_time);

  return {
    weekdaysOpen: toTrimmed(branch?.pickup_schedule_weekdays_open_time) || legacyWeekdaysOpen,
    weekdaysClose: toTrimmed(branch?.pickup_schedule_weekdays_close_time) || legacyWeekdaysClose,
    saturdayOpen: toTrimmed(branch?.pickup_schedule_saturday_open_time) || legacySaturdayOpen,
    saturdayClose: toTrimmed(branch?.pickup_schedule_saturday_close_time) || legacySaturdayClose,
  };
};

const formatPickupHours = (openTime: string, closeTime: string) => {
  if (!openTime && !closeTime) return "No definido";
  if (!openTime) return closeTime;
  if (!closeTime) return openTime;
  return `${openTime} - ${closeTime}`;
};

const resolvePickupBranch = async (row: any) => {
  const branchId =
    getBranchId(row?.destino_sucursal) ||
    getBranchId(row?.sucursal) ||
    getBranchId(row?.origen_sucursal);

  if (branchId) {
    try {
      const branch = await SucursalRepository.getSucursalByID(branchId);
      if (branch) return branch as any;
    } catch (error) {
      logGuideWhatsapp("guide-whatsapp", "branch-resolve:error", {
        branchId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return row?.destino_sucursal || row?.sucursal || row?.origen_sucursal || {};
};

const buildBuyerBodyData = async (row: any) => {
  const branch = await resolvePickupBranch(row);
  const destinationName = getBranchName(branch, getDestinationName(row));
  const schedule = getBranchPickupSchedule(branch);

  return {
    destinationName,
    locationUrl: getBranchLocationUrl(destinationName),
    weekdaysHours: formatPickupHours(schedule.weekdaysOpen, schedule.weekdaysClose),
    saturdayHours: formatPickupHours(schedule.saturdayOpen, schedule.saturdayClose),
  };
};

const compactGuideList = (rows: any[]) =>
  rows
    .map((row, index) => `${index + 1}. ${getGuide(row)}`)
    .join(" | ");

const sendBuyerTemplate = async (row: any): Promise<SendAttempt> => {
  const phone = normalizeWhatsAppPhone(row?.telefono_comprador);
  const guide = getGuide(row);
  const buyerName = toTrimmed(row?.comprador) || "cliente";
  const usesFeeTemplate = isExternalWithLatePickupFee(row);
  const templateName = usesFeeTemplate
    ? toTrimmed(process.env.W_EXTERNAL_BUYER_PICKUP_TEMPLATE_NAME) || DEFAULT_EXTERNAL_PICKUP_TEMPLATE
    : toTrimmed(process.env.W_BUYER_PICKUP_TEMPLATE_NAME) || DEFAULT_BUYER_PICKUP_TEMPLATE;
  const languageCode = toTrimmed(process.env.W_GUIDE_TEMPLATE_LANGUAGE) || "es";
  const bodyData = await buildBuyerBodyData(row);
  const locationButtonValue = getBranchLocationButtonValue(bodyData.destinationName);

  logGuideWhatsapp("guide-whatsapp", "buyer-template:prepare", {
    orderId: String(row?._id || ""),
    guide,
    phone,
    templateName,
    destinationName: bodyData.destinationName,
  });

  if (!phone) {
    logGuideWhatsapp("guide-whatsapp", "buyer-template:skip", {
      orderId: String(row?._id || ""),
      guide,
      reason: "Telefono del comprador no registrado",
    });
    return {
      type: "buyer",
      template: templateName,
      orderId: String(row?._id || ""),
      guide,
      phone: row?.telefono_comprador,
      success: false,
      skipped: true,
      reason: "Telefono del comprador no registrado",
    };
  }

  try {
    const bodyParameters = [
      templateParam(buyerName),
      templateParam(bodyData.destinationName),
      templateParam(bodyData.weekdaysHours),
      templateParam(bodyData.saturdayHours),
      templateParam(guide),
    ];
    if (usesFeeTemplate) {
      bodyParameters.push(
        templateParam(formatAmount(getBuyerPickupAmount(row))),
        templateParam(formatAmount(row?.external_pricing_snapshot?.weekly_fee)),
        templateParam(bodyData.locationUrl)
      );
    }
    const response = await sendTemplateMessage({
      phone,
      templateName,
      languageCode,
      components: [
        { type: "body", parameters: bodyParameters },
        ...(!usesFeeTemplate && locationButtonValue
          ? [{ type: "button" as const, sub_type: "url" as const, index: "0", parameters: [templateParam(locationButtonValue)] }]
          : []),
        ...(guide
          ? [{ type: "button" as const, sub_type: "url" as const, index: "1", parameters: [templateParam(guide)] }]
          : []),
      ],
    });

    logGuideWhatsapp("guide-whatsapp", "buyer-template:result", {
      orderId: String(row?._id || ""),
      guide,
      phone,
      templateName,
      success: response.success,
      status: response.status,
      response: response.data,
    });

    return {
      type: "buyer",
      template: templateName,
      orderId: String(row?._id || ""),
      guide,
      phone,
      success: response.success,
      status: response.status,
      response: response.data,
      reason: response.success ? undefined : "WhatsApp API rechazo el mensaje",
    };
  } catch (error: any) {
    logGuideWhatsapp("guide-whatsapp", "buyer-template:error", {
      orderId: String(row?._id || ""),
      guide,
      phone,
      templateName,
      error: error?.message || String(error),
    });
    return {
      type: "buyer",
      template: templateName,
      orderId: String(row?._id || ""),
      guide,
      phone,
      success: false,
      reason: error?.message || "No se pudo enviar el mensaje al comprador",
    };
  }
};

const sendSellerTemplate = async (rows: any[]): Promise<SendAttempt> => {
  const firstSeller = rows.find((row) => normalizeWhatsAppPhone(row?.telefono_vendedor)) || rows[0];
  const sellerName = toTrimmed(firstSeller?.vendedor) || "vendedor";
  const originName = getOriginName(firstSeller);
  const phone = normalizeWhatsAppPhone(firstSeller?.telefono_vendedor);
  const templateName = toTrimmed(process.env.W_SELLER_PACKAGES_TEMPLATE_NAME) || DEFAULT_SELLER_TEMPLATE;
  const languageCode = toTrimmed(process.env.W_GUIDE_TEMPLATE_LANGUAGE) || "es";
  const guideList = compactGuideList(rows);

  logGuideWhatsapp("guide-whatsapp", "seller-template:prepare", {
    rowsCount: rows.length,
    phone,
    templateName,
    guideList,
  });

  if (!phone) {
    logGuideWhatsapp("guide-whatsapp", "seller-template:skip", {
      rowsCount: rows.length,
      reason: "Telefono del vendedor no registrado",
    });
    return {
      type: "seller",
      template: templateName,
      phone: firstSeller?.telefono_vendedor,
      success: false,
      skipped: true,
      reason: "Telefono del vendedor no registrado",
    };
  }

  try {
    const bodyParameters = [
      templateParam(sellerName),
      templateParam(originName),
      templateParam(guideList),
    ];

    const response = await sendTemplateMessage({
      phone,
      templateName,
      languageCode,
      bodyParameters,
    });

    logGuideWhatsapp("guide-whatsapp", "seller-template:result", {
      rowsCount: rows.length,
      phone,
      templateName,
      success: response.success,
      status: response.status,
      response: response.data,
    });

    return {
      type: "seller",
      template: templateName,
      phone,
      success: response.success,
      status: response.status,
      response: response.data,
      reason: response.success ? undefined : "WhatsApp API rechazo el mensaje",
    };
  } catch (error: any) {
    logGuideWhatsapp("guide-whatsapp", "seller-template:error", {
      rowsCount: rows.length,
      phone,
      templateName,
      error: error?.message || String(error),
    });
    return {
      type: "seller",
      template: templateName,
      phone,
      success: false,
      reason: error?.message || "No se pudo enviar el mensaje al vendedor",
    };
  }
};

const canSendBuyerNow = (row: any) => {
  if (isSameBranchDelivery(row)) return true;
  return toTrimmed(row?.estado_pedido) === READY_FOR_PICKUP_STATUS;
};

const ensureGuides = (rows: any[]) => {
  const missingGuide = rows.filter((row) => !getGuide(row));
  if (missingGuide.length) {
    throw new Error("Todos los pedidos deben tener numero de guia antes de enviar WhatsApp");
  }
};

const sendForRows = async (
  rows: any[],
  options: { includeSeller?: boolean; includeBuyer?: boolean; buyerMode?: "auto" | "force"; sellerRows?: any[] } = {}
) => {
  // Courier destinations never receive guide or pickup messages, including
  // grouped and manual sends. Keep this guard at the shared dispatch point.
  rows = rows.filter((row) => !row?.destino_paqueteria);
  const includeSeller = options.includeSeller !== false;
  const includeBuyer = options.includeBuyer !== false;
  const buyerMode = options.buyerMode || "auto";
  const sellerRows = includeSeller
    ? (Array.isArray(options.sellerRows) ? options.sellerRows : rows).filter((row) => row && !row.destino_paqueteria)
    : [];
  logGuideWhatsapp("guide-whatsapp", "sendForRows:start", {
    rowsCount: rows.length,
    disabled: GUIDE_WHATSAPP_MESSAGES_DISABLED,
    orderIds: rows.map((row) => String(row?._id || "")).filter(Boolean),
    includeSeller,
    includeBuyer,
    sellerRowsCount: sellerRows.length,
    buyerMode,
  });
  ensureGuides(rows);

  const attempts: SendAttempt[] = [];

  if (GUIDE_WHATSAPP_MESSAGES_DISABLED) {
    logGuideWhatsapp("guide-whatsapp", "sendForRows:disabled", {
      rowsCount: rows.length,
      reason: "Envios de WhatsApp deshabilitados por configuracion",
    });
    if (sellerRows.length) {
      attempts.push({
        type: "seller",
        template: toTrimmed(process.env.W_SELLER_PACKAGES_TEMPLATE_NAME) || DEFAULT_SELLER_TEMPLATE,
        phone: sellerRows[0]?.telefono_vendedor,
        success: false,
        skipped: true,
        reason: "Envios de WhatsApp deshabilitados por configuracion",
      });
    }

    for (const row of rows) {
      if (includeBuyer) {
        attempts.push({
          type: "buyer",
          template: toTrimmed(process.env.W_BUYER_PICKUP_TEMPLATE_NAME) || DEFAULT_BUYER_PICKUP_TEMPLATE,
          orderId: String(row?._id || ""),
          guide: getGuide(row),
          phone: row?.telefono_comprador,
          success: false,
          skipped: true,
          reason: "Envios de WhatsApp deshabilitados por configuracion",
        });
      }
    }
  } else {
    if (sellerRows.length) {
      const sellerAttempt = await sendSellerTemplate(sellerRows);
      attempts.push(sellerAttempt);
    }

    if (includeBuyer) {
      for (const row of rows) {
        if (buyerMode === "force" || canSendBuyerNow(row)) {
          const buyerAttempt = await sendBuyerTemplate(row);
          attempts.push(buyerAttempt);
        } else {
          attempts.push({
            type: "buyer",
            template: toTrimmed(process.env.W_BUYER_PICKUP_TEMPLATE_NAME) || DEFAULT_BUYER_PICKUP_TEMPLATE,
            orderId: String(row?._id || ""),
            guide: getGuide(row),
            phone: row?.telefono_comprador,
            success: false,
            skipped: true,
            reason: "Se enviara cuando el pedido quede listo para recoger",
          });
        }
      }
    }
  }

  logGuideWhatsapp("guide-whatsapp", "sendForRows:done", {
    rowsCount: rows.length,
    successCount: attempts.filter((attempt) => attempt.success).length,
    skippedCount: attempts.filter((attempt) => attempt.skipped).length,
    failedCount: attempts.filter((attempt) => !attempt.success && !attempt.skipped).length,
  });

  return {
    success: attempts.some((attempt) => attempt.success),
    sentCount: attempts.filter((attempt) => attempt.success).length,
    skippedCount: attempts.filter((attempt) => attempt.skipped).length,
    failedCount: attempts.filter((attempt) => !attempt.success && !attempt.skipped).length,
    attempts,
  };
};

const sendForRowsBestEffort = async (
  rows: any[],
  context = "order-guide-whatsapp",
  options: { includeSeller?: boolean; includeBuyer?: boolean; buyerMode?: "auto" | "force"; sellerRows?: any[] } = {}
) => {
  try {
    logGuideWhatsapp(context, "bestEffort:start", {
      rowsCount: rows.length,
      orderIds: rows.map((row) => String(row?._id || "")).filter(Boolean),
    });
    const result = await sendForRows(rows, options);
    logGuideWhatsapp(context, "bestEffort:result", result as any);
    return result;
  } catch (error) {
    console.error(`[${context}] bestEffort:error`, error);
    return {
      success: false,
      sentCount: 0,
      skippedCount: 0,
      failedCount: rows.length,
      attempts: [],
    };
  }
};

const buildDayRange = (value?: unknown) => {
  const base = value ? new Date(value as any) : new Date();
  if (Number.isNaN(base.getTime())) return { from: undefined, to: undefined };

  const from = new Date(base);
  from.setHours(0, 0, 0, 0);
  const to = new Date(base);
  to.setHours(23, 59, 59, 999);
  return { from, to };
};

const resolveExternalGuideWhatsappRows = async (params: {
  id: string;
  target: "seller" | "buyer";
  mode?: "single" | "grouped";
}) => {
  const row = await ExternalSaleRepository.getExternalSaleByID(params.id);
  if (!row) {
    throw new Error("Pedido externo no encontrado");
  }
  if ((row as any).destino_paqueteria) throw new Error("No se envían mensajes para pedidos con destino a paquetería");

  if (params.target === "buyer") {
    return { row, rows: [row as IVentaExterna] };
  }

  const mode = params.mode === "grouped" ? "grouped" : "single";
  if (mode === "single") {
    return { row, rows: [row as IVentaExterna] };
  }

  const { from, to } = buildDayRange((row as any)?.fecha_pedido);
   const rowsByDay = await ExternalSaleRepository.getExternalSalesByDateRange(from, to);
   const rows = (rowsByDay || []).filter((candidate: any) => !candidate?.destino_paqueteria && sameExternalSellerIdentity(candidate, row));
   return { row, rows: rows.length ? rows : [row as IVentaExterna] };
};

const getExternalGuideWhatsappPreview = async (params: {
  id: string;
  target: "seller" | "buyer";
  mode?: "single" | "grouped";
}) => {
  const resolved = await resolveExternalGuideWhatsappRows(params);
  const rows = resolved.rows.map((item: any) => ({
    id: String(item?._id || ""),
    guia: getGuide(item),
    numero_paquete: Number(item?.numero_paquete || 0),
    comprador: toTrimmed(item?.comprador),
    telefono_comprador: toTrimmed(item?.telefono_comprador),
    vendedor: toTrimmed(item?.vendedor),
    fecha_pedido: item?.fecha_pedido || null,
  }));

  return {
    success: true,
    target: params.target,
    mode: params.mode === "grouped" ? "grouped" : "single",
    row: {
      id: String(resolved.row?._id || ""),
      guia: getGuide(resolved.row),
      vendedor: toTrimmed((resolved.row as any)?.vendedor),
      comprador: toTrimmed((resolved.row as any)?.comprador),
      fecha_pedido: (resolved.row as any)?.fecha_pedido || null,
    },
    rows,
  };
};

const sendExternalGuideMessages = async (params: { id: string; target?: "seller" | "buyer"; mode?: "single" | "grouped"; selectedGuideIds?: string[] } | string) => {
  const normalized = typeof params === "string" ? { id: params, target: "buyer" as const, mode: "single" as const } : params;
  logGuideWhatsapp("external-guide-whatsapp", "manual-send:start", normalized as any);
  const resolved = await resolveExternalGuideWhatsappRows({
    id: normalized.id,
    target: normalized.target || "buyer",
    mode: normalized.mode,
  });

  const selectedGuideIds = Array.isArray((normalized as any).selectedGuideIds)
    ? (normalized as any).selectedGuideIds.map((id: any) => String(id || "").trim()).filter(Boolean)
    : [];
  const rowsToSend = selectedGuideIds.length
    ? resolved.rows.filter((row: any) => selectedGuideIds.includes(String(row?._id || "").trim()))
    : resolved.rows;

  return sendForRows(rowsToSend as any[], {
    includeSeller: normalized.target === "seller",
    includeBuyer: normalized.target !== "seller",
    buyerMode: normalized.target === "buyer" ? "force" : "auto",
    sellerRows: normalized.target === "seller" ? (rowsToSend as any[]) : [],
  });
};

const sendExternalRowsBestEffort = async (rows: any[]) => {
  const result = await sendForRowsBestEffort(rows, "external-guide-whatsapp", {
    includeSeller: true,
    includeBuyer: true,
    sellerRows: rows,
  });

  const buyerOrderIds = result.attempts
    .filter((attempt) => attempt.type === "buyer" && attempt.success && attempt.orderId)
    .map((attempt) => String(attempt.orderId));

  if (buyerOrderIds.length) {
    await Promise.all(
      buyerOrderIds.map((id) =>
        ExternalSaleRepository.updateExternalSaleByID(id, {
          public_tracking_ready_for_pickup_whatsapp_sent_at: new Date(),
        } as any)
      )
    );
  }

  return result;
};

const sendSimplePackageGuideMessages = async (params: {
  packageIds: string[];
  role: string;
  authSellerId?: string;
  currentBranchId?: string;
}) => {
  const packageIds = (params.packageIds || []).map((id) => toTrimmed(id)).filter(Boolean);
  logGuideWhatsapp("simple-package-guide-whatsapp", "manual-send:start", {
    packageIds,
    role: params.role,
    authSellerId: params.authSellerId,
    currentBranchId: params.currentBranchId,
  });
  if (!packageIds.length) throw new Error("Debe seleccionar al menos un paquete");

  const role = toTrimmed(params.role).toLowerCase();
  const rows = await SimplePackageRepository.getSimplePackagesByIDs(packageIds);
  const pendingRows = rows.filter((row: any) => !row?.is_external);
  if (!pendingRows.length) {
    logGuideWhatsapp("simple-package-guide-whatsapp", "manual-send:no-pending-rows", { packageIds });
    throw new Error("No hay paquetes simples pendientes para notificar");
  }

  if (
    role === "seller" &&
    pendingRows.some((row: any) => String(row?.id_vendedor || "") !== String(params.authSellerId || ""))
  ) {
    logGuideWhatsapp("simple-package-guide-whatsapp", "manual-send:unauthorized-seller", {
      packageIds,
      authSellerId: params.authSellerId,
    });
    throw new Error("No autorizado para enviar estos paquetes");
  }

  if (
    (role === "admin" || role === "operator") &&
    params.currentBranchId &&
    pendingRows.some((row: any) => String((row?.origen_sucursal as any)?._id || row?.origen_sucursal || "") !== String(params.currentBranchId))
  ) {
    logGuideWhatsapp("simple-package-guide-whatsapp", "manual-send:unauthorized-branch", {
      packageIds,
      currentBranchId: params.currentBranchId,
    });
    throw new Error("Solo puedes enviar WhatsApp de paquetes de tu sucursal actual");
  }

  return sendForRows(pendingRows, { includeSeller: true, buyerMode: "force" });
};

const sendPickupReadyMessage = async (row: any) => {
  return sendForRows([row], {
    includeSeller: !row?.origen_paqueteria && isSameBranchDelivery(row),
    sellerRows: !row?.origen_paqueteria && isSameBranchDelivery(row) ? [row] : [],
    buyerMode: "force",
  });
};

export const OrderGuideWhatsappService = {
  getExternalGuideWhatsappPreview,
  sendExternalGuideMessages,
  sendExternalRowsBestEffort,
  sendSimplePackageGuideMessages,
  sendForRowsBestEffort,
  sendPickupReadyMessage,
};
