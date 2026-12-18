const express = require("express");
const path = require("path");
const fs = require("fs");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = process.env.SAISON || "20262027";
const TYPE_MATCH = Number(process.env.TYPE_MATCH || 2);

const POIDS_5 = 0.60;
const POIDS_PRECEDENTS = 0.40;
const VERSION = "4.0.1-controle-identite-renforce";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "flousflous_tracking.json");
const INTERVALLE_VALIDATION = 2 * 60 * 1000;
const CONCURRENCE_VALIDATION = 4;
const CONCURRENCE_IDENTITE = 4;

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000
    })
  : null;

if (pool) {
  pool.on("error", e => console.error("Erreur connexion Neon :", e.message));
}

const MARCHES = [
  "buteur1", "buteur2", "point1", "point2",
  "passe1", "passe2", "duo", "trio", "quatuor", "totalMatch"
];

const MARCHES_INDIVIDUELS = [
  "buteur1", "buteur2", "point1", "point2", "passe1", "passe2"
];

const SEUILS_SUIVI = {
  buteur1: { min: 35, maxParMatch: 3 },
  buteur2: { min: 15, maxParMatch: 3 },
  point1: { min: 55, maxParMatch: 3 },
  point2: { min: 30, maxParMatch: 3 },
  passe1: { min: 40, maxParMatch: 3 },
  passe2: { min: 15, maxParMatch: 3 },
  duo: { min: 35, maxParMatch: 3 },
  trio: { min: 40, maxParMatch: 2 },
  quatuor: { min: 45, maxParMatch: 2 }
};

const DEFAULT_DB = {
  pronostics: [],
  evaluation: {
    totalValides: 0,
    totalGagnes: 0,
    tauxReussiteGlobal: null,
    parMarche: Object.fromEntries(
      MARCHES.map(k => [k, { valides: 0, gagnes: 0, biais: 1 }])
    ),
    derniereMiseAJour: null
  }
};

const cloneDefault = () => JSON.parse(JSON.stringify(DEFAULT_DB));

function normaliserDB(raw) {
  const base = cloneDefault();
  raw = raw && typeof raw === "object" ? raw : {};
  const parMarche = { ...base.evaluation.parMarche };

  for (const [key, value] of Object.entries(raw.evaluation?.parMarche || {})) {
    if (parMarche[key]) {
      parMarche[key] = { ...parMarche[key], ...(value || {}) };
    }
  }

  return {
    ...base,
    ...raw,
    pronostics: Array.isArray(raw.pronostics) ? raw.pronostics : [],
    evaluation: {
      ...base.evaluation,
      ...(raw.evaluation || {}),
      parMarche
    }
  };
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function lireAncienneBaseLocale() {
  try {
    ensureDataDir();
    if (!fs.existsSync(DB_FILE)) return null;

    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));

    if (!raw || !Array.isArray(raw.pronostics)) return null;

    return normaliserDB(raw);
  } catch (e) {
    console.error("Lecture ancienne base locale :", e.message);
    return null;
  }
}

async function loadDB() {
  if (!pool) {
    throw new Error("DATABASE_URL absent. Configure Neon dans Render.");
  }

  const result = await pool.query(
    "SELECT data FROM public.flousflous_tracking WHERE id = 1"
  );

  if (!result.rows.length) {
    throw new Error("Ligne id=1 absente de flousflous_tracking dans Neon.");
  }

  const neonData = result.rows[0].data || {};

  const neonVide =
    !Array.isArray(neonData.pronostics) && !neonData.evaluation;

  if (neonVide) {
    const ancienneBase = lireAncienneBaseLocale();

    if (ancienneBase && ancienneBase.pronostics.length > 0) {
      console.log(
        `Import de ${ancienneBase.pronostics.length} pronostics locaux vers Neon.`
      );

      await saveDB(ancienneBase);
      return ancienneBase;
    }

    const base = cloneDefault();
    await saveDB(base);
    return base;
  }

  const base = normaliserDB(neonData);

  console.log(`Neon chargé : ${base.pronostics.length} pronostics.`);

  return base;
}

