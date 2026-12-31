const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");

const app = express();
const PORT = process.env.PORT || 4000;

app.set("trust proxy", true);

const DATA_FILE = path.join(__dirname, "catalog.json");
const PAYMENTS_FILE = path.join(__dirname, "payments.json");
const UPLOAD_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: "25mb" }));
app.use("/uploads", express.static(UPLOAD_DIR));

const BUNNY_STORAGE_ZONE = process.env.BUNNY_STORAGE_ZONE;
const BUNNY_CDN_BASE_URL = (process.env.BUNNY_CDN_BASE_URL || "").replace(/\/+$/, "");

const bunnyConfigured = Boolean(
  BUNNY_STORAGE_ZONE &&
  process.env.BUNNY_S3_ACCESS_KEY &&
  process.env.BUNNY_S3_SECRET_KEY &&
  process.env.BUNNY_S3_ENDPOINT &&
  BUNNY_CDN_BASE_URL
);

const bunnyS3 = bunnyConfigured
  ? new S3Client({
      region: process.env.BUNNY_S3_REGION || "jh",
      endpoint: process.env.BUNNY_S3_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.BUNNY_S3_ACCESS_KEY,
        secretAccessKey: process.env.BUNNY_S3_SECRET_KEY
      }
    })
  : null;

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (err) {
    console.error("Erreur lecture JSON:", filePath, err.message);
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpFile, filePath);
}

function readCatalog() {
  const data = readJsonSafe(DATA_FILE, {
    media: [],
    shorts: [],
    episodes: []
  });

  return {
    media: Array.isArray(data.media) ? data.media : [],
    shorts: Array.isArray(data.shorts) ? data.shorts : [],
    episodes: Array.isArray(data.episodes) ? data.episodes : []
  };
}

function writeCatalog(data) {
  writeJsonAtomic(DATA_FILE, {
    media: Array.isArray(data.media) ? data.media : [],
    shorts: Array.isArray(data.shorts) ? data.shorts : [],
    episodes: Array.isArray(data.episodes) ? data.episodes : []
  });
}

function readPayments() {
  const data = readJsonSafe(PAYMENTS_FILE, { payments: {} });
  return data.payments && typeof data.payments === "object"
    ? data.payments
    : {};
}

function writePayments(payments) {
  writeJsonAtomic(PAYMENTS_FILE, { payments });
}

function generateId() {
  return Date.now() * 1000 + crypto.randomInt(0, 999);
}

const allowedExt = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif",
  ".mp4", ".webm", ".mov", ".m4v"
]);

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOAD_DIR),
  filename: (_, file, cb) => {
    const rawExt = path.extname(file.originalname || "").toLowerCase();
    const ext = allowedExt.has(rawExt) ? rawExt : ".bin";
    cb(null, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 }
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "movies-ia-backend",
    bunnyConfigured
  });
});

app.get("/api/catalog", (req, res) => {
  res.json(readCatalog());
});

// Envoi des vidéos et affiches vers Bunny
app.post("/api/upload", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Aucun fichier reçu" });
  }

  if (!bunnyConfigured || !bunnyS3) {
    try {
      await fs.promises.unlink(req.file.path);
    } catch (_) {}

    return res.status(503).json({
      error: "Le stockage Bunny n'est pas encore configuré."
    });
  }

  const objectKey = `uploads/${req.file.filename}`;

  try {
    const fileStream = fs.createReadStream(req.file.path);
    const fileStats = await fs.promises.stat(req.file.path);

    await bunnyS3.send(new PutObjectCommand({
      Bucket: BUNNY_STORAGE_ZONE,
      Key: objectKey,
      Body: fileStream,
      ContentLength: fileStats.size,
      ContentType: req.file.mimetype || "application/octet-stream"
    }));

    await fs.promises.unlink(req.file.path);

    res.status(201).json({
      url: `${BUNNY_CDN_BASE_URL}/${objectKey}`,
      storage: "bunny"
    });
  } catch (err) {
    console.error("Erreur envoi Bunny:", err);

    try {
      await fs.promises.unlink(req.file.path);
    } catch (_) {}

    res.status(502).json({
      error: "Impossible d'envoyer le fichier vers Bunny Storage."
    });
  }
});

// Publier un film, une série ou un anime
app.post("/api/media", (req, res) => {
  const title = String(req.body.title || "").trim();

  if (!title) {
    return res.status(400).json({ error: "Le titre est obligatoire" });
  }

  const data = readCatalog();

  const item = {
    id: generateId(),
    title,
    media_type: req.body.media_type || "film",
    genre: req.body.genre || "Action",
    rating: String(req.body.rating || "8.5"),
    release_year: Number(req.body.release_year) || 2026,
    description: String(req.body.description || ""),
    poster_url: String(req.body.poster_url || ""),
    video_url: String(req.body.video_url || ""),
    episodes: Array.isArray(req.body.episodes) ? req.body.episodes : []
  };

  data.media.unshift(item);
  writeCatalog(data);

  res.status(201).json(item);
});

