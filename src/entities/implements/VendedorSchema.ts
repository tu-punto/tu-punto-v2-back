import { Schema, model, Types } from 'mongoose';

export const VendedorSchema = new Schema({
  marca: {
    type: String,
    required: false
  },
  nombre: {
    type: String,
    required: true
  },
  apellido: {
    type: String,
    required: true
  },
  telefono: {
    type: Number,
    required: true
  },
  carnet: {
    type: Number,
    required: true
  },
  direccion: {
    type: String,
    required: false
  },
  mail: {
    type: String,
    required: true
  },
  is_external: { type: Boolean, default: false },
  can_access_seller_dashboard: { type: Boolean, default: false },
  can_access_personal_inventory: { type: Boolean, default: false },
  can_access_stock_alerts: { type: Boolean, default: false },
  seller_tools_offer_version: { type: Number, default: 0 },
  seller_tools_prices: {
    dashboard: { type: Number, min: 0, default: null },
    inventory: { type: Number, min: 0, default: null },
    alerts: { type: Number, min: 0, default: null },
  },

  saldo_pendiente: {
    type: Number,
    default: 0,
  },
  deuda: {
    type: Number,
    default: 0
  },

  pago_sucursales: [{
    id_sucursal: {
      type: Types.ObjectId,
      ref: 'Sucursal',
      required: true
    },
    sucursalName: {
      type: String,
      default: ""
    },
    alquiler: {
      type: Number,
      default: 0
    },
    exhibicion: {
      type: Number,
      default: 0
    },
    delivery: {
      type: Number,
      default: 0
    },
    entrega_simple: {
      type: Number,
      default: 0
    },
    comision_porcentual: {
      type: Number,
      default: 0
    },
    comision_fija: {
      type: Number,
      default: 0
    },
    fecha_ingreso: {
      type: Date, 
      default: Date.now
    },
    fecha_salida: {
      type: Date,
    },
    comentario: {
      type: String,
    }, 
    activo: {
      type: Boolean,
      default: true
    }
  }],

  external_api_revision: { type: Number, default: 0, select: false },
  comision_porcentual: {
    type: Number,
    default: 0
  },
  comision_fija: {
    type: Number,
    default: 0
  },
  comision_diferente_por_sucursal: {
    type: Boolean,
    default: false
  },
  amortizacion: {
    type: Number,
    default: null
  },
  precio_paquete: {
    type: Number,
    default: null
  },
  fecha: {
    type: Date,
    default: Date.now
  },
  fecha_vigencia: {
    type: Date,
    default: Date.now
  },
  almacen_caja: {
    type: Number,
    required: false
  },
  
  emite_factura: {
    type: Boolean,
    default: false
  },
  qr_pago_url: {
    type: String,
  },
  qr_pago_key: {
    type: String,
  },
  fecha_solicitud_pago: {
    type: Date,
  },
  fecha_pago_asignada: {
    type: Date,
  },
  declinacion_servicio_fecha: {
    type: Date,
  },
  declinacion_servicio_fecha_limite_retiro: {
    type: Date,
  },
  declinacion_servicio_retiro_fecha: {
    type: Date,
  },
  declinacion_servicio_origen: {
    type: String,
    enum: ["seller", "admin"],
  },
  declinacion_servicio_motivo_principal: {
    type: String,
  },
  declinacion_servicio_motivo_principal_otro: {
    type: String,
  },
  declinacion_servicio_probabilidad_retorno: {
    type: String,
  },
  declinacion_servicio_omitir_motivo_principal: {
    type: Boolean,
    default: false,
  },
  declinacion_servicio_omitir_probabilidad_retorno: {
    type: Boolean,
    default: false,
  },
  declinacion_servicio_retiro_realizado: {
    type: Boolean,
    default: false,
  },
  declinacion_servicio_retiro_observaciones: {
    type: String,
  },
  comprobante_entrada: [{
    type: Types.ObjectId,
    ref: 'ComprobanteEntrada'
  }],
  comprobante_pago: [{
    type: Types.ObjectId,
    ref: 'ComprobantePago'
  }],
  trabajador: {
    type: Types.ObjectId,
    ref: 'Trabajador'
  },
  venta: [{
    type: Types.ObjectId,
    ref: 'Venta'
  }],
  producto: [{
    type: Types.ObjectId,
    ref: 'Producto'
  }],
  flujoFinanciero: [{
    type: Types.ObjectId,
    ref: 'FlujoFinanciero'
  }],
  ingreso: [{
    type: Types.ObjectId,
    ref: 'Ingreso'
  }],
  user: {
    type: Types.ObjectId,
    ref: 'User'
  }
}, {
  collection: 'Vendedor',
  timestamps: false
});

export const VendedorModel = model('Vendedor', VendedorSchema);