async function saveDB(data) {
  if (!pool) {
    console.error("Sauvegarde impossible : DATABASE_URL absent.");
    return false;
  }

  try {
    await pool.query(
      `INSERT INTO public.flousflous_tracking (id, data, updated_at)
       VALUES (1, $1::jsonb, NOW())
       ON CONFLICT (id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [JSON.stringify(data)]
    );

    try {
      ensureDataDir();

      const tmp = `${DB_FILE}.tmp`;

      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
      fs.renameSync(tmp, DB_FILE);
    } catch (e) {
      console.warn("Copie locale indisponible :", e.message);
    }

    return true;
  } catch (e) {
    console.error("Erreur sauvegarde Neon :", e.message);
    return false;
  }
}

let db = cloneDefault();
let dbInitialisee = false;

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.sendStatus(204);

  next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: dbInitialisee,
    version: VERSION,
    stockage: "Neon PostgreSQL",
    uptime: Math.round(process.uptime())
  });
});

const cache = new Map();
const CACHE_TTL_MS = 3 * 60 * 1000;

function getCached(key) {
  const x = cache.get(key);

  if (!x) return null;

  if (Date.now() > x.expiresAt) {
    cache.delete(key);
    return null;
  }

  return x.value;
}

function setCached(key, value, ttl = CACHE_TTL_MS) {
  cache.set(key, {
    value,
    expiresAt: Date.now() + ttl
  });

  return value;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;

  async function next() {
    while (index < items.length) {
      const i = index++;

      try {
        results[i] = await worker(items[i], i);
      } catch (e) {
        console.error("Erreur tâche :", e.message);
        results[i] = null;
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      next
    )
  );

  return results;
}

async function nhlFetch(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "FlousFlous/4.0.1",
        Accept: "application/json"
      },
      signal: controller.signal
    });

    const body = await response.text();

    let data;

    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      data = { message: body };
    }

    if (!response.ok) {
      const error = new Error(
        `NHL HTTP ${response.status}: ${String(
          data.message || data.error || body || "erreur"
        ).slice(0, 300)}`
      );

      error.status = response.status;

      throw error;
    }

    return data;
  } catch (e) {
    if (e.name === "AbortError") {
      throw new Error("Délai dépassé lors de l'appel NHL.");
    }

    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function valeurNom(v) {
  if (!v) return "";

  if (typeof v === "string") return v;

  return v.default || v.fr || Object.values(v)[0] || "";
}

function nomJoueur(p) {
  const n =
    p?.skaterFullName ||
    p?.playerName ||
    p?.fullName ||
    valeurNom(p?.name);

  return n
    ? String(n).trim()
    : [
        valeurNom(p?.firstName),
        valeurNom(p?.lastName)
      ].filter(Boolean).join(" ").trim();
}

function normaliserNom(v) {
  return String(v || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function abbrevEquipe(p) {
  const v =
    p?.teamAbbrev ||
    p?.teamAbbreviation ||
    p?.teamAbbrevs ||
    p?.team?.abbrev ||
    "";

  if (Array.isArray(v)) {
    return String(v[v.length - 1] || "").trim().toUpperCase();
  }

  return String(v)
    .split(",")
    .map(x => x.trim().toUpperCase())
    .filter(Boolean)
    .pop() || "";
}

function photoJoueur(id, team) {
  return `https://assets.nhle.com/mugs/nhl/${SAISON}/${team || "NHL"}/${id}.png`;
}

function nombre(v) {
  const n = Number(v);

  return Number.isFinite(n) ? n : 0;
}

function round2(v) {
  return Number(nombre(v).toFixed(2));
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function moyenne(games, field) {
  return games.length
    ? games.reduce((s, g) => s + nombre(g[field]), 0) / games.length
    : 0;
}

function frequence(games, field, threshold) {
  return games.length
    ? Math.round(
        games.filter(g => nombre(g[field]) >= threshold).length /
        games.length * 100
      )
    : 0;
}

/*
 * Les périodes sont distinctes :
 * 60 % des 5 derniers matchs + 40 % des 5 précédents.
 * Si une période est absente, on utilise celle disponible.
 */
function moyennePonderee(s5, precedents5, field) {
  const recent = nombre(s5?.[field]);
  const previous = nombre(precedents5?.[field]);

  const hasRecent = Number(s5?.matchs) > 0;
  const hasPrevious = Number(precedents5?.matchs) > 0;

  if (hasRecent && hasPrevious) {
    return recent * POIDS_5 + previous * POIDS_PRECEDENTS;
  }

  if (hasRecent) return recent;
  if (hasPrevious) return previous;

  return 0;
}

function factorielle(n) {
  let r = 1;

  for (let i = 2; i <= n; i++) r *= i;

  return r;
}

function probabilitePoisson(lambda, threshold) {
  if (!Number.isFinite(lambda) || lambda <= 0) return 0;

  let cumulative = 0;

  for (let i = 0; i < threshold; i++) {
    cumulative +=
      Math.exp(-lambda) * Math.pow(lambda, i) / factorielle(i);
  }

  return clamp(Math.round((1 - cumulative) * 100), 0, 100);
}

/*
 * Le volume de tirs récents est comparé au volume habituel du joueur.
 * Ce facteur ne prétend pas calculer un taux de conversion.
 */
function calculerFacteurVolumeTirs(tirsRecents, tirsReference) {
  const recent = nombre(tirsRecents);
  const reference = nombre(tirsReference);

  if (recent <= 0 || reference <= 0) return 1;

  const variation = clamp(
    (recent / reference) - 1,
    -0.40,
    0.40
  );

  return round2(clamp(1 + variation * 0.30, 0.88, 1.12));
}

/*
 * Ajustement défensif conservé dans cette version.
 * Facteur borné entre 0.90 et 1.10.
 */
function calculerFacteurMatch(own, opponent) {
  if (!own || !opponent) return 1;

  const attaque = nombre(own.moyenneButsPourPonderee);
  const defenseAdverse = nombre(opponent.moyenneButsContrePonderee);

  if (attaque <= 0 || defenseAdverse <= 0) return 1;

  const facteur = (attaque + defenseAdverse) / 6;

  return round2(clamp(facteur, 0.90, 1.10));
}

/*
 * Probabilité :
 * - Poisson : 65 %
 * - fréquence réelle : 35 %
 * - biais appris dans Neon : appliqué à lambda.
 */
function probabiliteEstimee(
  lambda,
  threshold,
  market,
  recent = null,
  previous = null,
  field = "goals"
) {
  const rawBias = db.evaluation?.parMarche?.[market]?.biais;

  const bias =
    Number.isFinite(Number(rawBias)) && Number(rawBias) > 0
      ? Number(rawBias)
      : 1;

  const adjustedLambda = Math.max(0, lambda * bias);

  const poisson = probabilitePoisson(
    adjustedLambda,
    threshold
  );

  let empirical = null;

  const hasRecent = Number(recent?.matchs) > 0;
  const hasPrevious = Number(previous?.matchs) > 0;

  if (hasRecent && hasPrevious) {
    empirical =
      nombre(recent[`${field}Frequence${threshold}`]) * POIDS_5 +
      nombre(previous[`${field}Frequence${threshold}`]) *
        POIDS_PRECEDENTS;
  } else if (hasRecent) {
    empirical = nombre(
      recent[`${field}Frequence${threshold}`]
    );
  } else if (hasPrevious) {
    empirical = nombre(
      previous[`${field}Frequence${threshold}`]
    );
  }

  if (empirical === null) return poisson;

  return clamp(
    Math.round(poisson * 0.65 + empirical * 0.35),
    0,
    100
  );
}

async function enregistrerAutomatiquement({
  gameId,
  playerId = null,
  playerIds = [],
  nom = "",
  marche,
  seuil = 1,
  probabilite = 0,
  match = null,
  persist = true
}) {
  if (!gameId || !MARCHES.includes(marche)) return false;

  if (marche === "totalMatch") return false;

  const probability = Number(probabilite);

  if (
    !Number.isFinite(probability) ||
    probability <= 0 ||
    probability > 100
  ) {
    return false;
  }

  const safePlayerIds = Array.isArray(playerIds) ? playerIds : [];

  const ids = [
    ...new Set(
      (
        safePlayerIds.length
          ? safePlayerIds
          : (playerId ? [playerId] : [])
      ).map(String)
    )
  ].sort();

  if (MARCHES_INDIVIDUELS.includes(marche)) {
    if (!playerId || !/^\d+$/.test(String(playerId))) return false;
  }

  const tailles = { duo: 2, trio: 3, quatuor: 4 };

  if (
    tailles[marche] &&
    (
      ids.length !== tailles[marche] ||
      !ids.every(id => /^\d+$/.test(id))
    )
  ) {
    return false;
  }

  const seuilNormalise = clamp(
    Math.floor(nombre(seuil) || 1),
    1,
    50
  );

  const key =
    `${gameId}|${marche}|${ids.join(",")}|${seuilNormalise}`;

  if (db.pronostics.some(p => p.cleUnique === key)) return false;

  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    cleUnique: key,
    gameId: String(gameId),
    playerId: playerId ? String(playerId) : null,
    playerIds: ids,
    nom: String(nom || "").slice(0, 160),
    marche,
    seuil: seuilNormalise,
    probabiliteEstimee: round2(probability),
    match: match ? {
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      date: match.date || null
    } : null,
    typeEstimation: "estimation_statistique_indicative",
    statut: "EN_ATTENTE",
    resultatReel: null,
    dateCreation: new Date().toISOString()
  };

  db.pronostics.push(entry);

  if (persist && !(await saveDB(db))) {
    db.pronostics.pop();
    return false;
  }

  return true;
}

/* =========================================================
   CONTRÔLE D'IDENTITÉ NHL
   ========================================================= */

class ErreurIdentiteJoueur extends Error {
  constructor(message) {
    super(message);
    this.name = "ErreurIdentiteJoueur";
    this.code = "IDENTITE_INVALIDE";
  }
}

async function getPlayerProfile(id) {
  const playerId = String(id || "").trim();

  if (!/^\d+$/.test(playerId)) {
    throw new ErreurIdentiteJoueur("Identifiant NHL invalide.");
  }

  const key = `identity_${playerId}`;
  const cached = getCached(key);

  if (cached) return cached;

  const profile = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(playerId)}/landing`
  );

  if (
    profile.playerId &&
    String(profile.playerId) !== playerId
  ) {
    throw new ErreurIdentiteJoueur(
      `L'ID NHL retourné ne correspond pas à ${playerId}.`
    );
  }

  return setCached(key, profile, 60 * 60 * 1000);
}

/*
 * Vérification stricte :
 * 1. L'ID doit être numérique.
 * 2. Le profil officiel doit correspondre à l'ID demandé.
 * 3. Le nom officiel doit correspondre au nom de la liste NHL.
 * 4. Si la NHL fournit une équipe officielle, elle doit correspondre.
 *
 * En cas d'indisponibilité temporaire de l'API :
 * le joueur est conservé comme NON VÉRIFIÉ.
 *
 * En cas d'identité ou d'équipe incorrecte :
 * une erreur IDENTITE_INVALIDE est renvoyée et le joueur est exclu.
 */
