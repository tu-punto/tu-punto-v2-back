import { Request, Response } from "express";
import { SellerService } from "../services/seller.service";
import { SellerPdfService } from "../services/sellerPdf.service";
import { UserModel } from "../entities/implements/UserSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";

const resolveSellerIdByAuthUser = async (userId: string): Promise<string | null> => {
  const user = await UserModel.findById(userId).select("role vendedor email").lean();
  if (!user || String(user.role).toLowerCase() !== "seller") {
    return null;
  }

  if (user.vendedor) {
    return String(user.vendedor);
  }

  if (user.email) {
    const seller = await VendedorModel.findOne({ mail: user.email }).select("_id").lean();
    if (seller?._id) {
      return String(seller._id);
    }
  }

  return null;
};

const getSellerListFiltersFromQuery = (query: Request["query"]) => {
  const q = String(query.q || "").trim() || undefined;
  const statusQuery = String(query.status || "").trim().toLowerCase();
  const pendingPaymentQuery = String(query.pendingPayment || "").trim().toLowerCase();
  const branchIdsQuery = String(query.branchIds || "").trim();
  const serviceTypesQuery = String(query.serviceTypes || "").trim();
  const assignedPaymentDayQuery = String(query.assignedPaymentDay || "").trim().toLowerCase();
  const assignedPaymentDateQuery = String(query.assignedPaymentDate || "").trim();
  const sortByQuery = String(query.sortBy || "").trim();
  const sortOrderQuery = String(query.sortOrder || "").trim().toLowerCase();
  const status = ["activo", "debe_renovar", "ya_no_es_cliente", "declinando_servicio"].includes(statusQuery)
    ? statusQuery as any
    : undefined;
  const pendingPayment = ["con_deuda", "sin_deuda"].includes(pendingPaymentQuery)
    ? pendingPaymentQuery as any
    : undefined;
  const branchIds = branchIdsQuery ? branchIdsQuery.split(",").map((id) => id.trim()).filter(Boolean) : undefined;
  const serviceTypes = serviceTypesQuery
    ? serviceTypesQuery.split(",").map((item) => item.trim()).filter((item): item is "alquiler" | "exhibicion" | "entrega_simple" =>
        ["alquiler", "exhibicion", "entrega_simple"].includes(item)
      )
    : undefined;
  const assignedPaymentDay = ["sin_solicitud", "8", "18", "28"].includes(assignedPaymentDayQuery)
    ? assignedPaymentDayQuery as any
    : undefined;
  const assignedPaymentDate = /^\d{4}-\d{2}-\d{2}$/.test(assignedPaymentDateQuery)
    ? assignedPaymentDateQuery
    : undefined;
  const allowedSortBy = new Set([
    "nombre", "estado", "pago_pendiente", "fecha_vigencia", "fecha_pago_asignada",
    "pago_mensual", "comision_porcentual", "emite_factura",
  ]);

  return {
    q,
    status,
    pendingPayment,
    branchIds,
    serviceTypes,
    assignedPaymentDay,
    assignedPaymentDate,
    sortBy: allowedSortBy.has(sortByQuery) ? sortByQuery as any : undefined,
    sortOrder: sortOrderQuery === "desc" ? "desc" as const : "asc" as const,
  };
};

