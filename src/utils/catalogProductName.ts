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
