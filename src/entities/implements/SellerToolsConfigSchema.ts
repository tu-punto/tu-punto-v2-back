import { Schema, model } from "mongoose";

const schema = new Schema({
  key: { type: String, required: true, unique: true, default: "global" },
  enabled: { type: Boolean, default: false },
  version: { type: Number, default: 0 },
  prices: {
    dashboard: { type: Number, default: 0, min: 0 },
    inventory: { type: Number, default: 0, min: 0 },
    alerts: { type: Number, default: 0, min: 0 },
  },
}, { timestamps: true, collection: "SellerToolsConfig" });

export const SellerToolsConfigModel = model("SellerToolsConfig", schema);
