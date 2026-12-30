import { Schema, model, Types } from "mongoose";

const ExternalIntegrationSchema = new Schema({
  sellerId: { type: Types.ObjectId, ref: "Vendedor", required: true, index: true },
  name: { type: String, required: true, trim: true },
  keyHash: { type: String, required: true, unique: true, select: false },
  keyPrefix: { type: String, required: true },
  active: { type: Boolean, default: true },
  lastUsedAt: { type: Date }
}, { timestamps: true, collection: "ExternalIntegration" });

const ExternalIntegrationDeliverySchema = new Schema({
  integrationId: { type: Types.ObjectId, ref: "ExternalIntegration", required: true },
  externalOrderId: { type: String, required: true },
  fingerprint: { type: String, required: true },
  type: { type: String, enum: ["stock", "simple"], required: true },
  shippingId: { type: Types.ObjectId, ref: "Pedido" },
  packageId: { type: Types.ObjectId, ref: "VentaExterna" },
  status: { type: String, enum: ["success", "failed"], required: true },
  response: { type: Schema.Types.Mixed },
  error: { type: String, default: "" },
  errorCode: { type: String, default: "" }
}, { timestamps: true, collection: "ExternalIntegrationDelivery" });
ExternalIntegrationDeliverySchema.index({ integrationId: 1, externalOrderId: 1 }, { unique: true });
ExternalIntegrationDeliverySchema.index({ integrationId: 1, createdAt: -1 });

const ExternalSkuSchema = new Schema({
  integrationId: { type: Types.ObjectId, ref: "ExternalIntegration", required: true },
  sku: { type: String, required: true, maxlength: 100 },
  productId: { type: Types.ObjectId, ref: "Producto", required: true },
  variantKey: { type: String, required: true },
  branchId: { type: Types.ObjectId, ref: "Sucursal", required: true },
}, { timestamps: true, collection: "ExternalIntegrationSku" });
ExternalSkuSchema.index({ integrationId: 1, sku: 1 }, { unique: true });

const IntegrationRateLimitSchema = new Schema({
  _id: { type: String, required: true },
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true },
}, { collection: "ExternalIntegrationRateLimit", versionKey: false });
IntegrationRateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ExternalIntegrationModel = model("ExternalIntegration", ExternalIntegrationSchema);
export const ExternalIntegrationDeliveryModel = model("ExternalIntegrationDelivery", ExternalIntegrationDeliverySchema);
export const ExternalIntegrationSkuModel = model("ExternalIntegrationSku", ExternalSkuSchema);
export const IntegrationRateLimitModel = model("ExternalIntegrationRateLimit", IntegrationRateLimitSchema);

const ActivitySchema = new Schema({
  integrationId: { type: Types.ObjectId, required: true },
  externalOrderId: { type: String, maxlength: 100 },
  type: { type: String },
  status: { type: String, required: true },
  errorCode: { type: String },
  createdAt: { type: Date, default: Date.now },
}, { collection: "ExternalIntegrationActivity" });
ActivitySchema.index({ integrationId: 1, createdAt: -1 });
ActivitySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
export const ExternalIntegrationActivityModel = model("ExternalIntegrationActivity", ActivitySchema);
