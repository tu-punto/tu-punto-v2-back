import { Request, Response } from "express";
import { Types } from "mongoose";
import { VentaExternaModel } from "../entities/implements/VentaExternaSchema";

const cents = (value: unknown) => Math.round(Number(value || 0) * 100);
const total = (rows: any[], receptor?: string, pagador?: string) => rows.filter((x) => (!receptor || x.receptor === receptor) && (!pagador || x.pagador === pagador)).reduce((sum, x) => sum + cents(x.monto), 0);
const revisionFilter = (value: any) => value == null ? { $in: [null, 0] } : Number(value);
const safeId = (id: string) => Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;

export const listCourierSettlement = async (req: Request, res: Response) => {
  const companyId = safeId(req.params.id);
  if (!companyId) return res.status(400).json({ success: false, msg: "Paquetería inválida" });
  const rows: any[] = await VentaExternaModel.find({ paqueteria: companyId, anulado: { $ne: true }, $or: [{ "liquidacion_paqueteria.pagada": { $ne: true } }, { "ajuste_multa.monto": { $gt: 0 }, "ajuste_multa.pagada": { $ne: true } }] }).sort({ fecha_pedido: -1 }).lean();
  const data = rows.map((row) => {
    const isFine = row.liquidacion_paqueteria?.pagada === true;
    const entries = (row.cobros_paqueteria || []).filter((entry: any) => isFine ? entry.concepto === "multa_posterior" : entry.concepto !== "multa_posterior");
    const collectedTP = total(entries, "tupunto");
    const collectedCourier = total(entries, "paqueteria");
    const baseShare = row.paqueteria_pricing_snapshot?.monto_para_tupunto;
    const share = isFine ? Number(row.ajuste_multa?.monto || 0) : baseShare == null ? null : Number(baseShare) + Number(row.late_pickup_fee || 0);
    const buyerDue = cents(isFine ? row.ajuste_multa?.monto : row.monto_paga_comprador);
    const sellerDue = cents(isFine ? 0 : row.monto_paga_vendedor);
    const fullyPaid = total(entries) >= buyerDue + sellerDue;
    const eligible = row.estado_pedido === "Entregado" || (fullyPaid && collectedCourier >= buyerDue + sellerDue && buyerDue + sellerDue > 0);
    const earlyFineBlocked = !isFine && row.estado_pedido !== "Entregado" && row.paqueteria_pricing_snapshot?.fine_amount == null;
    return { _id: row._id, tipo_ajuste: isFine ? "multa" : undefined, numero_guia: row.numero_guia, fecha_pedido: row.fecha_pedido, estado_pedido: row.estado_pedido, cobrado_tupunto: collectedTP / 100, cobrado_paqueteria: collectedCourier / 100, para_tupunto: share == null ? null : Number(share), saldo: share == null ? null : (cents(share) - collectedTP) / 100, cobros: entries, pendiente_vendedor: Math.max(0, sellerDue - total(entries, undefined, "vendedor")) / 100, pendiente_comprador: Math.max(0, buyerDue - total(entries, undefined, "comprador")) / 100, eligible, fullyPaid, earlyFineBlocked };
  });
  return res.json({ success: true, data });
};

export const recordCourierCollection = async (req: Request, res: Response) => {
  const companyId = safeId(req.params.id); const orderId = safeId(req.params.orderId);
  const payer = req.body?.pagador; const receiver = req.body?.receptor; const raw = Number(req.body?.monto); const key = String(req.body?.clave || "").trim();
  const amount = Math.round(raw * 100);
  if (!companyId || !orderId || !/^[a-zA-Z0-9-]{16,80}$/.test(key) || !["vendedor", "comprador"].includes(payer) || !["tupunto", "paqueteria"].includes(receiver) || !Number.isFinite(raw) || amount <= 0 || Math.abs(raw * 100 - amount) > 0.000001) return res.status(400).json({ success: false, msg: "Cobro inválido" });
  const row: any = await VentaExternaModel.findOne({ _id: orderId, paqueteria: companyId, anulado: { $ne: true } }).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no disponible" });
  const isFine = row.liquidacion_paqueteria?.pagada === true;
  if (isFine && (!(Number(row.ajuste_multa?.monto) > 0) || row.ajuste_multa?.pagada || payer !== "comprador")) return res.status(404).json({ success: false, msg: "Ajuste de multa no disponible" });
  const duplicate = (row.cobros_paqueteria || []).find((entry: any) => entry.clave === key);
  if (duplicate) return duplicate.pagador === payer && duplicate.receptor === receiver && cents(duplicate.monto) === amount ? res.json({ success: true, data: row }) : res.status(409).json({ success: false, msg: "La referencia de cobro ya fue usada" });
  const relevantEntries = (row.cobros_paqueteria || []).filter((item: any) => isFine ? item.concepto === "multa_posterior" : item.concepto !== "multa_posterior");
  const due = cents(isFine ? row.ajuste_multa.monto : payer === "vendedor" ? row.monto_paga_vendedor : row.monto_paga_comprador);
  if (total(relevantEntries, undefined, payer) + amount > due) return res.status(400).json({ success: false, msg: "El cobro supera el monto pendiente de este pagador" });
  const entry = { clave: key, receptor: receiver, pagador: payer, monto: amount / 100, fecha: new Date(), registrado_por: String(res.locals.auth?.id || ""), ...(isFine ? { concepto: "multa_posterior" } : {}) };
  const stateFilter = isFine ? { "liquidacion_paqueteria.pagada": true, "ajuste_multa.pagada": { $ne: true } } : { "liquidacion_paqueteria.pagada": { $ne: true } };
  const updated = await VentaExternaModel.findOneAndUpdate({ _id: orderId, paqueteria: companyId, anulado: { $ne: true }, ...stateFilter, liquidacion_revision: revisionFilter(row.liquidacion_revision) }, { $push: { cobros_paqueteria: entry }, $inc: { liquidacion_revision: 1 } }, { new: true }).lean();
  if (!updated) {
    const current: any = await VentaExternaModel.findOne({ _id: orderId, paqueteria: companyId }).lean();
    const alreadySaved = (current?.cobros_paqueteria || []).find((item: any) => item.clave === key);
    if (alreadySaved && alreadySaved.pagador === payer && alreadySaved.receptor === receiver && cents(alreadySaved.monto) === amount) return res.json({ success: true, data: current });
    return res.status(409).json({ success: false, msg: "El pedido cambió; actualiza la pantalla" });
  }
  return res.json({ success: true, data: updated });
};

