
const express = require("express");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = process.env.SAISON || "20262027";
const TYPE_MATCH = Number(process.env.TYPE_MATCH || 2);
const POIDS_5 = 0.4;
const POIDS_10 = 0.6;
const VERSION = "3.2-controles-et-suivi";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "flousflous_tracking.json");

const DEFAULT_DB = {
  pronostics: [],
  evaluation: {
    totalValides: 0,
    totalGagnes: 0,
    tauxReussiteGlobal: null,
    parMarche: {
      buteur1: { valides: 0, gagnes: 0, biais: 1 },
      buteur2: { valides: 0, gagnes: 0, biais: 1 },
      point1: { valides: 0, gagnes: 0, biais: 1 },
      point2: { valides: 0, gagnes: 0, biais: 1 },
      passe1: { valides: 0, gagnes: 0, biais: 1 },
      passe2: { valides: 0, gagnes: 0, biais: 1 },
      duo: { valides: 0, gagnes: 0, biais: 1 },
      trio: { valides: 0, gagnes: 0, biais: 1 },
      quatuor: { valides: 0, gagnes: 0, biais: 1 },
      totalMatch: { valides: 0, gagnes: 0, biais: 1 }
    },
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
      fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2), "utf8");
      return cloneDefault();
    }

    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    const base = cloneDefault();
    const evaluation = raw.evaluation || {};
    const parMarche = { ...base.evaluation.parMarche };

    for (const [key, value] of Object.entries(evaluation.parMarche || {})) {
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
        ...evaluation,
        parMarche
      }
    };
  } catch (e) {
    console.error("Erreur chargement base locale :", e.message);
    return cloneDefault();
  }
}

function saveDB(data) {
  try {
    ensureDataDir();
    const tmp = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, DB_FILE);
    return true;
  } catch (e) {
    console.error("Erreur sauvegarde base locale :", e.message);
    return false;
  }
}

const db = loadDB();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

// =====================================================
// CACHE ET CONCURRENCE
// =====================================================

const cache = new Map();
const CACHE_TTL_MS = 2 * 60 * 1000;

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;

  if (Date.now() > item.expiresAt) {
    cache.delete(key);
    return null;
  }

  return item.value;
}

function setCached(key, value, ttl = CACHE_TTL_MS) {
  cache.set(key, { value, expiresAt: Date.now() + ttl });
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
        console.error("Erreur tâche concurrente :", e.message);
        results[i] = null;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, next)
  );

  return results;
}

// =====================================================
// OUTILS NHL ET NORMALISATION
// =====================================================

async function nhlFetch(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "FlousFlous/3.2",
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
      const detail =
        data?.message ||
        data?.error ||
        data?.detail ||
        body ||
        "Réponse NHL vide";

      throw new Error(
        `Erreur NHL HTTP ${response.status} : ${String(detail).slice(0, 400)}`
      );
    }

    return data;
  } catch (e) {
    if (e.name === "AbortError") {
      throw new Error(`Délai dépassé lors de l'appel NHL : ${url}`);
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
  const full =
    p?.skaterFullName ||
    p?.playerName ||
    p?.fullName ||
    valeurNom(p?.name);

  if (full) return String(full).trim();

  return [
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

// Pondération conservée : 40 % sur les 5 derniers matchs
// et 60 % sur les 10 derniers matchs.
// Les deux fenêtres sont imbriquées : elles ne sont pas indépendantes.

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
      Math.exp(-lambda) * Math.pow(lambda, i) / factorielle(i);
  }

  return clamp(Math.round((1 - cumulative) * 100), 0, 100);
}

function probabiliteEstimee(lambda, threshold, market) {
  const raw = db.evaluation?.parMarche?.[market]?.biais;

  const bias =
    Number.isFinite(Number(raw)) && Number(raw) > 0
      ? Number(raw)
      : 1;

  return probabilitePoisson(Math.max(0, lambda * bias), threshold);
}

// =====================================================
// IDENTITÉ NHL : ID, NOM OFFICIEL ET CLUB
// =====================================================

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
    throw new Error(`L'API NHL ne confirme pas l'identifiant ${playerId}`);
  }

  return setCached(key, profile, 6 * 60 * 60 * 1000);
}

