
const express = require("express");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = process.env.SAISON || "20262027";
const TYPE_MATCH = Number(process.env.TYPE_MATCH || 2);
const POIDS_5 = 0.4;
const POIDS_10 = 0.6;
const VERSION = "3.6-validation-automatique";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "flousflous_tracking.json");

const INTERVALLE_VALIDATION = 2 * 60 * 1000;
const CONCURRENCE_VALIDATION = 4;

const MARCHES = [
  "buteur1", "buteur2", "point1", "point2",
  "passe1", "passe2", "duo", "trio", "quatuor",
  "totalMatch"
];

const MARCHES_INDIVIDUELS = [
  "buteur1", "buteur2", "point1",
  "point2", "passe1", "passe2"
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
      MARCHES.map(k => [
        k,
        { valides: 0, gagnes: 0, biais: 1 }
      ])
    ),
    derniereMiseAJour: null
  }
};

const cloneDefault = () => JSON.parse(JSON.stringify(DEFAULT_DB));

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadDB() {
  try {
    ensureDataDir();

    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(
        DB_FILE,
        JSON.stringify(DEFAULT_DB, null, 2),
        "utf8"
      );
      return cloneDefault();
    }

    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    const base = cloneDefault();
    const parMarche = { ...base.evaluation.parMarche };

    for (const [key, value] of Object.entries(
      raw.evaluation?.parMarche || {}
    )) {
      if (parMarche[key]) {
        parMarche[key] = {
          ...parMarche[key],
          ...(value || {})
        };
      }
    }

    return {
      ...base,
      ...raw,
      pronostics: Array.isArray(raw.pronostics)
        ? raw.pronostics
        : [],
      evaluation: {
        ...base.evaluation,
        ...(raw.evaluation || {}),
        parMarche
      }
    };
  } catch (e) {
    console.error("Erreur chargement base :", e.message);
    return cloneDefault();
  }
}

function saveDB(data) {
  try {
    ensureDataDir();

    const tmp = `${DB_FILE}.tmp`;

    fs.writeFileSync(
      tmp,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    fs.renameSync(tmp, DB_FILE);
    return true;
  } catch (e) {
    console.error("Erreur sauvegarde base :", e.message);
    return false;
  }
}

const db = loadDB();

function nettoyerAncienSuivi() {
  const avant = db.pronostics.length;
  const meilleurs = new Map();

  const conserves = db.pronostics.filter(p => {
    if (p.statut !== "EN_ATTENTE") return true;

    const probability = Number(p.probabiliteEstimee);
    const config = SEUILS_SUIVI[p.marche];

    if (!config || p.marche === "totalMatch") return false;

    if (
      !Number.isFinite(probability) ||
      probability < config.min ||
      probability > 100
    ) {
      return false;
    }

    const key = `${p.gameId}|${p.marche}`;

    if (!meilleurs.has(key)) meilleurs.set(key, []);

    meilleurs.get(key).push(p);
    return true;
  });

  const idsAConserver = new Set();

  for (const list of meilleurs.values()) {
    list.sort((a, b) =>
      Number(b.probabiliteEstimee) -
      Number(a.probabiliteEstimee)
    );

    const market = list[0]?.marche;
    const max = SEUILS_SUIVI[market]?.maxParMatch || 3;

    for (const p of list.slice(0, max)) {
      idsAConserver.add(p.id);
    }
  }

  db.pronostics = conserves.filter(p => {
    if (p.statut !== "EN_ATTENTE") return true;
    return idsAConserver.has(p.id);
  });

  const supprimes = avant - db.pronostics.length;

  if (supprimes > 0) {
    console.log(
      `Nettoyage : ${supprimes} anciens pronostics faibles ou en surnombre supprimés.`
    );
    saveDB(db);
  }
}

nettoyerAncienSuivi();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const cache = new Map();
const CACHE_TTL_MS = 2 * 60 * 1000;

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
  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "FlousFlous/3.6",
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
      throw new Error(
        `NHL HTTP ${response.status}: ${String(
          data.message || data.error || body || "erreur"
        ).slice(0, 300)}`
      );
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
    return String(v[v.length - 1] || "")
      .trim()
      .toUpperCase();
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
    ? games.reduce((s, g) => s + nombre(g[field]), 0) /
      games.length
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

function moyennePonderee(s5, s10, field) {
  const a = nombre(s5?.[field]);
  const b = nombre(s10?.[field]);

  const has5 = Number(s5?.matchs) > 0;
  const has10 = Number(s10?.matchs) > 0;

  if (has5 && has10) return a * POIDS_5 + b * POIDS_10;
  if (has5) return a;
  if (has10) return b;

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
      Math.exp(-lambda) *
      Math.pow(lambda, i) /
      factorielle(i);
  }

  return clamp(
    Math.round((1 - cumulative) * 100),
    0,
    100
  );
}