export const settleCourierOrder = async (req: Request, res: Response) => {
  const companyId = safeId(req.params.id); const orderId = safeId(req.params.orderId);
  if (!companyId || !orderId) return res.status(400).json({ success: false, msg: "Pedido inválido" });
  const row: any = await VentaExternaModel.findOne({ _id: orderId, paqueteria: companyId, anulado: { $ne: true } }).lean();
  if (!row) return res.status(404).json({ success: false, msg: "Pedido no disponible o ya liquidado" });
  if (row.liquidacion_paqueteria?.pagada === true) {
    const fine = cents(row.ajuste_multa?.monto);
    const entries = (row.cobros_paqueteria || []).filter((entry: any) => entry.concepto === "multa_posterior");
    if (!fine || row.ajuste_multa?.pagada || total(entries) !== fine) return res.status(400).json({ success: false, msg: "Registra la multa completa antes de liquidar el ajuste" });
    const balance = (fine - total(entries, "tupunto")) / 100;
    const updated = await VentaExternaModel.findOneAndUpdate({ _id: orderId, paqueteria: companyId, "liquidacion_paqueteria.pagada": true, "ajuste_multa.pagada": { $ne: true }, liquidacion_revision: revisionFilter(row.liquidacion_revision) }, { $set: { "ajuste_multa.pagada": true, "ajuste_multa.fecha": new Date(), "ajuste_multa.usuario": String(res.locals.auth?.id || ""), "ajuste_multa.saldo": balance }, $inc: { liquidacion_revision: 1 } }, { new: true }).lean();
    if (!updated) return res.status(409).json({ success: false, msg: "El pedido cambió; actualiza la pantalla" });
    return res.json({ success: true, data: updated });
  }
  const entries = row.cobros_paqueteria || []; const due = cents(row.monto_paga_vendedor) + cents(row.monto_paga_comprador);
  const share = row.paqueteria_pricing_snapshot?.monto_para_tupunto;
  if (share == null) return res.status(400).json({ success: false, msg: "Este pedido no tiene importe de Tu Punto registrado" });
  if (row.estado_pedido !== "Entregado" && row.paqueteria_pricing_snapshot?.fine_amount == null) return res.status(409).json({ success: false, msg: "Falta registrar la regla histórica de multa" });
  if (total(entries) !== due || !(row.estado_pedido === "Entregado" || (due > 0 && total(entries, "paqueteria") === due))) return res.status(400).json({ success: false, msg: "Registra todos los cobros y confirma la entrega antes de liquidar" });
  const balance = (cents(share) + cents(row.late_pickup_fee) - total(entries, "tupunto")) / 100;
  const updated = await VentaExternaModel.findOneAndUpdate({ _id: orderId, paqueteria: companyId, anulado: { $ne: true }, estado_pedido: row.estado_pedido, "liquidacion_paqueteria.pagada": { $ne: true }, liquidacion_revision: revisionFilter(row.liquidacion_revision) }, { $set: { liquidacion_paqueteria: { pagada: true, fecha: new Date(), usuario: String(res.locals.auth?.id || ""), saldo: balance } }, $inc: { liquidacion_revision: 1 } }, { new: true }).lean();
  if (!updated) return res.status(409).json({ success: false, msg: "El pedido cambió; actualiza la pantalla" });
  return res.json({ success: true, data: updated });
};

export const setHistoricalCourierShare = async (req: Request, res: Response) => {
  const companyId = safeId(req.params.id); const orderId = safeId(req.params.orderId); const raw = Number(req.body?.monto);
  if (!companyId || !orderId || req.body?.monto === "" || req.body?.monto == null || !Number.isFinite(raw) || raw < 0 || Math.abs(raw * 100 - Math.round(raw * 100)) > 0.000001) return res.status(400).json({ success: false, msg: "Ingresa un monto válido" });
  const updated = await VentaExternaModel.findOneAndUpdate({ _id: orderId, paqueteria: companyId, anulado: { $ne: true }, "liquidacion_paqueteria.pagada": { $ne: true }, "paqueteria_pricing_snapshot.monto_para_tupunto": null }, { $set: { "paqueteria_pricing_snapshot.monto_para_tupunto": raw, "paqueteria_pricing_snapshot.monto_para_tupunto_registrado_por": String(res.locals.auth?.id || ""), "paqueteria_pricing_snapshot.monto_para_tupunto_registrado_en": new Date() }, $inc: { liquidacion_revision: 1 } }, { new: true }).lean();
  if (!updated) return res.status(409).json({ success: false, msg: "El pedido ya tiene importe registrado o no está disponible" });
  return res.json({ success: true, data: updated });
};
