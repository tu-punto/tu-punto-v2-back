import crypto from "crypto";

export class IntegrationError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const invalid = (message: string): never => { throw new IntegrationError(400, "INVALID_REQUEST", message); };
export const objectFields = (value: unknown, allowed: string[], label: string): Record<string, any> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(`${label} debe ser un objeto`);
  const row = value as Record<string, any>;
  if (Object.keys(row).some(key => !allowed.includes(key))) return invalid(`${label} contiene campos no permitidos`);
  return row;
};
export const textField = (value: unknown, label: string, max = 120): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value)) return invalid(`${label}: texto obligatorio de hasta ${max} caracteres, sin caracteres de control`);
  return value.trim();
};
export const objectIdField = (value: unknown, label = "id") => {
  const id = textField(value, label, 24);
  if (!/^[a-f\d]{24}$/i.test(id)) return invalid(`${label} invalido`);
  return id.toLowerCase();
};
export const numberField = (value: unknown, label: string, min: number, max: number, integer = false): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) return invalid(`${label} fuera de rango`);
  return value;
};
export type DeliveryInput = {
  externalOrderId: string; type: "stock" | "simple";
  customer: { name: string; phone: string };
  delivery: { originBranchId: string; destinationBranchId: string };
  items?: { sku: string; quantity: number }[];
  package?: { description: string; size: "estandar" | "grande"; spaces: number; collectionAmount: number };
};
export function parseDelivery(value: unknown): DeliveryInput {
  const row = objectFields(value, ["externalOrderId", "type", "customer", "delivery", "items", "package"], "body");
  const externalOrderId = textField(row.externalOrderId, "externalOrderId", 100);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(externalOrderId)) return invalid("externalOrderId solo admite letras ASCII, numeros, punto, guion, dos puntos y guion bajo");
  if (row.type !== "stock" && row.type !== "simple") return invalid("type debe ser stock o simple");
  const customer = objectFields(row.customer, ["name", "phone"], "customer");
  const phone = textField(customer.phone, "customer.phone", 30);
  if (!/^[+\d][\d ()-]{5,29}$/.test(phone)) return invalid("customer.phone invalido");
  const delivery = objectFields(row.delivery, ["originBranchId", "destinationBranchId"], "delivery");
  const result: DeliveryInput = {
    externalOrderId, type: row.type,
    customer: { name: textField(customer.name, "customer.name"), phone },
    delivery: { originBranchId: objectIdField(delivery.originBranchId, "delivery.originBranchId"), destinationBranchId: objectIdField(delivery.destinationBranchId, "delivery.destinationBranchId") },
  };
  if (row.type === "stock") {
    if (row.package !== undefined) return invalid("stock no admite package");
    if (!Array.isArray(row.items) || row.items.length < 1 || row.items.length > 50) return invalid("items debe contener entre 1 y 50 articulos");
    const grouped = new Map<string, number>();
    for (const item of row.items) {
      const line = objectFields(item, ["sku", "quantity"], "items[]");
      const sku = textField(line.sku, "sku", 100);
      const quantity = numberField(line.quantity, "quantity", 1, 1000, true) + (grouped.get(sku) || 0);
      if (quantity > 1000) return invalid("Cantidad acumulada maxima por SKU: 1000");
      grouped.set(sku, quantity);
    }
    result.items = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([sku, quantity]) => ({ sku, quantity }));
  } else {
    if (row.items !== undefined) return invalid("simple no admite items");
    const pkg = objectFields(row.package, ["description", "size", "spaces", "collectionAmount"], "package");
    const size = pkg.size === undefined ? "estandar" : pkg.size;
    if (size !== "estandar" && size !== "grande") return invalid("package.size debe ser estandar o grande");
    const collectionAmount = numberField(pkg.collectionAmount === undefined ? 0 : pkg.collectionAmount, "package.collectionAmount", 0, 100000);
    if (Math.abs(collectionAmount * 100 - Math.round(collectionAmount * 100)) > 0.000001) return invalid("collectionAmount admite hasta dos decimales");
    result.package = { description: textField(pkg.description, "package.description", 500), size, spaces: numberField(pkg.spaces === undefined ? 1 : pkg.spaces, "package.spaces", 1, 100, true), collectionAmount };
  }
  return result;
}
export const hashValue = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
export const fingerprintDelivery = (input: DeliveryInput) => hashValue(JSON.stringify(input));
export const newIntegrationKey = () => `tp_live_${crypto.randomBytes(24).toString("base64url")}`;
export const integrationDto = (row: any) => ({ _id: String(row._id), name: row.name, active: row.active, keyPrefix: row.keyPrefix, lastUsedAt: row.lastUsedAt || null, createdAt: row.createdAt });
export const pagination = (query: Record<string, unknown>) => {
  const read = (value: unknown, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^\d{1,6}$/.test(value) || Number(value) < 1 || Number(value) > max) return invalid("Paginacion invalida");
    return Number(value);
  };
  const page = read(query.page, 1, 10000), limit = read(query.limit, 20, 100);
  return { page, limit, skip: (page - 1) * limit };
};
