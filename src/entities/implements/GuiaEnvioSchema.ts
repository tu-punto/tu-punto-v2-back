import { Schema, model } from 'mongoose';
import { IGuiaEnvioDocument } from '../documents/IGuiaEnvioDocument';

const GuiaEnvioSchema = new Schema({
    vendedor: {
        type: Schema.Types.ObjectId,
        ref: 'Vendedor',
        required: true
    },
    sucursal: {
        type: Schema.Types.ObjectId,
        ref: 'Sucursal',
        required: true
    },
    descripcion: {
        type: String,
        maxlength: 200,
        default: ''
    },
    fecha_subida: {
        type: Date,
        default: Date.now
    },
    imagen_key: {
        type: String,
        required: false
    },
    enviado_por_flota: {
        type: Boolean,
        required: false
    },
    lista_productos_keys: {
        type: [String],
        default: []
    },
    observaciones: {
        type: String,
        default: ''
    },
    isRecogido: {
        type: Boolean,
        default: false
    },
    isRegistrado: {
        type: Boolean
    },
    lista_recibida: {
        type: Boolean
    },
    lista_rechazada: {
        type: Boolean,
        default: false
    }
},{
    collection: 'GuiaEnvio',
    timestamps: false
})

export const GuiaEnviosModel = model<IGuiaEnvioDocument>('GuiaEnvio', GuiaEnvioSchema)
