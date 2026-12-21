export const formatCatalogProductName = (
  productName: unknown,
  variants: unknown,
  fallbackLabel?: unknown
): string => {
  const name = String(productName ?? "").trim();
  const attributes = variants instanceof Map ? Object.fromEntries(variants) : variants;
  const values = attributes && typeof attributes === "object" && !Array.isArray(attributes)
    ? Object.values(attributes).map((value) => String(value ?? "").trim()).filter(Boolean)
    : [];
  const label = values.join(" / ") || String(fallbackLabel ?? "").trim();
  if (!name) return label || "Producto";
  if (!label || label.toLowerCase() === name.toLowerCase()) return name;
  if (label.toLowerCase().startsWith(`${name.toLowerCase()} - `)) return label;
  return `${name} - ${label}`;
};

/** Recover older order variants from the product when the sale has no attributes. */
export const resolveCatalogSaleName = (sale: any): string => {
  const own = sale?.variantes instanceof Map ? Object.fromEntries(sale.variantes) : sale?.variantes;
  const hasAttributes = own && typeof own === "object" && Object.values(own).some((value) => String(value ?? "").trim());
  let variants = sale?.variantes;
  if (!hasAttributes && sale?.variantKey && Array.isArray(sale?.producto?.sucursales)) {
    const combinations = sale.producto.sucursales.flatMap((branch: any) => branch?.combinaciones || []);
    variants = combinations.find((combination: any) => combination?.variantKey === sale.variantKey)?.variantes;
  }
  return formatCatalogProductName(sale?.producto?.nombre_producto, variants, sale?.nombre_variante);
};
