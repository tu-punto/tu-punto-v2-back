import { Router } from "express";
import * as SellerController from '../controllers/seller.controller'
import { requireRole, requireSellerFeature, requireSellerOwnership } from "../middlewares/auth.middleware";
import upload from "../config/multerConfig";
import * as SellerToolsController from "../controllers/sellerTools.controller";

const sellerRouter = Router();

sellerRouter.get('/tools/config', requireRole("admin", "operator", "superadmin"), SellerToolsController.getConfig);
sellerRouter.put('/tools/config', requireRole("superadmin"), SellerToolsController.updateConfig);
sellerRouter.get('/tools/offer', requireRole("seller"), SellerToolsController.getOffer);
sellerRouter.post('/tools/offer', requireRole("seller"), SellerToolsController.respondOffer);

sellerRouter.get('/summary/services', requireRole("admin"), SellerController.getServicesSummary);
sellerRouter.get('/clients/status', requireRole("admin"), SellerController.getClientsStatusList);
sellerRouter.get('/clients/simple-package', requireRole("admin", "operator", "superadmin"), SellerController.getSimplePackageClientsList);
sellerRouter.get('/clients/payment-requests-since-july-2026', requireRole("admin", "operator", "superadmin"), SellerController.getPaymentRequestClientsSinceJuly2026);
sellerRouter.get('/payment-limit', requireRole("admin", "operator", "seller", "superadmin"), SellerController.getSellerPaymentLimit);
sellerRouter.put('/payment-limit', requireRole("superadmin"), SellerController.updateSellerPaymentLimit);
// El granjero solo recibe los vendedores autorizados (el controlador aplica ese filtro).
sellerRouter.get('/basic', requireRole("admin", "operator", "seller", "farmer", "superadmin"), SellerController.getSellersBasic);
sellerRouter.get('/metrics', requireRole("admin", "operator", "superadmin"), SellerController.getSellerMetrics);
sellerRouter.get('/summary', requireRole("admin", "operator", "superadmin"), SellerController.getSellersSummary);
sellerRouter.get('/alerts', requireRole("admin", "operator", "superadmin"), SellerController.getSellerAlerts);
sellerRouter.get('/', requireRole("admin", "operator", "seller", "superadmin"), SellerController.getSellers);
sellerRouter.post('/register', requireRole("admin"), SellerController.registerSeller);
sellerRouter.post('/auto-renew', requireRole("admin"), SellerController.autoRenewSellers);
sellerRouter.put('/update/:id', requireRole("admin", "seller"), requireSellerOwnership("id"), SellerController.updateSeller);
sellerRouter.get('/:id', requireRole("admin", "operator", "seller"), requireSellerOwnership("id"), SellerController.getSeller);
sellerRouter.get('/:id/dashboard', requireRole("admin", "seller"), requireSellerFeature("can_access_seller_dashboard"), requireSellerOwnership("id"), SellerController.getSellerDashboard);
sellerRouter.put("/renew/:id", requireRole("admin"), SellerController.renewSeller);
sellerRouter.post("/:id/payment-request", requireRole("seller"), requireSellerOwnership("id"), upload.single("qr_pago"), SellerController.requestSellerPayment);
sellerRouter.post("/:id/cancel-payment-request", requireRole("admin"), SellerController.cancelSellerPaymentRequest);
sellerRouter.post("/:id/admin-decline-service", requireRole("admin", "operator"), SellerController.declineSellerService);
sellerRouter.post("/:id/cancel-decline-service", requireRole("admin", "operator"), SellerController.cancelSellerServiceDecline);
sellerRouter.post("/:id/decline-service", requireRole("seller"), requireSellerOwnership("id"), SellerController.declineSellerService);
sellerRouter.post("/:id/pay", requireRole("admin"), SellerController.paySellerDebt);
sellerRouter.post("/:id/recovery-charge", requireRole("admin"), SellerController.createSellerRecoveryCharge);
sellerRouter.get('/:id/debts', requireRole("admin", "seller"), requireSellerOwnership("id"), SellerController.getSellerDebts);
sellerRouter.get('/:id/payment-proofs', requireRole("admin", "seller"), requireSellerOwnership("id"), SellerController.getSellerPaymentProofs); 

export default sellerRouter;
