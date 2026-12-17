import mongoose, { Schema, model } from "mongoose";
import { IProductoDocument } from "../documents/IProductoDocument";

// Subdocumento: combinación
const CombinacionSchema = new Schema({
  variantes: {
    type: Map,
    of: String, // ejemplo: { "Color": "Negro", "Talla": "M" }
    required: true
  },
  variantKey: {
    type: String,
    required: false
  },
  hidden_for_sellers: {
    type: Boolean,
    default: false
  },
  precio: { type: Number, required: true },
  previousPrice: { type: Number, required: false },
  priceChangedAt: { type: Date, required: false },
  stock: { type: Number, required: true },
  catalog_reservations: [
    {
      orderId: { type: String, required: true },
      quantity: { type: Number, required: true },
      createdAt: { type: Date, default: Date.now }
    }
  ],
  internal_reservations: [
    {
      orderId: { type: String, required: true },
      quantity: { type: Number, required: true },
      createdAt: { type: Date, default: Date.now }
    }
  ],

  imagenes: [
    {
      url: { type: String, required: true },
      key: { type: String, required: false }
    }
  ],
  descripcion: {
    type: String,
    required: false
  },
  uso: {
    type: String,
    required: false
  },
  promocion: {
    titulo: { type: String, required: false },
    descripcion: { type: String, required: false },
    fechaInicio: { type: Date, required: false },
    fechaFin: { type: Date, required: false }
  }
}, { _id: false });

// Subdocumento: sucursal
const SucursalProductoSchema = new Schema({
  id_sucursal: { type: Schema.Types.ObjectId, ref: 'Sucursal', required: true },
  combinaciones: [CombinacionSchema]
}, { _id: false });

// Modelo principal
const ProductoSchema = new Schema({
  nombre_producto: { type: String, required: true },
  fecha_de_ingreso: { type: Date, default: Date.now },
  imagen: { type: String, default: "" },
  id_categoria: { type: Schema.Types.ObjectId, required: true },
  id_vendedor: { type: Schema.Types.ObjectId, required: true },
  vendedor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendedor' },
  features: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Caracteristicas' }],
  categoria: { type: mongoose.Schema.Types.ObjectId, ref: 'Categoria' },
  venta: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Venta' }],
  ingreso: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Ingreso' }],
  esTemporal: { type: Boolean, default: false },
  catalog_group_primary: { type: Schema.Types.ObjectId, ref: 'Producto' },
  catalog_group_pending_lock: { type: String },
  group: { type: mongoose.Schema.Types.ObjectId, ref: 'Group' },
  groupId: { type: Number },
  sucursales: [SucursalProductoSchema],
  
  qrCode: { 
    type: String, 
    unique: true, 
    sparse: true 
  },
  qrImagePath: { type: String },
  qrProductURL: { type: String }
}, { timestamps: true, collection: 'Producto' });

// Índice para búsquedas por variante
ProductoSchema.index({ "sucursales.combinaciones.variantKey": 1 });

export const ProductoModel = model<IProductoDocument>("Producto", ProductoSchema);