async function verifierIdentiteJoueur(player) {
  const id = String(
    player?.playerId || player?.id || ""
  ).trim();

  const listedName = String(
    player?.nom || player?.name || ""
  ).trim();

  const listedTeam = String(
    player?.equipe || player?.team || ""
  ).trim().toUpperCase();

  if (!/^\d+$/.test(id)) {
    throw new ErreurIdentiteJoueur(
      `ID NHL invalide pour ${listedName || "joueur inconnu"}.`
    );
  }

  let profile;

  try {
    profile = await getPlayerProfile(id);
  } catch (e) {
    /*
     * Un 404 ou un ID explicitement incorrect est considéré
     * comme une identité invalide.
     *
     * Les erreurs réseau, délais dépassés, erreurs 429 et 5xx
     * sont considérées comme des indisponibilités temporaires.
     */
    if (
      e.code === "IDENTITE_INVALIDE" ||
      e.status === 404 ||
      e.status === 400
    ) {
      throw new ErreurIdentiteJoueur(e.message);
    }

    console.warn(
      `Profil NHL temporairement indisponible pour ${listedName} (${id}) :`,
      e.message
    );

    return {
      playerId: id,
      nomOfficiel: null,
      equipeOfficielle: null,
      verifie: false,
      equipeVerifiee: false,
      statut: "NON_VERIFIE_API_INDISPONIBLE",
      raison: e.message
    };
  }

  const profileId = String(profile.playerId || "").trim();

  if (profileId && profileId !== id) {
    throw new ErreurIdentiteJoueur(
      `ID officiel différent pour ${listedName} (${id}).`
    );
  }

  const officialName = [
    valeurNom(profile.firstName),
    valeurNom(profile.lastName)
  ].filter(Boolean).join(" ").trim();

  const officialTeam = String(
    profile.currentTeamAbbrev || ""
  ).trim().toUpperCase();

  const officialPosition = String(
    profile.position || ""
  ).trim().toUpperCase();

  /*
   * Si le profil existe mais ne fournit pas son ID ou son nom,
   * on ne confirme pas l'identité.
   * On conserve le joueur sans le déclarer vérifié.
   */
  if (!profileId || !officialName) {
    return {
      playerId: id,
      nomOfficiel: officialName || null,
      equipeOfficielle: officialTeam || null,
      posteOfficiel: officialPosition || null,
      verifie: false,
      equipeVerifiee: false,
      statut: "NON_VERIFIE_PROFIL_INCOMPLET",
      raison: "Le profil NHL ne fournit pas toutes les informations nécessaires."
    };
  }

  /*
   * Comparaison des noms sans tenir compte :
   * - des accents ;
   * - des espaces ;
   * - des tirets ;
   * - des majuscules.
   */
  const normalizedListedName = normaliserNom(listedName);
  const normalizedOfficialName = normaliserNom(officialName);

  if (
    !normalizedListedName ||
    normalizedListedName !== normalizedOfficialName
  ) {
    throw new ErreurIdentiteJoueur(
      `Nom incorrect pour l'ID ${id} : ` +
      `"${listedName}" au lieu de "${officialName}".`
    );
  }

  /*
   * Si la NHL fournit une équipe, elle doit correspondre
   * à celle de la liste utilisée pour le pronostic.
   */
  if (
    officialTeam &&
    listedTeam &&
    officialTeam !== listedTeam
  ) {
    throw new ErreurIdentiteJoueur(
      `Équipe incorrecte pour ${officialName} (${id}) : ` +
      `${listedTeam} au lieu de ${officialTeam}.`
    );
  }

  /*
   * Si le nom et l'ID sont confirmés mais que la NHL
   * ne donne pas d'équipe actuelle, on conserve le joueur.
   * L'équipe n'est simplement pas déclarée vérifiée.
   */
  const equipeVerifiee = Boolean(
    officialTeam &&
    listedTeam &&
    officialTeam === listedTeam
  );

  return {
    playerId: id,
    nomOfficiel: officialName,
    equipeOfficielle: officialTeam || null,
    posteOfficiel: officialPosition || null,
    verifie: true,
    equipeVerifiee,
    statut: equipeVerifiee
      ? "VERIFIE"
      : "VERIFIE_NOM_ID_EQUIPE_NON_CONFIRMEE",
    raison: equipeVerifiee
      ? null
      : "Nom et ID confirmés, mais équipe officielle non disponible."
  };
}

function normaliserGameLog(game) {
  if (!game || typeof game !== "object") return null;

  const date = game.gameDate || game.date || "";

  if (!date) return null;

  const goals = nombre(game.goals);
  const assists = nombre(game.assists);

  return {
    ...game,
    gameDate: String(date),
    gameId: game.gameId || game.id || null,
    goals,
    assists,
    points:
      game.points == null
        ? goals + assists
        : nombre(game.points),
    shots: nombre(game.shots)
  };
}

async function getPlayerGames(playerId) {
  const id = String(playerId || "").trim();

  if (!/^\d+$/.test(id)) {
    throw new Error("ID joueur invalide.");
  }

  const key = `games_${id}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(id)}/game-log/${SAISON}/${TYPE_MATCH}`
  );

  if (!Array.isArray(data.gameLog)) {
    throw new Error(`Historique NHL absent pour ${id}`);
  }

  const unique = new Map();

  for (const raw of data.gameLog) {
    const g = normaliserGameLog(raw);

    if (!g) continue;

    const d = new Date(g.gameDate);

    if (
      Number.isFinite(d.getTime()) &&
      d.getTime() > Date.now()
    ) {
      continue;
    }

    const k = g.gameId
      ? String(g.gameId)
      : `${g.gameDate}_${g.goals}_${g.assists}_${g.shots}`;

    if (!unique.has(k)) unique.set(k, g);
  }

  const games = [...unique.values()].sort(
    (a, b) => b.gameDate.localeCompare(a.gameDate)
  );

  if (!games.length) {
    throw new Error(`Aucun historique pour ${id} en ${SAISON}`);
  }

  return setCached(key, games, 10 * 60 * 1000);
}

function statsJoueur(games, limit, offset = 0) {
  const last = games.slice(offset, offset + limit);

  const goals = last.reduce(
    (s, g) => s + nombre(g.goals),
    0
  );

  const assists = last.reduce(
    (s, g) => s + nombre(g.assists),
    0
  );

  const points = last.reduce(
    (s, g) => s + nombre(g.points),
    0
  );

  const shots = last.reduce(
    (s, g) => s + nombre(g.shots),
    0
  );

  return {
    matchs: last.length,
    buts: goals,
    passes: assists,
    points,
    tirs: shots,

    moyenneButs: round2(moyenne(last, "goals")),
    moyennePasses: round2(moyenne(last, "assists")),
    moyennePoints: round2(moyenne(last, "points")),
    moyenneTirs: round2(moyenne(last, "shots")),

    buteur15: frequence(last, "goals", 2),
    points15: frequence(last, "points", 2),
    passeur15: frequence(last, "assists", 2),

    matchsAvecBut: last.filter(
      g => nombre(g.goals) >= 1
    ).length,

    regulariteButs: frequence(last, "goals", 1),
    regularitePoints: frequence(last, "points", 1),
    regularitePasses: frequence(last, "assists", 1),
    regularite: frequence(last, "goals", 1),

    goalsFrequence1: frequence(last, "goals", 1),
    goalsFrequence2: frequence(last, "goals", 2),

    assistsFrequence1: frequence(last, "assists", 1),
    assistsFrequence2: frequence(last, "assists", 2),

    pointsFrequence1: frequence(last, "points", 1),
    pointsFrequence2: frequence(last, "points", 2)
  };
}

async function getPlayerAnalysis(playerId) {
  const id = String(playerId || "").trim();

  const profile = await getPlayerProfile(id);

  const identity = await verifierIdentiteJoueur({
    playerId: id,
    nom: [
      valeurNom(profile.firstName),
      valeurNom(profile.lastName)
    ].filter(Boolean).join(" ")
  });

  const games = await getPlayerGames(id);

  const s5 = statsJoueur(games, 5, 0);
  const precedents5 = statsJoueur(games, 5, 5);
  const s10 = statsJoueur(games, 10, 0);

  const goals = round2(
    moyennePonderee(s5, precedents5, "moyenneButs")
  );

  const points = round2(
    moyennePonderee(s5, precedents5, "moyennePoints")
  );

  const assists = round2(
    moyennePonderee(s5, precedents5, "moyennePasses")
  );

  const tirsPonderes = round2(
    moyennePonderee(s5, precedents5, "moyenneTirs")
  );

  const tirsReference = s10.moyenneTirs || tirsPonderes;

  const facteurTirs = calculerFacteurVolumeTirs(
    tirsPonderes,
    tirsReference
  );

  const goalsEstimes = round2(goals * facteurTirs);

  return {
    playerId: id,
    nom: identity.nomOfficiel || nomJoueur(profile),
    equipe: profile.currentTeamAbbrev || null,
    poste: profile.position || null,

    controleIdentite: {
      verifie: identity.verifie,
      equipeVerifiee: identity.equipeVerifiee,
      statut: identity.statut
    },

    statistiques5: s5,
    statistiques10: s10,
    statistiques5Precedents: precedents5,

    moyenneButs5: s5.moyenneButs,
    moyenneButs10: s10.moyenneButs,
    moyenneButsPonderee: goals,
    moyenneButsEstimee: goalsEstimes,

    moyennePointsPonderee: points,
    moyennePointsEstimee: points,

    moyennePassesPonderee: assists,
    moyennePassesEstimee: assists,

    moyenneTirsPonderee: tirsPonderes,
    facteurVolumeTirs: facteurTirs,

    facteurCollectif: 1,

    probabiliteBut1: probabiliteEstimee(
      goalsEstimes, 1, "buteur1", s5, precedents5, "goals"
    ),

    probabiliteBut2: probabiliteEstimee(
      goalsEstimes, 2, "buteur2", s5, precedents5, "goals"
    ),

    probabilitePoint1: probabiliteEstimee(
      points, 1, "point1", s5, precedents5, "points"
    ),

    probabilitePoint2: probabiliteEstimee(
      points, 2, "point2", s5, precedents5, "points"
    ),

    probabilitePasse1: probabiliteEstimee(
      assists, 1, "passe1", s5, precedents5, "assists"
    ),

    probabilitePasse2: probabiliteEstimee(
      assists, 2, "passe2", s5, precedents5, "assists"
    ),

    echantillonSuffisant5: s5.matchs >= 5,
    echantillonSuffisant10: s10.matchs >= 10,

    typeEstimation: "estimation_statistique_indicative",

    evolutionButs: games.slice(0, 10).reverse().map(g => ({
      date: g.gameDate,
      buts: g.goals,
      points: g.points,
      passes: g.assists,
      tirs: g.shots
    }))
  };
}