function probabiliteEstimee(lambda, threshold, market) {
  const raw = db.evaluation?.parMarche?.[market]?.biais;

  const bias =
    Number.isFinite(Number(raw)) && Number(raw) > 0
      ? Number(raw)
      : 1;

  return probabilitePoisson(
    Math.max(0, lambda * bias),
    threshold
  );
}

function enregistrerAutomatiquement({
  gameId,
  playerId = null,
  playerIds = [],
  nom = "",
  marche,
  seuil = 1,
  probabilite = 0,
  match = null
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

  const ids = [
    ...new Set(
      (playerIds.length
        ? playerIds
        : (playerId ? [playerId] : [])
      ).map(String)
    )
  ].sort();

  if (MARCHES_INDIVIDUELS.includes(marche)) {
    if (!playerId || !/^\d+$/.test(String(playerId))) {
      return false;
    }
  }

  const tailles = { duo: 2, trio: 3, quatuor: 4 };

  if (tailles[marche]) {
    if (
      ids.length !== tailles[marche] ||
      !ids.every(id => /^\d+$/.test(id))
    ) {
      return false;
    }
  }

  const seuilNormalise = clamp(
    Math.floor(nombre(seuil) || 1),
    1,
    50
  );

  const key =
    `${gameId}|${marche}|${ids.join(",")}|${seuilNormalise}`;

  if (db.pronostics.some(p => p.cleUnique === key)) {
    return false;
  }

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

  if (!saveDB(db)) {
    db.pronostics.pop();
    return false;
  }

  return true;
}

async function getPlayerProfile(id) {
  const playerId = String(id || "").trim();

  if (!/^\d+$/.test(playerId)) {
    throw new Error("Identifiant NHL invalide.");
  }

  const key = `identity_${playerId}`;
  const cached = getCached(key);

  if (cached) return cached;

  const profile = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(playerId)}/landing`
  );

  if (String(profile.playerId || "") !== playerId) {
    throw new Error(`ID NHL non confirmé : ${playerId}`);
  }

  return setCached(key, profile, 6 * 60 * 60 * 1000);
}

async function verifierIdentiteJoueur(player) {
  const id = String(
    player?.playerId || player?.id || ""
  ).trim();

  if (!/^\d+$/.test(id)) {
    throw new Error(
      `ID NHL invalide pour ${player?.nom || "joueur"}`
    );
  }

  const profile = await getPlayerProfile(id);

  const officialName = [
    valeurNom(profile.firstName),
    valeurNom(profile.lastName)
  ].filter(Boolean).join(" ").trim();

  if (!officialName) {
    throw new Error(`Nom NHL absent pour ID ${id}`);
  }

  if (
    player?.nom &&
    normaliserNom(officialName) !== normaliserNom(player.nom)
  ) {
    throw new Error(
      `Identité incohérente ID ${id}: ${player.nom} / ${officialName}`
    );
  }

  const officialTeam = String(
    profile.currentTeamAbbrev || ""
  ).toUpperCase();

  const listedTeam = String(
    player?.equipe || ""
  ).toUpperCase();

  if (
    officialTeam &&
    listedTeam &&
    officialTeam !== listedTeam
  ) {
    throw new Error(
      `Équipe incohérente pour ${officialName}: ${listedTeam} / ${officialTeam}`
    );
  }

  return {
    profile,
    playerId: id,
    nomOfficiel: officialName,
    equipeOfficielle: officialTeam || null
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
    points: game.points == null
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

  return setCached(key, games);
}

function statsJoueur(games, limit) {
  const last = games.slice(0, limit);

  const goals = last.reduce((s, g) => s + nombre(g.goals), 0);
  const assists = last.reduce((s, g) => s + nombre(g.assists), 0);
  const points = last.reduce((s, g) => s + nombre(g.points), 0);
  const shots = last.reduce((s, g) => s + nombre(g.shots), 0);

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
    matchsAvecBut: last.filter(g => nombre(g.goals) >= 1).length,
    regulariteButs: frequence(last, "goals", 1),
    regularitePoints: frequence(last, "points", 1),
    regularitePasses: frequence(last, "assists", 1),
    regularite: frequence(last, "goals", 1)
  };
}

async function getPlayerAnalysis(playerId) {
  const id = String(playerId || "").trim();
  const profile = await getPlayerProfile(id);

  const officialName = [
    valeurNom(profile.firstName),
    valeurNom(profile.lastName)
  ].filter(Boolean).join(" ").trim();

  const identity = await verifierIdentiteJoueur({
    playerId: id,
    nom: officialName
  });

  const games = await getPlayerGames(id);
  const s5 = statsJoueur(games, 5);
  const s10 = statsJoueur(games, 10);

  const goals = round2(
    moyennePonderee(s5, s10, "moyenneButs")
  );

  const points = round2(
    moyennePonderee(s5, s10, "moyennePoints")
  );

  const assists = round2(
    moyennePonderee(s5, s10, "moyennePasses")
  );

  return {
    playerId: id,
    nom: identity.nomOfficiel,
    equipe: profile.currentTeamAbbrev || null,
    statistiques5: s5,
    statistiques10: s10,
    moyenneButs5: s5.moyenneButs,
    moyenneButs10: s10.moyenneButs,
    moyenneButsPonderee: goals,
    moyenneButsEstimee: goals,
    moyennePointsPonderee: points,
    moyennePointsEstimee: points,
    moyennePassesPonderee: assists,
    moyennePassesEstimee: assists,
    facteurCollectif: 1,
    probabiliteBut1: probabiliteEstimee(goals, 1, "buteur1"),
    probabiliteBut2: probabiliteEstimee(goals, 2, "buteur2"),
    probabilitePoint1: probabiliteEstimee(points, 1, "point1"),
    probabilitePoint2: probabiliteEstimee(points, 2, "point2"),
    probabilitePasse1: probabiliteEstimee(assists, 1, "passe1"),
    probabilitePasse2: probabiliteEstimee(assists, 2, "passe2"),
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
    homeName: valeurNom(home.name) || valeurNom(home.commonName) || h,
    awayName: valeurNom(away.name) || valeurNom(away.commonName) || a,
    homeScore: nombre(home.score),
    awayScore: nombre(away.score)
  };
}

async function getMatchsActifs() {
  const cached = getCached("matchs_actifs");
  if (cached) return cached;

  const [score, schedule] = await Promise.all([
    nhlFetch("https://api-web.nhle.com/v1/score/now").catch(e => {
      console.error(e.message);
      return {};
    }),
    nhlFetch("https://api-web.nhle.com/v1/schedule/now").catch(e => {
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

  return setCached("matchs_actifs", all, 60 * 1000);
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
      } else if (String(a.abbrev || "").toUpperCase() === code) {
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
  const s10 = calculate(games.slice(0, 10));

  return setCached(key, {
    equipe: code,
    statistiques5: s5,
    statistiques10: s10,
    moyenneButsPourPonderee: round2(
      moyennePonderee(s5, s10, "moyenneButsPour")
    ),
    moyenneButsContrePonderee: round2(
      moyennePonderee(s5, s10, "moyenneButsContre")
    )
  });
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
    if (rosterById.size && !ri) continue;

    const statsName = nomJoueur(p);

    if (
      ri?.name &&
      statsName &&
      normaliserNom(ri.name) !== normaliserNom(statsName)
    ) {
      continue;
    }

    const name = ri?.name || statsName;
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
      photo: photoJoueur(id, code)
    });
  }

  return setCached(key, [...byId.values()]);
}

async function getLeaders(sort, limit = 50) {
  const key = `leaders_${sort}_${limit}`;
  const cached = getCached(key);
  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(sort)}&limit=${limit}`
  );

  return setCached(
    key,
    Array.isArray(data)
      ? data
      : (data[sort] || data.data || [])
  );
}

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
    try {
      teamStats.set(team, await getStatsEquipe(team));
    } catch (e) {
      console.error(`Stats ${team}:`, e.message);
      teamStats.set(team, null);
    }

    try {
      teamSkaters.set(team, await getClubSkaters(team));
    } catch (e) {
      console.error(`Effectif ${team}:`, e.message);
      teamSkaters.set(team, []);
    }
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

    const top = sorted.slice(0, 8);
    const ids = new Set(top.map(p => String(p.id)));

    const opportunities = players
      .filter(p =>
        !ids.has(String(p.id)) &&
        p.matchsSaison >= 5
      )
      .sort((a, b) =>
        b.tirsSaison / Math.max(1, b.matchsSaison) -
        a.tirsSaison / Math.max(1, a.matchsSaison)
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
    ...new Map(selection.map(p => [String(p.id), p])).values()
  ];

  const analyses = await runWithConcurrency(
    unique,
    8,
    async player => {
      try {
        const identity = await verifierIdentiteJoueur(player);
        const games = await getPlayerGames(player.id);

        const s5 = statsJoueur(games, 5);
        const s10 = statsJoueur(games, 10);

        if (!s5.matchs || !s10.matchs) return null;

        const own = teamStats.get(player.equipe);
        const opp = teamStats.get(player.adversaire);

        const factor = clamp(
          (
            (own?.moyenneButsPourPonderee ?? 3) +
            (opp?.moyenneButsContrePonderee ?? 3)
          ) / 6,
          0.95,
          1.05
        );

        const gw = moyennePonderee(s5, s10, "moyenneButs");
        const pw = moyennePonderee(s5, s10, "moyennePoints");
        const aw = moyennePonderee(s5, s10, "moyennePasses");

        const goals = round2(gw * factor);
        const points = round2(pw * factor);
        const assists = round2(aw * factor);

        const officialTeam =
          identity.equipeOfficielle || player.equipe;

        return {
          ...player,
          nom: identity.nomOfficiel,
          name: identity.nomOfficiel,
          equipe: officialTeam,
          team: officialTeam,
          stats5: s5,
          stats10: s10,
          statistiques5: s5,
          statistiques10: s10,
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
          facteurCollectif: round2(factor),
          profilOpportunite:
            player.pointsSaison < 25 &&
            (s5.moyenneTirs >= 2.5 || s5.buts >= 2),
          buts5: s5.buts,
          buts10: s10.buts,
          passes5: s5.passes,
          passes10: s10.passes,
          points5: s5.points,
          points10: s10.points,
          probabiliteBut1: probabiliteEstimee(goals, 1, "buteur1"),
          probabiliteBut2: probabiliteEstimee(goals, 2, "buteur2"),
          probabilitePoint1: probabiliteEstimee(points, 1, "point1"),
          probabilitePoint2: probabiliteEstimee(points, 2, "point2"),
          probabilitePasse1: probabiliteEstimee(assists, 1, "passe1"),
          probabilitePasse2: probabiliteEstimee(assists, 2, "passe2"),
          buteur15: s5.buteur15,
          points15: s5.points15,
          passeur15: s5.passeur15,
          probabilite15: probabiliteEstimee(goals, 2, "buteur2"),
          typeEstimation: "estimation_statistique_indicative",
          controleIdentite: {
            valide: true,
            playerId: identity.playerId,
            nomOfficiel: identity.nomOfficiel,
            equipeOfficielle: officialTeam
          }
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

  return setCached(
    key,
    analyses.filter(Boolean),
    90 * 1000
  );
}

function enregistrerListeJoueurs(
  players,
  market,
  probabilityField,
  threshold
) {
  const config = SEUILS_SUIVI[market];
  if (!config) return 0;

  const groupes = new Map();

  for (const p of players) {
    if (!p.match?.gameId) continue;

    const probability = Number(p[probabilityField]);

    if (
      !Number.isFinite(probability) ||
      probability < config.min ||
      probability > 100
    ) {
      continue;
    }

    const gameId = String(p.match.gameId);

    if (!groupes.has(gameId)) groupes.set(gameId, []);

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

      if (enregistrerAutomatiquement({
        gameId: p.match.gameId,
        playerId: p.id,
        nom: p.nom,
        marche: market,
        seuil: threshold,
        probabilite: item.probability,
        match: p.match
      })) {
        added++;
      }
    }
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
    res.json(await getPlayerAnalysis(req.params.playerId));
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

    enregistrerListeJoueurs(
      p, "buteur1", "probabiliteBut1", 1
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

    enregistrerListeJoueurs(
      tous, "buteur2", "probabiliteBut2", 2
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

    enregistrerListeJoueurs(
      p, "point1", "probabilitePoint1", 1
    );

    enregistrerListeJoueurs(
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

    enregistrerListeJoueurs(
      p, "passe1", "probabilitePasse1", 1
    );

    enregistrerListeJoueurs(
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

    enregistrerListeJoueurs(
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

      const probability2 = probabiliteEstimee(mean, 2, market);
      const probability3 = probabiliteEstimee(mean, 3, market);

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
          stats5: p.stats5,
          stats10: p.stats10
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
    (a, b) => b.probabiliteButs2 - a.probabiliteButs2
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
        (a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee
      )
      .slice(0, limit);

    const away = players
      .filter(p =>
        p.equipe === match.awayTeam &&
        String(p.match?.gameId) === String(match.gameId)
      )
      .sort(
        (a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee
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
      b.moyenneButsCumuleeEstimee - a.moyenneButsCumuleeEstimee
    )
    .slice(0, 40);

  const market =
    size === 2 ? "duo" :
    size === 3 ? "trio" :
    "quatuor";

  const config = SEUILS_SUIVI[market];
  const parMatch = new Map();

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

    if (!parMatch.has(gameId)) parMatch.set(gameId, []);
    parMatch.get(gameId).push(c);
  }

  for (const list of parMatch.values()) {
    list.sort((a, b) =>
      b.probabiliteButs2 - a.probabiliteButs2
    );

    for (const c of list.slice(0, config.maxParMatch)) {
      enregistrerAutomatiquement({
        gameId: c.match.gameId,
        playerIds: c.joueurs.map(p => p.id),
        nom: c.joueurs.map(p => p.nom).join(" + "),
        marche: market,
        seuil: 2,
        probabilite: c.probabiliteButs2,
        match: c.match
      });
    }
  }

  return setCached(key, result, 90 * 1000);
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
      ...new Set(matches.flatMap(m => [
        m.homeTeam,
        m.awayTeam
      ]))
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
    derniersPronostics: db.pronostics
      .slice(-30)
      .reverse()
  });
});

app.get("/api/seuils", (req, res) => {
  res.json(SEUILS_SUIVI);
});

app.post("/api/suivi/enregistrer", (req, res) => {
  const {
    gameId,
    playerId = null,
    playerIds = [],
    nom = "",
    marche = "buteur1",
    seuil = 1,
    probabiliteEstimee: prob = 0
  } = req.body || {};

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

  if (MARCHES_INDIVIDUELS.includes(String(marche))) {
    if (!/^\d+$/.test(String(playerId || ""))) {
      return res.status(400).json({
        error: "Un playerId NHL valide est obligatoire."
      });
    }
  }

  const tailles = { duo: 2, trio: 3, quatuor: 4 };

  if (tailles[marche]) {
    if (
      !Array.isArray(playerIds) ||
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

  const ok = enregistrerAutomatiquement({
    gameId,
    playerId,
    playerIds,
    nom,
    marche: String(marche),
    seuil,
    probabilite: probability
  });

  if (!ok) {
    const ids = [
      ...new Set(
        (playerIds.length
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
      error: "Impossible de sauvegarder le pronostic."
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
    const list = valid.filter(p => p.marche === market);
    const stat = db.evaluation.parMarche[market];

    stat.valides = list.length;

    stat.gagnes = list.filter(
      p => p.statut === "VALIDE_GAGNE"
    ).length;

    // Pas d'apprentissage avec un échantillon trop faible.
    if (list.length >= 5) {
      const observed = stat.gagnes / list.length;

      const expected = list.reduce(
        (s, p) =>
          s + clamp(
            nombre(p.probabiliteEstimee) / 100,
            0.01,
            0.99
          ),
        0
      ) / list.length;

      const calculatedBias =
        expected > 0 ? observed / expected : 1;

      stat.biais = Number(
        clamp(calculatedBias, 0.75, 1.25).toFixed(4)
      );
    } else {
      stat.biais = 1;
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
    const id = String(p.playerId || p.id || "").trim();

    if (!/^\d+$/.test(id)) continue;

    const goals = nombre(p.goals);
    const assists = nombre(p.assists);

    byId.set(id, {
      playerId: id,
      goals,
      assists,
      points: p.points == null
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

    // Ne jamais considérer un joueur absent du boxscore comme ayant 0 but.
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

    // Regrouper les pronostics par match.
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
    let updated = 0;
    let errors = 0;

    const results = await runWithConcurrency(
      matchIds,
      CONCURRENCE_VALIDATION,
      async gameId => {
        try {
          // Un seul appel NHL pour tous les pronostics du match.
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
            if (prediction.statut !== "EN_ATTENTE") continue;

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

    updated = results.reduce(
      (sum, r) => sum + nombre(r?.misAJour),
      0
    );

    if (updated > 0) {
      recalculerEvaluation();

      if (!saveDB(db)) {
        throw new Error(
          "Sauvegarde des validations impossible."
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
      `Validation automatique : ${matchesFinished} matchs terminés, ${updated} pronostics validés.`
    );

    return response;
  } catch (e) {
    derniereErreurValidation = e.message;
    console.error("Erreur validation automatique :", e.message);
    throw e;
  } finally {
    validationEnCours = false;
  }
}

// Lancement manuel par POST.
app.post("/api/suivi/valider", async (req, res) => {
  try {
    res.json(await validerPronostics());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Lancement manuel depuis un navigateur par GET.
app.get("/api/suivi/valider", async (req, res) => {
  try {
    res.json(await validerPronostics());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------- DIAGNOSTIC ----------------

app.get("/api/diagnostic", (req, res) => {
  res.json({
    application: "FlousFlous",
    version: VERSION,
    saison: SAISON,
    typeMatch: TYPE_MATCH,
    poidsStatistiques: {
      derniers5Matchs: POIDS_5,
      derniers10Matchs: POIDS_10
    },
    seuilsSuivi: SEUILS_SUIVI,
    cacheEntrees: cache.size,
    pronosticsEnregistres: db.pronostics.length,
    pronosticsEnAttente: db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    ).length,
    pronosticsValides: db.pronostics.filter(
      p =>
        p.statut === "VALIDE_GAGNE" ||
        p.statut === "VALIDE_PERDU"
    ).length,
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
    const id = String(req.params.playerId || "").trim();

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({
        valide: false,
        erreur: "ID NHL invalide."
      });
    }

    const profile = await getPlayerProfile(id);

    const nom = [
      valeurNom(profile.firstName),
      valeurNom(profile.lastName)
    ].filter(Boolean).join(" ").trim();

    res.json({
      valide: Boolean(nom && profile.playerId),
      playerId: String(profile.playerId || ""),
      nomOfficiel: nom,
      equipeOfficielle: profile.currentTeamAbbrev || null,
      poste: profile.position || null
    });
  } catch (e) {
    res.status(500).json({
      valide: false,
      erreur: e.message
    });
  }
});

// ---------------- DEMARRAGE ET AUTOMATISATION ----------------

app.listen(PORT, () => {
  console.log(
    `FlousFlous démarré port ${PORT} | ${VERSION} | Saison ${SAISON} | Type ${TYPE_MATCH}`
  );

  console.log(
    `Validation automatique activée : toutes les ${INTERVALLE_VALIDATION / 60000} minutes.`
  );

  // Première vérification après le démarrage.
  setTimeout(() => {
    validerPronostics().catch(e => {
      console.error(
        "Première validation automatique :",
        e.message
      );
    });
  }, 15000);

  // Vérifications périodiques suivantes.
  const timer = setInterval(() => {
    validerPronostics().catch(e => {
      console.error(
        "Validation périodique :",
        e.message
      );
    });
  }, INTERVALLE_VALIDATION);

  if (typeof timer.unref === "function") {
    timer.unref();
  }
});
