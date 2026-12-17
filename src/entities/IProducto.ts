import { Types } from 'mongoose';
import { ICaracteristicas } from './ICaracteristicas';

export interface IImagenVariante {
  url: string;
  key?: string;          
  
}

export interface IPromocionVariante {
  titulo?: string;              // max 60
  descripcion?: string;         // max 150
  // porcentajeDescuento?: number; 
  // precioPromocional?: number;   
  fechaInicio?: Date;
  fechaFin?: Date;
}

export interface ICombinacion {
  variantes: Record<string, string>; // ejemplo: { "Color": "Rojo", "Talla": "L" }
  variantKey?: string;
  hidden_for_sellers?: boolean;
  precio: number;
  previousPrice?: number;
  priceChangedAt?: Date;
  stock: number;
  catalog_reservations?: {
    orderId: string;
    quantity: number;
    createdAt?: Date;
  }[];
  internal_reservations?: {
    orderId: string;
    quantity: number;
    createdAt?: Date;
  }[];

  imagenes?: IImagenVariante[]; 
  descripcion?: string;
  uso?: string;
  promocion?: IPromocionVariante;
}

export interface ISucursalProducto {
  id_sucursal: Types.ObjectId;
  combinaciones: ICombinacion[];
}

export interface IProducto {
  _id?: Types.ObjectId;
  nombre_producto: string;
  fecha_de_ingreso: Date;
  imagen: string;
  id_categoria: Types.ObjectId;
  id_vendedor: Types.ObjectId;
  groupId: number;
  vendedor: Types.ObjectId;
  features: ICaracteristicas[];
  categoria: Types.ObjectId;
  venta: Types.ObjectId[];
  ingreso?: Types.ObjectId[];
  group: Types.ObjectId;
  sucursales: ISucursalProducto[];
  esTemporal?: boolean;
  catalog_group_primary?: Types.ObjectId;
  catalog_group_pending_lock?: string;
  
  qrCode?: string;          
  qrImagePath?: string;     
  qrProductURL?: string;    
}

