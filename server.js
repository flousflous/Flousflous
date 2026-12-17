const express = require("express");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = process.env.SAISON || "20262027";
const TYPE_MATCH = Number(process.env.TYPE_MATCH || 2);

const POIDS_5 = 0.4;
const POIDS_10 = 0.6;

// =====================================================
// STOCKAGE PERSISTANT
// =====================================================

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "flousflous_tracking.json");

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

const DEFAULT_DB = {
  pronostics: [],
  evaluation: {
    totalValides: 0,
    totalGagnes: 0,
    tauxReussiteGlobal: null,
    parMarche: {
      buteur1: { valides: 0, gagnes: 0, biais: 1.0 },
      buteur2: { valides: 0, gagnes: 0, biais: 1.0 },
      point1: { valides: 0, gagnes: 0, biais: 1.0 },
      point2: { valides: 0, gagnes: 0, biais: 1.0 },
      passe1: { valides: 0, gagnes: 0, biais: 1.0 },
      passe2: { valides: 0, gagnes: 0, biais: 1.0 },
      duo: { valides: 0, gagnes: 0, biais: 1.0 },
      trio: { valides: 0, gagnes: 0, biais: 1.0 },
      quatuor: { valides: 0, gagnes: 0, biais: 1.0 },
      totalMatch: { valides: 0, gagnes: 0, biais: 1.0 }
    },
    derniereMiseAJour: null
  }
};

function loadDB() {
  try {
    ensureDataDir();

    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2), "utf-8");
      return structuredClone(DEFAULT_DB);
    }

    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf-8"));

    return {
      ...structuredClone(DEFAULT_DB),
      ...raw,
      pronostics: Array.isArray(raw.pronostics) ? raw.pronostics : [],
      evaluation: {
        ...structuredClone(DEFAULT_DB.evaluation),
        ...(raw.evaluation || {}),
        parMarche: {
          ...structuredClone(DEFAULT_DB.evaluation.parMarche),
          ...(raw.evaluation?.parMarche || {})
        }
      }
    };
  } catch (err) {
    console.error("Erreur chargement base locale :", err.message);
    return structuredClone(DEFAULT_DB);
  }
}

function saveDB(data) {
  try {
    ensureDataDir();
    const tempFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tempFile, DB_FILE);
  } catch (err) {
    console.error("Erreur sauvegarde base locale :", err.message);
  }
}

const db = loadDB();

// =====================================================
// MIDDLEWARES EXPRESS
// =====================================================

app.use(express.json());
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =====================================================
// CACHE ET CONCURRENCE
// =====================================================

const cache = new Map();
const CACHE_TTL_MS = 2 * 60 * 1000;

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }

  return entry.value;
}

function setCached(key, value, ttlMs = CACHE_TTL_MS) {
  cache.set(key, {
    value,
    expiresAt: Date.now() + ttlMs
  });
  return value;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;

  async function next() {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => next()
  );

  await Promise.all(workers);
  return results;
}

// =====================================================
// OUTILS NHL
// =====================================================

async function nhlFetch(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "FlousFlous/2.0",
        "Accept": "application/json"
      },
      signal: controller.signal
    });

    const texte = await response.text();
    let data = {};

    try {
      data = texte ? JSON.parse(texte) : {};
    } catch {
      data = { message: texte };
    }

    if (!response.ok) {
      const detail =
        data?.message ||
        data?.error ||
        data?.detail ||
        texte ||
        "Réponse NHL vide";

      throw new Error(
        `Erreur NHL HTTP ${response.status} : ${String(detail).slice(0, 500)}`
      );
    }

    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Délai dépassé lors de l'appel NHL : ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function valeurNom(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  return value.default || value.fr || Object.values(value)[0] || "";
}

function nomJoueur(player) {
  const nomComplet =
    player.skaterFullName ||
    player.playerName ||
    player.fullName ||
    valeurNom(player.name);

  if (nomComplet) return String(nomComplet).trim();

  return [
    valeurNom(player.firstName),
    valeurNom(player.lastName)
  ].filter(Boolean).join(" ").trim();
}

function abbrevEquipe(player) {
  const value =
    player.teamAbbrev ||
    player.teamAbbreviation ||
    player.teamAbbrevs ||
    player.team?.abbrev ||
    "";

  if (Array.isArray(value)) {
    return String(value[value.length - 1] || "").trim().toUpperCase();
  }

  const parts = String(value)
    .split(",")
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);

  return parts[parts.length - 1] || "";
}