function transformerMatch(game) {
  const home = game.homeTeam || {};
  const away = game.awayTeam || {};

  const h = String(
    home.abbrev || home.teamAbbrev || ""
  ).trim().toUpperCase();

  const a = String(
    away.abbrev || away.teamAbbrev || ""
  ).trim().toUpperCase();

  return {
    gameId: game.id || game.gameId,
    gameState: game.gameState || game.gameScheduleState || "",
    date: game.startTimeUTC || game.gameDate || "",
    homeTeam: h,
    awayTeam: a,

    homeName: valeurNom(home.name) ||
      valeurNom(home.commonName) || h,

    awayName: valeurNom(away.name) ||
      valeurNom(away.commonName) || a,

    homeScore: nombre(home.score),
    awayScore: nombre(away.score)
  };
}

async function getMatchsActifs() {
  const cached = getCached("matchs_actifs");

  if (cached) return cached;

  const [score, schedule] = await Promise.all([
    nhlFetch("https://api-web.nhle.com/v1/score/now")
      .catch(e => {
        console.error(e.message);
        return {};
      }),

    nhlFetch("https://api-web.nhle.com/v1/schedule/now")
      .catch(e => {
        console.error(e.message);
        return {};
      })
  ]);

  const map = new Map();

  for (const g of score.games || []) {
    const m = transformerMatch(g);

    if (m.gameId) map.set(String(m.gameId), m);
  }

  for (const day of schedule.gameWeek || []) {
    for (const g of day.games || []) {
      const m = transformerMatch(g);

      if (m.gameId && !map.has(String(m.gameId))) {
        map.set(String(m.gameId), m);
      }
    }
  }

  const all = [...map.values()]
    .filter(m => m.homeTeam && m.awayTeam)
    .filter(m =>
      !["FINAL", "OFF"].includes(
        String(m.gameState).toUpperCase()
      )
    )
    .sort((a, b) =>
      String(a.date).localeCompare(String(b.date))
    );

  return setCached("matchs_actifs", all, 90 * 1000);
}

function buildProchainMatchParEquipe(matches) {
  const map = new Map();

  for (const m of [...matches].sort(
    (a, b) => String(a.date).localeCompare(String(b.date))
  )) {
    if (!map.has(m.homeTeam)) map.set(m.homeTeam, m);
    if (!map.has(m.awayTeam)) map.set(m.awayTeam, m);
  }

  return map;
}

async function getStatsEquipe(team) {
  const code = String(team || "").trim().toUpperCase();

  if (!code) throw new Error("Code équipe manquant.");

  const key = `team_stats_${code}_${SAISON}`;
  const cached = getCached(key);

  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/club-schedule-season/${code}/${SAISON}`
  );

  const games = (data.games || [])
    .filter(g =>
      ["FINAL", "OFF"].includes(
        String(g.gameState).toUpperCase()
      )
    )
    .sort((a, b) =>
      String(b.gameDate).localeCompare(String(a.gameDate))
    );

  function calculate(list) {
    let gf = 0;
    let ga = 0;

    for (const g of list) {
      const h = g.homeTeam || {};
      const a = g.awayTeam || {};

      if (String(h.abbrev || "").toUpperCase() === code) {
        gf += nombre(h.score);
        ga += nombre(a.score);
      } else if (
        String(a.abbrev || "").toUpperCase() === code
      ) {
        gf += nombre(a.score);
        ga += nombre(h.score);
      }
    }

    return {
      matchs: list.length,
      butsPour: gf,
      butsContre: ga,

      moyenneButsPour: list.length
        ? round2(gf / list.length)
        : 0,

      moyenneButsContre: list.length
        ? round2(ga / list.length)
        : 0
    };
  }

  const s5 = calculate(games.slice(0, 5));
  const precedents5 = calculate(games.slice(5, 10));
  const s10 = calculate(games.slice(0, 10));

  return setCached(key, {
    equipe: code,

    statistiques5: s5,
    statistiques10: s10,
    statistiques5Precedents: precedents5,

    moyenneButsPourPonderee: round2(
      moyennePonderee(s5, precedents5, "moyenneButsPour")
    ),

    moyenneButsContrePonderee: round2(
      moyennePonderee(s5, precedents5, "moyenneButsContre")
    )
  }, 15 * 60 * 1000);
}

async function getClubSkaters(team) {
  const code = String(team || "").trim().toUpperCase();

  const key = `club_skaters_${code}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const [stats, roster] = await Promise.all([
    nhlFetch(
      `https://api-web.nhle.com/v1/club-stats/${code}/${SAISON}/${TYPE_MATCH}`
    ).catch(e => {
      console.error(e.message);
      return null;
    }),

    nhlFetch(
      `https://api-web.nhle.com/v1/roster/${code}/${SAISON}`
    ).catch(e => {
      console.error(e.message);
      return null;
    })
  ]);

  const rosterPlayers = [
    ...(roster?.forwards || []),
    ...(roster?.defensemen || [])
  ];

  const rosterById = new Map();

  for (const p of rosterPlayers) {
    const id = String(p.playerId || p.id || "").trim();

    if (/^\d+$/.test(id)) {
      rosterById.set(id, {
        name: nomJoueur(p),
        position: String(
          p.positionCode || p.position || ""
        ).toUpperCase()
      });
    }
  }

  const raw = Array.isArray(stats?.skaters)
    ? stats.skaters
    : [];

  if (!raw.length) {
    throw new Error(`Aucune statistique patineur pour ${code}`);
  }

  const byId = new Map();

  for (const p of raw) {
    const id = String(p.playerId || p.id || "").trim();

    if (!/^\d+$/.test(id)) continue;

    const ri = rosterById.get(id);
    const name = ri?.name || nomJoueur(p);

    if (!name) continue;

    const statTeam = abbrevEquipe(p);

    if (statTeam && statTeam !== code) continue;

    byId.set(id, {
      id,
      playerId: id,
      nom: name,
      name,
      equipe: code,
      team: code,

      position: String(
        p.positionCode || p.position || ri?.position || ""
      ).toUpperCase(),

      butsSaison: nombre(p.goals),
      passesSaison: nombre(p.assists),
      pointsSaison: nombre(p.points),
      tirsSaison: nombre(p.shots),
      matchsSaison: nombre(p.gamesPlayed),

      moyenneTirsSaison: nombre(p.gamesPlayed) > 0
        ? round2(nombre(p.shots) / nombre(p.gamesPlayed))
        : 0,

      photo: photoJoueur(id, code)
    });
  }

  return setCached(key, [...byId.values()], 15 * 60 * 1000);
}

/*
 * Les classements NHL sont conservés pour les routes leaders.
 */
