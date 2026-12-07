import { Types } from 'mongoose';

export type ExternalPaidStatus = "si" | "no" | "mixto";
export type ExternalServiceOrigin = "external" | "simple_package";
export type PackageSize = "estandar" | "grande";
export type PackagePaymentMethod = "" | "efectivo" | "qr";

export interface IVentaExterna {
    _id?: Types.ObjectId;

    id_vendedor?: Types.ObjectId;
    paqueteria?: Types.ObjectId;
    cobros_paqueteria?: Array<{ clave: string; receptor: "tupunto" | "paqueteria"; pagador: "vendedor" | "comprador"; monto: number; fecha: Date; registrado_por: string }>;
    paqueteria_codigo_guia?: number;
    paqueteria_pricing_snapshot?: { fixed_price: number; fine_every_days: number; fine_amount: number; monto_para_tupunto?: number; paga_delivery?: "tupunto" | "paqueteria"; ruta_id?: Types.ObjectId; tarifa_ruta?: number };
    carnet_vendedor: string;
    vendedor: string;
    telefono_vendedor?: string;
    numero_paquete: number;

    comprador?: string;
    descripcion_paquete: string;
    telefono_comprador?: string;
    fecha_pedido: Date;

    service_origin?: ExternalServiceOrigin;
    pricing_version?: "package-pricing-v2";
    external_pricing_snapshot?: { small_price: number; large_price: number; weekly_fee: number; fee_cap: number };
    package_size?: PackageSize;
    delivery_spaces?: number;
    precio_paquete_unitario?: number;
    amortizacion_vendedor?: number;
    deuda_comprador?: number;
    saldo_por_paquete?: number;
    saldo_por_paquete_antes_recogido?: number;
    metodo_pago?: PackagePaymentMethod;
    tipo_de_pago?: string;
    subtotal_qr?: number;
    subtotal_efectivo?: number;
    precio_paquete: number;
    precio_entre_sucursal?: number;
    precio_total: number;
    cargo_delivery?: number;
    costo_delivery?: number;
    esta_pagado: ExternalPaidStatus;
    monto_paga_vendedor?: number;
    monto_paga_comprador?: number;
    saldo_cobrar: number;
    estado_pedido: string;
    mostrar_recogido_por_vendedor?: boolean;
    producto_cubierto_por_recojo_vendedor?: boolean;
    is_external?: boolean;
    anulado?: boolean;
    anulado_en?: Date;
    anulado_por?: string;
    motivo_anulacion?: string;
    delivered: boolean;
    seller_balance_applied?: boolean;
    seller_balance_applied_amount?: number;
    deposito_realizado?: boolean;
    seller_debt_applied?: boolean;
    seller_payment_source_key?: string;
    seller_payment_method?: PackagePaymentMethod;
    seller_payment_flux_id?: Types.ObjectId;
    seller_payment_recorded_at?: Date;
    pedido_ref?: Types.ObjectId;
    qr_code?: string;
    shipping_qr_code?: string;
    shipping_qr_payload?: string;
    shipping_qr_image_path?: string;
    qr_impreso?: boolean;
    qr_impreso_at?: Date;
    public_tracking_received_at?: Date;
    public_tracking_schedule_base_at?: Date;
    public_tracking_ready_for_pickup_at?: Date;
    pickup_fee_started_at?: Date;
    pickup_fee_first_after_days?: number;
    public_tracking_ready_for_pickup_whatsapp_sent_at?: Date;
    public_tracking_frozen?: boolean;
    public_tracking_frozen_status?: string;
    public_tracking_frozen_at?: Date;
    numero_guia?: string;
    guia_sequence?: number;

    hora_entrega_real?: Date;
    storage_fee_start_at?: Date;
    late_pickup_fee?: number;
    lugar_entrega?: string;

    // Legacy compatibility fields
    direccion_delivery?: string;
    ciudad_envio?: string;
    sucursal?: Types.ObjectId;
    origen_sucursal?: Types.ObjectId;
    destino_sucursal?: Types.ObjectId;
    destino_paqueteria?: Types.ObjectId;
    nombre_flota?: string;
    precio_servicio?: number;
}
