import { Router } from "express";
import { createCatalogOrder, expireCatalogOrder, getCatalogSnapshot } from "../controllers/catalogIntegration.controller";
import { requireCatalogIntegrationToken } from "../middlewares/integration.middleware";

const catalogIntegrationRouter = Router();

catalogIntegrationRouter.use(requireCatalogIntegrationToken);
catalogIntegrationRouter.get("/snapshot", getCatalogSnapshot);
catalogIntegrationRouter.post("/orders", createCatalogOrder);
catalogIntegrationRouter.post("/orders/:id/expire", expireCatalogOrder);

export default catalogIntegrationRouter;