function photoJoueur(playerId, equipe) {
  return `https://assets.nhle.com/mugs/nhl/${SAISON}/${equipe || "NHL"}/${playerId}.png`;
}

function nombre(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  return Number(nombre(value).toFixed(2));
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function moyenne(games, stat) {
  if (!games.length) return 0;
  return games.reduce((sum, game) => sum + nombre(game[stat]), 0) / games.length;
}

function frequence(games, stat, seuil) {
  if (!games.length) return 0;

  const reussites = games.filter(
    game => nombre(game[stat]) >= seuil
  ).length;

  return Math.round((reussites / games.length) * 100);
}

function moyennePonderee(stats5, stats10, champ) {
  const v5 = nombre(stats5?.[champ]);
  const v10 = nombre(stats10?.[champ]);

  if (stats5?.matchs && stats10?.matchs) {
    return v5 * POIDS_5 + v10 * POIDS_10;
  }

  if (stats5?.matchs) return v5;
  return v10;
}

function factorielle(n) {
  let resultat = 1;
  for (let i = 2; i <= n; i++) resultat *= i;
  return resultat;
}

function probabilitePoisson(lambda, seuil) {
  if (lambda <= 0) return 0;

  let cumul = 0;

  for (let i = 0; i < seuil; i++) {
    cumul += Math.exp(-lambda) * Math.pow(lambda, i) / factorielle(i);
  }

  return clamp(Math.round((1 - cumul) * 100), 0, 100);
}

function probabiliteEstimee(lambda, seuil, cleMarche) {
  const biais = nombre(db.evaluation?.parMarche?.[cleMarche]?.biais) || 1.0;
  const lambdaAjuste = Math.max(0, lambda * biais);
  return probabilitePoisson(lambdaAjuste, seuil);
}

// =====================================================
// STATISTIQUES JOUEURS
// =====================================================

function statsJoueur(games, limite) {
  const derniers = games.slice(0, limite);

  const buts = derniers.reduce((s, g) => s + nombre(g.goals), 0);
  const passes = derniers.reduce((s, g) => s + nombre(g.assists), 0);
  const points = derniers.reduce((s, g) => s + nombre(g.points), 0);
  const tirs = derniers.reduce((s, g) => s + nombre(g.shots), 0);

  return {
    matchs: derniers.length,
    buts,
    passes,
    points,
    tirs,
    moyenneButs: round2(moyenne(derniers, "goals")),
    moyennePasses: round2(moyenne(derniers, "assists")),
    moyennePoints: round2(moyenne(derniers, "points")),
    moyenneTirs: round2(moyenne(derniers, "shots")),
    buteur15: frequence(derniers, "goals", 2),
    points15: frequence(derniers, "points", 2),
    passeur15: frequence(derniers, "assists", 2),
    matchsAvecBut: derniers.filter(g => nombre(g.goals) >= 1).length,
    regulariteButs: frequence(derniers, "goals", 1),
    regularitePoints: frequence(derniers, "points", 1),
    regularitePasses: frequence(derniers, "assists", 1),
    regularite: frequence(derniers, "goals", 1)
  };
}

async function getPlayerGames(playerId) {
  const cacheKey = `games_${playerId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(playerId)}/game-log/now`
  );

  const sorted = (data.gameLog || []).sort((a, b) =>
    String(b.gameDate).localeCompare(String(a.gameDate))
  );

  return setCached(cacheKey, sorted);
}

async function getPlayerAnalysis(playerId) {
  const games = await getPlayerGames(playerId);
  const stats5 = statsJoueur(games, 5);
  const stats10 = statsJoueur(games, 10);

  const moyButsEst = round2(moyennePonderee(stats5, stats10, "moyenneButs"));
  const moyPointsEst = round2(moyennePonderee(stats5, stats10, "moyennePoints"));
  const moyPassesEst = round2(moyennePonderee(stats5, stats10, "moyennePasses"));

  return {
    statistiques5: stats5,
    statistiques10: stats10,
    moyenneButsEstimee: moyButsEst,
    moyennePointsEstimee: moyPointsEst,
    moyennePassesEstimee: moyPassesEst,
    probabiliteBut1: probabiliteEstimee(moyButsEst, 1, "buteur1"),
    probabiliteBut2: probabiliteEstimee(moyButsEst, 2, "buteur2"),
    probabilitePoint1: probabiliteEstimee(moyPointsEst, 1, "point1"),
    probabilitePoint2: probabiliteEstimee(moyPointsEst, 2, "point2"),
    probabilitePasse1: probabiliteEstimee(moyPassesEst, 1, "passe1"),
    probabilitePasse2: probabiliteEstimee(moyPassesEst, 2, "passe2"),
    typeEstimation: "estimation_statistique_indicative",
    evolutionButs: games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate,
      buts: nombre(game.goals),
      points: nombre(game.points),
      passes: nombre(game.assists),
      tirs: nombre(game.shots)
    }))
  };
}

