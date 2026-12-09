type CourierCollection = { receptor?: string; pagador?: string; monto?: number };

/** Returns null for non-courier orders so their existing accounting stays intact. */
export const getCourierReceivedByTuPunto = (sale: any, payer?: "vendedor" | "comprador"): number | null => {
  if (!sale?.paqueteria) return null;
  const entries: CourierCollection[] = Array.isArray(sale.cobros_paqueteria) ? sale.cobros_paqueteria : [];
  const cents = entries.reduce((sum, entry) => {
    if (entry.receptor !== "tupunto" || (payer && entry.pagador !== payer)) return sum;
    const amount = Number(entry.monto);
    return sum + (Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) : 0);
  }, 0);
  return cents / 100;
};

/** Split only when the recorded payment breakdown exactly matches actual receipts. */
export const getVerifiedCourierBuyerPayment = (sale: any) => {
  const received = getCourierReceivedByTuPunto(sale, "comprador");
  if (received === null) return null;
  const cash = Math.round(Number(sale?.subtotal_efectivo || 0) * 100);
  const qr = Math.round(Number(sale?.subtotal_qr || 0) * 100);
  if (!Number.isFinite(cash) || !Number.isFinite(qr) || cash < 0 || qr < 0 || cash + qr !== Math.round(received * 100)) {
    return { subtotalEfectivo: 0, subtotalQr: 0, montoTotal: 0 };
  }
  return { subtotalEfectivo: cash / 100, subtotalQr: qr / 100, montoTotal: received };
};