export const getSellerMetrics = async (req: Request, res: Response) => {
  try {
    const ids = String(req.query.ids || "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 100);
    res.json({ data: await SellerService.getSellerMetrics(ids) });
  } catch (err) {
    console.error("Error obteniendo métricas de vendedores:", err);
    res.status(500).json({ msg: "Error obteniendo métricas de vendedores" });
  }
};

export const getSellersSummary = async (req: Request, res: Response) => {
  try {
    res.json(await SellerService.getSellersSummary(getSellerListFiltersFromQuery(req.query)));
  } catch (err) {
    console.error("Error obteniendo resumen de vendedores:", err);
    res.status(500).json({ msg: "Error obteniendo resumen de vendedores" });
  }
};

export const getSellerAlerts = async (req: Request, res: Response) => {
  try {
    const includeRows = String(req.query.includeRows || "").toLowerCase() === "true";
    res.json(await SellerService.getSellerAlerts(includeRows));
  } catch (err) {
    console.error("Error obteniendo alertas de vendedores:", err);
    res.status(500).json({ msg: "Error obteniendo alertas de vendedores" });
  }
};

export const getSellers = async (req: Request, res: Response) => {
  try {
    const authRole = String(res.locals.auth?.role || "").toLowerCase();
    const authUserId = String(res.locals.auth?.id || "");
    const q = String(req.query.q || "").trim() || undefined;
    const statusQuery = String(req.query.status || "").trim().toLowerCase();
    const pendingPaymentQuery = String(req.query.pendingPayment || "").trim().toLowerCase();
    const branchIdsQuery = String(req.query.branchIds || "").trim();
    const serviceTypesQuery = String(req.query.serviceTypes || "").trim();
    const assignedPaymentDayQuery = String(req.query.assignedPaymentDay || "").trim().toLowerCase();
    const assignedPaymentDateQuery = String(req.query.assignedPaymentDate || "").trim();
    const assignedPaymentDate = /^\d{4}-\d{2}-\d{2}$/.test(assignedPaymentDateQuery) ? assignedPaymentDateQuery : undefined;
    const sortByQuery = String(req.query.sortBy || "").trim();
    const sortOrderQuery = String(req.query.sortOrder || "").trim().toLowerCase();
    const usePagination = req.query.page !== undefined || req.query.pageSize !== undefined;
    const page = usePagination ? Math.max(1, Number(req.query.page || 1)) : undefined;
    const pageSize = usePagination
      ? Math.min(100, Math.max(1, Number(req.query.pageSize || 10)))
      : undefined;
    const status =
      statusQuery === "activo" ||
      statusQuery === "debe_renovar" ||
      statusQuery === "ya_no_es_cliente" ||
      statusQuery === "declinando_servicio"
        ? statusQuery
        : undefined;
    const pendingPayment =
      pendingPaymentQuery === "con_deuda" || pendingPaymentQuery === "sin_deuda"
        ? pendingPaymentQuery
        : undefined;
    const branchIds = branchIdsQuery
      ? branchIdsQuery.split(",").map((id) => id.trim()).filter(Boolean)
      : undefined;
    const serviceTypes = serviceTypesQuery
      ? serviceTypesQuery
          .split(",")
          .map((item) => item.trim())
          .filter((item): item is "alquiler" | "exhibicion" | "entrega_simple" =>
            ["alquiler", "exhibicion", "entrega_simple"].includes(item)
          )
      : undefined;
    const assignedPaymentDay =
      assignedPaymentDayQuery === "sin_solicitud" ||
      assignedPaymentDayQuery === "8" ||
      assignedPaymentDayQuery === "18" ||
      assignedPaymentDayQuery === "28"
        ? assignedPaymentDayQuery
        : undefined;
    const allowedSortBy = new Set([
      "nombre",
      "estado",
      "pago_pendiente",
      "fecha_vigencia",
      "fecha_pago_asignada",
      "pago_mensual",
      "comision_porcentual",
      "emite_factura",
    ]);
    const sortBy = allowedSortBy.has(sortByQuery) ? sortByQuery as any : undefined;
    const sortOrder = sortOrderQuery === "desc" ? "desc" : "asc";

    if (authRole === "seller" && authUserId) {
      const sellerId = await resolveSellerIdByAuthUser(authUserId);
      if (!sellerId) {
        return res.json([]);
      }

      const sellerList = await SellerService.getAllSellers({
        sellerId,
        q,
        status,
        pendingPayment,
        branchIds,
        serviceTypes,
        assignedPaymentDay,
        assignedPaymentDate,
        sortBy,
        sortOrder,
        page,
        pageSize,
      });
      return res.json(sellerList);
    }

    const sellerList = await SellerService.getAllSellers({
      q,
      status,
      pendingPayment,
      branchIds,
      serviceTypes,
      assignedPaymentDay,
      assignedPaymentDate,
      sortBy,
      sortOrder,
      page,
      pageSize,
    });
    res.json(sellerList);
  } catch (err) {
    console.error("Error obteniendo vendedores:", err);
    res.status(500).json({ msg: "Error obteniendo vendedores", err });
  }
};

export const getSellersBasic = async (req: Request, res: Response) => {
  try {
    const authRole = String(res.locals.auth?.role || "").toLowerCase();
    const authUserId = String(res.locals.auth?.id || "");
    const sucursalId = (req.query.sucursalId as string | undefined) || undefined;
    const onlyProductInfoAccess =
      String(req.query.onlyProductInfoAccess || "").trim().toLowerCase() === "true";
    const onlySimplePackageAccess =
      String(req.query.onlySimplePackageAccess || "").trim().toLowerCase() === "true";
    const includeProductInfoStatus =
      String(req.query.includeProductInfoStatus || "").trim().toLowerCase() === "true";
    const onlyActiveOrRenewal =
      String(req.query.onlyActiveOrRenewal || "").trim().toLowerCase() === "true";

    if (authRole === "seller" && authUserId) {
      const sellerId = await resolveSellerIdByAuthUser(authUserId);
      if (!sellerId) {
        return res.json([]);
      }
      const sellerList = await SellerService.getAllSellersBasic({
        sellerId,
        sucursalId,
        onlyProductInfoAccess,
        onlySimplePackageAccess,
        includeProductInfoStatus,
        onlyActiveOrRenewal,
      });
      return res.json(sellerList);
    }

    if (authRole === "farmer" && authUserId) {
      const farmer = await UserModel.findById(authUserId).select("vendedores_autorizados").lean();
      const authorizedSellerIds = Array.isArray((farmer as any)?.vendedores_autorizados)
        ? (farmer as any).vendedores_autorizados.map((id: any) => String(id))
        : [];
      if (!authorizedSellerIds.length) return res.json([]);

      const sellerList = await SellerService.getAllSellersBasic({
        sucursalId,
        onlyProductInfoAccess,
        onlySimplePackageAccess,
        includeProductInfoStatus,
        onlyActiveOrRenewal,
      });
      return res.json(sellerList.filter((seller: any) => authorizedSellerIds.includes(String(seller?._id))));
    }

    const sellerList = await SellerService.getAllSellersBasic({
      sucursalId,
      onlyProductInfoAccess,
      onlySimplePackageAccess,
      includeProductInfoStatus,
      onlyActiveOrRenewal,
    });
    return res.json(sellerList);
  } catch (err) {
    console.error("Error obteniendo vendedores basicos:", err);
    return res.status(500).json({ msg: "Error obteniendo vendedores basicos", err });
  }
};

export const getSeller = async (req: Request, res: Response) => {
  try {
    const sellerIdParam = req.params.id;
    const seller = await SellerService.getSeller(sellerIdParam);

    if (!seller) {
      return res
        .status(404)
        .json({ msg: `No existe vendedor con id ${sellerIdParam}` });
    }
    res.json(seller);
  } catch (err) {
    console.error("Error obteniendo vendedor:", err);
    res.status(500).json({ msg: "Error obteniendo vendedor", err });
  }
};

export const getSellerDashboard = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const months = Math.max(1, Math.min(12, Number(req.query.months || 6)));
    const rawSucursalIds = req.query.sucursalIds;
    const sucursalIds = Array.from(
      new Set(
        (Array.isArray(rawSucursalIds) ? rawSucursalIds : String(rawSucursalIds || "").split(","))
          .map((value) => String(value || "").trim())
          .filter(Boolean)
      )
    );
    const dashboard = await SellerService.getSellerDashboard(id, { months, sucursalIds });
    res.json({ ok: true, dashboard });
  } catch (err: any) {
    console.error("Error obteniendo dashboard del vendedor:", err);
    res.status(500).json({
      ok: false,
      msg: err?.message || "Error obteniendo dashboard del vendedor"
    });
  }
};

