import { Router, Request, Response, NextFunction } from "express";
import crypto from "crypto";
import path from "path";
import { ExternalIntegrationModel, ExternalIntegrationSkuModel, ExternalIntegrationActivityModel } from "../entities/implements/ExternalIntegrationSchema";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { VendedorModel } from "../entities/implements/VendedorSchema";
import { SucursalModel } from "../entities/implements/SucursalSchema";
import { MaintenanceModeModel } from "../entities/implements/MaintenanceModeSchema";
import { requireAuth, requireRole } from "../middlewares/auth.middleware";
import { assertSellerAccess, consumeIntegrationQuota, createExternalDelivery, enabledBranches, stockBranches, getDeliveryResult, getOwnedVariant } from "../services/externalDelivery.service";
import { IntegrationError, hashValue, newIntegrationKey, integrationDto, objectFields, objectIdField, textField, parseDelivery, pagination, invalid } from "../utils/externalDeliveryContract";
import { createVariantKey } from "../utils/variantKey";

const router = Router();
export const externalDeliveryRouter = Router();
type Handler = (req: Request, res: Response, next: NextFunction) => Promise<any>;
export const integrationHandler = (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(handler(req, res, next)).catch(error => {
    if (error instanceof IntegrationError) {
      if (error.status === 429) res.setHeader("Retry-After", "60");
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    const reference = crypto.randomUUID();
    console.error("[external-integration] request failed", { reference, code: error?.code || "INTERNAL_ERROR" });
    return res.status(503).json({ success: false, error: { code: "SERVICE_UNAVAILABLE", message: "No se pudo confirmar la operacion; consulta su resultado antes de reintentar", reference } });
  });
};
const noCache = (_req: Request, res: Response, next: NextFunction) => { res.setHeader("Cache-Control", "no-store"); next(); };
const requireEnabled = integrationHandler(async (_req, _res, next) => {
  if (process.env.EXTERNAL_DELIVERY_API_ENABLED !== "true") throw new IntegrationError(503, "API_DISABLED", "La API de entregas no esta habilitada");
  next();
});
externalDeliveryRouter.use(noCache);
externalDeliveryRouter.get("/docs", (_req, res) => res.type("text/markdown").sendFile(path.resolve(__dirname, "../../docs/external-delivery-api.md")));
externalDeliveryRouter.get("/openapi.json", (_req, res) => res.sendFile(path.resolve(__dirname, "../../docs/external-delivery-api.openapi.json")));
externalDeliveryRouter.use(requireEnabled);
externalDeliveryRouter.use(integrationHandler(async (req, _res, next) => {
  // Never trust arbitrary forwarding headers. Behind a proxy this peer quota
  // is deliberately aggregate; per-client quotas also belong at the edge.
  await consumeIntegrationQuota("external-global", 1000);
  await consumeIntegrationQuota(`ip:${hashValue(req.socket.remoteAddress || "unknown")}`, 300);
  if (req.header("origin")) throw new IntegrationError(403, "SERVER_SIDE_ONLY", "Las claves de integracion solo deben usarse desde un servidor");
  next();
}));
export const authenticateExternalIntegration = integrationHandler(async (req, res, next) => {
  const authorization = req.header("authorization") || "";
  if (!/^Bearer tp_live_[A-Za-z0-9_-]{32}$/.test(authorization)) throw new IntegrationError(401, "INVALID_API_KEY", "Clave invalida o desactivada");
  const integration: any = await ExternalIntegrationModel.findOne({ keyHash: hashValue(authorization.slice(7)), active: true }).select("+keyHash").lean();
  if (!integration) throw new IntegrationError(401, "INVALID_API_KEY", "Clave invalida o desactivada");
  await consumeIntegrationQuota(`key:${integration._id}`, 60);
  const seller = await VendedorModel.findById(integration.sellerId).lean();
  assertSellerAccess(seller);
  if (await MaintenanceModeModel.exists({ configKey: "global", enabled: true })) throw new IntegrationError(503, "MAINTENANCE", "API temporalmente en mantenimiento");
  res.locals.integration = integration; res.locals.integrationSeller = seller;
  next();
});
externalDeliveryRouter.use(authenticateExternalIntegration);
externalDeliveryRouter.post("/deliveries", integrationHandler(async (req, res) => {
  const integration = res.locals.integration;
  let code = "", status = "success";
  try {
    if (!req.is("application/json")) throw new IntegrationError(415, "JSON_REQUIRED", "Utiliza Content-Type: application/json");
    const result = await createExternalDelivery(integration, parseDelivery(req.body));
    return res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
  } catch (error) { status = "failed"; code = error instanceof IntegrationError ? error.code : "SERVICE_UNAVAILABLE"; throw error; }
  finally {
    const reference = typeof req.body?.externalOrderId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(req.body.externalOrderId) ? req.body.externalOrderId : undefined;
    await ExternalIntegrationActivityModel.create({ integrationId: integration._id, externalOrderId: reference, type: ["simple", "stock"].includes(req.body?.type) ? req.body.type : undefined, status, errorCode: code }).catch(() => undefined);
  }
}));
externalDeliveryRouter.get("/deliveries/:externalOrderId", integrationHandler(async (req, res) => {
  res.json({ success: true, ...await getDeliveryResult(res.locals.integration._id, textField(req.params.externalOrderId, "externalOrderId", 100)) });
}));
externalDeliveryRouter.get("/resources", integrationHandler(async (req, res) => {
  const seller = res.locals.integrationSeller;
  const branches = await SucursalModel.find({ _id: { $in: enabledBranches(seller) } }).select("nombre").lean();
  const { page, limit, skip } = pagination(req.query);
  const mappings = await ExternalIntegrationSkuModel.find({ integrationId: res.locals.integration._id }).select("sku branchId").sort({ sku: 1 }).skip(skip).limit(limit).lean();
  res.json({ success: true, branches: branches.map(row => ({ id: row._id, name: row.nombre, simpleEnabled: enabledBranches(seller, true).includes(String(row._id)) })), skus: mappings.map(row => ({ sku: row.sku, originBranchId: row.branchId })), page, limit });
}));

router.use(noCache, requireAuth, requireRole("seller"), requireEnabled);
router.use(integrationHandler(async (req, res, next) => {
  if (res.locals.auth?.role !== "seller" || !res.locals.auth?.sellerId) throw new IntegrationError(403, "SELLER_REQUIRED", "Se requiere una cuenta de vendedor");
  await consumeIntegrationQuota(`panel:${res.locals.auth.sellerId}`, 120);
  assertSellerAccess(await VendedorModel.findById(res.locals.auth.sellerId).lean());
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.cookies?.token) {
    const origin = req.header("origin");
    if (!origin || ![process.env.CLIENT_URL, process.env.CLIENT_URL_2].filter(Boolean).includes(origin)) throw new IntegrationError(403, "INVALID_ORIGIN", "Origen de solicitud no permitido");
  }
  next();
}));
const owned = async (req: Request, res: Response) => {
  const row = await ExternalIntegrationModel.findOne({ _id: objectIdField(req.params.id), sellerId: res.locals.auth.sellerId }).lean();
  if (!row) throw new IntegrationError(404, "INTEGRATION_NOT_FOUND", "Integracion no encontrada");
  return row;
};
router.get("/", integrationHandler(async (_req, res) => {
  const rows = await ExternalIntegrationModel.find({ sellerId: res.locals.auth.sellerId }).sort({ createdAt: -1 }).limit(20).lean();
  res.json({ success: true, rows: rows.map(integrationDto) });
}));
router.post("/", integrationHandler(async (req, res) => {
  const body = objectFields(req.body, ["name"], "body");
  const name = textField(body.name, "name", 80);
  const session = await ExternalIntegrationModel.db.startSession();
  const key = newIntegrationKey(); let row: any;
  try {
    await session.withTransaction(async () => {
      await VendedorModel.updateOne({ _id: res.locals.auth.sellerId }, { $inc: { external_api_revision: 1 } }, { session });
      if (await ExternalIntegrationModel.countDocuments({ sellerId: res.locals.auth.sellerId }).session(session) >= 20) throw new IntegrationError(409, "INTEGRATION_LIMIT", "Maximo 20 integraciones por vendedor");
      row = new ExternalIntegrationModel({ sellerId: res.locals.auth.sellerId, name, keyHash: hashValue(key), keyPrefix: key.slice(0, 16) });
      await row.save({ session });
    });
  } finally { await session.endSession(); }
  res.status(201).json({ success: true, integration: integrationDto(row), key });
}));
router.patch("/:id", integrationHandler(async (req, res) => {
  const row = await owned(req, res); const body = objectFields(req.body, ["active"], "body");
  if (typeof body.active !== "boolean") invalid("active debe ser booleano");
  const updated = await ExternalIntegrationModel.findOneAndUpdate({ _id: row._id, sellerId: row.sellerId }, { $set: { active: body.active } }, { new: true }).lean();
  res.json({ success: true, integration: integrationDto(updated) });
}));
router.post("/:id/regenerate", integrationHandler(async (req, res) => {
  const row = await owned(req, res); objectFields(req.body || {}, [], "body"); const key = newIntegrationKey();
  const updated = await ExternalIntegrationModel.findOneAndUpdate({ _id: row._id, sellerId: row.sellerId }, { $set: { keyHash: hashValue(key), keyPrefix: key.slice(0, 16) } }, { new: true }).lean();
  res.json({ success: true, integration: integrationDto(updated), key });
}));
router.get("/:id/mappings", integrationHandler(async (req, res) => {
  const row = await owned(req, res); const { page, limit, skip } = pagination(req.query); const filter = { integrationId: row._id };
  const rows = await ExternalIntegrationSkuModel.find(filter).sort({ sku: 1 }).skip(skip).limit(limit).lean();
  res.json({ success: true, rows: rows.map(m => ({ _id: m._id, sku: m.sku, productId: m.productId, variantKey: m.variantKey, branchId: m.branchId })), total: await ExternalIntegrationSkuModel.countDocuments(filter), page, limit });
}));
router.put("/:id/mappings", integrationHandler(async (req, res) => {
  const integration = await owned(req, res);
  const body = objectFields(req.body, ["sku", "productId", "variantKey", "branchId"], "body");
  const sku = textField(body.sku, "sku", 100), productId = objectIdField(body.productId, "productId"), branchId = objectIdField(body.branchId, "branchId"), variantKey = textField(body.variantKey, "variantKey", 200);
  const session = await ExternalIntegrationModel.db.startSession();
  try {
    await session.withTransaction(async () => {
      await ExternalIntegrationModel.updateOne({ _id: integration._id, sellerId: integration.sellerId }, { $set: { updatedAt: new Date() } }, { session });
      const seller = await VendedorModel.findById(integration.sellerId).session(session).lean();
      if (!stockBranches(seller).includes(branchId)) throw new IntegrationError(403, "BRANCH_NOT_ALLOWED", "Sucursal sin servicio de stock habilitado");
      await getOwnedVariant(String(integration.sellerId), productId, variantKey, branchId, session);
      if (!await ExternalIntegrationSkuModel.exists({ integrationId: integration._id, sku }).session(session) && await ExternalIntegrationSkuModel.countDocuments({ integrationId: integration._id }).session(session) >= 1000) throw new IntegrationError(409, "MAPPING_LIMIT", "Maximo 1000 SKU por integracion");
      await ExternalIntegrationSkuModel.updateOne({ integrationId: integration._id, sku }, { $set: { productId, variantKey, branchId } }, { upsert: true, session });
    });
  } finally { await session.endSession(); }
  res.json({ success: true });
}));
router.delete("/:id/mappings/:mappingId", integrationHandler(async (req, res) => {
  const row = await owned(req, res);
  const result = await ExternalIntegrationSkuModel.deleteOne({ _id: objectIdField(req.params.mappingId), integrationId: row._id });
  if (!result.deletedCount) throw new IntegrationError(404, "MAPPING_NOT_FOUND", "Mapeo no encontrado");
  res.json({ success: true });
}));
router.get("/:id/activity", integrationHandler(async (req, res) => {
  const row = await owned(req, res); const { page, limit, skip } = pagination(req.query); const filter = { integrationId: row._id };
  const rows = await ExternalIntegrationActivityModel.find(filter).select("externalOrderId type status errorCode createdAt").sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
  res.json({ success: true, rows, total: await ExternalIntegrationActivityModel.countDocuments(filter), page, limit });
}));
router.get("/options/products", integrationHandler(async (req, res) => {
  const { page, limit, skip } = pagination(req.query);
  const seller = await VendedorModel.findById(res.locals.auth.sellerId).lean(); const allowed = enabledBranches(seller);
  const branches = await SucursalModel.find({ _id: { $in: allowed } }).select("nombre").lean();
  const products = await ProductoModel.find({ id_vendedor: res.locals.auth.sellerId, esTemporal: { $ne: true } }).select("nombre_producto sucursales").sort({ _id: 1 }).skip(skip).limit(limit).lean();
  const variants = products.flatMap((product: any) => product.sucursales.filter((b: any) => allowed.includes(String(b.id_sucursal))).flatMap((b: any) => b.combinaciones.filter((c: any) => c.hidden_for_sellers !== true).map((c: any) => {
    const attrs = c.variantes instanceof Map ? Object.fromEntries(c.variantes) : c.variantes || {};
    return { productId: product._id, name: product.nombre_producto, branchId: b.id_sucursal, variantKey: c.variantKey || createVariantKey(String(product._id), attrs), attributes: attrs };
  })));
  res.json({ success: true, branches: branches.map(b => ({ id: b._id, name: b.nombre })), variants, page, limit, hasMore: products.length === limit });
}));
export default router;