// Ajouter un épisode
app.post("/api/media/:id/episodes", (req, res) => {
  const data = readCatalog();
  const id = Number(req.params.id);

  const mediaItem = data.media.find(
    (m) => Number(m.id) === id
  );

  if (!mediaItem) {
    return res.status(404).json({ error: "Programme introuvable" });
  }

  if (!Array.isArray(mediaItem.episodes)) {
    mediaItem.episodes = [];
  }

  const ep = {
    id: generateId(),
    num: String(req.body.num || "01"),
    title: String(req.body.title || "Épisode").trim(),
    duration: String(req.body.duration || "01:45"),
    price: Math.max(0, Number(req.body.price) || 0),
    videoUrl: String(req.body.videoUrl || req.body.video_url || "")
  };

  mediaItem.episodes.push(ep);

  mediaItem.episodes.sort((a, b) =>
    (parseInt(a.num, 10) || 0) - (parseInt(b.num, 10) || 0)
  );

  writeCatalog(data);
  res.status(201).json(ep);
});

// Supprimer un programme
app.delete("/api/media/:id", (req, res) => {
  const data = readCatalog();
  const id = Number(req.params.id);
  const before = data.media.length;

  data.media = data.media.filter(
    (m) => Number(m.id) !== id
  );

  writeCatalog(data);
  res.json({ ok: true, deleted: before - data.media.length });
});

// Publier un Short
app.post("/api/shorts", (req, res) => {
  const title = String(req.body.title || "").trim();

  if (!title) {
    return res.status(400).json({ error: "Le titre est obligatoire" });
  }

  const data = readCatalog();

  const item = {
    id: generateId(),
    title,
    description: String(req.body.description || ""),
    release_year: Number(req.body.release_year) || 2026,
    poster_url: String(req.body.poster_url || ""),
    video_url: String(req.body.video_url || ""),
    episodes: Array.isArray(req.body.episodes) ? req.body.episodes : []
  };

  data.shorts.unshift(item);
  writeCatalog(data);
  res.status(201).json(item);
});

// Supprimer un Short
app.delete("/api/shorts/:id", (req, res) => {
  const data = readCatalog();
  const id = Number(req.params.id);
  const before = data.shorts.length;

  data.shorts = data.shorts.filter(
    (s) => Number(s.id) !== id
  );

  writeCatalog(data);
  res.json({ ok: true, deleted: before - data.shorts.length });
});

// Initialiser un paiement
app.post("/api/payments/init", (req, res) => {
  const amount = Number(req.body.amount) || 0;

  if (amount <= 0) {
    return res.status(400).json({ error: "Montant invalide" });
  }

  const reference = String(req.body.reference || `MIA-${Date.now()}`);
  const payments = readPayments();

  payments[reference] = {
    reference,
    kind: req.body.kind || "coins",
    plan: req.body.plan || null,
    coinsAmount: Number(req.body.coinsAmount) || 0,
    bonusCoins: Number(req.body.bonusCoins) || 0,
    amount,
    currency: req.body.currency || "XAF",
    countryCode: req.body.countryCode || "+241",
    paymentMethod: req.body.paymentMethod || "card",
    paymentLabel: req.body.paymentLabel || "Carte Bancaire",
    phone: req.body.phone || null,
    email: req.body.email || "",
    status: "pending",
    createdAt: new Date().toISOString()
  };

  writePayments(payments);

  res.status(201).json({
    reference,
    status: "pending",
    message: "Transaction initialisée. En attente de confirmation opérateur/webhook."
  });
});

// Vérifier le statut d'un paiement
app.get("/api/payments/status/:reference", (req, res) => {
  const ref = req.params.reference;
  const payments = readPayments();
  const tx = payments[ref];

  if (!tx) {
    return res.status(404).json({ error: "Transaction introuvable" });
  }

  res.json({
    reference: tx.reference,
    status: tx.status
  });
});

// Confirmation opérateur par webhook
app.post("/api/payments/webhook", (req, res) => {
  const secret = process.env.WEBHOOK_SECRET;

  if (secret && req.headers["x-webhook-secret"] !== secret) {
    return res.status(401).json({ error: "Signature invalide" });
  }

  const reference = String(req.body.reference || "");
  const status = String(req.body.status || "").toLowerCase();

  if (!reference || !["paid", "failed", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "Paramètres webhook invalides" });
  }

  const payments = readPayments();

  if (!payments[reference]) {
    return res.status(404).json({ error: "Transaction introuvable" });
  }

  payments[reference].status = status;
  payments[reference].updatedAt = new Date().toISOString();

  writePayments(payments);

  res.json({ ok: true, reference, status });
});

app.use((err, req, res, next) => {
  console.error("Erreur serveur:", err.message);
  res.status(400).json({ error: err.message || "Erreur interne" });
});

app.listen(PORT, () => {
  console.log(`MOVIES IA API en ligne sur http://localhost:${PORT}`);
});
