import { SellerToolsConfigModel } from "../entities/implements/SellerToolsConfigSchema";

export const TOOL_FIELDS = {
  dashboard: "can_access_seller_dashboard",
  inventory: "can_access_personal_inventory",
  alerts: "can_access_stock_alerts",
} as const;
export type SellerTool = keyof typeof TOOL_FIELDS;
export const TOOL_NAMES: Record<SellerTool, string> = {
  dashboard: "Mi Dashboard", inventory: "Mi inventario", alerts: "Alertas de stock",
};
export const TOOL_KEYS = Object.keys(TOOL_FIELDS) as SellerTool[];

export const getSellerToolsConfig = async (): Promise<any> =>
  (await SellerToolsConfigModel.findOne({ key: "global" }).lean()) ||
  { enabled: false, version: 0, prices: { dashboard: 0, inventory: 0, alerts: 0 } };

export const sellerToolEnabled = (seller: any, config: any, key: SellerTool): boolean => {
  if (seller && key === "alerts" && Number(config?.version || 0) === 0) return true;
  if (!seller || seller[TOOL_FIELDS[key]] !== true) return false;
  return Number(config?.version || 0) === 0 || Number(seller.seller_tools_offer_version || 0) === Number(config.version || 0);
};

export const toolPrice = (seller: any, config: any, key: SellerTool): number => {
  const override = seller?.seller_tools_prices?.[key];
  const value = override == null ? config?.prices?.[key] : override;
  return Math.round(Number(value || 0) * 100) / 100;
};

export const buildToolCharges = (seller: any, config: any, discountPercent = 0) =>
  TOOL_KEYS.filter(key => seller?.[TOOL_FIELDS[key]] === true && sellerToolEnabled(seller, config, key))
    .map(key => ({
      key,
      name: TOOL_NAMES[key],
      total: Math.round(toolPrice(seller, config, key) * (1 - discountPercent / 100) * 100) / 100,
    })).filter(item => item.total > 0);

export const validateToolPrices = (prices: any, nullable = false) => {
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) throw new Error("Precios inválidos");
  const result: Record<string, number | null> = {};
  for (const key of TOOL_KEYS) {
    const value = prices[key];
    if (nullable && (value === null || value === undefined || value === "")) { result[key] = null; continue; }
    if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) || Number(value) < 0) {
      throw new Error(`Precio inválido para ${TOOL_NAMES[key]}`);
    }
    result[key] = Math.round(Number(value) * 100) / 100;
  }
  return result;
};
