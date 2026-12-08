import { Request, Response } from "express";
import moment from "moment-timezone";
import { Types } from "mongoose";
import { createHash } from "crypto";
import { VentaExternaModel } from "../entities/implements/VentaExternaSchema";
import { PaqueteriaModel } from "../entities/implements/PaqueteriaSchema";
import { OrderGuideService } from "../services/orderGuide.service";
import { SimplePackageBranchPriceModel } from "../entities/implements/SimplePackageBranchPriceSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { PackageEscalationConfigService } from "../services/packageEscalationConfig.service";
import { SEND_TO_BRANCH_STATUS, IN_TRANSIT_STATUS, READY_FOR_PICKUP_STATUS } from "../utils/branchTransferStatus";

const tz = "America/La_Paz";
const money = (value: unknown) => +Math.max(0, Number(value || 0)).toFixed(2);
const courierId = (res: Response) => String(res.locals.auth?.paqueteriaId || "");
const getCourier = async (res: Response) => {
  const id = courierId(res);
  return Types.ObjectId.isValid(id) ? PaqueteriaModel.findOne({ _id: id, activo: true, tipo: { $ne: "externa" } }).lean() : null;
};
const editableStatuses = ["En Espera", SEND_TO_BRANCH_STATUS, IN_TRANSIT_STATUS];
export const listMyCourierRoutes = async (_req: Request, res: Response) => {
  const courier = await getCourier(res);
  if (!courier) return res.status(403).json({ success: false, msg: "Paquetería no habilitada" });
  const routes = await SimplePackageBranchPriceModel.find({ $or: [{ destino_tipo: "paqueteria", destino_paqueteria: courier._id }, { origen_tipo: "paqueteria", origen_paqueteria: courier._id }] })
    .populate({ path: "origen_sucursal", select: "_id nombre" }).populate({ path: "destino_sucursal", select: "_id nombre" }).lean();
  return res.json({ success: true, data: routes.filter((route: any) => route.origen_tipo === "paqueteria" ? route.destino_sucursal : route.origen_sucursal).map((route: any) => { const { precio, ...visible } = route; return visible; }) });
};
export const updateMyCourierPrices = async (req: Request, res: Response) => {
  const courier = await getCourier(res);
  if (!courier) return res.status(403).json({ success: false, msg: "Paquetería no habilitada" });
  const small = Number(req.body?.tarifa_pequena);
  const large = Number(req.body?.tarifa_grande);
  if (req.body?.tarifa_pequena === null || req.body?.tarifa_grande === null || req.body?.tarifa_pequena === "" || req.body?.tarifa_grande === "" || !Number.isFinite(small) || !Number.isFinite(large) || small < 0 || large < 0 || Math.abs(small * 100 - Math.round(small * 100)) > 0.000001 || Math.abs(large * 100 - Math.round(large * 100)) > 0.000001) return res.status(400).json({ success: false, msg: "Ingresa tarifas válidas con máximo dos decimales" });
  const data = await PaqueteriaModel.findByIdAndUpdate(courier._id, { tarifa_pequena: small, tarifa_grande: large }, { new: true, runValidators: true });
  return res.json({ success: true, data });
};
const calculateFine = (row: any, now = new Date()) => {
  const snapshot = row?.paqueteria_pricing_snapshot;
  if (!snapshot?.fine_every_days || !row?.pickup_fee_started_at || row?.anulado || row?.delivered || row?.estado_pedido === "Entregado") return 0;
  const days = moment.tz(now, tz).diff(moment.tz(row.pickup_fee_started_at, tz), "days");
  return money(Math.floor(Math.max(0, days) / Number(snapshot.fine_every_days)) * Number(snapshot.fine_amount || 0));
};
const present = (row: any) => {
  const fine = calculateFine(row);
  const { precio_entre_sucursal, cargo_delivery, costo_delivery, delivery_spaces, paqueteria_pricing_snapshot, ...visible } = row;
  const { tarifa_ruta, ...snapshot } = paqueteria_pricing_snapshot || {};
  return { ...visible, paqueteria_pricing_snapshot: snapshot, multa_actual: fine, total_a_cobrar: money(Number(row.deuda_comprador || 0) + fine) };
};
const normalizePayment = (value: unknown) => (["si", "no", "mixto"].includes(String(value)) ? String(value) : "no") as "si" | "no" | "mixto";

