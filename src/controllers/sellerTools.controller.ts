import { Request, Response } from "express";
import { ClientSession } from "mongoose";
import { SellerToolsConfigModel } from "../entities/implements/SellerToolsConfigSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { getSellerToolsConfig, TOOL_FIELDS, TOOL_KEYS, toolPrice, validateToolPrices } from "../services/sellerTools.service";

export const getConfig = async (_req: Request, res: Response) => {
  try { res.json({ ok: true, config: await getSellerToolsConfig() }); }
  catch { res.status(500).json({ ok: false, msg: "No se pudo cargar la configuración" }); }
};

export const updateConfig = async (req: Request, res: Response) => {
  try {
    if (typeof req.body?.enabled !== "boolean") throw new Error("Estado inválido");
    const prices = validateToolPrices(req.body.prices);
    if (req.body.enabled) {
      const database = VendedorModel.db.db;
      if (!database) throw new Error("La base de datos no está conectada");
      const topology = await database.admin().command({ hello: 1 });
      if (!topology.setName && topology.msg !== "isdbgrid") {
        throw new Error("La base de datos debe admitir transacciones para activar los cobros de herramientas");
      }
    }
    await SellerToolsConfigModel.updateOne({ key: "global" }, { $setOnInsert: { key: "global" } }, { upsert: true });
    if (req.body.enabled) {
      const activated = await SellerToolsConfigModel.findOneAndUpdate(
        { key: "global", enabled: false },
        { $set: { enabled: true, prices }, $inc: { version: 1 } }, { new: true }
      );
      if (activated) return res.json({ ok: true, config: activated });
    }
    const config = await SellerToolsConfigModel.findOneAndUpdate(
      { key: "global" }, { $set: { enabled: req.body.enabled, prices } }, { new: true }
    );
    return res.json({ ok: true, config });
  } catch (error: any) { return res.status(400).json({ ok: false, msg: error.message || "Configuración inválida" }); }
};

export const getOffer = async (_req: Request, res: Response) => {
  try {
    const seller = await VendedorModel.findById(res.locals.auth?.sellerId).lean();
    if (!seller) return res.status(404).json({ ok: false, msg: "Vendedor no encontrado" });
    const config = await getSellerToolsConfig();
    const pending = config.enabled && Number((seller as any).seller_tools_offer_version || 0) !== Number(config.version);
    return res.json({ ok: true, pending, version: config.version,
      prices: Object.fromEntries(TOOL_KEYS.map(key => [key, toolPrice(seller, config, key)])) });
  } catch { return res.status(500).json({ ok: false, msg: "No se pudo cargar la oferta" }); }
};

export const respondOffer = async (req: Request, res: Response) => {
  let session: ClientSession | undefined;
  try {
    const choices = req.body?.choices;
    if (!choices || TOOL_KEYS.some(key => typeof choices[key] !== "boolean")) {
      return res.status(400).json({ ok: false, msg: "Elige una opción para cada herramienta" });
    }
    session = await VendedorModel.db.startSession();
    const activeSession = session;
    await activeSession.withTransaction(async () => {
      // Lock the offer while recording acceptance, so a simultaneous price change
      // cannot make the seller accept a different amount than the one displayed.
      const config = await SellerToolsConfigModel.findOneAndUpdate(
        { key: "global", enabled: true, version: Number(req.body?.version) },
        { $set: { enabled: true } }, { new: true, session: activeSession }
      ).lean();
      const seller = await VendedorModel.findById(res.locals.auth?.sellerId).session(activeSession).lean();
      if (!config || !seller || Number((seller as any).seller_tools_offer_version || 0) === Number(config.version)) {
        throw new Error("La oferta cambió o ya fue respondida");
      }
      if (TOOL_KEYS.some(key => Number(req.body?.prices?.[key]) !== toolPrice(seller, config, key))) {
        throw new Error("Los precios cambiaron. Revisa la oferta nuevamente.");
      }
      const update: Record<string, unknown> = { seller_tools_offer_version: config.version };
      for (const key of TOOL_KEYS) update[TOOL_FIELDS[key]] = choices[key];
      await VendedorModel.updateOne({ _id: (seller as any)._id }, { $set: update }, { session: activeSession });
    });
    return res.json({ ok: true });
  } catch (error: any) {
    const conflict = /oferta cambió|precios cambiaron/i.test(String(error?.message || ""));
    return res.status(conflict ? 409 : 500).json({ ok: false, msg: conflict ? error.message : "No se pudo guardar la respuesta" });
  } finally { if (session) await session.endSession(); }
};