async function getLeaders(sort, limit = 50) {
  const key = `leaders_${sort}_${limit}`;
  const cached = getCached(key);

  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(sort)}&limit=${limit}`
  );

  return setCached(
    key,
    Array.isArray(data) ? data : (data[sort] || data.data || [])
  );
}

/*
 * Construction des joueurs disponibles pour les matchs.
 *
 * NOUVEAU :
 * - chaque joueur est vérifié individuellement par son ID NHL ;
 * - une identité ou une équipe incorrecte entraîne son exclusion ;
 * - une panne temporaire NHL conserve le joueur en NON VÉRIFIÉ ;
 * - les vérifications sont limitées à 4 en parallèle.
 */
async function getJoueursDesMatchs(category = "goals") {
  const key = `joueurs_matchs_${category}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const matches = await getMatchsActifs();

  if (!matches.length) return [];

  const matchByTeam = buildProchainMatchParEquipe(matches);
  const teams = [...matchByTeam.keys()];

  const teamStats = new Map();
  const teamSkaters = new Map();

  await runWithConcurrency(teams, 6, async team => {
    const [st, sk] = await Promise.all([
      getStatsEquipe(team).catch(e => {
        console.error(`Stats ${team}:`, e.message);
        return null;
      }),

      getClubSkaters(team).catch(e => {
        console.error(`Effectif ${team}:`, e.message);
        return [];
      })
    ]);

    teamStats.set(team, st);
    teamSkaters.set(team, sk);
  });

  const selection = [];

  for (const team of teams) {
    const match = matchByTeam.get(team);

    const opponent =
      match.homeTeam === team
        ? match.awayTeam
        : match.homeTeam;

    const players = teamSkaters.get(team) || [];

    const sorted = [...players].sort((a, b) =>
      category === "assists"
        ? b.passesSaison - a.passesSaison ||
          b.pointsSaison - a.pointsSaison
        : category === "points"
          ? b.pointsSaison - a.pointsSaison ||
            b.butsSaison - a.butsSaison
          : b.butsSaison - a.butsSaison ||
            b.tirsSaison - a.tirsSaison
    );

    // Sélection principale : 7 joueurs selon le marché.
    const top = sorted.slice(0, 7);
    const ids = new Set(top.map(p => String(p.id)));

    /*
     * Sélection complémentaire :
     * jusqu'à 4 joueurs supplémentaires avec un volume de tirs intéressant.
     */
    const opportunities = players
      .filter(p =>
        !ids.has(String(p.id)) &&
        p.matchsSaison >= 5 &&
        p.moyenneTirsSaison >= 1.5
      )
      .sort((a, b) =>
        b.moyenneTirsSaison - a.moyenneTirsSaison ||
        b.tirsSaison - a.tirsSaison
      )
      .slice(0, 4);

    for (const p of [...top, ...opportunities]) {
      selection.push({
        ...p,
        adversaire: opponent,
        match
      });
    }
  }

  const unique = [
    ...new Map(
      selection.map(p => [String(p.id), p])
    ).values()
  ];

  /*
   * ÉTAPE 1 : vérification individuelle de l'identité.
   */
  const identities = await runWithConcurrency(
    unique,
    CONCURRENCE_IDENTITE,
    async player => {
      try {
        const identity = await verifierIdentiteJoueur(player);

        return {
          player,
          identity,
          excluded: false
        };
      } catch (e) {
        if (e.code === "IDENTITE_INVALIDE") {
          console.warn(
            `JOUEUR EXCLU : ${player.nom} (${player.id}) : ${e.message}`
          );

          return {
            player,
            identity: {
              verifie: false,
              equipeVerifiee: false,
              statut: "EXCLU_IDENTITE_INCORRECTE",
              raison: e.message
            },
            excluded: true
          };
        }

        console.error(
          `Vérification identité ${player.nom} (${player.id}) :`,
          e.message
        );

        return {
          player,
          identity: {
            verifie: false,
            equipeVerifiee: false,
            statut: "NON_VERIFIE_ERREUR_TEMPORAIRE",
            raison: e.message
          },
          excluded: false
        };
      }
    }
  );

  /*
   * Les joueurs dont l'identité est incorrecte sont éliminés.
   * Les joueurs temporairement non vérifiés restent disponibles.
   */
  const verifiedCandidates = identities.filter(
    x => x && !x.excluded
  );

  /*
   * ÉTAPE 2 : récupération des historiques et calculs.
   */
  const analyses = await runWithConcurrency(
    verifiedCandidates,
    8,
    async candidate => {
      const player = candidate.player;
      const identity = candidate.identity;

      try {
        const games = await getPlayerGames(player.id);

        const s5 = statsJoueur(games, 5, 0);
        const precedents5 = statsJoueur(games, 5, 5);
        const s10 = statsJoueur(games, 10, 0);

        if (!s5.matchs || !s10.matchs) return null;

        const own = teamStats.get(player.equipe);
        const opp = teamStats.get(player.adversaire);

        const facteurMatch = calculerFacteurMatch(own, opp);

        const gw = moyennePonderee(
          s5,
          precedents5,
          "moyenneButs"
        );

        const pw = moyennePonderee(
          s5,
          precedents5,
          "moyennePoints"
        );

        const aw = moyennePonderee(
          s5,
          precedents5,
          "moyennePasses"
        );

        const tw = moyennePonderee(
          s5,
          precedents5,
          "moyenneTirs"
        );

        const facteurTirs = calculerFacteurVolumeTirs(
          tw,
          player.moyenneTirsSaison
        );

        // Les tirs ajustent uniquement l'estimation de buts.
        const goals = round2(
          gw * facteurMatch * facteurTirs
        );

        const points = round2(pw * facteurMatch);
        const assists = round2(aw * facteurMatch);

        return {
          ...player,

          nom: identity.nomOfficiel || player.nom,

          controleIdentite: {
            verifieParProfilIndividuel: identity.verifie,
            equipeVerifiee: identity.equipeVerifiee,
            statut: identity.statut,
            playerId: String(player.id),
            nomListe: player.nom,
            nomOfficiel: identity.nomOfficiel || null,
            equipeListe: player.equipe,
            equipeOfficielle: identity.equipeOfficielle || null,
            raison: identity.raison || null
          },

          stats5: s5,
          stats10: s10,

          statistiques5: s5,
          statistiques10: s10,
          statistiques5Precedents: precedents5,

          matchsHistorique: games.length,

          echantillonSuffisant5: s5.matchs >= 5,
          echantillonSuffisant10: s10.matchs >= 10,

          moyenneButs5: s5.moyenneButs,
          moyenneButs10: s10.moyenneButs,
          moyenneButsPonderee: round2(gw),
          moyenneButsEstimee: goals,

          moyennePoints5: s5.moyennePoints,
          moyennePoints10: s10.moyennePoints,
          moyennePointsPonderee: round2(pw),
          moyennePointsEstimee: points,

          moyennePasses5: s5.moyennePasses,
          moyennePasses10: s10.moyennePasses,
          moyennePassesPonderee: round2(aw),
          moyennePassesEstimee: assists,

          moyenneTirs5: s5.moyenneTirs,
          moyenneTirs10: s10.moyenneTirs,
          moyenneTirsPonderee: round2(tw),
          moyenneTirsSaison: player.moyenneTirsSaison,

          facteurVolumeTirs: facteurTirs,
          facteurMatch,
          facteurCollectif: facteurMatch,

          profilOpportunite:
            player.pointsSaison < 25 &&
            (
              s5.moyenneTirs >= 2.5 ||
              s5.buts >= 2
            ),

          buts5: s5.buts,
          buts10: s10.buts,

          passes5: s5.passes,
          passes10: s10.passes,

          points5: s5.points,
          points10: s10.points,

          probabiliteBut1: probabiliteEstimee(
            goals, 1, "buteur1", s5, precedents5, "goals"
          ),

          probabiliteBut2: probabiliteEstimee(
            goals, 2, "buteur2", s5, precedents5, "goals"
          ),

          probabilitePoint1: probabiliteEstimee(
            points, 1, "point1", s5, precedents5, "points"
          ),

          probabilitePoint2: probabiliteEstimee(
            points, 2, "point2", s5, precedents5, "points"
          ),

          probabilitePasse1: probabiliteEstimee(
            assists, 1, "passe1", s5, precedents5, "assists"
          ),

          probabilitePasse2: probabiliteEstimee(
            assists, 2, "passe2", s5, precedents5, "assists"
          ),

          buteur15: s5.buteur15,
          points15: s5.points15,
          passeur15: s5.passeur15,

          probabilite15: probabiliteEstimee(
            goals, 2, "buteur2", s5, precedents5, "goals"
          ),

          typeEstimation: "estimation_statistique_indicative"
        };
      } catch (e) {
        console.error(
          `Analyse joueur ${player.nom} (${player.id}):`,
          e.message
        );

        return null;
      }
    }
  );

  const finalPlayers = analyses.filter(Boolean);

  const verifiedCount = finalPlayers.filter(
    p => p.controleIdentite?.verifieParProfilIndividuel
  ).length;

  const unverifiedCount = finalPlayers.length - verifiedCount;

  console.log(
    `Contrôle identité ${category} : ` +
    `${verifiedCount} confirmés, ` +
    `${unverifiedCount} non vérifiés, ` +
    `${identities.filter(x => x?.excluded).length} exclus.`
  );

  return setCached(
    key,
    finalPlayers,
    3 * 60 * 1000
  );
}