export const listMyCourierOrders = async (req: Request, res: Response) => {
  const id = courierId(res);
  const query: any = { paqueteria: id };
  if (req.query.status) query.estado_pedido = String(req.query.status);
  const rows = await VentaExternaModel.find(query).sort({ fecha_pedido: -1 })
    .populate({ path: "origen_sucursal", select: "_id nombre" }).populate({ path: "destino_sucursal", select: "_id nombre" }).populate({ path: "sucursal", select: "_id nombre" }).lean();
  return res.json({ success: true, data: rows.map(present) });
};

export const createMyCourierOrders = async (req: Request, res: Response) => {
  try {
    const courier = await getCourier(res);
    if (!courier) return res.status(403).json({ success: false, msg: "Paqueteria no habilitada" });
    const packages = Array.isArray(req.body?.paquetes) ? req.body.paquetes : [req.body];
    if (!packages.length) return res.status(400).json({ success: false, msg: "Debe registrar al menos un paquete" });
    const created: any[] = [];
    for (let index = 0; index < packages.length; index += 1) {
      const input = packages[index] || {};
      const importToken = String(input.importacion_token || "");
      const importRow = Number(input.importacion_fila);
      const importCount = Number(input.importacion_total);
      const isImport = importToken.length > 0;
      if (isImport && (!/^[0-9a-f]{64}$/.test(importToken) || !Number.isInteger(importRow) || importRow < 1 || !Number.isInteger(importCount) || importCount < 1 || importCount > 500 || packages.length !== 1)) throw new Error("Referencia de importación inválida");
      const buyer = String(input.comprador || "").trim();
      const phone = String(input.telefono_comprador || "").trim();
      const description = String(input.descripcion_paquete || "").trim();
      if ((!buyer && !phone) || !description) throw new Error("Cada paquete requiere comprador o celular y descripcion");
      const routeId = String(input.ruta_id || "").trim();
      if (!Types.ObjectId.isValid(routeId)) throw new Error("Selecciona una ruta habilitada");
      const route: any = await SimplePackageBranchPriceModel.findOne({ _id: routeId, $or: [{ destino_tipo: "paqueteria", destino_paqueteria: courier._id }, { origen_tipo: "paqueteria", origen_paqueteria: courier._id }] }).lean();
      if (!route) throw new Error("La ruta seleccionada no está habilitada para esta paquetería");
      const reverse = route.origen_tipo === "paqueteria";
      const paid = normalizePayment(input.esta_pagado);
      const packageSize = input.package_size === "grande" ? "grande" : "estandar";
      const importId = isImport ? new Types.ObjectId(createHash("sha256").update(`${courier._id}:${importToken}:${importRow}`).digest("hex").slice(0, 24)) : undefined;
      const fingerprintParts: unknown[] = [routeId, buyer, phone, description, paid, packageSize, Number(input.monto_paga_vendedor || 0), input.vendedor_pagado === true, importCount];
      if (input.carnet_vendedor || input.vendedor || input.telefono_vendedor) fingerprintParts.push(String(input.carnet_vendedor || "").trim(), String(input.vendedor || "").trim(), String(input.telefono_vendedor || "").trim());
      const importFingerprint = isImport ? createHash("sha256").update(JSON.stringify(fingerprintParts)).digest("hex") : undefined;
      if (importId) {
        const existing: any = await VentaExternaModel.findById(importId).select("+importacion_huella").lean();
        if (existing) {
          if (String(existing.paqueteria) !== String(courier._id) || existing.importacion_huella !== importFingerprint) throw new Error("La referencia de importación ya se usó con otros datos");
          created.push(existing); continue;
        }
      }
      if (!reverse || String(route.origen_paqueteria) !== String(courier._id) || route.destino_tipo === "paqueteria") throw new Error("La ruta debe ir de la paquetería a una sucursal de Tu Punto");
      const destination: any = await SucursalModel.findById(route.destino_sucursal).select("nombre").lean();
      if (!destination) throw new Error("La sucursal de destino no está disponible");
      // Do not trust a client-supplied total as proof of actual package count.
      const packageCount = packages.length;
      const routePricing = await PackageEscalationConfigService.getDeliveryPricing({ routeId: String(route._id), packageCount, packageSize, deliverySpaces: 1, escalationSpaces: packageCount, fallbackRoutePrice: Number(route.precio || 0) });
      const fixed = money(packageSize === "grande" ? courier.tarifa_grande ?? courier.tarifa_fija : courier.tarifa_pequena ?? courier.tarifa_fija);
      const sellerAmount = paid === "si" ? fixed : paid === "mixto" ? money(input.monto_paga_vendedor) : 0;
      if (paid === "mixto" && (sellerAmount <= 0 || sellerAmount >= fixed)) throw new Error("El pago mixto debe dividir la tarifa");
      const buyerAmount = money(fixed - sellerAmount);
      const row: any = new VentaExternaModel({
        ...(importId ? { _id: importId, importacion_huella: importFingerprint } : {}),
        paqueteria: courier._id, creado_por_paqueteria: true, paqueteria_codigo_guia: courier.codigo_guia,
        paqueteria_pricing_snapshot: { fixed_price: fixed, fine_every_days: courier.multa_cada_dias, fine_amount: courier.monto_multa, monto_para_tupunto: courier.monto_para_tupunto, paga_delivery: courier.paga_delivery, ruta_id: route._id, tarifa_ruta: routePricing.total },
        carnet_vendedor: String(input.carnet_vendedor || `PAQ-${courier.codigo_guia}`).trim(), vendedor: String(input.vendedor || courier.nombre).trim(), telefono_vendedor: String(input.telefono_vendedor || "").trim(),
        numero_paquete: index + 1, comprador: buyer, telefono_comprador: phone, descripcion_paquete: description,
        fecha_pedido: new Date(), service_origin: "external", package_size: packageSize, precio_paquete: fixed, precio_paquete_unitario: fixed,
        precio_entre_sucursal: 0, precio_total: fixed, cargo_delivery: 0, costo_delivery: 0,
        esta_pagado: paid, monto_paga_vendedor: sellerAmount, monto_paga_comprador: buyerAmount,
        cobros_paqueteria: sellerAmount > 0 ? [{ clave: new Types.ObjectId().toHexString(), receptor: reverse ? "paqueteria" : "tupunto", pagador: "vendedor", monto: sellerAmount, fecha: new Date(), registrado_por: String(res.locals.auth?.id || "sistema") }] : [],
        metodo_pago: !reverse && sellerAmount > 0 ? "efectivo" : "",
        deuda_comprador: buyerAmount, saldo_cobrar: buyerAmount, estado_pedido: SEND_TO_BRANCH_STATUS, delivered: false, is_external: true,
        sucursal: reverse ? route.destino_sucursal : route.origen_sucursal,
        origen_sucursal: reverse ? undefined : route.origen_sucursal,
        origen_paqueteria: reverse ? courier._id : undefined,
        destino_sucursal: reverse ? route.destino_sucursal : undefined,
        destino_paqueteria: reverse ? undefined : courier._id,
        lugar_entrega: destination.nombre,
      });
      await OrderGuideService.assignOrderGuide(row);
      try { await row.save(); created.push(row.toObject()); }
      catch (error: any) {
        if (!importId || error?.code !== 11000) throw error;
        const existing: any = await VentaExternaModel.findById(importId).select("+importacion_huella").lean();
        if (!existing || String(existing.paqueteria) !== String(courier._id) || existing.importacion_huella !== importFingerprint) throw error;
        created.push(existing);
      }
    }
    return res.status(201).json({ success: true, data: created.map(present) });
  } catch (error: any) { return res.status(400).json({ success: false, msg: error?.message || "No se pudo registrar el paquete" }); }
};

