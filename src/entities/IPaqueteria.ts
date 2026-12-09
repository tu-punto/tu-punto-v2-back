import { Types } from "mongoose";

export interface IPaqueteria {
  nombre: string;
  activo: boolean;
  codigo_guia?: number;
  tipo?: "operativa" | "externa";
  slug?: string;
  formato_guia?: "libre" | "tupunto" | "personalizado";
  prefijo_guia?: string;
  logo_url?: string;
  color_primario?: string;
  color_secundario?: string;
  tarifa_fija: number;
  tarifa_pequena?: number;
  tarifa_grande?: number;
  monto_para_tupunto?: number;
  paga_delivery?: "tupunto" | "paqueteria";
  multa_cada_dias: number;
  monto_multa: number;
  rutas_habilitadas?: Types.ObjectId[];
}
