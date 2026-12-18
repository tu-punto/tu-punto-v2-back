import { getSellerLifecycleStatus } from "../helpers/sellerAccess";

export const isCatalogSellerEligible = (seller: {
  fecha_vigencia?: unknown;
  declinacion_servicio_fecha?: unknown;
  comision_porcentual?: number;
  comision_fija?: number;
}): boolean => {
  const status = getSellerLifecycleStatus(seller.fecha_vigencia, seller.declinacion_servicio_fecha);
  return (status === "activo" || status === "debe_renovar") &&
    (Number(seller.comision_porcentual ?? 0) > 0 || Number(seller.comision_fija ?? 0) > 0);
};