// =====================================================
// MATCHS DU JOUR ET MATCHS À VENIR
// =====================================================

function transformerMatch(game) {
  const home = game.homeTeam || {};
  const away = game.awayTeam || {};

  const homeTeam = String(home.abbrev || home.teamAbbrev || "").trim().toUpperCase();
  const awayTeam = String(away.abbrev || away.teamAbbrev || "").trim().toUpperCase();

  return {
    gameId: game.id || game.gameId,
    gameState: game.gameState || game.gameScheduleState || "",
    date: game.startTimeUTC || game.gameDate || "",
    homeTeam,
    awayTeam,
    homeName: valeurNom(home.name) || home.commonName?.default || homeTeam,
    awayName: valeurNom(away.name) || away.commonName?.default || awayTeam,
    homeScore: nombre(home.score),
    awayScore: nombre(away.score)
  };
}

async function getMatchsActifs() {
  const cached = getCached("matchs_actifs");
  if (cached) return cached;

  const [scoreData, scheduleData] = await Promise.all([
    nhlFetch("https://api-web.nhle.com/v1/score/now").catch(error => {
      console.error("Erreur score NHL :", error.message);
      return {};
    }),
    nhlFetch("https://api-web.nhle.com/v1/schedule/now").catch(error => {
      console.error("Erreur calendrier NHL :", error.message);
      return {};
    })
  ]);

  const matchs = new Map();

  for (const game of scoreData.games || []) {
    const item = transformerMatch(game);
    if (item.gameId) matchs.set(String(item.gameId), item);
  }

  for (const week of scheduleData.gameWeek || []) {
    for (const game of week.games || []) {
      const item = transformerMatch(game);
      if (item.gameId && !matchs.has(String(item.gameId))) {
        matchs.set(String(item.gameId), item);
      }
    }
  }

  const tries = [...matchs.values()]
    .filter(match => match.homeTeam && match.awayTeam)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const actifs = tries.filter(match => {
    const state = String(match.gameState).toUpperCase();
    return !["FINAL", "OFF"].includes(state);
  });

  return setCached("matchs_actifs", actifs);
}

function buildProchainMatchParEquipe(matchs) {
  const map = new Map();
  const tries = [...matchs].sort((a, b) =>
    String(a.date).localeCompare(String(b.date))
  );

  for (const match of tries) {
    if (!map.has(match.homeTeam)) map.set(match.homeTeam, match);
    if (!map.has(match.awayTeam)) map.set(match.awayTeam, match);
  }

  return map;
}

// =====================================================
// STATS PAR ÉQUIPE
// =====================================================

async function getStatsEquipe(equipe) {
  const code = String(equipe || "").trim().toUpperCase();
  const cacheKey = `team_stats_${code}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/club-schedule-season/${code}/${SAISON}`
  );

  const games = (data.games || [])
    .filter(game => ["FINAL", "OFF"].includes(String(game.gameState).toUpperCase()))
    .sort((a, b) => String(b.gameDate).localeCompare(String(a.gameDate)));

  const derniers5 = games.slice(0, 5);
  const derniers10 = games.slice(0, 10);

  function calculer(liste) {
    let butsPour = 0;
    let butsContre = 0;

    liste.forEach(game => {
      const domicile = game.homeTeam || {};
      const exterieur = game.awayTeam || {};
      const estDomicile = String(domicile.abbrev || "").toUpperCase() === code;

      butsPour += nombre(estDomicile ? domicile.score : exterieur.score);
      butsContre += nombre(estDomicile ? exterieur.score : domicile.score);
    });

    return {
      matchs: liste.length,
      butsPour,
      butsContre,
      moyenneButsPour: liste.length ? round2(butsPour / liste.length) : 0,
      moyenneButsContre: liste.length ? round2(butsContre / liste.length) : 0
    };
  }

  const s5 = calculer(derniers5);
  const s10 = calculer(derniers10);

  return setCached(cacheKey, {
    equipe: code,
    statistiques5: s5,
    statistiques10: s10,
    moyenneButsPourPonderee: round2(moyennePonderee(s5, s10, "moyenneButsPour")),
    moyenneButsContrePonderee: round2(moyennePonderee(s5, s10, "moyenneButsContre"))
  });
}