export const registerSeller = async (req: Request, res: Response) => {
  try {
    const sellerPayload = req.body;
    const createdSeller = await SellerService.registerSeller(sellerPayload);
    res.json({ ok: true, createdSeller });
  } catch (err: any) {
    const unsupported = err?.code === 20 || /Transaction numbers are only allowed/i.test(String(err?.message || ""));
    res.status(500).json({ msg: unsupported ? "La base de datos debe admitir transacciones para cobrar herramientas" : "Error registrando vendedor" });
  }
};

export const updateSeller = async (req: Request, res: Response) => {
  try {
    const authRole = String(res.locals.auth?.role || "").toLowerCase();
    const incomingData = req.body?.newData || {};

    const specialFields = ["is_external", "can_access_seller_dashboard", "can_access_personal_inventory", "can_access_stock_alerts", "seller_tools_prices", "seller_tools_offer_version"];
    if (authRole === "seller" && Object.keys(incomingData).some((field) => field.startsWith("$") || field.includes(".") || specialFields.includes(field))) {
      return res.status(403).json({ ok: false, msg: "No autorizado para editar pantallas especiales" });
    }

    if (
      authRole === "seller" &&
      Object.prototype.hasOwnProperty.call(incomingData, "pago_sucursales")
    ) {
      return res.status(403).json({
        ok: false,
        msg: "No autorizado para editar sucursales",
      });
    }

    const id = req.params.id;
    const updated = await SellerService.updateSeller(id, req.body); // sin flux
    res.json({ ok: true, updated });
  } catch (err) {
    res.status(500).json({ msg: "Error actualizando vendedor", err });
  }
};

