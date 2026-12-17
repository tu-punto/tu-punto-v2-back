import { ClientSession, Types } from "mongoose";
import { createHash, randomUUID } from "crypto";
import { ProductoModel } from "../entities/implements/ProductoSchema";
import { variantFingerprint } from "../utils/variantKey";

/** Read-only preview; the fingerprint must be rechecked before any future write. */
const preview = async (primaryId: string, productIds: string[], session?: ClientSession) => {
  const ids = Array.from(new Set([primaryId, ...productIds].map(String)));
  if (ids.length < 2 || ids.some((id) => !Types.ObjectId.isValid(id))) {
    throw new Error("Selecciona al menos dos productos válidos");
  }
  const products: any[] = await ProductoModel.find({ _id: { $in: ids } }).sort({ _id: 1 }).session(session || null).lean();
  if (products.length !== ids.length) throw new Error("No se encontraron todos los productos");
  const primary = products.find((p) => String(p._id) === primaryId);
  if (!primary) throw new Error("Selecciona un producto principal");
  if (products.some((p) => String(p.id_vendedor) !== String(primary.id_vendedor))) {
    throw new Error("Los productos deben pertenecer al mismo vendedor");
  }
  if (products.some((p) => p.esTemporal || p.catalog_group_primary)) {
    throw new Error("Los productos temporales o ya vinculados no se pueden unir");
  }
  const linked = await ProductoModel.exists({ catalog_group_primary: { $in: ids } }).session(session || null);
  if (linked) throw new Error("Uno de los productos ya pertenece a una unión");
  const variants = new Map<string, any>();
  let hasReservations = false;
  const internalReservedProductIds = new Set<string>();
  for (const product of products) {
    for (const branch of product.sucursales || []) {
      for (const combination of branch.combinaciones || []) {
        const key = `${String(branch.id_sucursal)}:${variantFingerprint(combination.variantes)}`;
        const row = variants.get(key) || { branchId: String(branch.id_sucursal), attributes: combination.variantes, sources: [], stock: 0 };
        row.sources.push({ productId: String(product._id), name: product.nombre_producto, stock: Number(combination.stock || 0), price: Number(combination.precio || 0) });
        row.stock += Number(combination.stock || 0);
        variants.set(key, row);
        if (combination.catalog_reservations?.length || combination.internal_reservations?.length) {
          hasReservations = true;
          internalReservedProductIds.add(String(product._id));
        }
      }
    }
  }
  const summary = products.map((p) => ({ id: String(p._id), name: p.nombre_producto, updatedAt: p.updatedAt }));
  const revision = createHash("sha256").update(JSON.stringify(products)).digest("hex");
  const baseUrl = String(process.env.CATALOG_API_URL || "").trim().replace(/\/+$/, "");
  const token = String(process.env.CATALOG_INTEGRATION_TOKEN || "").trim();
  let catalogReservationCheckAvailable = false;
  let catalogReservedProductIds: string[] = [];
  if (baseUrl && token) {
    try {
      const response = await fetch(`${baseUrl}/integration/internal-catalog/products/reservations`, {
        method: "POST", headers: { "content-type": "application/json", "x-catalog-integration-token": token },
        body: JSON.stringify({ productIds: ids }), signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const data = await response.json() as { reservedProductIds?: unknown };
        if (Array.isArray(data.reservedProductIds)) {
          catalogReservedProductIds = data.reservedProductIds.map(String);
          catalogReservationCheckAvailable = true;
        }
      }
    } catch { /* A missing catalog check must not be interpreted as no reservations. */ }
  }
  return { primaryId, sellerId: String(primary.id_vendedor), products: summary, variants: Array.from(variants.values()),
    hasReservations: hasReservations || catalogReservedProductIds.length > 0,
    catalogReservationCheckAvailable, catalogReservedProductIds,
    reservedProductIds: Array.from(new Set([...internalReservedProductIds, ...catalogReservedProductIds])), revision };
};

const link = async (primaryId: string, productIds: string[], revision: string) => {
  if (!revision) throw new Error("Revisa los productos antes de unirlos");
  const lockId = randomUUID();
  await catalogRequest("products/merge-lock", { productIds: Array.from(new Set([primaryId, ...productIds])), lockId });
  let committed = false;
  const session = await ProductoModel.db.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await preview(primaryId, productIds, session);
      if (current.revision !== revision) throw new Error("Los productos cambiaron; revisa la unión nuevamente");
      if (!current.catalogReservationCheckAvailable) throw new Error("No se pudieron comprobar las reservas del catálogo");
      if (current.hasReservations) throw new Error("Hay reservas activas; termina o cancela los pedidos antes de unir los productos");
      const secondaryIds = current.products.map((p) => p.id).filter((id) => id !== primaryId);
      // Update the primary too, so overlapping unions contend on the same document.
      await ProductoModel.updateOne({ _id: primaryId }, { $set: { catalog_group_pending_lock: lockId } }, { session });
      const result = await ProductoModel.updateMany({ _id: { $in: secondaryIds }, catalog_group_primary: { $exists: false } },
        { $set: { catalog_group_primary: new Types.ObjectId(primaryId) } }, { session });
      if (result.modifiedCount !== secondaryIds.length) throw new Error("La unión cambió; inténtalo de nuevo");
    });
    committed = true;
  } finally {
    await session.endSession();
    if (!committed) await catalogRequest("products/merge-unlock", { lockId });
  }
  await recover(primaryId);
};

const catalogRequest = async (path: string, body: object) => {
  const baseUrl = String(process.env.CATALOG_API_URL || "").trim().replace(/\/+$/, "");
  const token = String(process.env.CATALOG_INTEGRATION_TOKEN || "").trim();
  if (!baseUrl || !token) throw new Error("No está configurada la conexión al catálogo");
  const response = await fetch(`${baseUrl}/integration/internal-catalog/${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-catalog-integration-token": token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("No se pudo coordinar la unión con el catálogo");
  return await response.json() as any;
};

const recover = async (primaryId: string) => {
  const product = await ProductoModel.findById(primaryId).select("catalog_group_pending_lock").lean();
  const lockId = String(product?.catalog_group_pending_lock || "");
  if (!lockId) throw new Error("No hay una unión pendiente de sincronización");
  try {
    const result = await catalogRequest("sync", {});
    if (result?.skipped) throw new Error("Sincronización en curso");
    await catalogRequest("products/merge-unlock", { lockId });
    await ProductoModel.updateOne({ _id: primaryId, catalog_group_pending_lock: lockId }, { $unset: { catalog_group_pending_lock: 1 } });
  } catch {
    throw new Error("La unión fue guardada, pero el catálogo sigue bloqueado; reintenta la sincronización");
  }
};

export const ProductMergePreviewService = { preview, link, recover };
