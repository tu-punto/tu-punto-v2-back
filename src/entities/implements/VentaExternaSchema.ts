import { Schema, model, Types } from 'mongoose';
import { IVentaExternaDocument } from '../documents/IVentaExternaDocument';

const VentaExternaSchema = new Schema({
    id_vendedor: {
        type: Types.ObjectId,
        ref: 'Vendedor',
        required: false
    },
    paqueteria: {
        type: Types.ObjectId,
        ref: 'Paqueteria',
        required: false,
        index: true,
    },
    creado_por_paqueteria: { type: Boolean, default: false },
    importacion_huella: { type: String, select: false },
    liquidacion_revision: { type: Number, default: 0 },
    cobros_paqueteria: [{
        _id: false,
        clave: { type: String, required: true },
        receptor: { type: String, enum: ['tupunto', 'paqueteria'], required: true },
        pagador: { type: String, enum: ['vendedor', 'comprador'], required: true },
        monto: { type: Number, min: 0.01, required: true },
        fecha: { type: Date, required: true },
        registrado_por: { type: String, required: true },
        concepto: { type: String, enum: ['multa_posterior'], required: false },
    }],
    liquidacion_paqueteria: {
        pagada: { type: Boolean, default: false },
        fecha: { type: Date },
        usuario: { type: String },
        saldo: { type: Number },
    },
    ajuste_multa: {
        monto: { type: Number, min: 0 },
        pagada: { type: Boolean, default: false },
        fecha: { type: Date },
        usuario: { type: String },
        saldo: { type: Number },
    },
    paqueteria_codigo_guia: {
        type: Number,
        required: false,
        min: 2,
    },
    paqueteria_pricing_snapshot: {
        fixed_price: { type: Number, required: false, min: 0 },
        fine_every_days: { type: Number, required: false, min: 1 },
        fine_amount: { type: Number, required: false, min: 0 },
        monto_para_tupunto: { type: Number, required: false, min: 0 },
        monto_para_tupunto_registrado_por: { type: String },
        monto_para_tupunto_registrado_en: { type: Date },
        paga_delivery: { type: String, enum: ['tupunto', 'paqueteria'], required: false },
        ruta_id: { type: Schema.Types.ObjectId, ref: 'SimplePackageBranchPrice' },
        tarifa_ruta: { type: Number, min: 0 },
    },
    carnet_vendedor: {
        type: String,
        required: true,
        trim: true
    },
    vendedor: {
        type: String,
        required: true,
        trim: true
    },
    telefono_vendedor: {
        type: String,
        required: false
    },
    numero_paquete: {
        type: Number,
        required: true,
        default: 1
    },
    comprador: {
        type: String,
        required: false,
        trim: true
    },
    descripcion_paquete: {
        type: String,
        required: true,
        trim: true
    },
    telefono_comprador: {
        type: String,
        required: false
    },
    fecha_pedido: {
        type: Date,
        required: true
    },
    service_origin: {
        type: String,
        enum: ["external", "simple_package"],
        default: "external"
    },
    pricing_version: {
        type: String,
        required: false,
        default: undefined,
    },
    external_pricing_snapshot: {
        small_price: { type: Number, required: false },
        large_price: { type: Number, required: false },
        weekly_fee: { type: Number, required: false },
        fee_cap: { type: Number, required: false },
    },
    package_size: {
        type: String,
        enum: ["estandar", "grande"],
        default: "estandar"
    },
    delivery_spaces: {
        type: Number,
        required: false,
        min: 1,
        default: 1
    },
    precio_paquete_unitario: {
        type: Number,
        required: false,
        default: 0
    },
    amortizacion_vendedor: {
        type: Number,
        required: false,
        default: 0
    },
    deuda_comprador: {
        type: Number,
        required: false,
        default: 0
    },
    saldo_por_paquete: {
        type: Number,
        required: false,
        default: 0
    },
    saldo_por_paquete_antes_recogido: {
        type: Number,
        required: false
    },
    metodo_pago: {
        type: String,
        enum: ["", "efectivo", "qr"],
        default: ""
    },
    tipo_de_pago: {
        type: String,
        required: false,
        default: ""
    },
    subtotal_qr: {
        type: Number,
        required: false,
        default: 0
    },
    subtotal_efectivo: {
        type: Number,
        required: false,
        default: 0
    },
    direccion_delivery: {
        type: String,
        required: false
    },
    ciudad_envio: {
        type: String,
        required: false
    },
    sucursal: {
        type: Schema.Types.ObjectId,
        ref: 'Sucursal',
        required: false
    },
    origen_sucursal: {
        type: Schema.Types.ObjectId,
        ref: 'Sucursal',
        required: false
    },
    destino_sucursal: {
        type: Schema.Types.ObjectId,
        ref: 'Sucursal',
        required: false
    },
    destino_paqueteria: {
        type: Schema.Types.ObjectId,
        ref: 'Paqueteria',
        required: false
    },
    origen_paqueteria: { type: Schema.Types.ObjectId, ref: 'Paqueteria', required: false },
    nombre_flota: {
        type: String,
        required: false
    },
    precio_servicio:{
        type: Number,
        required:false,
        default: 0
    },
    precio_paquete: {
        type: Number,
        required: true,
        default: 0
    },
    precio_entre_sucursal: {
        type: Number,
        required: false,
        default: 0
    },

    precio_total: {
        type: Number,
        required: true
    },
    cargo_delivery: {
        type: Number,
        required: false,
        default: 0
    },
    costo_delivery: {
        type: Number,
        required: false,
        default: 0
    },
    esta_pagado: {
        type: String,
        enum: ["si", "no", "mixto"],
        default: "no",
    },
    monto_paga_vendedor: {
        type: Number,
        default: 0,
    },
    monto_paga_comprador: {
        type: Number,
        default: 0,
    },
    saldo_cobrar: {
        type: Number,
        default: 0,
    },
    estado_pedido: {
        type: String,
        default: "En Espera",
    },
    retirado_por_vendedor: {
        type: Boolean,
        default: false
    },
    mostrar_recogido_por_vendedor: {
        type: Boolean,
        default: false
    },
    producto_cubierto_por_recojo_vendedor: {
        type: Boolean,
        default: false
    },
    seller_withdrawn_at: {
        type: Date,
        required: false
    },
    hora_entrega_real: {
        type: Date,
        required: false
    },
    storage_fee_start_at: {
        type: Date,
        required: false
    },
    late_pickup_fee: {
        type: Number,
        default: 0
    },
    lugar_entrega: {
        type: String,
        default: "Externo"
    },
    is_external: {
        type: Boolean,
        default: true
    },
    anulado: {
        type: Boolean,
        default: false,
        index: true,
    },
    anulado_en: {
        type: Date,
        required: false,
    },
    anulado_por: {
        type: String,
        required: false,
        default: "",
    },
    motivo_anulacion: {
        type: String,
        required: false,
        default: "",
    },

    delivered: {
        type: Boolean,
        default: false,
    },
    seller_balance_applied: {
        type: Boolean,
        default: false,
    },
    seller_balance_applied_amount: {
        type: Number,
        default: 0,
    },
    seller_debt_applied: {
        type: Boolean,
        default: false,
    },
    seller_payment_source_key: {
        type: String,
        required: false,
        default: "",
        index: true,
    },
    seller_payment_method: {
        type: String,
        enum: ["", "efectivo", "qr"],
        default: "",
    },
    seller_payment_flux_id: {
        type: Types.ObjectId,
        ref: 'FlujoFinanciero',
        required: false,
        default: null,
    },
    seller_payment_recorded_at: {
        type: Date,
        required: false,
        default: null,
    },
    deposito_realizado: {
        type: Boolean,
        default: false,
    },
    pedido_ref: {
        type: Types.ObjectId,
        ref: 'Pedido',
        required: false,
        default: null
    },
    qr_code: {
        type: String,
        required: false,
        default: "",
    },
    shipping_qr_code: {
        type: String,
        required: false,
        default: "",
    },
    shipping_qr_payload: {
        type: String,
        required: false,
        default: "",
    },
    shipping_qr_image_path: {
        type: String,
        required: false,
        default: "",
    },
    qr_impreso: {
        type: Boolean,
        default: false,
    },
    qr_impreso_at: {
        type: Date,
        required: false,
    },
    public_tracking_received_at: {
        type: Date,
        required: false,
    },
    pickup_fee_started_at: {
        type: Date,
        required: false,
    },
    pickup_fee_first_after_days: {
        type: Number,
        required: false,
    },
    public_tracking_ready_for_pickup_whatsapp_sent_at: {
        type: Date,
        required: false,
    },
    public_tracking_schedule_base_at: {
        type: Date,
        required: false,
    },
    public_tracking_frozen: {
        type: Boolean,
        default: false,
        index: true,
    },
    public_tracking_frozen_status: {
        type: String,
        required: false,
    },
    public_tracking_frozen_at: {
        type: Date,
        required: false,
    },
    numero_guia: {
        type: String,
        required: false,
        default: "",
        index: true,
    },
    guia_sequence: {
        type: Number,
        required: false,
        index: true,
    }
}, {
    collection: 'VentaExterna',
    timestamps: false
})

VentaExternaSchema.index(
    { numero_guia: 1 },
    { unique: true, partialFilterExpression: { numero_guia: { $type: "string", $gt: "" } } }
);

export const VentaExternaModel = model<IVentaExternaDocument>('VentaExterna', VentaExternaSchema)