// =====================================================
// CLASSEMENTS NHL
// =====================================================

async function getLeaders(sort, limit = 50) {
  const cacheKey = `leaders_${sort}_${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url =
    `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(sort)}&limit=${limit}`;

  const data = await nhlFetch(url);
  const res = Array.isArray(data) ? data : (data[sort] || data.data || []);

  return setCached(cacheKey, res);
}

app.get("/api/score", async (req, res) => {
  try {
    res.json(await nhlFetch("https://api-web.nhle.com/v1/score/now"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/buteurs", async (req, res) => {
  try {
    res.json(await getLeaders("goals"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/points", async (req, res) => {
  try {
    res.json(await getLeaders("points"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    res.json(await getPlayerAnalysis(req.params.playerId));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// JOUEURS DES MATCHS À VENIR
// =====================================================

async function getSkaterSummary(categorie = "goals") {
  const cacheKey = `summary_${categorie}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // API NHL WEB MODERNE
  // Remplacement de l'ancienne API Stats REST qui renvoyait
  // Unsupported request (SEASON).

  const url =
    `https://api-web.nhle.com/v1/skater-stats-leaders/${SAISON}/${TYPE_MATCH}` +
    `?categories=${encodeURIComponent(categorie)}&limit=-1`;

  const data = await nhlFetch(url);

  let lignes = [];

  if (Array.isArray(data)) {
    lignes = data;
  } else if (Array.isArray(data[categorie])) {
    lignes = data[categorie];
  } else if (Array.isArray(data.data)) {
    lignes = data.data;
  } else if (Array.isArray(data.skaterStats)) {
    lignes = data.skaterStats;
  }

  if (!lignes.length) {
    throw new Error(
      `Aucun joueur reçu de l'API NHL pour la catégorie ${categorie}. Réponse : ${JSON.stringify(data).slice(0, 500)}`
    );
  }

  const joueurs = lignes.map(player => {
    const id = player.playerId || player.id;

    const nom =
      player.skaterFullName ||
      player.playerName ||
      player.fullName ||
      valeurNom(player.name) ||
      [
        valeurNom(player.firstName),
        valeurNom(player.lastName)
      ].filter(Boolean).join(" ");

    return {
      ...player,
      playerId: id,
      skaterFullName: nom,
      teamAbbrev:
        player.teamAbbrev ||
        player.teamAbbreviation ||
        player.team?.abbrev ||
        "",
      goals: nombre(player.goals),
      assists: nombre(player.assists),
      points: nombre(player.points),
      shots: nombre(player.shots),
      gamesPlayed: nombre(player.gamesPlayed)
    };
  }).filter(player => player.playerId && player.skaterFullName);

  if (!joueurs.length) {
    throw new Error(
      `L'API NHL n'a retourné aucun joueur exploitable pour ${categorie}.`
    );
  }

  return setCached(cacheKey, joueurs);
}