async function verifierIdentiteJoueur(player) {
  const id = String(player?.playerId || player?.id || "").trim();

  if (!/^\d+$/.test(id)) {
    throw new Error(
      `Identifiant NHL invalide pour ${player?.nom || "joueur inconnu"}`
    );
  }

  const profile = await getPlayerProfile(id);

  const officialName = [
    valeurNom(profile.firstName),
    valeurNom(profile.lastName)
  ].filter(Boolean).join(" ").trim();

  if (!officialName) {
    throw new Error(`Nom officiel NHL absent pour l'ID ${id}`);
  }

  if (
    player?.nom &&
    normaliserNom(officialName) !== normaliserNom(player.nom)
  ) {
    throw new Error(
      `Identité NHL incohérente pour ID ${id} : ` +
      `attendu "${player.nom}", NHL "${officialName}"`
    );
  }

  const officialTeam = String(profile.currentTeamAbbrev || "").toUpperCase();
  const listedTeam = String(player?.equipe || "").toUpperCase();

  if (officialTeam && listedTeam && officialTeam !== listedTeam) {
    throw new Error(
      `Équipe NHL incohérente pour ${officialName} : ` +
      `effectif ${listedTeam}, fiche NHL ${officialTeam}`
    );
  }

  return {
    profile,
    playerId: id,
    nomOfficiel: officialName,
    equipeOfficielle: officialTeam || null
  };
}

// =====================================================
// HISTORIQUE INDIVIDUEL
// =====================================================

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
    points: game.points == null ? goals + assists : nombre(game.points),
    shots: nombre(game.shots)
  };
}