async function enregistrerListeJoueurs(
  players,
  market,
  probabilityField,
  threshold
) {
  const config = SEUILS_SUIVI[market];

  if (!config) return 0;

  const longueurInitiale = db.pronostics.length;
  const groupes = new Map();

  for (const p of players) {
    if (!p.match?.gameId) continue;

    /*
     * Les joueurs non vérifiés temporairement sont conservés
     * dans les pronostics, mais leur statut reste visible dans
     * controleIdentite.
     *
     * Les joueurs avec identité incorrecte ont déjà été exclus.
     */
    const probability = Number(p[probabilityField]);

    if (
      !Number.isFinite(probability) ||
      probability < config.min ||
      probability > 100
    ) {
      continue;
    }

    const gameId = String(p.match.gameId);

    if (!groupes.has(gameId)) {
      groupes.set(gameId, []);
    }

    groupes.get(gameId).push({
      player: p,
      probability
    });
  }

  let added = 0;

  for (const list of groupes.values()) {
    list.sort((a, b) =>
      b.probability - a.probability ||
      nombre(b.player.moyenneButsEstimee) -
        nombre(a.player.moyenneButsEstimee)
    );

    for (const item of list.slice(0, config.maxParMatch)) {
      const p = item.player;

      if (await enregistrerAutomatiquement({
        gameId: p.match.gameId,
        playerId: p.id,
        nom: p.nom,
        marche: market,
        seuil: threshold,
        probabilite: item.probability,
        match: p.match,
        persist: false
      })) {
        added++;
      }
    }
  }

  if (added > 0 && !(await saveDB(db))) {
    db.pronostics.splice(longueurInitiale);

    throw new Error(
      "Impossible de sauvegarder les pronostics dans Neon."
    );
  }

  return added;
}

// ---------------- ROUTES NHL ----------------

