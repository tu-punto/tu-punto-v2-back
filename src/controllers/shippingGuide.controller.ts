import { Request, Response } from "express";
import { Types } from "mongoose";
import { ShippingGuideService } from "../services/shippingGuide.service";
import { IGuiaEnvio } from "../entities/IGuiaEnvio";
import { uploadFileToS3 } from "../helpers/S3Client";
import { imageMimeTypes } from "../config/multerConfig";

export const getAllShippings = async (req: Request, res: Response) => {
    try {
        const shippingGuides = await ShippingGuideService.getAllShippings();
        res.json(shippingGuides);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Internal Server Error" });
    }
}

export const getSellerShippings = async (req: Request, res: Response) => {
    try {
        const { id } = req.params
        const shippingGuides = await ShippingGuideService.getSellerShippings(id);
        res.json(shippingGuides);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Internal Server Error" });
    }
}

export const getBranchShippings = async (req: Request, res: Response) => {
    try {
        const auth = res.locals.auth as { sucursalId?: string } | undefined;
        const branchId = String(auth?.sucursalId || req.params.id || "").trim();
        const shippingGuides = await ShippingGuideService.getBranchShippings(branchId);
        res.json(shippingGuides);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Internal Server Error" });
    }
}

export const uploadShipping = async (req: Request, res: Response) => {
    try {
        const auth = res.locals.auth as { role?: string; sellerId?: string } | undefined;
        const vendedorId = String(req.body.vendedor || auth?.sellerId || "").trim();
        const sucursalId = String(req.body.sucursal || "").trim();
        const files = Array.isArray(req.files) ? req.files : [];
        const guideImage = files.find((file: any) => String(file?.fieldname || "") === "imagen") as Express.Multer.File | undefined;
        const listFiles = files.filter((file: any) => String(file?.fieldname || "") === "lista_productos") as Express.Multer.File[];

        if (!Types.ObjectId.isValid(vendedorId)) {
            return res.status(400).json({ success: false, message: "No se pudo identificar el vendedor" });
        }
        if (!Types.ObjectId.isValid(sucursalId)) {
            return res.status(400).json({ success: false, message: "Debe seleccionar una sucursal valida" });
        }
        if (!listFiles.length) {
            return res.status(400).json({ success: false, message: "La lista de productos es obligatoria" });
        }
        if (req.body.enviado_por_flota && !guideImage) {
            return res.status(400).json({ success: false, message: "La foto de la guia de envio es obligatoria" });
        }
        if (!req.body.enviado_por_flota && guideImage) {
            return res.status(400).json({ success: false, message: "No debes adjuntar una guia si el envio no es por flota" });
        }
        if (guideImage && !imageMimeTypes.includes(guideImage.mimetype.toLowerCase() as (typeof imageMimeTypes)[number])) {
            return res.status(400).json({ success: false, message: "La guia debe ser una imagen" });
        }
        if (listFiles.length > 3) {
            return res.status(400).json({ success: false, message: "La lista de productos admite hasta 3 archivos" });
        }
        if (String(auth?.role || "").toLowerCase() === "seller" && auth?.sellerId && String(auth.sellerId) !== vendedorId) {
            return res.status(403).json({ success: false, message: "No autorizado para este vendedor" });
        }

        let shippingGuide: IGuiaEnvio = {
            vendedor: new Types.ObjectId(vendedorId),
            sucursal: new Types.ObjectId(sucursalId),
            descripcion: req.body.descripcion,
            observaciones: req.body.observaciones,
            enviado_por_flota: req.body.enviado_por_flota,
            fecha_subida: new Date(),
            lista_productos_keys: [],
            isRegistrado: false,
            lista_recibida: false,
        }
        if (guideImage) {
            const imagen_s3_key = await uploadFileToS3(guideImage.buffer, guideImage.originalname, guideImage.mimetype);
            shippingGuide = {
                ...shippingGuide, 
                imagen_key: imagen_s3_key
            }
        }
        const listKeys: string[] = [];
        for (const file of listFiles) {
            const key = await uploadFileToS3(file.buffer, file.originalname, file.mimetype);
            listKeys.push(key);
        }
        shippingGuide.lista_productos_keys = listKeys;
        const newShippingGuide = await ShippingGuideService.uploadShipping(shippingGuide);
        res.json({
            success: true,
            status: true,
            newShippingGuide,
        });
    } catch (error) {
        console.error(error);
        const message = error instanceof Error ? error.message : "Error registrando la guia";
        res.status(500).json({ success: false, message });
    }
}

export const markAsDelivered = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const updatedShipping = await ShippingGuideService.markAsDelivered(id);
        res.json({
            status: true,
            updatedShipping
        })
    } catch (error) {
        console.log(error);
        res.status(500).json({ error: "Internal Server Error" })
    }
}

export const markAsRegistered = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const updatedShipping = await ShippingGuideService.markAsRegistered(id);
        if (!updatedShipping) return res.status(409).json({ success: false, message: "La lista no existe o fue rechazada" });
        res.json({ status: true, updatedShipping });
    } catch (error) {
        console.log(error);
        res.status(500).json({ error: "Internal Server Error" });
    }
}

export const markListReceived = async (req: Request, res: Response) => {
    try {
        const updatedShipping = await ShippingGuideService.markListReceived(req.params.id);
        if (!updatedShipping) return res.status(409).json({ success: false, message: "La lista no existe o fue rechazada" });
        return res.json({ status: true, updatedShipping });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ error: "Internal Server Error" });
    }
};

export const updateObservations = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const observaciones = String(req.body?.observaciones || "");
        const updatedShipping = await ShippingGuideService.updateObservations(id, observaciones, req.body?.rechazar === true);
        if (!updatedShipping) return res.status(404).json({ success: false, message: "Lista no encontrada" });
        res.json({
            status: true,
            updatedShipping
        });
    } catch (error) {
        console.log(error);
        res.status(500).json({ error: "Internal Server Error" });
    }
}
