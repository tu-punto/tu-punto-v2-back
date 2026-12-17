import { Router } from "express";
import { ProductController } from "../controllers/product.controller";
import { requireAuth, requireRole, requireSellerOwnership } from "../middlewares/auth.middleware";
import { uploadVariantImages } from "../middlewares/upload.middleware";
import { ProductMergePreviewService } from "../services/productMergePreview.service";

const productRouter = Router();

productRouter.post("/merge/preview", requireAuth, requireRole("admin", "operator", "superadmin"), async (req, res) => {
  try {
    const { primaryId, productIds } = req.body || {};
    if (typeof primaryId !== "string" || !Array.isArray(productIds)) {
      return res.status(400).json({ success: false, message: "Selecciona los productos a revisar" });
    }
    const preview = await ProductMergePreviewService.preview(primaryId, productIds);
    return res.json({ success: true, preview });
  } catch (error) {
    return res.status(400).json({ success: false, message: error instanceof Error ? error.message : "No se pudo revisar la unión" });
  }
});

productRouter.post("/merge/link", requireAuth, requireRole("admin", "operator", "superadmin"), async (_req, res) => {
  return res.status(409).json({ success: false, message: "La unión todavía no está disponible mientras se completa la recuperación ante fallos" });
});

productRouter.post("/merge/recover", requireAuth, requireRole("admin", "operator", "superadmin"), async (req, res) => {
  try {
    await ProductMergePreviewService.recover(String(req.body?.primaryId || ""));
    return res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ success: false, message: error instanceof Error ? error.message : "No se pudo sincronizar" });
  }
});

// GET
productRouter.get("/", ProductController.getProduct);
productRouter.get("/flat", ProductController.getFlatProductList);
productRouter.get("/flat/list", ProductController.getFlatProductListPage);
productRouter.get(
  "/seller/inventory/all",
  requireAuth,
  requireRole("seller"),
  ProductController.getSellerInventoryAll
);
productRouter.get(
  "/seller/inventory",
  requireAuth,
  requireRole("seller"),
  ProductController.getSellerInventoryList
);
productRouter.get(
  "/seller/product-info",
  requireAuth,
  requireRole("seller"),
  ProductController.getSellerProductInfoList
);
productRouter.get(
  "/admin/seller/product-info",
  requireAuth,
  requireRole("admin"),
  ProductController.getAdminSellerProductInfoList
);
productRouter.get(
  "/superadmin/variant-inventory",
  requireAuth,
  requireRole("superadmin"),
  ProductController.getSuperadminVariantInventoryList
);
productRouter.get("/features/:id", ProductController.getFeatures);
productRouter.get("/category/:id", ProductController.getProductCategory);
productRouter.get("/seller/:id", requireSellerOwnership("id"), ProductController.getAllProductsEntryAmountBySellerId);
productRouter.get("/stock/:idProduct", ProductController.getAllStockByProductId);
productRouter.get("/:idProduct/sucursal/:idSucursal", ProductController.getProductStock);
productRouter.get("/temporales", ProductController.getTemporaryProducts);

  productRouter.get("/:id/qr", ProductController.getProductQR); 
  productRouter.get("/qr/:qrCode", ProductController.findProductByQR);
  productRouter.get("/variant-qr/code/:qrCode", ProductController.findVariantByQRCode);
  productRouter.get("/variant-qr/resolve", ProductController.resolveVariantQRPayload);
  productRouter.get("/variant-qr/list", ProductController.listVariantQR);
  productRouter.get("/variant-qr-group/resolve", ProductController.resolveVariantQRGroupPayload);
  productRouter.get("/variant-qr-group/list", ProductController.listVariantQRGroup);
  productRouter.get("/variant-qr-group/:id", ProductController.getVariantQRGroup);

productRouter.get("/:id", ProductController.getProductById);

// POST
productRouter.post("/register", requireAuth, requireRole("admin", "operator", "seller"), ProductController.registerProductVariants);
productRouter.post("/registerVariant", requireAuth, requireRole("admin", "operator", "seller"), ProductController.registerProduct);
productRouter.post("/addFeatures", requireAuth, requireRole("admin", "operator", "seller"), ProductController.addFeatureToProduct);
productRouter.post("/add-variant", requireAuth, requireRole("admin", "operator", "seller"), ProductController.addVariantToProduct);
productRouter.post("/generate-ingress-pdf", requireAuth, requireRole("admin", "operator", "seller"), ProductController.generateIngressPDF);
productRouter.post(
  "/inventory-qr-report",
  requireAuth,
  requireRole("admin", "operator", "superadmin"),
  ProductController.generateInventoryQRReport
);

  productRouter.post("/:id/regenerate-qr", requireAuth, requireRole("admin", "operator", "seller"), ProductController.regenerateProductQR); // Regenerar QR
  productRouter.post("/variant-qr/generate", requireAuth, requireRole("admin", "operator", "seller"), ProductController.generateVariantQR);
  productRouter.post("/variant-qr/batch-generate", requireAuth, requireRole("admin", "operator", "seller"), ProductController.batchGenerateVariantQR);
  productRouter.post("/variant-qr/migrate-variant-keys", requireAuth, requireRole("admin", "operator", "seller"), ProductController.migrateVariantKeys);
  productRouter.post("/variant-qr-group/create", requireAuth, requireRole("admin", "operator", "seller"), ProductController.createVariantQRGroup);
  productRouter.post("/variant-qr-group/:id/generate-qr", requireAuth, requireRole("admin", "operator", "seller"), ProductController.generateVariantQRGroup);

  // PUT
  productRouter.put("/update-price", requireAuth, requireRole("admin", "operator", "seller"), ProductController.updatePrice);
  productRouter.put("/update-subvariant-stock", requireAuth, requireRole("admin", "operator", "seller"), ProductController.updateSubvariantStock);
  productRouter.put("/variant-qr-group/:id", requireAuth, requireRole("admin", "operator", "seller"), ProductController.updateVariantQRGroup);

  //PATCH
productRouter.patch(
  "/superadmin/variant-stock",
  requireAuth,
  requireRole("superadmin"),
  ProductController.updateVariantStockByBranchForSuperadmin
);
productRouter.post(
  "/superadmin/complete-branch-variants/preview",
  requireAuth,
  requireRole("superadmin"),
  ProductController.previewMissingBranchVariantsForSuperadmin
);
productRouter.post(
  "/superadmin/complete-branch-variants",
  requireAuth,
  requireRole("superadmin"),
  ProductController.completeMissingBranchVariantsForSuperadmin
);
productRouter.patch(
  "/superadmin/variant-rename",
  requireAuth,
  requireRole("superadmin"),
  ProductController.renameVariantForSuperadmin
);
productRouter.post(
  "/superadmin/variant-duplicate",
  requireAuth,
  requireRole("superadmin"),
  ProductController.duplicateVariantForSuperadmin
);
productRouter.patch(
  "/:productId/sucursal/:sucursalId/variant/:variantKey/extras",
  requireAuth,
  requireRole("seller"),
  uploadVariantImages.array("imagenes", 4),
  ProductController.updateVariantExtrasBySeller
);
productRouter.delete(
  "/superadmin/variant",
  requireAuth,
  requireRole("superadmin"),
  ProductController.deleteVariantForSuperadmin
);
productRouter.delete(
  "/seller/variant",
  requireAuth,
  requireRole("seller"),
  ProductController.deleteVariantForSeller
);

export default productRouter;
