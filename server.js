const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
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
app.use(express.json({
  limit: "25mb",
  verify: (req, res, buffer) => {
    // Keep the exact request bytes for Moneroo webhook signature verification.
    req.rawBody = Buffer.from(buffer);
  }
}));
app.use("/uploads", express.static(UPLOAD_DIR));

// PostgreSQL : comptes membres et soldes initiaux.
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : null;
const JWT_SECRET = process.env.JWT_SECRET || "";
let databaseReady = false;

async function initializeDatabase() {
  if (!pool) {
    console.warn("DATABASE_URL absent : authentification désactivée.");
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS members (
      id BIGSERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      coins INTEGER NOT NULL DEFAULT 250 CHECK (coins >= 0),
      plan VARCHAR(30) NOT NULL DEFAULT 'Discovery',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_transactions (
      id BIGSERIAL PRIMARY KEY,
      member_id BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'Validé',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  databaseReady = true;
  console.log("PostgreSQL : tables membres prêtes.");
}

function publicMember(row) {
  return {
    id: String(row.id), name: row.name, email: row.email,
    coins: Number(row.coins), plan: row.plan, createdAt: row.created_at
  };
}

function createMemberToken(member) {
  if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error("JWT_SECRET doit contenir au moins 32 caractères.");
  return jwt.sign({ sub: String(member.id) }, JWT_SECRET, { expiresIn: "30d" });
}

async function requireMember(req, res, next) {
  try {
    if (!databaseReady || !pool) return res.status(503).json({ error: "La base de données n'est pas encore prête." });
    if (!JWT_SECRET || JWT_SECRET.length < 32) return res.status(503).json({ error: "La variable JWT_SECRET doit être configurée sur Render." });
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Veuillez vous connecter." });
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query("SELECT id, name, email, coins, plan, created_at FROM members WHERE id = $1", [decoded.sub]);
    if (!result.rows[0]) return res.status(401).json({ error: "Compte introuvable." });
    req.member = result.rows[0];
    next();
  } catch (err) {
    if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") return res.status(401).json({ error: "Session expirée. Veuillez vous reconnecter." });
    console.error("Erreur authentification :", err.message);
    return res.status(500).json({ error: "Erreur lors de la vérification du compte." });
  }
}

app.post("/api/auth/register", async (req, res) => {
  try {
    if (!databaseReady || !pool) return res.status(503).json({ error: "La base de données n'est pas prête." });
    if (!JWT_SECRET || JWT_SECRET.length < 32) return res.status(503).json({ error: "Configuration de sécurité incomplète sur le serveur." });
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Le nom doit contenir entre 2 et 100 caractères." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Adresse e-mail invalide." });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Le mot de passe doit contenir au moins 8 caractères." });
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO members (name, email, password_hash, coins, plan) VALUES ($1, $2, $3, 250, 'Discovery') RETURNING id, name, email, coins, plan, created_at`,
      [name, email, passwordHash]
    );
    const member = result.rows[0];
    await pool.query("INSERT INTO member_transactions (member_id, description, amount, status) VALUES ($1, $2, $3, $4)", [member.id, "Bonus de bienvenue MOVIES IA", 250, "Validé"]);
    return res.status(201).json({ token: createMemberToken(member), member: publicMember(member) });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Cette adresse e-mail possède déjà un compte." });
    console.error("Erreur inscription :", err.message);
    return res.status(500).json({ error: "Impossible de créer le compte pour le moment." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    if (!databaseReady || !pool) return res.status(503).json({ error: "La base de données n'est pas prête." });
    if (!JWT_SECRET || JWT_SECRET.length < 32) return res.status(503).json({ error: "Configuration de sécurité incomplète sur le serveur." });
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const result = await pool.query("SELECT id, name, email, password_hash, coins, plan, created_at FROM members WHERE email = $1", [email]);
    const member = result.rows[0];
    if (!member || !(await bcrypt.compare(password, member.password_hash))) return res.status(401).json({ error: "Adresse e-mail ou mot de passe incorrect." });
    return res.json({ token: createMemberToken(member), member: publicMember(member) });
  } catch (err) {
    console.error("Erreur connexion :", err.message);
    return res.status(500).json({ error: "Impossible de se connecter pour le moment." });
  }
});

app.get("/api/auth/me", requireMember, async (req, res) => {
  const tx = await pool.query("SELECT description, amount, status, created_at FROM member_transactions WHERE member_id = $1 ORDER BY created_at DESC LIMIT 50", [req.member.id]);
  res.json({ member: publicMember(req.member), transactions: tx.rows });
});

// Lecture seule : les crédits seront modifiés uniquement après validation serveur Moneroo.
app.get("/api/account/wallet", requireMember, async (req, res) => {
  const tx = await pool.query("SELECT description, amount, status, created_at FROM member_transactions WHERE member_id = $1 ORDER BY created_at DESC LIMIT 50", [req.member.id]);
  res.json({ coins: Number(req.member.coins), plan: req.member.plan, transactions: tx.rows });
});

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
    bunnyConfigured,
    databaseConfigured: Boolean(pool),
    databaseReady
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

// -------------------- MONEROO PAYMENTS --------------------

const MONEROO_API_BASE = "https://api.moneroo.io";
const MONEROO_SECRET_KEY = process.env.MONEROO_SECRET_KEY;
const MONEROO_WEBHOOK_SECRET = process.env.MONEROO_WEBHOOK_SECRET;
const MONEROO_RETURN_URL = process.env.MONEROO_RETURN_URL;
const MONEROO_CURRENCY = (process.env.MONEROO_CURRENCY || "XAF").toUpperCase();

async function monerooRequest(endpoint, options = {}) {
  if (!MONEROO_SECRET_KEY) {
    throw new Error("MONEROO_SECRET_KEY manquante dans les variables Render.");
  }

  const response = await fetch(`${MONEROO_API_BASE}${endpoint}`, {
    ...options,
    headers: {
      "Authorization": `Bearer ${MONEROO_SECRET_KEY}`,
      "Accept": "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const raw = await response.text();
  let result = {};
  try {
    result = raw ? JSON.parse(raw) : {};
  } catch (_) {
    throw new Error(`Réponse Moneroo illisible (HTTP ${response.status}).`);
  }

  if (!response.ok || result.success === false) {
    const detail = result.message || result.error || `HTTP ${response.status}`;
    throw new Error(`Moneroo : ${detail}`);
  }

  return result;
}

function getCurrencyCode(paymentData) {
  const currency = paymentData && paymentData.currency;
  if (typeof currency === "string") return currency.toUpperCase();
  if (currency && typeof currency.code === "string") return currency.code.toUpperCase();
  return "";
}

function findLocalPaymentByMonerooId(payments, monerooId) {
  return Object.values(payments).find(
    (payment) => String(payment.monerooPaymentId || "") === String(monerooId)
  );
}

async function verifyMonerooPayment(monerooPaymentId) {
  const result = await monerooRequest(
    `/v1/payments/${encodeURIComponent(monerooPaymentId)}/verify`,
    { method: "GET" }
  );
  return result.data || {};
}

function markPaymentFromVerifiedData(payment, verified) {
  const verifiedStatus = String(verified.status || "").toLowerCase();
  const verifiedCurrency = getCurrencyCode(verified);
  const verifiedAmount = Number(verified.amount);

  // Do not mark a transaction as paid unless amount and currency match.
  if (verifiedStatus === "success") {
    if (verifiedCurrency !== String(payment.currency).toUpperCase()) {
      throw new Error("La devise confirmée par Moneroo ne correspond pas à la commande.");
    }
    if (!Number.isFinite(verifiedAmount) || verifiedAmount < Number(payment.amount)) {
      throw new Error("Le montant confirmé par Moneroo est inférieur au montant attendu.");
    }
    payment.status = "paid";
  } else if (["failed", "cancelled", "canceled"].includes(verifiedStatus)) {
    payment.status = verifiedStatus === "failed" ? "failed" : "cancelled";
  } else {
    payment.status = "pending";
  }

  payment.monerooStatus = verifiedStatus || "unknown";
  payment.updatedAt = new Date().toISOString();
}

// Initialiser un vrai paiement Moneroo et renvoyer l'URL de paiement au site.
app.post("/api/payments/init", async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(400).json({ error: "Le montant doit être un nombre entier positif." });
    }

    if (!MONEROO_RETURN_URL) {
      return res.status(503).json({
        error: "MONEROO_RETURN_URL manque dans les variables d'environnement Render."
      });
    }

    const email = String(req.body.email || req.body.customer?.email || "").trim();
    if (!email) {
      return res.status(400).json({ error: "L'adresse e-mail du client est obligatoire." });
    }

    const firstName = String(
      req.body.first_name || req.body.firstName || req.body.customer?.first_name || "Client"
    ).trim();
    const lastName = String(
      req.body.last_name || req.body.lastName || req.body.customer?.last_name || "MOVIES IA"
    ).trim();

    const reference = String(req.body.reference || `MIA-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
    const payments = readPayments();

    if (payments[reference]) {
      return res.status(409).json({ error: "Cette référence de paiement existe déjà." });
    }

    const kind = String(req.body.kind || "coins");
    const plan = req.body.plan ? String(req.body.plan) : null;
    const coinsAmount = Number(req.body.coinsAmount) || 0;
    const bonusCoins = Number(req.body.bonusCoins) || 0;
    const description = String(
      req.body.description ||
      (kind === "subscription" ? `Abonnement MOVIES IA ${plan || ""}` : `Achat de Coins MOVIES IA`)
    ).slice(0, 250);

    const payload = {
      amount,
      currency: MONEROO_CURRENCY,
      description,
      customer: {
        email,
        first_name: firstName,
        last_name: lastName
      },
      return_url: MONEROO_RETURN_URL,
      metadata: {
        order_reference: reference,
        kind,
        plan: plan || "",
        coins_amount: String(coinsAmount),
        bonus_coins: String(bonusCoins)
      }
      // Do not restrict "methods" here: Moneroo will show the payment
      // methods enabled for this app/account. Configure Gabon methods in Moneroo.
    };

    const result = await monerooRequest("/v1/payments/initialize", {
      method: "POST",
      body: JSON.stringify(payload)
    });

    const monerooData = result.data || {};
    const checkoutUrl = monerooData.checkout_url || monerooData.link;
    const monerooPaymentId = monerooData.id;

    if (!checkoutUrl || !monerooPaymentId) {
      console.error("Réponse Moneroo sans lien ou identifiant de paiement.");
      return res.status(502).json({ error: "Moneroo n'a pas retourné de lien de paiement valide." });
    }

    payments[reference] = {
      reference,
      kind,
      plan,
      coinsAmount,
      bonusCoins,
      amount,
      currency: MONEROO_CURRENCY,
      paymentMethod: String(req.body.paymentMethod || "moneroo"),
      paymentLabel: "Moneroo",
      phone: req.body.phone ? String(req.body.phone) : null,
      email,
      status: "pending",
      provider: "moneroo",
      monerooPaymentId: String(monerooPaymentId),
      checkoutUrl,
      createdAt: new Date().toISOString()
    };

    writePayments(payments);

    return res.status(201).json({
      reference,
      paymentId: String(monerooPaymentId),
      checkoutUrl,
      status: "pending",
      message: "Paiement Moneroo créé. Redirigez le client vers checkoutUrl."
    });
  } catch (err) {
    console.error("Erreur initialisation Moneroo:", err.message);
    return res.status(502).json({ error: err.message || "Impossible d'initialiser le paiement Moneroo." });
  }
});

// Vérifier le statut côté serveur en interrogeant directement Moneroo.
app.get("/api/payments/status/:reference", async (req, res) => {
  try {
    const reference = String(req.params.reference);
    const payments = readPayments();
    const payment = payments[reference];

    if (!payment) {
      return res.status(404).json({ error: "Transaction introuvable." });
    }

    if (payment.provider === "moneroo" && payment.monerooPaymentId && payment.status === "pending") {
      const verified = await verifyMonerooPayment(payment.monerooPaymentId);
      markPaymentFromVerifiedData(payment, verified);
      writePayments(payments);
    }

    return res.json({
      reference: payment.reference,
      status: payment.status,
      checkoutUrl: payment.checkoutUrl || null
    });
  } catch (err) {
    console.error("Erreur vérification paiement:", err.message);
    return res.status(502).json({ error: "Impossible de vérifier le paiement auprès de Moneroo." });
  }
});

// Webhook Moneroo : signature HMAC-SHA256 + vérification auprès de l'API.
app.post("/api/payments/webhook", async (req, res) => {
  try {
    if (!MONEROO_WEBHOOK_SECRET) {
      return res.status(503).json({ error: "MONEROO_WEBHOOK_SECRET n'est pas configuré." });
    }

    const signature = String(req.headers["x-moneroo-signature"] || "");
    const rawBody = req.rawBody;

    if (!signature || !rawBody) {
      return res.status(403).json({ error: "Signature ou corps du webhook manquant." });
    }

    const expectedSignature = crypto
      .createHmac("sha256", MONEROO_WEBHOOK_SECRET)
      .update(rawBody)
      .digest("hex");

    const received = Buffer.from(signature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");

    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
      return res.status(403).json({ error: "Signature Moneroo invalide." });
    }

    const event = String(req.body.event || "").toLowerCase();
    const monerooPaymentId = String(req.body.data?.id || "");

    if (!monerooPaymentId || !event.startsWith("payment.")) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const payments = readPayments();
    const payment = findLocalPaymentByMonerooId(payments, monerooPaymentId);

    if (!payment) {
      // Acknowledge unrelated transactions so Moneroo does not retry forever.
      return res.status(200).json({ ok: true, ignored: true });
    }

    // Never trust the webhook status alone. Re-query Moneroo's verification API.
    const verified = await verifyMonerooPayment(monerooPaymentId);
    markPaymentFromVerifiedData(payment, verified);
    payment.lastWebhookEvent = event;
    writePayments(payments);

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Erreur webhook Moneroo:", err.message);
    return res.status(500).json({ error: "Erreur lors du traitement du webhook." });
  }
});

app.use((err, req, res, next) => {
  console.error("Erreur serveur:", err.message);
  res.status(400).json({ error: err.message || "Erreur interne" });
});

app.listen(PORT, () => {
  console.log(`MOVIES IA API en ligne sur le port ${PORT}`);
  initializeDatabase().catch((err) => {
    databaseReady = false;
    console.error("Échec initialisation PostgreSQL :", err.message);
  });
});