export const updateMyCourierOrder = async (req: Request, res: Response) => {
  const row: any = await VentaExternaModel.findOne({ _id: req.params.id, paqueteria: courierId(res), creado_por_paqueteria: true, estado_pedido: { $in: editableStatuses }, anulado: { $ne: true } });
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no editable" });
  const allowed = ["comprador", "telefono_comprador", "descripcion_paquete"];
  allowed.forEach((key) => { if (req.body?.[key] !== undefined) row[key] = String(req.body[key] || "").trim(); });
  await row.save(); return res.json({ success: true, data: present(row.toObject()) });
};

export const annulMyCourierOrder = async (req: Request, res: Response) => {
  const row: any = await VentaExternaModel.findOneAndUpdate(
    { _id: req.params.id, paqueteria: courierId(res), creado_por_paqueteria: true, estado_pedido: { $in: editableStatuses }, anulado: { $ne: true }, "liquidacion_paqueteria.pagada": { $ne: true }, "cobros_paqueteria.0": { $exists: false } },
    { $set: { anulado: true, anulado_en: new Date(), anulado_por: String(res.locals.auth?.email || "paqueteria"), motivo_anulacion: String(req.body?.reason || "Anulado por paqueteria") } }, { new: true }
  ).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no anulable" });
  return res.json({ success: true, data: present(row) });
};