app.get("/api/score", async (req, res) => {
  try {
    res.json(
      await nhlFetch("https://api-web.nhle.com/v1/score/now")
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/buteurs", async (req, res) => {
  try {
    res.json(await getLeaders("goals"));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/points", async (req, res) => {
  try {
    res.json(await getLeaders("points"));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    res.json(
      await getPlayerAnalysis(req.params.playerId)
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const p = await getJoueursDesMatchs("goals");

    p.sort((a, b) =>
      b.probabiliteBut1 - a.probabiliteBut1 ||
      b.moyenneButsEstimee - a.moyenneButsEstimee
    );

    await enregistrerListeJoueurs(
      p,
      "buteur1",
      "probabiliteBut1",
      1
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/pronostics/buteurs15", async (req, res) => {
  try {
    const tous = (await getJoueursDesMatchs("goals"))
      .sort((a, b) =>
        b.probabiliteBut2 - a.probabiliteBut2 ||
        b.moyenneButsEstimee - a.moyenneButsEstimee
      );

    await enregistrerListeJoueurs(
      tous,
      "buteur2",
      "probabiliteBut2",
      2
    );

    res.json(tous.slice(0, 30));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const p = await getJoueursDesMatchs("points");

    p.sort((a, b) =>
      b.probabilitePoint1 - a.probabilitePoint1 ||
      b.moyennePointsEstimee - a.moyennePointsEstimee
    );

    await enregistrerListeJoueurs(
      p, "point1", "probabilitePoint1", 1
    );

    await enregistrerListeJoueurs(
      p, "point2", "probabilitePoint2", 2
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const p = await getJoueursDesMatchs("assists");

    p.sort((a, b) =>
      b.probabilitePasse1 - a.probabilitePasse1 ||
      b.moyennePassesEstimee - a.moyennePassesEstimee
    );

    await enregistrerListeJoueurs(
      p, "passe1", "probabilitePasse1", 1
    );

    await enregistrerListeJoueurs(
      p, "passe2", "probabilitePasse2", 2
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/defenseurs", async (req, res) => {
  try {
    const p = (await getJoueursDesMatchs("goals"))
      .filter(x => x.position === "D")
      .sort((a, b) =>
        b.probabiliteBut1 - a.probabiliteBut1 ||
        b.moyenneButsEstimee - a.moyenneButsEstimee
      );

    await enregistrerListeJoueurs(
      p, "buteur1", "probabiliteBut1", 1
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------- DUOS / TRIOS / QUATUORS ----------------

function creerCombinaisons(players, size, match) {
  const out = [];

  const market =
    size === 2 ? "duo" :
    size === 3 ? "trio" :
    "quatuor";

  function build(start, chosen) {
    if (chosen.length === size) {
      const mean = chosen.reduce(
        (s, p) => s + nombre(p.moyenneButsEstimee),
        0
      );

      const probability2 = probabiliteEstimee(
        mean, 2, market
      );

      const probability3 = probabiliteEstimee(
        mean, 3, market
      );

      out.push({
        joueurs: chosen.map(p => ({
          id: p.id,
          playerId: p.id,
          nom: p.nom,
          name: p.nom,
          equipe: p.equipe,
          team: p.equipe,
          adversaire: p.adversaire,
          photo: p.photo,

          buts5: p.buts5,
          buts10: p.buts10,

          moyenneButs5: p.moyenneButs5,
          moyenneButs10: p.moyenneButs10,
          moyenneButsPonderee: p.moyenneButsPonderee,
          moyenneButsEstimee: p.moyenneButsEstimee,

          moyenneTirsPonderee: p.moyenneTirsPonderee,
          facteurVolumeTirs: p.facteurVolumeTirs,

          stats5: p.stats5,
          stats10: p.stats10,

          controleIdentite: p.controleIdentite
        })),

        match,
        moyenneButs: round2(mean),
        moyenneButsCumuleeEstimee: round2(mean),

        probabilite15: probability2,
        probabilite25: probability3,
        probabiliteButs2: probability2,
        probabiliteButs3: probability3,

        definitionMarche:
          "Probabilité estimée d'au moins 2 buts cumulés parmi les joueurs sélectionnés, et non probabilité que chaque joueur marque.",

        typeEstimation: "estimation_statistique_indicative"
      });

      return;
    }

    for (let i = start; i < players.length; i++) {
      build(i + 1, [...chosen, players[i]]);
    }
  }

  build(0, []);

  return out.sort(
    (a, b) =>
      b.probabiliteButs2 - a.probabiliteButs2
  );
}

async function construireCombinaisons(size) {
  const key = `combinaisons_${size}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const players = await getJoueursDesMatchs("goals");
  const matches = await getMatchsActifs();

  const limit = size === 4 ? 4 : 5;
  const out = [];

  for (const match of matches) {
    const home = players
      .filter(p =>
        p.equipe === match.homeTeam &&
        String(p.match?.gameId) === String(match.gameId)
      )
      .sort(
        (a, b) =>
          b.moyenneButsEstimee - a.moyenneButsEstimee
      )
      .slice(0, limit);

    const away = players
      .filter(p =>
        p.equipe === match.awayTeam &&
        String(p.match?.gameId) === String(match.gameId)
      )
      .sort(
        (a, b) =>
          b.moyenneButsEstimee - a.moyenneButsEstimee
      )
      .slice(0, limit);

    const all = [...home, ...away];

    if (all.length >= size) {
      out.push(
        ...creerCombinaisons(all, size, match).slice(0, 8)
      );
    }
  }

  const result = out
    .sort((a, b) =>
      b.probabiliteButs2 - a.probabiliteButs2 ||
      b.moyenneButsCumuleeEstimee -
        a.moyenneButsCumuleeEstimee
    )
    .slice(0, 40);

  const market =
    size === 2 ? "duo" :
    size === 3 ? "trio" :
    "quatuor";

  const config = SEUILS_SUIVI[market];
  const parMatch = new Map();
  const longueurInitiale = db.pronostics.length;

  for (const c of result) {
    const probability = Number(c.probabiliteButs2);

    if (
      !Number.isFinite(probability) ||
      probability < config.min ||
      probability > 100
    ) {
      continue;
    }

    const gameId = String(c.match.gameId);

    if (!parMatch.has(gameId)) {
      parMatch.set(gameId, []);
    }

    parMatch.get(gameId).push(c);
  }

  let added = 0;

  for (const list of parMatch.values()) {
    list.sort(
      (a, b) => b.probabiliteButs2 - a.probabiliteButs2
    );

    for (const c of list.slice(0, config.maxParMatch)) {
      if (await enregistrerAutomatiquement({
        gameId: c.match.gameId,
        playerIds: c.joueurs.map(p => p.id),
        nom: c.joueurs.map(p => p.nom).join(" + "),
        marche: market,
        seuil: 2,
        probabilite: c.probabiliteButs2,
        match: c.match,
        persist: false
      })) {
        added++;
      }
    }
  }

  if (added > 0 && !(await saveDB(db))) {
    db.pronostics.splice(longueurInitiale);

    throw new Error(
      "Impossible de sauvegarder les combinaisons dans Neon."
    );
  }

  return setCached(key, result, 3 * 60 * 1000);
}

app.get("/api/duos", async (req, res) => {
  try {
    res.json(await construireCombinaisons(2));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/trios", async (req, res) => {
  try {
    res.json(await construireCombinaisons(3));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/quatuors", async (req, res) => {
  try {
    res.json(await construireCombinaisons(4));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/equipes/buts", async (req, res) => {
  try {
    const matches = await getMatchsActifs();

    const teams = [
      ...new Set(
        matches.flatMap(m => [m.homeTeam, m.awayTeam])
      )
    ];

    const result = await runWithConcurrency(
      teams,
      6,
      async team => {
        try {
          return await getStatsEquipe(team);
        } catch (e) {
          console.error(e.message);

          return {
            equipe: team,
            statistiques5: null,
            statistiques10: null
          };
        }
      }
    );

    res.json(result.filter(Boolean));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/matchs/buts", async (req, res) => {
  try {
    const matches = await getMatchsActifs();

    const result = await runWithConcurrency(
      matches,
      5,
      async m => {
        try {
          const [h, a] = await Promise.all([
            getStatsEquipe(m.homeTeam),
            getStatsEquipe(m.awayTeam)
          ]);

          const he = (
            h.moyenneButsPourPonderee +
            a.moyenneButsContrePonderee
          ) / 2;

          const ae = (
            a.moyenneButsPourPonderee +
            h.moyenneButsContrePonderee
          ) / 2;

          return {
            ...m,

            moyenneButsDomicile: round2(he),
            moyenneButsExterieur: round2(ae),
            totalEstime: round2(he + ae),

            statistiquesDomicile: h,
            statistiquesExterieur: a
          };
        } catch (e) {
          console.error(
            `Erreur match ${m.gameId}:`,
            e.message
          );

          return {
            ...m,
            totalEstime: null
          };
        }
      }
    );

    res.json(result.filter(Boolean));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------- SUIVI ET APPRENTISSAGE ----------------

app.get("/api/suivi", (req, res) => {
  res.json({
    evaluation: db.evaluation,
    totalEnregistres: db.pronostics.length,

    enAttente: db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    ).length,

    valides: db.pronostics.filter(p =>
      p.statut === "VALIDE_GAGNE" ||
      p.statut === "VALIDE_PERDU"
    ).length,

    derniersPronostics: db.pronostics
      .slice(-30)
      .reverse()
  });
});

app.get("/api/seuils", (req, res) => {
  res.json(SEUILS_SUIVI);
});

app.post("/api/suivi/enregistrer", async (req, res) => {
  const body = req.body || {};

  const {
    gameId,
    playerId = null,
    nom = "",
    marche = "buteur1",
    seuil = 1,
    probabiliteEstimee: prob = 0
  } = body;

  const playerIds = Array.isArray(body.playerIds)
    ? body.playerIds
    : [];

  if (!gameId || !MARCHES.includes(String(marche))) {
    return res.status(400).json({
      error: "gameId ou marché invalide.",
      marchesAutorisees: MARCHES
    });
  }

  if (marche === "totalMatch") {
    return res.status(400).json({
      error:
        "Le suivi totalMatch est désactivé tant qu'une vraie probabilité n'est pas calculée."
    });
  }

  if (
    MARCHES_INDIVIDUELS.includes(String(marche)) &&
    !/^\d+$/.test(String(playerId || ""))
  ) {
    return res.status(400).json({
      error: "Un playerId NHL valide est obligatoire."
    });
  }

  const tailles = {
    duo: 2,
    trio: 3,
    quatuor: 4
  };

  if (tailles[marche]) {
    if (
      playerIds.length !== tailles[marche] ||
      !playerIds.every(x => /^\d+$/.test(String(x)))
    ) {
      return res.status(400).json({
        error:
          `Le marché ${marche} exige les IDs NHL de tous les joueurs.`
      });
    }
  }

  const probability = Number(prob);

  if (
    !Number.isFinite(probability) ||
    probability <= 0 ||
    probability > 100
  ) {
    return res.status(400).json({
      error:
        "Probabilité invalide : une valeur comprise entre 1 et 100 est obligatoire."
    });
  }

  const ok = await enregistrerAutomatiquement({
    gameId,
    playerId,
    playerIds,
    nom,
    marche: String(marche),
    seuil,
    probabilite: probability,
    persist: true
  });

  if (!ok) {
    const ids = [
      ...new Set(
        (
          playerIds.length
            ? playerIds
            : (playerId ? [playerId] : [])
        ).map(String)
      )
    ].sort();

    const seuilNormalise = clamp(
      Math.floor(nombre(seuil) || 1),
      1,
      50
    );

    const key =
      `${gameId}|${marche}|${ids.join(",")}|${seuilNormalise}`;

    if (db.pronostics.some(p => p.cleUnique === key)) {
      return res.status(200).json({
        doublon: true,
        message: "Pronostic déjà enregistré."
      });
    }

    return res.status(500).json({
      error: "Impossible de sauvegarder le pronostic dans Neon."
    });
  }

  res.status(201).json(
    db.pronostics[db.pronostics.length - 1]
  );
});

function recalculerEvaluation() {
  const valid = db.pronostics.filter(p =>
    p.statut === "VALIDE_GAGNE" ||
    p.statut === "VALIDE_PERDU"
  );

  db.evaluation.totalValides = valid.length;

  db.evaluation.totalGagnes = valid.filter(
    p => p.statut === "VALIDE_GAGNE"
  ).length;

  db.evaluation.tauxReussiteGlobal = valid.length
    ? Math.round(
        db.evaluation.totalGagnes / valid.length * 100
      )
    : null;

  for (const market of MARCHES) {
    const list = valid.filter(
      p => p.marche === market
    );

    if (!db.evaluation.parMarche[market]) {
      db.evaluation.parMarche[market] = {
        valides: 0,
        gagnes: 0,
        biais: 1
      };
    }

    const stat = db.evaluation.parMarche[market];

    stat.valides = list.length;

    stat.gagnes = list.filter(
      p => p.statut === "VALIDE_GAGNE"
    ).length;

    if (list.length >= 5) {
      const observed = stat.gagnes / list.length;

      const expected = list.reduce(
        (sum, p) =>
          sum +
          clamp(
            nombre(p.probabiliteEstimee) / 100,
            0.01,
            0.99
          ),
        0
      ) / list.length;

      const calculatedBias =
        expected > 0
          ? observed / expected
          : 1;

      stat.biais = Number(
        clamp(calculatedBias, 0.75, 1.25).toFixed(4)
      );
    } else {
      const previousBias = Number(stat.biais);

      stat.biais = Number(
        clamp(
          Number.isFinite(previousBias) && previousBias > 0
            ? previousBias
            : 1,
          0.75,
          1.25
        ).toFixed(4)
      );
    }
  }

  db.evaluation.derniereMiseAJour =
    new Date().toISOString();
}

// ---------------- VALIDATION NHL AUTOMATIQUE ----------------

function joueursDuBoxscore(box) {
  const home = box.playerByGameStats?.homeTeam || {};
  const away = box.playerByGameStats?.awayTeam || {};

  const all = [
    ...(home.forwards || []),
    ...(home.defense || []),
    ...(home.defensemen || []),
    ...(away.forwards || []),
    ...(away.defense || []),
    ...(away.defensemen || [])
  ];

  const byId = new Map();

  for (const p of all) {
    const id = String(
      p.playerId || p.id || ""
    ).trim();

    if (!/^\d+$/.test(id)) continue;

    const goals = nombre(p.goals);
    const assists = nombre(p.assists);

    byId.set(id, {
      playerId: id,
      goals,
      assists,

      points:
        p.points == null
          ? goals + assists
          : nombre(p.points)
    });
  }

  return byId;
}

function calculerResultatPronostic(prediction, joueurs) {
  if (
    ["duo", "trio", "quatuor"].includes(prediction.marche)
  ) {
    const ids = Array.isArray(prediction.playerIds)
      ? prediction.playerIds.map(String)
      : [];

    const tailles = {
      duo: 2,
      trio: 3,
      quatuor: 4
    };

    if (ids.length !== tailles[prediction.marche]) {
      return null;
    }

    if (!ids.every(id => joueurs.has(id))) {
      return null;
    }

    return ids.reduce(
      (sum, id) => sum + joueurs.get(id).goals,
      0
    );
  }

  const id = String(prediction.playerId || "");

  if (!id || !joueurs.has(id)) return null;

  const player = joueurs.get(id);

  if (prediction.marche.startsWith("buteur")) {
    return player.goals;
  }

  if (prediction.marche.startsWith("passe")) {
    return player.assists;
  }

  if (prediction.marche.startsWith("point")) {
    return player.points;
  }

  return null;
}

let validationEnCours = false;
let derniereValidation = null;
let derniereErreurValidation = null;

async function validerPronostics() {
  if (validationEnCours) {
    return {
      dejaEnCours: true,
      message: "Une validation est déjà en cours."
    };
  }

  validationEnCours = true;

  const snapshot = JSON.stringify(db);

  try {
    const pending = db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    );

    if (!pending.length) {
      const empty = {
        pronosticsEnAttente: 0,
        matchsTerminesVerifies: 0,
        misAJour: 0,
        message: "Aucun pronostic en attente."
      };

      derniereValidation = {
        ...empty,
        date: new Date().toISOString()
      };

      return empty;
    }

    const groups = new Map();

    for (const p of pending) {
      if (!p.gameId) continue;

      const gameId = String(p.gameId);

      if (!groups.has(gameId)) {
        groups.set(gameId, []);
      }

      groups.get(gameId).push(p);
    }

    const matchIds = [...groups.keys()];

    let matchesChecked = 0;
    let matchesFinished = 0;
    let errors = 0;

    const results = await runWithConcurrency(
      matchIds,
      CONCURRENCE_VALIDATION,
      async gameId => {
        try {
          const box = await nhlFetch(
            `https://api-web.nhle.com/v1/gamecenter/${encodeURIComponent(gameId)}/boxscore`
          );

          matchesChecked++;

          const state = String(
            box.gameState || box.gameScheduleState || ""
          ).toUpperCase();

          if (!["FINAL", "OFF"].includes(state)) {
            return {
              gameId,
              termine: false,
              misAJour: 0
            };
          }

          matchesFinished++;

          const players = joueursDuBoxscore(box);
          let matchUpdated = 0;

          for (const prediction of groups.get(gameId) || []) {
            if (prediction.statut !== "EN_ATTENTE") {
              continue;
            }

            const actual = calculerResultatPronostic(
              prediction,
              players
            );

            if (actual === null) continue;

            const threshold = clamp(
              Math.floor(nombre(prediction.seuil) || 1),
              1,
              50
            );

            prediction.resultatReel = actual;

            prediction.statut =
              actual >= threshold
                ? "VALIDE_GAGNE"
                : "VALIDE_PERDU";

            prediction.dateValidation =
              new Date().toISOString();

            matchUpdated++;
          }

          return {
            gameId,
            termine: true,
            misAJour: matchUpdated
          };
        } catch (e) {
          errors++;

          console.error(
            `Validation match ${gameId}:`,
            e.message
          );

          return {
            gameId,
            erreur: e.message,
            misAJour: 0
          };
        }
      }
    );

    const updated = results.reduce(
      (sum, r) => sum + nombre(r?.misAJour),
      0
    );

    if (updated > 0) {
      recalculerEvaluation();

      if (!(await saveDB(db))) {
        db = normaliserDB(JSON.parse(snapshot));

        throw new Error(
          "Sauvegarde des validations impossible dans Neon."
        );
      }
    }

    const response = {
      pronosticsEnAttente: db.pronostics.filter(
        p => p.statut === "EN_ATTENTE"
      ).length,

      matchsAvecPronostics: matchIds.length,
      matchsInterroges: matchesChecked,
      matchsTerminesVerifies: matchesFinished,
      misAJour: updated,
      erreurs: errors,
      evaluation: db.evaluation,
      dateValidation: new Date().toISOString()
    };

    derniereValidation = response;
    derniereErreurValidation = null;

    console.log(
      `Validation automatique : ${matchesFinished} matchs terminés, ` +
      `${updated} pronostics validés.`
    );

    return response;
  } catch (e) {
    db = normaliserDB(JSON.parse(snapshot));
    derniereErreurValidation = e.message;

    console.error(
      "Erreur validation automatique :",
      e.message
    );

    throw e;
  } finally {
    validationEnCours = false;
  }
}

app.post("/api/suivi/valider", async (req, res) => {
  try {
    res.json(await validerPronostics());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/suivi/valider", async (req, res) => {
  try {
    res.json(await validerPronostics());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------- DIAGNOSTIC ----------------

app.get("/api/diagnostic", (req, res) => {
  const controles = {
    verifies: 0,
    nonVerifies: 0,
    exclus: 0
  };

  res.json({
    application: "FlousFlous",
    version: VERSION,
    saison: SAISON,
    typeMatch: TYPE_MATCH,

    poidsStatistiques: {
      derniers5Matchs: POIDS_5,
      cinqMatchsPrecedents: POIDS_PRECEDENTS,
      chevauchementPeriodes: false
    },

    modeleProbabilite: {
      poisson: 65,
      frequenceReelle: 35,
      apprentissageNeon: true,
      ajustementVolumeTirs: true,
      comparaisonTirs: "volume récent contre moyenne saison",
      influenceMaximaleTirs: 12,
      ajustementMatch: true,

      limiteFacteurMatch: {
        min: 0.90,
        max: 1.10
      },

      tempsDeGlaceUtilise: false,
      tauxConversionTirsInventé: false
    },

    controleIdentite: {
      actif: true,
      verificationIndividuelle: true,
      comparaisonIdNHL: true,
      comparaisonNomOfficiel: true,
      comparaisonEquipeOfficielle: true,
      concurrenceMaximale: CONCURRENCE_IDENTITE,
      profilIndisponible: "joueur conservé comme non vérifié",
      identiteIncorrecte: "joueur exclu des pronostics"
    },

    selectionJoueurs: {
      selectionPrincipale: 7,
      joueursSupplementairesParEquipe: 4,
      critereSupplementaire: "volume de tirs saison"
    },

    seuilsSuivi: SEUILS_SUIVI,
    cacheEntrees: cache.size,

    pronosticsEnregistres: db.pronostics.length,

    pronosticsEnAttente: db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    ).length,

    pronosticsValides: db.pronostics.filter(p =>
      p.statut === "VALIDE_GAGNE" ||
      p.statut === "VALIDE_PERDU"
    ).length,

    evaluation: db.evaluation,

    stockage: {
      type: "Neon PostgreSQL",
      table: "public.flousflous_tracking",
      fichierSecours: DB_FILE,
      connecte: Boolean(pool),
      initialise: dbInitialisee
    },

    validationAutomatique: {
      active: true,
      intervalleMs: INTERVALLE_VALIDATION,
      enCours: validationEnCours,
      derniereValidation,
      derniereErreur: derniereErreurValidation
    },

    heureServeur: new Date().toISOString()
  });
});

app.get("/api/diagnostic/joueur/:playerId", async (req, res) => {
  try {
    const id = String(
      req.params.playerId || ""
    ).trim();

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({
        valide: false,
        erreur: "ID NHL invalide."
      });
    }

    const profile = await getPlayerProfile(id);

    const identity = await verifierIdentiteJoueur({
      playerId: id,
      nom: [
        valeurNom(profile.firstName),
        valeurNom(profile.lastName)
      ].filter(Boolean).join(" "),
      equipe: profile.currentTeamAbbrev || ""
    });

    res.json({
      valide: identity.verifie,
      playerId: id,
      nomOfficiel: identity.nomOfficiel,
      equipeOfficielle: identity.equipeOfficielle,
      poste: profile.position || null,
      equipeVerifiee: identity.equipeVerifiee,
      statut: identity.statut
    });
  } catch (e) {
    res.status(400).json({
      valide: false,
      erreur: e.message
    });
  }
});

// ---------------- DEMARRAGE ----------------

async function demarrerServeur() {
  try {
    db = await loadDB();
    dbInitialisee = true;

    app.listen(PORT, () => {
      console.log(
        `FlousFlous démarré port ${PORT} | ${VERSION} | ` +
        `Saison ${SAISON} | Type ${TYPE_MATCH}`
      );

      console.log("Stockage principal : Neon PostgreSQL.");

      console.log(
        `Pronostics chargés : ${db.pronostics.length}`
      );

      console.log(
        `Contrôle identité individuel activé : ` +
        `${CONCURRENCE_IDENTITE} vérifications simultanées maximum.`
      );

      console.log(
        `Validation automatique activée : toutes les ` +
        `${INTERVALLE_VALIDATION / 60000} minutes.`
      );

      setTimeout(() => {
        validerPronostics().catch(e => {
          console.error(
            "Première validation automatique :",
            e.message
          );
        });
      }, 15000);

      setInterval(() => {
        validerPronostics().catch(e => {
          console.error(
            "Validation périodique :",
            e.message
          );
        });
      }, INTERVALLE_VALIDATION);
    });
  } catch (e) {
    console.error(
      "DÉMARRAGE FLOUSFLOUS IMPOSSIBLE :",
      e.message
    );

    process.exit(1);
  }
}

demarrerServeur();