export const renewSeller = async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    const renewed = await SellerService.renewSeller(id, req.body); // con flux
    res.json({ ok: true, renewed });
  } catch (err: any) {
    console.error("Error renovando vendedor:", err);

    const status = err.status || 500;
    const unsupported = err?.code === 20 || /Transaction numbers are only allowed/i.test(String(err?.message || ""));
    const msg = unsupported ? "La base de datos debe admitir transacciones para cobrar herramientas" : (err.msg || err.message || "Error renovando vendedor");

    res.status(status).json({ ok: false, msg });
  }
};

export const autoRenewSellers = async (_req: Request, res: Response) => {
  try {
    const result = await SellerService.autoRenewSellers();
    res.json({ ok: true, ...result });
  } catch (err: any) {
    console.error("Error renovando vendedores automaticamente:", err);
    res.status(500).json({
      ok: false,
      msg: err?.message || "Error renovando vendedores automaticamente",
    });
  }
};

export const paySellerDebt = async (req: Request, res: Response) => {
  const { id } = req.params;
  const { payAll, paymentMethod } = req.body;

  try {
    if (paymentMethod !== "efectivo" && paymentMethod !== "qr") {
      return res.status(400).json({
        msg: "Metodo de pago invalido. Debe ser 'efectivo' o 'qr'."
      });
    }

    // Actualizar la deuda del vendedor
    const pdfBuffer = await SellerPdfService.generateSellerPdfBuffer(id, paymentMethod);
    const updatedSeller = await SellerService.paySellerDebt(id, payAll);

    if (!updatedSeller) {
      return res.status(404).json({ msg: "Vendedor no encontrado" });
    }

    // Configurar la respuesta para enviar el PDF
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="seller_${updatedSeller._id}.pdf"`,
    });

    // Enviar el PDF al cliente
    res.send(pdfBuffer);
  } catch (error) {
    console.error(error);
    res
      .status(500)
      .json({ msg: "Error al pagar la deuda del vendedor", error });
  }
};

export const requestSellerPayment = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const result = await SellerService.requestSellerPayment(
      id,
      req.file as Express.Multer.File | undefined
    );

    res.json({
      ok: true,
      msg: "Solicitud de pago registrada correctamente",
      ...result,
    });
  } catch (error: any) {
    console.error("Error solicitando pago del vendedor:", error);
    res.status(error?.status || 500).json({
      ok: false,
      msg: error?.message || "Error solicitando pago del vendedor",
    });
  }
};

export const cancelSellerPaymentRequest = async (req: Request, res: Response) => {
  try {
    const seller = await SellerService.cancelSellerPaymentRequest(req.params.id);
    res.json({
      ok: true,
      msg: "Solicitud de pago cancelada correctamente",
      seller,
    });
  } catch (error: any) {
    console.error("Error cancelando solicitud de pago del vendedor:", error);
    res.status(error?.status || 500).json({
      ok: false,
      msg: error?.message || "Error cancelando solicitud de pago del vendedor",
    });
  }
};

export const getSellerPaymentLimit = async (req: Request, res: Response) => {
  try {
    const isSuperadmin = String(res.locals.auth?.role || "").toLowerCase() === "superadmin";
    const data = await SellerService.getSellerPaymentLimitSummary(isSuperadmin);
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, msg: error?.message || "No se pudo obtener el cupo de pagos" });
  }
};

export const updateSellerPaymentLimit = async (req: Request, res: Response) => {
  try {
    const data = await SellerService.updateSellerPaymentLimit(req.body?.limit, String(res.locals.auth?.id || ""));
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(400).json({ success: false, msg: error?.message || "No se pudo actualizar el limite" });
  }
};

export const declineSellerService = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const authRole = String(res.locals.auth?.role || "").toLowerCase();
    const body = req.body || {};
    const seller = await SellerService.declineSellerService(id, {
      ignoreDeadline: authRole === "admin" || authRole === "operator" || authRole === "superadmin",
      origin: authRole === "seller" ? "seller" : "admin",
      reason: String(body?.reason || body?.motivo || "").trim() || undefined,
      motivo_principal: String(body?.motivo_principal || "").trim() || undefined,
      motivo_principal_otro: String(body?.motivo_principal_otro || "").trim() || undefined,
      probabilidad_retorno: String(body?.probabilidad_retorno || "").trim() || undefined,
      omitir_motivo_principal: body?.omitir_motivo_principal === true,
      omitir_probabilidad_retorno: body?.omitir_probabilidad_retorno === true,
    });
    res.json({
      ok: true,
      msg: "Declinacion del servicio registrada correctamente",
      seller,
    });
  } catch (error: any) {
    console.error("Error registrando declinacion del servicio:", error);
    res.status(error?.status || 500).json({
      ok: false,
      msg: error?.message || "Error registrando declinacion del servicio",
    });
  }
};

export const cancelSellerServiceDecline = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const seller = await SellerService.cancelSellerServiceDecline(id);
    res.json({
      ok: true,
      msg: "Declinacion del servicio anulada correctamente",
      seller,
    });
  } catch (error: any) {
    console.error("Error anulando declinacion del servicio:", error);
    res.status(error?.status || 500).json({
      ok: false,
      msg: error?.message || "Error anulando declinacion del servicio",
    });
  }
};

export const getSellerDebts = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const debts = await SellerService.getSellerDebts(id);
    res.json(debts);
  } catch (err) {
    res.status(500).json({ msg: "Error obteniendo deudas del vendedor", err });
  }
};

export const createSellerRecoveryCharge = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const charge = await SellerService.createSellerRecoveryCharge(id, req.body || {});
    res.json({ ok: true, charge });
  } catch (err: any) {
    console.error("Error creando cobro de recuperacion:", err);
    res.status(err?.status || 500).json({
      ok: false,
      msg: err?.message || "Error creando cobro de recuperacion",
    });
  }
};

export const getServicesSummary = async (_: Request, res: Response) => {
  try {
    const resumen = await SellerService.getServicesSummary();
    res.json(resumen);
  } catch (err) {
    res.status(500).json({ msg: "Error generando resumen", err });
  }
};

export const getRenewalMonthlyPaymentSummary = async (_: Request, res: Response) => {
  try {
    const summary = await SellerService.getRenewalMonthlyPaymentSummary();
    res.json(summary);
  } catch (err) {
    console.error("Error obteniendo el total mensual pendiente de renovacion:", err);
    res.status(500).json({
      msg: "Error obteniendo el total mensual pendiente de renovacion",
    });
  }
};

export const getClientsStatusList = async (_: Request, res: Response) => {
  try {
    const rows = await SellerService.getClientsStatusList();
    res.json({ ok: true, rows });
  } catch (err) {
    console.error("Error obteniendo clientes activos:", err);
    res.status(500).json({ ok: false, msg: "Error obteniendo clientes", err });
  }
};

export const getSellerPaymentProofs = async (req: Request, res: Response) => {
  try {
    console.log("Obteniendo comprobantes de pago para el vendedor...");
    const { id } = req.params;

    const result = await SellerService.getSellerPaymentProofs(id);

    res.json(result);
  } catch (err) {
    console.error("Error obteniendo comprobantes de pago:", err);
    res.status(500).json({
      msg: "Error obteniendo comprobantes de pago",
      error: err,
    });
  }
};

export const getSimplePackageClientsList = async (_req: Request, res: Response) => {
  try {
    const rows = await SellerService.getSimplePackageClientsList();
    res.json({
      success: true,
      total: rows.length,
      rows,
    });
  } catch (err) {
    console.error("Error obteniendo clientes con entregas simples:", err);
    res.status(500).json({
      success: false,
      msg: "Error obteniendo clientes con entregas simples",
      err,
    });
  }
};

export const getPaymentRequestClientsSinceJuly2026 = async (_req: Request, res: Response) => {
  try {
    const format = String(_req.query.format || "").trim().toLowerCase();

    if (format === "xlsx" || format === "excel") {
      const result = await SellerService.generatePaymentRequestClientsSinceJuly2026Workbook();
      res.set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${result.filename}"`,
      });
      return res.send(result.buffer);
    }

    const report = await SellerService.getPaymentRequestClientsSinceJuly2026();
    res.json({
      success: true,
      ...report,
    });
  } catch (err) {
    console.error("Error obteniendo clientes que solicitaron pago desde julio 2026:", err);
    res.status(500).json({
      success: false,
      msg: "Error obteniendo clientes que solicitaron pago desde julio 2026",
      err,
    });
  }
};