async function getJoueursDesMatchs(categorie = "goals") {
  const cacheKey = `joueurs_matchs_${categorie}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const matchs = await getMatchsActifs();
  if (!matchs.length) return [];

  const lignes = await getSkaterSummary(categorie);
  const matchParEquipe = buildProchainMatchParEquipe(matchs);
  const equipesActives = new Set(matchParEquipe.keys());

  const statsEquipesMap = new Map();

  await runWithConcurrency([...equipesActives], 5, async eq => {
    try {
      statsEquipesMap.set(eq, await getStatsEquipe(eq));
    } catch (error) {
      console.error(`Stats équipe ${eq} indisponibles :`, error.message);
      statsEquipesMap.set(eq, null);
    }
  });

  const joueursParId = new Map();

  for (const player of lignes) {
    const id = player.playerId;
    const equipe = abbrevEquipe(player);
    const nom = nomJoueur(player);

    if (!id || !nom || !equipesActives.has(equipe)) continue;

    if (!joueursParId.has(String(id))) {
      joueursParId.set(String(id), {
        id,
        playerId: id,
        nom,
        name: nom,
        equipe,
        team: equipe,
        position: String(player.positionCode || player.position || "").toUpperCase(),
        butsSaison: nombre(player.goals),
        passesSaison: nombre(player.assists),
        pointsSaison: nombre(player.points),
        tirsSaison: nombre(player.shots),
        matchsSaison: nombre(player.gamesPlayed),
        photo: photoJoueur(id, equipe)
      });
    }
  }

  const tousJoueurs = [...joueursParId.values()];
  const selection = [];

  for (const equipe of equipesActives) {
    const match = matchParEquipe.get(equipe);
    const adversaire = match.homeTeam === equipe ? match.awayTeam : match.homeTeam;
    const joueursEquipe = tousJoueurs.filter(p => p.equipe === equipe);

    const topSaison = [...joueursEquipe]
      .sort((a, b) => {
        if (categorie === "assists") return b.passesSaison - a.passesSaison;
        if (categorie === "points") return b.pointsSaison - a.pointsSaison;
        return b.butsSaison - a.butsSaison;
      })
      .slice(0, 8);

    const topIds = new Set(topSaison.map(p => String(p.id)));

    const opportunites = joueursEquipe
      .filter(p => !topIds.has(String(p.id)) && p.matchsSaison >= 5)
      .sort((a, b) =>
        (b.tirsSaison / Math.max(1, b.matchsSaison)) -
        (a.tirsSaison / Math.max(1, a.matchsSaison))
      )
      .slice(0, 4);

    [...topSaison, ...opportunites].forEach(player => {
      selection.push({
        ...player,
        adversaire,
        match
      });
    });
  }

  const uniques = [...new Map(selection.map(p => [String(p.id), p])).values()];

  const analyses = await runWithConcurrency(uniques, 8, async player => {
    try {
      const games = await getPlayerGames(player.id);
      const stats5 = statsJoueur(games, 5);
      const stats10 = statsJoueur(games, 10);

      const eqStats = statsEquipesMap.get(player.equipe);
      const advStats = statsEquipesMap.get(player.adversaire);

      const defAdverse = advStats?.moyenneButsContrePonderee || 3.0;
      const attEquipe = eqStats?.moyenneButsPourPonderee || 3.0;
      const facteurCollectif = clamp((attEquipe + defAdverse) / 6.0, 0.88, 1.15);

      const moyButsBase = moyennePonderee(stats5, stats10, "moyenneButs");
      const moyPointsBase = moyennePonderee(stats5, stats10, "moyennePoints");
      const moyPassesBase = moyennePonderee(stats5, stats10, "moyennePasses");

      const moyButsEst = round2(moyButsBase * facteurCollectif);
      const moyPointsEst = round2(moyPointsBase * facteurCollectif);
      const moyPassesEst = round2(moyPassesBase * facteurCollectif);

      const probBut1 = probabiliteEstimee(moyButsEst, 1, "buteur1");
      const probBut2 = probabiliteEstimee(moyButsEst, 2, "buteur2");
      const probPoint1 = probabiliteEstimee(moyPointsEst, 1, "point1");
      const probPoint2 = probabiliteEstimee(moyPointsEst, 2, "point2");
      const probPasse1 = probabiliteEstimee(moyPassesEst, 1, "passe1");
      const probPasse2 = probabiliteEstimee(moyPassesEst, 2, "passe2");

      const estProfilOpportunite =
        player.pointsSaison < 25 &&
        (stats5.moyenneTirs >= 2.5 || stats5.buts >= 2);

      return {
        ...player,
        stats5,
        stats10,
        statistiques5: stats5,
        statistiques10: stats10,
        facteurCollectif: round2(facteurCollectif),
        profilOpportunite: estProfilOpportunite,
        buts5: stats5.buts,
        buts10: stats10.buts,
        passes5: stats5.passes,
        passes10: stats10.passes,
        points5: stats5.points,
        points10: stats10.points,
        moyenneButs5: stats5.moyenneButs,
        moyenneButs10: stats10.moyenneButs,
        moyenneButsEstimee: moyButsEst,
        moyennePasses5: stats5.moyennePasses,
        moyennePasses10: stats10.moyennePasses,
        moyennePassesEstimee: moyPassesEst,
        moyennePoints5: stats5.moyennePoints,
        moyennePoints10: stats10.moyennePoints,
        moyennePointsEstimee: moyPointsEst,
        probabiliteBut1: probBut1,
        probabiliteBut2: probBut2,
        probabilitePoint1: probPoint1,
        probabilitePoint2: probPoint2,
        probabilitePasse1: probPasse1,
        probabilitePasse2: probPasse2,
        buteur15: stats5.buteur15,
        points15: stats5.points15,
        passeur15: stats5.passeur15,
        probabilite15: probBut2,
        typeEstimation: "estimation_statistique_indicative"
      };
    } catch (error) {
      console.error(`Analyse joueur ${player.nom} impossible :`, error.message);

      const vide5 = statsJoueur([], 5);
      const vide10 = statsJoueur([], 10);

      return {
        ...player,
        stats5: vide5,
        stats10: vide10,
        statistiques5: vide5,
        statistiques10: vide10,
        facteurCollectif: 1,
        profilOpportunite: false,
        buts5: 0,
        buts10: 0,
        passes5: 0,
        passes10: 0,
        points5: 0,
        points10: 0,
        moyenneButs5: 0,
        moyenneButs10: 0,
        moyenneButsEstimee: 0,
        moyennePasses5: 0,
        moyennePasses10: 0,
        moyennePassesEstimee: 0,
        moyennePoints5: 0,
        moyennePoints10: 0,
        moyennePointsEstimee: 0,
        probabiliteBut1: 0,
        probabiliteBut2: 0,
        probabilitePoint1: 0,
        probabilitePoint2: 0,
        probabilitePasse1: 0,
        probabilitePasse2: 0,
        buteur15: 0,
        points15: 0,
        passeur15: 0,
        probabilite15: 0,
        typeEstimation: "estimation_statistique_indicative"
      };
    }
  });

  return setCached(cacheKey, analyses);
}

// =====================================================
// PRONOSTICS BUTEURS, POINTS, PASSEURS, DÉFENSEURS
// =====================================================

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const joueurs = [...(await getJoueursDesMatchs("goals"))];

    joueurs.sort((a, b) =>
      b.probabiliteBut1 - a.probabiliteBut1 ||
      b.moyenneButsEstimee - a.moyenneButsEstimee
    );

    res.json(joueurs);
  } catch (error) {
    console.error("Erreur pronostics buteurs :", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/pronostics/buteurs15", async (req, res) => {
  try {
    const joueurs = [...(await getJoueursDesMatchs("goals"))];

    const selection = joueurs
      .filter(p => p.probabiliteBut2 > 0)
      .sort((a, b) =>
        b.probabiliteBut2 - a.probabiliteBut2 ||
        b.moyenneButsEstimee - a.moyenneButsEstimee
      )
      .slice(0, 30);

    res.json(selection);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const joueurs = [...(await getJoueursDesMatchs("points"))];

    joueurs.sort((a, b) =>
      b.probabilitePoint1 - a.probabilitePoint1 ||
      b.moyennePointsEstimee - a.moyennePointsEstimee
    );

    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const joueurs = [...(await getJoueursDesMatchs("assists"))];

    joueurs.sort((a, b) =>
      b.probabilitePasse1 - a.probabilitePasse1 ||
      b.moyennePassesEstimee - a.moyennePassesEstimee
    );

    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/defenseurs", async (req, res) => {
  try {
    const joueurs = [...(await getJoueursDesMatchs("goals"))];

    const defenseurs = joueurs
      .filter(player => player.position === "D")
      .sort((a, b) =>
        b.probabiliteBut1 - a.probabiliteBut1 ||
        b.moyenneButsEstimee - a.moyenneButsEstimee
      );

    res.json(defenseurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// COMBINAISONS DUOS, TRIOS ET QUATUORS
// =====================================================

function creerCombinaisons(joueurs, taille, match) {
  const resultats = [];
  const cleMarche = taille === 2 ? "duo" : taille === 3 ? "trio" : "quatuor";

  function construire(depart, choix) {
    if (choix.length === taille) {
      const moyenneButs = choix.reduce(
        (sum, player) =>
          sum + nombre(player.moyenneButsEstimee || player.moyenneButs10),
        0
      );

      resultats.push({
        joueurs: choix.map(player => ({
          id: player.id,
          playerId: player.id,
          nom: player.nom,
          name: player.nom,
          equipe: player.equipe,
          team: player.equipe,
          photo: player.photo,
          buts5: player.buts5,
          buts10: player.buts10,
          moyenneButs10: player.moyenneButs10,
          moyenneButsEstimee: player.moyenneButsEstimee,
          stats5: player.stats5,
          stats10: player.stats10
        })),
        match,
        moyenneButs: round2(moyenneButs),
        moyenneButsCumuleeEstimee: round2(moyenneButs),
        probabilite15: probabiliteEstimee(moyenneButs, 2, cleMarche),
        probabilite25: probabiliteEstimee(moyenneButs, 3, cleMarche),
        probabiliteButs2: probabiliteEstimee(moyenneButs, 2, cleMarche),
        probabiliteButs3: probabiliteEstimee(moyenneButs, 3, cleMarche),
        typeEstimation: "estimation_statistique_indicative"
      });

      return;
    }

    for (let i = depart; i < joueurs.length; i++) {
      construire(i + 1, [...choix, joueurs[i]]);
    }
  }

  construire(0, []);

  return resultats.sort(
    (a, b) => b.probabiliteButs2 - a.probabiliteButs2
  );
}

async function construireCombinaisons(taille) {
  const cacheKey = `combinaisons_${taille}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const joueurs = await getJoueursDesMatchs("goals");
  const matchs = await getMatchsActifs();

  const limitParEquipe = taille === 4 ? 4 : 5;
  const resultats = [];

  for (const match of matchs) {
    const joueursDomicile = joueurs
      .filter(p =>
        p.equipe === match.homeTeam &&
        String(p.match?.gameId) === String(match.gameId)
      )
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, limitParEquipe);

    const joueursExterieur = joueurs
      .filter(p =>
        p.equipe === match.awayTeam &&
        String(p.match?.gameId) === String(match.gameId)
      )
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, limitParEquipe);

    const joueursMatch = [...joueursDomicile, ...joueursExterieur];

    if (joueursMatch.length < taille) continue;

    const combinaisons = creerCombinaisons(joueursMatch, taille, match)
      .slice(0, 8);

    resultats.push(...combinaisons);
  }

  const final = resultats
    .sort((a, b) =>
      b.probabiliteButs2 - a.probabiliteButs2 ||
      b.moyenneButsCumuleeEstimee - a.moyenneButsCumuleeEstimee
    )
    .slice(0, 40);

  return setCached(cacheKey, final);
}

