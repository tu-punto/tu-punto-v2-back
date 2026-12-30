import "dotenv/config";
import express, { Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import connectToMongoDB from "./config/mongoConnection";
import routes from "./routes";
import { initializeExternalIntegration } from "./services/externalDelivery.service";
import { seedSucursal } from "./seeds/seedSucursal";
import { seedUser } from "./seeds/seedUser";
import { seedFinanceFluxCategory } from "./seeds/seedFinanceFluxCategory";
import { NotificationService } from "./services/notification.service";
import { SellerService } from "./services/seller.service";
import { validateProductionSecrets } from "./config/secrets";
import { FinanceStatsAggregateService } from "./services/financeStatsAggregate.service";

const app: Express = express();
const port = process.env.PORT || process.env.SERVER_PORT || 3000;
const client_url = process.env.CLIENT_URL || "http://localhost:5173";
const client_url2 = process.env.CLIENT_URL_2 || "http://localhost:5173";

validateProductionSecrets();

connectToMongoDB().then(async () => {
  await initializeExternalIntegration();
  //await seedSucursal();
  //await seedUser();
  // await seedFinanceFluxCategory();
  app.use(
    cors({
      origin: [client_url, client_url2],
      credentials: true,
      exposedHeaders: ["Set-Cookie"],
    })
  );

  app.use(["/integration/deliveries", "/external-integrations"], express.json({ limit: "32kb", strict: true }));
  app.use(express.json());
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));

  app.use((req, _res, next) => {
    if (req.method === "POST" && req.originalUrl.includes("/user/change-password")) {
      console.log("[change-password] incoming request", {
        method: req.method,
        originalUrl: req.originalUrl,
        baseUrl: req.baseUrl,
        hasTokenCookie: Boolean(req.cookies?.token),
      });
    }
    next();
  });

  app.use(routes);
  app.use((error: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.path.startsWith("/integration/deliveries") && !req.path.startsWith("/external-integrations")) return next(error);
    const tooLarge = error?.type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({ success: false, error: { code: tooLarge ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON", message: tooLarge ? "El cuerpo no puede superar 32 KiB" : "Solicitud JSON invalida" } });
  });
  NotificationService.startReminderScheduler();
  SellerService.startAutoRenewalScheduler();
  FinanceStatsAggregateService.startReconcileScheduler();

  app.listen(Number(port), "0.0.0.0", () => {
    console.log(`Server running on port ${port}`);
  });
});
