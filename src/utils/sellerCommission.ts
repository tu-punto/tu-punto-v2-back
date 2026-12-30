// Shared by panel sales and external creation. Callers apply seller caps.
export const calculateSellerCommission = (seller: any, branchId: string, total: number): number => {
  const branch = seller?.comision_diferente_por_sucursal && branchId
    ? (seller.pago_sucursales || []).find((row: any) => String(row.id_sucursal?._id || row.id_sucursal) === branchId)
    : seller;
  return total * Number(branch?.comision_porcentual || 0) / 100 + Number(branch?.comision_fija || 0);
};