app.get("/api/duos", async (req, res) => {
  try {
    res.json(await construireCombinaisons(2));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/trios", async (req, res) => {
  try {
    res.json(await construireCombinaisons(3));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/quatuors", async (req, res) => {
  try {
    res.json(await construireCombinaisons(4));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// BUTS PAR ÉQUIPE ET PAR MATCH
// =====================================================

app.get("/api/equipes/buts", async (req, res) => {
  try {
    const matchs = await getMatchsActifs();

    const equipes = [
      ...new Set(matchs.flatMap(match => [match.homeTeam, match.awayTeam]))
    ];

    const resultats = await runWithConcurrency(equipes, 6, async equipe => {
      try {
        return await getStatsEquipe(equipe);
      } catch (error) {
        console.error(`Erreur stats ${equipe} :`, error.message);
        return {
          equipe,
          statistiques5: null,
          statistiques10: null
        };
      }
    });

    res.json(resultats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/matchs/buts", async (req, res) => {
  try {
    const matchs = await getMatchsActifs();

    const resultats = await runWithConcurrency(matchs, 5, async match => {
      try {
        const [domicile, exterieur] = await Promise.all([
          getStatsEquipe(match.homeTeam),
          getStatsEquipe(match.awayTeam)
        ]);

        const butsAttendusDomicile =
          (domicile.moyenneButsPourPonderee +
            exterieur.moyenneButsContrePonderee) / 2;

        const butsAttendusExterieur =
          (exterieur.moyenneButsPourPonderee +
            domicile.moyenneButsContrePonderee) / 2;

        const totalEstime =
          butsAttendusDomicile + butsAttendusExterieur;

        return {
          ...match,
          moyenneButsDomicile: round2(butsAttendusDomicile),
          moyenneButsExterieur: round2(butsAttendusExterieur),
          totalEstime: round2(totalEstime),
          statistiquesDomicile: domicile,
          statistiquesExterieur: exterieur
        };
      } catch (error) {
        console.error(`Erreur analyse match ${match.gameId} :`, error.message);
        return { ...match, totalEstime: null };
      }
    });

    res.json(resultats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// SUIVI DES PRONOSTICS ET ÉVALUATION RÉELLE
// =====================================================

app.get("/api/suivi", (req, res) => {
  res.json({
    evaluation: db.evaluation,
    totalEnregistres: db.pronostics.length,
    enAttente: db.pronostics.filter(p => p.statut === "EN_ATTENTE").length,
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
    probabiliteEstimee = 0
  } = req.body || {};

  if (!gameId || !marche) {
    return res.status(400).json({
      error: "gameId et marche sont requis."
    });
  }

  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    gameId: String(gameId),
    playerId: playerId ? String(playerId) : null,
    nom: String(nom),
    marche: String(marche),
    seuil: nombre(seuil) || 1,
    probabiliteEstimee: nombre(probabiliteEstimee),
    typeEstimation: "estimation_statistique_indicative",
    statut: "EN_ATTENTE",
    resultatReel: null,
    dateCreation: new Date().toISOString()
  };

  db.pronostics.push(entry);
  saveDB(db);

  res.status(201).json(entry);
});

app.post("/api/suivi/valider", async (req, res) => {
  try {
    const enAttente = db.pronostics.filter(
      p => p.statut === "EN_ATTENTE"
    );

    let misAJour = 0;

    for (const prono of enAttente) {
      try {
        const box = await nhlFetch(
          `https://api-web.nhle.com/v1/gamecenter/${encodeURIComponent(prono.gameId)}/boxscore`
        );

        const state = String(box.gameState || "").toUpperCase();

        if (!["FINAL", "OFF"].includes(state)) continue;

        let valeurReelle = null;

        if (prono.marche === "totalMatch") {
          valeurReelle =
            nombre(box.homeTeam?.score) +
            nombre(box.awayTeam?.score);
        } else if (prono.playerId) {
          const allPlayers = [
            ...(box.playerByGameStats?.homeTeam?.forwards || []),
            ...(box.playerByGameStats?.homeTeam?.defense || []),
            ...(box.playerByGameStats?.awayTeam?.forwards || []),
            ...(box.playerByGameStats?.awayTeam?.defense || [])
          ];

          const j = allPlayers.find(
            p => String(p.playerId) === String(prono.playerId)
          );

          if (j) {
            if (prono.marche.startsWith("buteur")) {
              valeurReelle = nombre(j.goals);
            } else if (prono.marche.startsWith("passe")) {
              valeurReelle = nombre(j.assists);
            } else if (prono.marche.startsWith("point")) {
              valeurReelle = nombre(j.points);
            }
          } else {
            valeurReelle = 0;
          }
        }

        if (valeurReelle === null) continue;

        const reussi = valeurReelle >= prono.seuil;

        prono.resultatReel = valeurReelle;
        prono.statut = reussi ? "VALIDE_GAGNE" : "VALIDE_PERDU";
        prono.dateValidation = new Date().toISOString();

        db.evaluation.totalValides += 1;

        if (reussi) {
          db.evaluation.totalGagnes += 1;
        }

        db.evaluation.tauxReussiteGlobal = Math.round(
          (db.evaluation.totalGagnes / db.evaluation.totalValides) * 100
        );

        const m = db.evaluation.parMarche[prono.marche];

        if (m) {
          m.valides += 1;

          if (reussi) {
            m.gagnes += 1;
          }

          const pEst = clamp(
            prono.probabiliteEstimee / 100,
            0.05,
            0.95
          );

          m.biais = Number(
            clamp(
              m.biais + 0.02 * ((reussi ? 1 : 0) - pEst),
              0.75,
              1.25
            ).toFixed(4)
          );
        }

        db.evaluation.derniereMiseAJour = new Date().toISOString();
        misAJour++;
      } catch (error) {
        console.error(
          `Validation du pronostic ${prono.id} impossible :`,
          error.message
        );
      }
    }

    if (misAJour > 0) {
      saveDB(db);
    }

    res.json({
      verifies: enAttente.length,
      misAJour,
      evaluation: db.evaluation
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉMARRAGE
// =====================================================

app.listen(PORT, () => {
  console.log(`FlousFlous démarré sur le port ${PORT}`);
});