async function getPlayerGames(playerId) {
  const id = String(playerId || "").trim();

  if (!/^\d+$/.test(id)) {
    throw new Error("Identifiant joueur NHL manquant ou invalide.");
  }

  const key = `games_${id}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const url =
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(id)}` +
    `/game-log/${encodeURIComponent(SAISON)}/${TYPE_MATCH}`;

  const data = await nhlFetch(url);

  if (!Array.isArray(data.gameLog)) {
    throw new Error(
      `Historique NHL invalide pour le joueur ${id} (gameLog absent).`
    );
  }

  const unique = new Map();

  for (const raw of data.gameLog) {
    const game = normaliserGameLog(raw);
    if (!game) continue;

    const gameDate = new Date(game.gameDate);

    if (
      Number.isFinite(gameDate.getTime()) &&
      gameDate.getTime() > Date.now()
    ) {
      continue;
    }

    const k = game.gameId
      ? String(game.gameId)
      : `${game.gameDate}_${game.goals}_${game.assists}_${game.shots}`;

    if (!unique.has(k)) unique.set(k, game);
  }

  const games = [...unique.values()]
    .sort((a, b) => b.gameDate.localeCompare(a.gameDate));

  if (!games.length) {
    throw new Error(
      `Aucun historique pour le joueur ${id} en ${SAISON}, type ${TYPE_MATCH}.`
    );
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

  if (!/^\d+$/.test(id)) {
    throw new Error("Identifiant NHL invalide.");
  }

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

  const goals = round2(moyennePonderee(s5, s10, "moyenneButs"));
  const points = round2(moyennePonderee(s5, s10, "moyennePoints"));
  const assists = round2(moyennePonderee(s5, s10, "moyennePasses"));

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

// =====================================================
// MATCHS DU JOUR ET À VENIR
// =====================================================

function transformerMatch(game) {
  const home = game.homeTeam || {};
  const away = game.awayTeam || {};

  const h = String(home.abbrev || home.teamAbbrev || "").trim().toUpperCase();
  const a = String(away.abbrev || away.teamAbbrev || "").trim().toUpperCase();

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
      console.error("Erreur score NHL :", e.message);
      return {};
    }),
    nhlFetch("https://api-web.nhle.com/v1/schedule/now").catch(e => {
      console.error("Erreur calendrier NHL :", e.message);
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
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  return setCached(
    "matchs_actifs",
    all.filter(m =>
      !["FINAL", "OFF"].includes(String(m.gameState).toUpperCase())
    ),
    60 * 1000
  );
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

// =====================================================
// STATISTIQUES D'ÉQUIPE
// =====================================================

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
      ["FINAL", "OFF"].includes(String(g.gameState).toUpperCase())
    )
    .sort((a, b) => String(b.gameDate).localeCompare(String(a.gameDate)));

  function calculate(list) {
    let gf = 0;
    let ga = 0;

    for (const g of list) {
      const h = g.homeTeam || {};
      const a = g.awayTeam || {};

      const homeCode = String(h.abbrev || "").toUpperCase();
      const awayCode = String(a.abbrev || "").toUpperCase();

      if (homeCode === code) {
        gf += nombre(h.score);
        ga += nombre(a.score);
      } else if (awayCode === code) {
        gf += nombre(a.score);
        ga += nombre(h.score);
      }
    }

    return {
      matchs: list.length,
      butsPour: gf,
      butsContre: ga,
      moyenneButsPour: list.length ? round2(gf / list.length) : 0,
      moyenneButsContre: list.length ? round2(ga / list.length) : 0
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

// =====================================================
// EFFECTIFS ET STATISTIQUES INDIVIDUELLES PAR CLUB
// =====================================================

async function getClubSkaters(team) {
  const code = String(team || "").trim().toUpperCase();

  if (!code) throw new Error("Code équipe manquant.");

  const key = `club_skaters_${code}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(key);

  if (cached) return cached;

  const [stats, roster] = await Promise.all([
    nhlFetch(
      `https://api-web.nhle.com/v1/club-stats/${code}/${SAISON}/${TYPE_MATCH}`
    ).catch(e => {
      console.error(`Erreur club-stats ${code} :`, e.message);
      return null;
    }),
    nhlFetch(
      `https://api-web.nhle.com/v1/roster/${code}/${SAISON}`
    ).catch(e => {
      console.error(`Erreur roster ${code} :`, e.message);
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
    if (!/^\d+$/.test(id)) continue;

    rosterById.set(id, {
      name: nomJoueur(p),
      position: String(p.positionCode || p.position || "").toUpperCase()
    });
  }

  const raw = Array.isArray(stats?.skaters) ? stats.skaters : [];

  if (!raw.length) {
    throw new Error(`Aucune statistique de patineur trouvée pour ${code}.`);
  }

  const rosterDisponible = rosterById.size > 0;
  const byId = new Map();

  for (const p of raw) {
    const id = String(p.playerId || p.id || "").trim();
    if (!/^\d+$/.test(id)) continue;

    const rosterInfo = rosterById.get(id);

    if (rosterDisponible && !rosterInfo) {
      console.warn(
        `Joueur écarté : ID ${id} absent du roster ${code} (${nomJoueur(p) || "nom inconnu"}).`
      );
      continue;
    }

    const statsName = nomJoueur(p);

    if (
      rosterInfo?.name &&
      statsName &&
      normaliserNom(rosterInfo.name) !== normaliserNom(statsName)
    ) {
      console.warn(
        `Joueur écarté : ID ${id}, noms incompatibles ` +
        `(${statsName} / ${rosterInfo.name}) dans ${code}.`
      );
      continue;
    }

    const name = rosterInfo?.name || statsName;
    if (!name) continue;

    const statTeam = abbrevEquipe(p);

    if (statTeam && statTeam !== code) {
      console.warn(
        `Joueur écarté : ${name} (${id}), club-stats ${statTeam} au lieu de ${code}.`
      );
      continue;
    }

    byId.set(id, {
      id,
      playerId: id,
      nom: name,
      name,
      equipe: code,
      team: code,
      position: String(
        p.positionCode || p.position || rosterInfo?.position || ""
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

// =====================================================
// LEADERS NHL
// =====================================================

async function getLeaders(sort, limit = 50) {
  const key = `leaders_${sort}_${limit}`;
  const cached = getCached(key);

  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/skater-stats-leaders/current` +
    `?categories=${encodeURIComponent(sort)}&limit=${limit}`
  );

  return setCached(
    key,
    Array.isArray(data) ? data : (data[sort] || data.data || [])
  );
}

// =====================================================
// ROUTES GÉNÉRALES
// =====================================================

app.get("/api/score", async (req, res) => {
  try {
    res.json(await nhlFetch("https://api-web.nhle.com/v1/score/now"));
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

// =====================================================
// ANALYSE DES JOUEURS ENGAGÉS DANS LES MATCHS
// =====================================================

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
      console.error(`Stats équipe ${team} indisponibles :`, e.message);
      teamStats.set(team, null);
    }

    try {
      teamSkaters.set(team, await getClubSkaters(team));
    } catch (e) {
      console.error(`Effectif ${team} indisponible :`, e.message);
      teamSkaters.set(team, []);
    }
  });

  const selection = [];

  for (const team of teams) {
    const match = matchByTeam.get(team);
    const opponent =
      match.homeTeam === team ? match.awayTeam : match.homeTeam;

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
      .filter(p => !ids.has(String(p.id)) && p.matchsSaison >= 5)
      .sort(
        (a, b) =>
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

  const analyses = await runWithConcurrency(unique, 8, async player => {
    try {
      const identity = await verifierIdentiteJoueur(player);

      if (
        identity.equipeOfficielle &&
        identity.equipeOfficielle !== String(player.equipe).toUpperCase()
      ) {
        throw new Error(
          `Club officiel ${identity.equipeOfficielle} différent du club ` +
          `de sélection ${player.equipe}`
        );
      }

      const games = await getPlayerGames(player.id);
      const s5 = statsJoueur(games, 5);
      const s10 = statsJoueur(games, 10);

      if (s5.matchs < 1 || s10.matchs < 1) return null;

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

      const goalsWeighted = moyennePonderee(s5, s10, "moyenneButs");
      const pointsWeighted = moyennePonderee(s5, s10, "moyennePoints");
      const assistsWeighted = moyennePonderee(s5, s10, "moyennePasses");

      const goals = round2(goalsWeighted * factor);
      const points = round2(pointsWeighted * factor);
      const assists = round2(assistsWeighted * factor);

      const officialName = identity.nomOfficiel;
      const officialTeam = identity.equipeOfficielle || player.equipe;

      return {
        ...player,

        nom: officialName,
        name: officialName,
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
        moyenneButsPonderee: round2(goalsWeighted),
        moyenneButsEstimee: goals,

        moyennePoints5: s5.moyennePoints,
        moyennePoints10: s10.moyennePoints,
        moyennePointsPonderee: round2(pointsWeighted),
        moyennePointsEstimee: points,

        moyennePasses5: s5.moyennePasses,
        moyennePasses10: s10.moyennePasses,
        moyennePassesPonderee: round2(assistsWeighted),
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
          nomOfficiel: officialName,
          equipeOfficielle: officialTeam
        }
      };
    } catch (e) {
      console.error(
        `Analyse joueur ${player.nom} (${player.id}) impossible :`,
        e.message
      );
      return null;
    }
  });

  return setCached(
    key,
    analyses.filter(Boolean),
    90 * 1000
  );
}

// =====================================================
// ROUTES PRONOSTICS JOUEURS
// =====================================================

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const p = [...await getJoueursDesMatchs("goals")];

    p.sort(
      (a, b) =>
        b.probabiliteBut1 - a.probabiliteBut1 ||
        b.moyenneButsEstimee - a.moyenneButsEstimee
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/pronostics/buteurs15", async (req, res) => {
  try {
    const p = [...await getJoueursDesMatchs("goals")]
      .filter(x => x.probabiliteBut2 > 0)
      .sort(
        (a, b) =>
          b.probabiliteBut2 - a.probabiliteBut2 ||
          b.moyenneButsEstimee - a.moyenneButsEstimee
      )
      .slice(0, 30);

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const p = [...await getJoueursDesMatchs("points")];

    p.sort(
      (a, b) =>
        b.probabilitePoint1 - a.probabilitePoint1 ||
        b.moyennePointsEstimee - a.moyennePointsEstimee
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const p = [...await getJoueursDesMatchs("assists")];

    p.sort(
      (a, b) =>
        b.probabilitePasse1 - a.probabilitePasse1 ||
        b.moyennePassesEstimee - a.moyennePassesEstimee
    );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/defenseurs", async (req, res) => {
  try {
    const p = [...await getJoueursDesMatchs("goals")]
      .filter(x => x.position === "D")
      .sort(
        (a, b) =>
          b.probabiliteBut1 - a.probabiliteBut1 ||
          b.moyenneButsEstimee - a.moyenneButsEstimee
      );

    res.json(p);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// =====================================================
// COMBINAISONS : DUOS, TRIOS ET QUATUORS
// =====================================================

function creerCombinaisons(players, size, match) {
  const out = [];
  const market =
    size === 2 ? "duo" : size === 3 ? "trio" : "quatuor";

  function build(start, chosen) {
    if (chosen.length === size) {
      const mean = chosen.reduce(
        (s, p) => s + nombre(p.moyenneButsEstimee),
        0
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
          stats5: p.stats5,
          stats10: p.stats10
        })),

        match,
        moyenneButs: round2(mean),
        moyenneButsCumuleeEstimee: round2(mean),

        probabilite15: probabiliteEstimee(mean, 2, market),
        probabilite25: probabiliteEstimee(mean, 3, market),
        probabiliteButs2: probabiliteEstimee(mean, 2, market),
        probabiliteButs3: probabiliteEstimee(mean, 3, market),

        definitionMarche:
          `Probabilité estimée d'au moins ${size === 2 ? 2 : 2} buts cumulés ` +
          `parmi les joueurs sélectionnés, et non probabilité que chaque joueur marque.`,

        typeEstimation: "estimation_statistique_indicative"
      });

      return;
    }

    for (let i = start; i < players.length; i++) {
      build(i + 1, [...chosen, players[i]]);
    }
  }

  build(0, chosen = []);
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
      .filter(
        p =>
          p.equipe === match.homeTeam &&
          String(p.match?.gameId) === String(match.gameId)
      )
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, limit);

    const away = players
      .filter(
        p =>
          p.equipe === match.awayTeam &&
          String(p.match?.gameId) === String(match.gameId)
      )
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, limit);

    const all = [...home, ...away];

    if (all.length >= size) {
      out.push(...creerCombinaisons(all, size, match).slice(0, 8));
    }
  }

  return setCached(
    key,
    out
      .sort(
        (a, b) =>
          b.probabiliteButs2 - a.probabiliteButs2 ||
          b.moyenneButsCumuleeEstimee - a.moyenneButsCumuleeEstimee
      )
      .slice(0, 40),
    90 * 1000
  );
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

// =====================================================
// BUTS ÉQUIPES ET MATCHS
// =====================================================

app.get("/api/equipes/buts", async (req, res) => {
  try {
    const matches = await getMatchsActifs();
    const teams = [
      ...new Set(matches.flatMap(m => [m.homeTeam, m.awayTeam]))
    ];

    const result = await runWithConcurrency(
      teams,
      6,
      async team => {
        try {
          return await getStatsEquipe(team);
        } catch (e) {
          console.error(`Erreur stats ${team}:`, e.message);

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

          const he =
            (h.moyenneButsPourPonderee +
              a.moyenneButsContrePonderee) / 2;

          const ae =
            (a.moyenneButsPourPonderee +
              h.moyenneButsContrePonderee) / 2;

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
            `Erreur analyse match ${m.gameId}:`,
            e.message
          );

          return { ...m, totalEstime: null };
        }
      }
    );

    res.json(result.filter(Boolean));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// =====================================================
// SUIVI ET ÉVALUATION HISTORIQUE
// =====================================================

app.get("/api/suivi", (req, res) => {
  res.json({
    evaluation: db.evaluation,
    totalEnregistres: db.pronostics.length,
    enAttente: db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    ).length,
    derniersPronostics: db.pronostics.slice(-30).reverse()
  });
});

app.post("/api/suivi/enregistrer", (req, res) => {
  const {
    gameId,
    playerId = null,
    nom = "",
    marche = "buteur1",
    seuil = 1,
    probabiliteEstimee: prob = 0
  } = req.body || {};

  const allowedMarkets = Object.keys(db.evaluation.parMarche);

  if (!gameId || !allowedMarkets.includes(String(marche))) {
    return res.status(400).json({
      error: "gameId ou marché invalide.",
      marchesAutorisees: allowedMarkets
    });
  }

  const individualMarket = [
    "buteur1", "buteur2",
    "point1", "point2",
    "passe1", "passe2"
  ].includes(String(marche));

  if (individualMarket && !/^\d+$/.test(String(playerId || ""))) {
    return res.status(400).json({
      error: "Un playerId NHL valide est obligatoire pour ce marché."
    });
  }

  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    gameId: String(gameId),
    playerId: playerId ? String(playerId) : null,
    nom: String(nom).slice(0, 100),
    marche: String(marche),
    seuil: clamp(Math.floor(nombre(seuil) || 1), 1, 20),
    probabiliteEstimee: clamp(nombre(prob), 0, 100),
    typeEstimation: "estimation_statistique_indicative",
    statut: "EN_ATTENTE",
    resultatReel: null,
    dateCreation: new Date().toISOString()
  };

  db.pronostics.push(entry);

  if (!saveDB(db)) {
    db.pronostics.pop();

    return res.status(500).json({
      error: "Impossible de sauvegarder le pronostic."
    });
  }

  res.status(201).json(entry);
});

app.post("/api/suivi/valider", async (req, res) => {
  try {
    const pending = db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    );

    let updated = 0;

    for (const prediction of pending) {
      try {
        const box = await nhlFetch(
          `https://api-web.nhle.com/v1/gamecenter/` +
          `${encodeURIComponent(prediction.gameId)}/boxscore`
        );

        if (!["FINAL", "OFF"].includes(
          String(box.gameState || "").toUpperCase()
        )) {
          continue;
        }

        let actual = null;

        if (prediction.marche === "totalMatch") {
          actual =
            nombre(box.homeTeam?.score) +
            nombre(box.awayTeam?.score);
        } else if (prediction.playerId) {
          const all = [
            ...(box.playerByGameStats?.homeTeam?.forwards || []),
            ...(box.playerByGameStats?.homeTeam?.defense || []),
            ...(box.playerByGameStats?.awayTeam?.forwards || []),
            ...(box.playerByGameStats?.awayTeam?.defense || [])
          ];

          const p = all.find(
            x => String(x.playerId) === String(prediction.playerId)
          );

          if (!p) continue;

          if (prediction.marche.startsWith("buteur")) {
            actual = nombre(p.goals);
          } else if (prediction.marche.startsWith("passe")) {
            actual = nombre(p.assists);
          } else if (prediction.marche.startsWith("point")) {
            actual = nombre(p.points);
          }
        }

        // Les marchés duo/trio/quatuor ne sont pas validés ici :
        // il faut enregistrer les IDs des joueurs pour vérifier le combiné.
        if (["duo", "trio", "quatuor"].includes(prediction.marche)) {
          continue;
        }

        if (actual === null) continue;

        const won = actual >= prediction.seuil;

        prediction.resultatReel = actual;
        prediction.statut = won ? "VALIDE_GAGNE" : "VALIDE_PERDU";
        prediction.dateValidation = new Date().toISOString();

        db.evaluation.totalValides++;

        if (won) db.evaluation.totalGagnes++;

        db.evaluation.tauxReussiteGlobal = Math.round(
          db.evaluation.totalGagnes /
          db.evaluation.totalValides * 100
        );

        const ms = db.evaluation.parMarche[prediction.marche];

        if (ms) {
          ms.valides++;

          if (won) ms.gagnes++;

          const estimated = clamp(
            prediction.probabiliteEstimee / 100,
            0.05,
            0.95
          );

          ms.biais = Number(
            clamp(
              ms.biais + 0.02 * ((won ? 1 : 0) - estimated),
              0.75,
              1.25
            ).toFixed(4)
          );
        }

        db.evaluation.derniereMiseAJour =
          new Date().toISOString();

        updated++;
      } catch (e) {
        console.error(
          `Validation pronostic ${prediction.id} impossible:`,
          e.message
        );
      }
    }

    if (updated && !saveDB(db)) {
      return res.status(500).json({
        error: "Les résultats ont été calculés mais la sauvegarde a échoué."
      });
    }

    res.json({
      verifies: pending.length,
      misAJour: updated,
      evaluation: db.evaluation
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// =====================================================
// DIAGNOSTIC ET CONTRÔLE DE SANTÉ
// =====================================================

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
    cacheEntrees: cache.size,
    pronosticsEnregistres: db.pronostics.length,
    pronosticsEnAttente: db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    ).length,
    heureServeur: new Date().toISOString()
  });
});

app.get("/api/diagnostic/joueur/:playerId", async (req, res) => {
  try {
    const id = String(req.params.playerId || "").trim();

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({
        valide: false,
        erreur: "Identifiant NHL invalide."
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

// =====================================================
// DÉMARRAGE
// =====================================================

app.listen(PORT, () => {
  console.log(
    `FlousFlous démarré sur le port ${PORT} | ` +
    `Version ${VERSION} | Saison ${SAISON} | Type ${TYPE_MATCH}`
  );
});