export const sendMyCourierOrder = async (req: Request, res: Response) => {
  const courier = await getCourier(res);
  if (!courier) return res.status(403).json({ success: false, msg: "Paquetería no habilitada" });
  const row = await VentaExternaModel.findOneAndUpdate(
    { _id: req.params.id, paqueteria: courier._id, origen_paqueteria: courier._id, estado_pedido: SEND_TO_BRANCH_STATUS, anulado: { $ne: true } },
    { $set: { estado_pedido: IN_TRANSIT_STATUS } }, { new: true }
  ).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no disponible para enviar" });
  return res.json({ success: true, data: present(row) });
};

export const receiveMyCourierOrder = async (req: Request, res: Response) => {
  const courier = await getCourier(res);
  if (!courier) return res.status(403).json({ success: false, msg: "Paquetería no habilitada" });
  const now = new Date();
  const row = await VentaExternaModel.findOneAndUpdate(
    { _id: req.params.id, paqueteria: courier._id, destino_paqueteria: courier._id, estado_pedido: IN_TRANSIT_STATUS, anulado: { $ne: true } },
    { $set: { estado_pedido: READY_FOR_PICKUP_STATUS, pickup_fee_started_at: now, public_tracking_ready_for_pickup_at: now } }, { new: true }
  ).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no disponible para recibir" });
  return res.json({ success: true, data: present(row) });
};

export const deliverMyCourierOrder = async (req: Request, res: Response) => {
  const courier = await getCourier(res);
  if (!courier) return res.status(403).json({ success: false, msg: "Paquetería no habilitada" });
  const row: any = await VentaExternaModel.findOne({ _id: req.params.id, paqueteria: courier._id, destino_paqueteria: courier._id, estado_pedido: READY_FOR_PICKUP_STATUS, anulado: { $ne: true } }).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no disponible para entregar" });
  const fine = calculateFine(row);
  const buyerAlreadyCollected = (row.cobros_paqueteria || []).filter((entry: any) => entry.pagador === "comprador" && entry.concepto !== "multa_posterior").reduce((sum: number, entry: any) => sum + Number(entry.monto || 0), 0);
  const pendingBuyer = row.liquidacion_paqueteria?.pagada ? fine : money(Number(row.monto_paga_comprador || 0) + fine - buyerAlreadyCollected);
  const revision = row.liquidacion_revision == null ? { $in: [null, 0] } : row.liquidacion_revision;
  const updated = await VentaExternaModel.findOneAndUpdate(
    { _id: row._id, paqueteria: courier._id, destino_paqueteria: courier._id, estado_pedido: READY_FOR_PICKUP_STATUS, anulado: { $ne: true }, liquidacion_revision: revision },
    { $set: { estado_pedido: "Entregado", delivered: true, hora_entrega_real: new Date(), late_pickup_fee: fine, monto_paga_comprador: money(Number(row.monto_paga_comprador || 0) + fine), deuda_comprador: money(Number(row.deuda_comprador || 0) + fine), saldo_cobrar: money(Number(row.saldo_cobrar || 0) + fine), ...(fine > 0 && row.liquidacion_paqueteria?.pagada ? { ajuste_multa: { monto: fine, pagada: false } } : {}) }, ...(pendingBuyer > 0 ? { $push: { cobros_paqueteria: { clave: `entrega-${row._id}`, receptor: "paqueteria", pagador: "comprador", monto: pendingBuyer, fecha: new Date(), registrado_por: String(res.locals.auth?.id || "sistema"), ...(row.liquidacion_paqueteria?.pagada ? { concepto: "multa_posterior" } : {}) } } } : {}), $inc: { liquidacion_revision: 1 } },
    { new: true }
  ).lean();
  if (!updated) return res.status(409).json({ success: false, msg: "El pedido cambió; actualiza la pantalla" });
  return res.json({ success: true, data: present(updated) });
};
