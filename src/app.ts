import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import { config } from "./config.js";
import { errorHandler } from "./lib/http.js";
import authRoutes from "./routes/auth.js";
import articleRoutes from "./routes/articles.js";
import clientRoutes from "./routes/clients.js";
import categoryRoutes from "./routes/categories.js";
import orderRoutes from "./routes/orders.js";
import conversationRoutes from "./routes/conversations.js";
import promotionRoutes from "./routes/promotions.js";
import dashboardRoutes from "./routes/dashboard.js";
import clientReviewRoutes from "./routes/client-reviews.js";
import notificationRoutes from "./routes/notifications.js";
import storefrontRoutes from "./routes/storefront.js";

export const app = express();
const allowedOrigins = new Set([config.frontendUrl]);
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.has(origin)) callback(null, true);
    else callback(new Error("Origine frontend non autorisée."));
  },
  credentials: true,
}));
app.use(express.json({ limit: "10mb" }));
app.use(cookieParser());
app.use("/media/client-reviews", express.static(config.clientReviewsStorageDir, {
  dotfiles: "deny",
  index: false,
  immutable: true,
  maxAge: "1y",
}));

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
app.get("/api/test", (_req, res) => res.json({ message: "oui je suis là" }));
app.use("/api/auth", authRoutes);
app.use("/api/articles", articleRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/api/clients", clientRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/conversations", conversationRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/client-reviews", clientReviewRoutes);
app.use("/api/storefront", storefrontRoutes);
app.use(errorHandler);
