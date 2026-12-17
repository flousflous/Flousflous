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

function cloneDefault() {
  return JSON.parse(JSON.stringify(DEFAULT_DB));
}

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
    return {
      ...base,
      ...raw,
      pronostics: Array.isArray(raw.pronostics) ? raw.pronostics : [],
      evaluation: {
        ...base.evaluation,
        ...(raw.evaluation || {}),
        parMarche: {
          ...base.evaluation.parMarche,
          ...(raw.evaluation?.parMarche || {})
        }
      }
    };
  } catch (error) {
    console.error("Erreur chargement base locale :", error.message);
    return cloneDefault();
  }
}

function saveDB(data) {
  try {
    ensureDataDir();
    const temp = `${DB_FILE}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(temp, DB_FILE);
  } catch (error) {
    console.error("Erreur sauvegarde base locale :", error.message);
  }
}

const db = loadDB();

// =====================================================
// EXPRESS
// =====================================================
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
      const current = index++;
      try {
        results[current] = await worker(items[current], current);
      } catch (error) {
        console.error("Erreur tâche concurrente :", error.message);
        results[current] = null;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => next())
  );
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
        "User-Agent": "FlousFlous/2.1",
        Accept: "application/json"
      },
      signal: controller.signal
    });
    const textBody = await response.text();
    let data;
    try {
      data = textBody ? JSON.parse(textBody) : {};
    } catch {
      data = { message: textBody };
    }
    if (!response.ok) {
      const detail = data?.message || data?.error || data?.detail || textBody || "Réponse NHL vide";
      throw new Error(`Erreur NHL HTTP ${response.status} : ${String(detail).slice(0, 500)}`);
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
  const full = player.skaterFullName || player.playerName || player.fullName || valeurNom(player.name);
  if (full) return String(full).trim();
  return [valeurNom(player.firstName), valeurNom(player.lastName)].filter(Boolean).join(" ").trim();
}

function abbrevEquipe(player) {
  const value = player.teamAbbrev || player.teamAbbreviation || player.teamAbbrevs || player.team?.abbrev || "";
  if (Array.isArray(value)) return String(value[value.length - 1] || "").trim().toUpperCase();
  return String(value).split(",").map(x => x.trim().toUpperCase()).filter(Boolean).pop() || "";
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

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function moyenne(games, field) {
  if (!games.length) return 0;
  return games.reduce((sum, game) => sum + nombre(game[field]), 0) / games.length;
}

function frequence(games, field, threshold) {
  if (!games.length) return 0;
  return Math.round(games.filter(game => nombre(game[field]) >= threshold).length / games.length * 100);
}

function moyennePonderee(stats5, stats10, field) {
  const v5 = nombre(stats5?.[field]);
  const v10 = nombre(stats10?.[field]);
  if (stats5?.matchs && stats10?.matchs) return v5 * POIDS_5 + v10 * POIDS_10;
  if (stats5?.matchs) return v5;
  return v10;
}

function factorielle(n) {
  let result = 1;
  for (let i = 2; i <= n; i++) result *= i;
  return result;
}

function probabilitePoisson(lambda, threshold) {
  if (!Number.isFinite(lambda) || lambda <= 0) return 0;
  let cumulative = 0;
  for (let i = 0; i < threshold; i++) {
    cumulative += Math.exp(-lambda) * Math.pow(lambda, i) / factorielle(i);
  }
  return clamp(Math.round((1 - cumulative) * 100), 0, 100);
}

function probabiliteEstimee(lambda, threshold, market) {
  const rawBias = db.evaluation?.parMarche?.[market]?.biais;
  const bias = Number.isFinite(Number(rawBias)) && Number(rawBias) > 0 ? Number(rawBias) : 1;
  return probabilitePoisson(Math.max(0, lambda * bias), threshold);
}

// =====================================================
// HISTORIQUE INDIVIDUEL NHL — CORRIGÉ
// =====================================================
function normaliserGameLog(game) {
  if (!game || typeof game !== "object") return null;
  const gameDate = game.gameDate || game.date || "";
  if (!gameDate) return null;

  const goals = nombre(game.goals);
  const assists = nombre(game.assists);
  const points = game.points == null ? goals + assists : nombre(game.points);
  const shots = nombre(game.shots);

  return {
    ...game,
    gameDate: String(gameDate),
    gameId: game.gameId || game.id || null,
    goals,
    assists,
    points,
    shots
  };
}

async function getPlayerGames(playerId) {
  const id = String(playerId || "").trim();
  if (!id) throw new Error("Identifiant joueur NHL manquant.");

  const cacheKey = `games_${id}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://api-web.nhle.com/v1/player/${encodeURIComponent(id)}/game-log/${encodeURIComponent(SAISON)}/${TYPE_MATCH}`;
  const data = await nhlFetch(url);

  if (!Array.isArray(data.gameLog)) {
    throw new Error(`Historique NHL invalide pour le joueur ${id} (gameLog absent).`);
  }

  const normalises = data.gameLog.map(normaliserGameLog).filter(Boolean);
  const uniques = new Map();
  for (const game of normalises) {
    const key = game.gameId ? String(game.gameId) : `${game.gameDate}_${game.goals}_${game.assists}_${game.shots}`;
    if (!uniques.has(key)) uniques.set(key, game);
  }

  const sorted = [...uniques.values()].sort((a, b) => b.gameDate.localeCompare(a.gameDate));
  if (!sorted.length) {
    throw new Error(`Aucun match d'historique disponible pour le joueur ${id} en ${SAISON}, type ${TYPE_MATCH}.`);
  }

  return setCached(cacheKey, sorted);
}

// =====================================================
// STATISTIQUES JOUEURS
// =====================================================
function statsJoueur(games, limit) {
  const last = games.slice(0, limit);
  const goals = last.reduce((sum, game) => sum + nombre(game.goals), 0);
  const assists = last.reduce((sum, game) => sum + nombre(game.assists), 0);
  const points = last.reduce((sum, game) => sum + nombre(game.points), 0);
  const shots = last.reduce((sum, game) => sum + nombre(game.shots), 0);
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
  const games = await getPlayerGames(playerId);
  const stats5 = statsJoueur(games, 5);
  const stats10 = statsJoueur(games, 10);
  const goals = round2(moyennePonderee(stats5, stats10, "moyenneButs"));
  const points = round2(moyennePonderee(stats5, stats10, "moyennePoints"));
  const assists = round2(moyennePonderee(stats5, stats10, "moyennePasses"));
  return {
    statistiques5: stats5,
    statistiques10: stats10,
    moyenneButsEstimee: goals,
    moyennePointsEstimee: points,
    moyennePassesEstimee: assists,
    probabiliteBut1: probabiliteEstimee(goals, 1, "buteur1"),
    probabiliteBut2: probabiliteEstimee(goals, 2, "buteur2"),
    probabilitePoint1: probabiliteEstimee(points, 1, "point1"),
    probabilitePoint2: probabiliteEstimee(points, 2, "point2"),
    probabilitePasse1: probabiliteEstimee(assists, 1, "passe1"),
    probabilitePasse2: probabiliteEstimee(assists, 2, "passe2"),
    typeEstimation: "estimation_statistique_indicative",
    evolutionButs: games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate, buts: game.goals, points: game.points, passes: game.assists, tirs: game.shots
    }))
  };
}

// =====================================================
// MATCHS DU JOUR ET À VENIR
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

  const matches = new Map();
  for (const game of scoreData.games || []) {
    const item = transformerMatch(game);
    if (item.gameId) matches.set(String(item.gameId), item);
  }
  for (const week of scheduleData.gameWeek || []) {
    for (const game of week.games || []) {
      const item = transformerMatch(game);
      if (item.gameId && !matches.has(String(item.gameId))) matches.set(String(item.gameId), item);
    }
  }

  const all = [...matches.values()]
    .filter(match => match.homeTeam && match.awayTeam)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const active = all.filter(match => !["FINAL", "OFF"].includes(String(match.gameState).toUpperCase()));
  return setCached("matchs_actifs", active);
}

function buildProchainMatchParEquipe(matches) {
  const map = new Map();
  for (const match of [...matches].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
    if (!map.has(match.homeTeam)) map.set(match.homeTeam, match);
    if (!map.has(match.awayTeam)) map.set(match.awayTeam, match);
  }
  return map;
}

// =====================================================
// STATISTIQUES ÉQUIPES
// =====================================================
async function getStatsEquipe(equipe) {
  const code = String(equipe || "").trim().toUpperCase();
  if (!code) throw new Error("Code équipe manquant.");
  const cacheKey = `team_stats_${code}_${SAISON}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await nhlFetch(`https://api-web.nhle.com/v1/club-schedule-season/${code}/${SAISON}`);
  const games = (data.games || [])
    .filter(game => ["FINAL", "OFF"].includes(String(game.gameState).toUpperCase()))
    .sort((a, b) => String(b.gameDate).localeCompare(String(a.gameDate)));

  function calculate(list) {
    let goalsFor = 0;
    let goalsAgainst = 0;
    for (const game of list) {
      const home = game.homeTeam || {};
      const away = game.awayTeam || {};
      const isHome = String(home.abbrev || "").toUpperCase() === code;
      goalsFor += nombre(isHome ? home.score : away.score);
      goalsAgainst += nombre(isHome ? away.score : home.score);
    }
    return {
      matchs: list.length,
      butsPour: goalsFor,
      butsContre: goalsAgainst,
      moyenneButsPour: list.length ? round2(goalsFor / list.length) : 0,
      moyenneButsContre: list.length ? round2(goalsAgainst / list.length) : 0
    };
  }

  const stats5 = calculate(games.slice(0, 5));
  const stats10 = calculate(games.slice(0, 10));
  return setCached(cacheKey, {
    equipe: code,
    statistiques5: stats5,
    statistiques10: stats10,
    moyenneButsPourPonderee: round2(moyennePonderee(stats5, stats10, "moyenneButsPour")),
    moyenneButsContrePonderee: round2(moyennePonderee(stats5, stats10, "moyenneButsContre"))
  });
}

// =====================================================
// LEADERS NHL
// =====================================================
async function getLeaders(sort, limit = 50) {
  const cacheKey = `leaders_${sort}_${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;
  const url = `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(sort)}&limit=${limit}`;
  const data = await nhlFetch(url);
  const rows = Array.isArray(data) ? data : (data[sort] || data.data || []);
  return setCached(cacheKey, rows);
}

app.get("/api/score", async (req, res) => {
  try { res.json(await nhlFetch("https://api-web.nhle.com/v1/score/now")); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/buteurs", async (req, res) => {
  try { res.json(await getLeaders("goals")); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/points", async (req, res) => {
  try { res.json(await getLeaders("points")); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/joueur/:playerId", async (req, res) => {
  try { res.json(await getPlayerAnalysis(req.params.playerId)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

// =====================================================
// RÉSUMÉ JOUEURS NHL ET ANALYSE DES MATCHS
// =====================================================
async function getSkaterSummary(category = "goals") {
  const cacheKey = `summary_${category}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://api-web.nhle.com/v1/skater-stats-leaders/${SAISON}/${TYPE_MATCH}?categories=${encodeURIComponent(category)}&limit=-1`;
  const data = await nhlFetch(url);
  let rows = [];
  if (Array.isArray(data)) rows = data;
  else if (Array.isArray(data[category])) rows = data[category];
  else if (Array.isArray(data.data)) rows = data.data;
  else if (Array.isArray(data.skaterStats)) rows = data.skaterStats;

  if (!rows.length) {
    throw new Error(`Aucun joueur reçu de l'API NHL pour ${category}. Réponse : ${JSON.stringify(data).slice(0, 500)}`);
  }

  const players = rows.map(player => {
    const id = player.playerId || player.id;
    const name = nomJoueur(player);
    return {
      ...player,
      playerId: id,
      skaterFullName: name,
      teamAbbrev: player.teamAbbrev || player.teamAbbreviation || player.team?.abbrev || "",
      goals: nombre(player.goals),
      assists: nombre(player.assists),
      points: nombre(player.points),
      shots: nombre(player.shots),
      gamesPlayed: nombre(player.gamesPlayed)
    };
  }).filter(player => player.playerId && player.skaterFullName && abbrevEquipe(player));

  if (!players.length) throw new Error(`L'API NHL n'a retourné aucun joueur exploitable pour ${category}.`);
  return setCached(cacheKey, players);
}

async function getJoueursDesMatchs(category = "goals") {
  const cacheKey = `joueurs_matchs_${category}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const matches = await getMatchsActifs();
  if (!matches.length) return [];

  const rows = await getSkaterSummary(category);
  const matchByTeam = buildProchainMatchParEquipe(matches);
  const activeTeams = new Set(matchByTeam.keys());
  const teamStats = new Map();

  await runWithConcurrency([...activeTeams], 5, async team => {
    try { teamStats.set(team, await getStatsEquipe(team)); }
    catch (error) {
      console.error(`Stats équipe ${team} indisponibles :`, error.message);
      teamStats.set(team, null);
    }
  });

  const playersById = new Map();
  for (const player of rows) {
    const id = String(player.playerId);
    const team = abbrevEquipe(player);
    const name = nomJoueur(player);
    if (!id || !name || !activeTeams.has(team)) continue;

    if (!playersById.has(id)) {
      playersById.set(id, {
        id,
        playerId: id,
        nom: name,
        name,
        equipe: team,
        team,
        position: String(player.positionCode || player.position || "").toUpperCase(),
        butsSaison: nombre(player.goals),
        passesSaison: nombre(player.assists),
        pointsSaison: nombre(player.points),
        tirsSaison: nombre(player.shots),
        matchsSaison: nombre(player.gamesPlayed),
        photo: photoJoueur(id, team)
      });
    }
  }

  const allPlayers = [...playersById.values()];
  const selection = [];

  for (const team of activeTeams) {
    const match = matchByTeam.get(team);
    const opponent = match.homeTeam === team ? match.awayTeam : match.homeTeam;
    const teamPlayers = allPlayers.filter(player => player.equipe === team);

    const topSeason = [...teamPlayers]
      .sort((a, b) => {
        if (category === "assists") return b.passesSaison - a.passesSaison;
        if (category === "points") return b.pointsSaison - a.pointsSaison;
        return b.butsSaison - a.butsSaison;
      })
      .slice(0, 8);
    const topIds = new Set(topSeason.map(player => String(player.id)));

    const opportunities = teamPlayers
      .filter(player => !topIds.has(String(player.id)) && player.matchsSaison >= 5)
      .sort((a, b) =>
        b.tirsSaison / Math.max(1, b.matchsSaison) -
        a.tirsSaison / Math.max(1, a.matchsSaison)
      )
      .slice(0, 4);

    for (const player of [...topSeason, ...opportunities]) {
      selection.push({ ...player, adversaire: opponent, match });
    }
  }

  const uniquePlayers = [...new Map(selection.map(player => [String(player.id), player])).values()];
  const analyses = await runWithConcurrency(uniquePlayers, 8, async player => {
    try {
      const games = await getPlayerGames(player.id);
      const stats5 = statsJoueur(games, 5);
      const stats10 = statsJoueur(games, 10);

      if (stats5.matchs === 0 || stats10.matchs === 0) {
        console.warn(`Joueur ignoré : historique vide pour ${player.nom} (${player.id}).`);
        return null;
      }

      const ownStats = teamStats.get(player.equipe);
      const opponentStats = teamStats.get(player.adversaire);
      const opponentDefense = opponentStats?.moyenneButsContrePonderee ?? 3;
      const ownAttack = ownStats?.moyenneButsPourPonderee ?? 3;

      const collectiveFactor = clamp((ownAttack + opponentDefense) / 6, 0.95, 1.05);

      const goalsBase = moyennePonderee(stats5, stats10, "moyenneButs");
      const pointsBase = moyennePonderee(stats5, stats10, "moyennePoints");
      const assistsBase = moyennePonderee(stats5, stats10, "moyennePasses");
      const goalsEstimate = round2(goalsBase * collectiveFactor);
      const pointsEstimate = round2(pointsBase * collectiveFactor);
      const assistsEstimate = round2(assistsBase * collectiveFactor);

      const opportunityProfile = player.pointsSaison < 25 &&
        (stats5.moyenneTirs >= 2.5 || stats5.buts >= 2);

      return {
        ...player,
        stats5,
        stats10,
        statistiques5: stats5,
        statistiques10: stats10,
        matchsHistorique: games.length,
        echantillonSuffisant5: stats5.matchs >= 5,
        echantillonSuffisant10: stats10.matchs >= 10,
        facteurCollectif: round2(collectiveFactor),
        profilOpportunite: opportunityProfile,
        buts5: stats5.buts,
        buts10: stats10.buts,
        passes5: stats5.passes,
        passes10: stats10.passes,
        points5: stats5.points,
        points10: stats10.points,
        moyenneButs5: stats5.moyenneButs,
        moyenneButs10: stats10.moyenneButs,
        moyenneButsEstimee: goalsEstimate,
        moyennePasses5: stats5.moyennePasses,
        moyennePasses10: stats10.moyennePasses,
        moyennePassesEstimee: assistsEstimate,
        moyennePoints5: stats5.moyennePoints,
        moyennePoints10: stats10.moyennePoints,
        moyennePointsEstimee: pointsEstimate,
        probabiliteBut1: probabiliteEstimee(goalsEstimate, 1, "buteur1"),
        probabiliteBut2: probabiliteEstimee(goalsEstimate, 2, "buteur2"),
        probabilitePoint1: probabiliteEstimee(pointsEstimate, 1, "point1"),
        probabilitePoint2: probabiliteEstimee(pointsEstimate, 2, "point2"),
        probabilitePasse1: probabiliteEstimee(assistsEstimate, 1, "passe1"),
        probabilitePasse2: probabiliteEstimee(assistsEstimate, 2, "passe2"),
        buteur15: stats5.buteur15,
        points15: stats5.points15,
        passeur15: stats5.passeur15,
        probabilite15: probabiliteEstimee(goalsEstimate, 2, "buteur2"),
        typeEstimation: "estimation_statistique_indicative"
      };
    } catch (error) {
      console.error(`Analyse joueur ${player.nom} (${player.id}) impossible :`, error.message);
      return null;
    }
  });

  const validAnalyses = analyses.filter(Boolean);
  return setCached(cacheKey, validAnalyses);
}

// =====================================================
// PRONOSTICS JOUEURS
// =====================================================
app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const players = [...await getJoueursDesMatchs("goals")];
    players.sort((a, b) => b.probabiliteBut1 - a.probabiliteBut1 || b.moyenneButsEstimee - a.moyenneButsEstimee);
    res.json(players);
  } catch (error) {
    console.error("Erreur pronostics buteurs :", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/pronostics/buteurs15", async (req, res) => {
  try {
    const players = [...await getJoueursDesMatchs("goals")]
      .filter(player => player.probabiliteBut2 > 0)
      .sort((a, b) => b.probabiliteBut2 - a.probabiliteBut2 || b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, 30);
    res.json(players);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const players = [...await getJoueursDesMatchs("points")];
    players.sort((a, b) => b.probabilitePoint1 - a.probabilitePoint1 || b.moyennePointsEstimee - a.moyennePointsEstimee);
    res.json(players);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const players = [...await getJoueursDesMatchs("assists")];
    players.sort((a, b) => b.probabilitePasse1 - a.probabilitePasse1 || b.moyennePassesEstimee - a.moyennePassesEstimee);
    res.json(players);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/defenseurs", async (req, res) => {
  try {
    const players = [...await getJoueursDesMatchs("goals")]
      .filter(player => player.position === "D")
      .sort((a, b) => b.probabiliteBut1 - a.probabiliteBut1 || b.moyenneButsEstimee - a.moyenneButsEstimee);
    res.json(players);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// =====================================================
// DUOS, TRIOS ET QUATUORS
// =====================================================
function creerCombinaisons(players, size, match) {
  const results = [];
  const market = size === 2 ? "duo" : size === 3 ? "trio" : "quatuor";

  function build(start, chosen) {
    if (chosen.length === size) {
      const combinedMean = chosen.reduce((sum, player) => sum + nombre(player.moyenneButsEstimee), 0);
      results.push({
        joueurs: chosen.map(player => ({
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
        moyenneButs: round2(combinedMean),
        moyenneButsCumuleeEstimee: round2(combinedMean),
        probabilite15: probabiliteEstimee(combinedMean, 2, market),
        probabilite25: probabiliteEstimee(combinedMean, 3, market),
        probabiliteButs2: probabiliteEstimee(combinedMean, 2, market),
        probabiliteButs3: probabiliteEstimee(combinedMean, 3, market),
        typeEstimation: "estimation_statistique_indicative"
      });
      return;
    }
    for (let i = start; i < players.length; i++) build(i + 1, [...chosen, players[i]]);
  }

  build(0, []);
  return results.sort((a, b) => b.probabiliteButs2 - a.probabiliteButs2);
}

async function construireCombinaisons(size) {
  const cacheKey = `combinaisons_${size}_${SAISON}_${TYPE_MATCH}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const players = await getJoueursDesMatchs("goals");
  const matches = await getMatchsActifs();
  const perTeamLimit = size === 4 ? 4 : 5;
  const results = [];

  for (const match of matches) {
    const homePlayers = players
      .filter(player => player.equipe === match.homeTeam && String(player.match?.gameId) === String(match.gameId))
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, perTeamLimit);
    const awayPlayers = players
      .filter(player => player.equipe === match.awayTeam && String(player.match?.gameId) === String(match.gameId))
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee)
      .slice(0, perTeamLimit);

    const matchPlayers = [...homePlayers, ...awayPlayers];
    if (matchPlayers.length < size) continue;
    results.push(...creerCombinaisons(matchPlayers, size, match).slice(0, 8));
  }

  const final = results
    .sort((a, b) => b.probabiliteButs2 - a.probabiliteButs2 || b.moyenneButsCumuleeEstimee - a.moyenneButsCumuleeEstimee)
    .slice(0, 40);
  return setCached(cacheKey, final);
}

app.get("/api/duos", async (req, res) => {
  try { res.json(await construireCombinaisons(2)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.get("/api/trios", async (req, res) => {
  try { res.json(await construireCombinaisons(3)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.get("/api/quatuors", async (req, res) => {
  try { res.json(await construireCombinaisons(4)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

// =====================================================
// BUTS PAR ÉQUIPE ET PAR MATCH
// =====================================================
app.get("/api/equipes/buts", async (req, res) => {
  try {
    const matches = await getMatchsActifs();
    const teams = [...new Set(matches.flatMap(match => [match.homeTeam, match.awayTeam]))];
    const results = await runWithConcurrency(teams, 6, async team => {
      try { return await getStatsEquipe(team); }
      catch (error) {
        console.error(`Erreur stats ${team} :`, error.message);
        return { equipe: team, statistiques5: null, statistiques10: null };
      }
    });
    res.json(results.filter(Boolean));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get("/api/matchs/buts", async (req, res) => {
  try {
    const matches = await getMatchsActifs();
    const results = await runWithConcurrency(matches, 5, async match => {
      try {
        const [home, away] = await Promise.all([getStatsEquipe(match.homeTeam), getStatsEquipe(match.awayTeam)]);
        const homeExpected = (home.moyenneButsPourPonderee + away.moyenneButsContrePonderee) / 2;
        const awayExpected = (away.moyenneButsPourPonderee + home.moyenneButsContrePonderee) / 2;
        return {
          ...match,
          moyenneButsDomicile: round2(homeExpected),
          moyenneButsExterieur: round2(awayExpected),
          totalEstime: round2(homeExpected + awayExpected),
          statistiquesDomicile: home,
          statistiquesExterieur: away
        };
      } catch (error) {
        console.error(`Erreur analyse match ${match.gameId} :`, error.message);
        return { ...match, totalEstime: null };
      }
    });
    res.json(results.filter(Boolean));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// =====================================================
// SUIVI ET ÉVALUATION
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
    probabiliteEstimee: estimatedProbability = 0
  } = req.body || {};

  if (!gameId || !marche) return res.status(400).json({ error: "gameId et marche sont requis." });

  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    gameId: String(gameId),
    playerId: playerId ? String(playerId) : null,
    nom: String(nom),
    marche: String(marche),
    seuil: nombre(seuil) || 1,
    probabiliteEstimee: nombre(estimatedProbability),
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
    const pending = db.pronostics.filter(p => p.statut === "EN_ATTENTE");
    let updated = 0;

    for (const prediction of pending) {
      try {
        const box = await nhlFetch(`https://api-web.nhle.com/v1/gamecenter/${encodeURIComponent(prediction.gameId)}/boxscore`);
        const state = String(box.gameState || "").toUpperCase();
        if (!["FINAL", "OFF"].includes(state)) continue;

        let actual = null;
        if (prediction.marche === "totalMatch") {
          actual = nombre(box.homeTeam?.score) + nombre(box.awayTeam?.score);
        } else if (prediction.playerId) {
          const allPlayers = [
            ...(box.playerByGameStats?.homeTeam?.forwards || []),
            ...(box.playerByGameStats?.homeTeam?.defense || []),
            ...(box.playerByGameStats?.awayTeam?.forwards || []),
            ...(box.playerByGameStats?.awayTeam?.defense || [])
          ];
          const player = allPlayers.find(p => String(p.playerId) === String(prediction.playerId));
          if (player) {
            if (prediction.marche.startsWith("buteur")) actual = nombre(player.goals);
            else if (prediction.marche.startsWith("passe")) actual = nombre(player.assists);
            else if (prediction.marche.startsWith("point")) actual = nombre(player.points);
          } else {
            continue;
          }
        }
        if (actual === null) continue;

        const won = actual >= prediction.seuil;
        prediction.resultatReel = actual;
        prediction.statut = won ? "VALIDE_GAGNE" : "VALIDE_PERDU";
        prediction.dateValidation = new Date().toISOString();

        db.evaluation.totalValides += 1;
        if (won) db.evaluation.totalGagnes += 1;
        db.evaluation.tauxReussiteGlobal = Math.round(db.evaluation.totalGagnes / db.evaluation.totalValides * 100);

        const marketStats = db.evaluation.parMarche[prediction.marche];
        if (marketStats) {
          marketStats.valides += 1;
          if (won) marketStats.gagnes += 1;
          const estimated = clamp(prediction.probabiliteEstimee / 100, 0.05, 0.95);
          marketStats.biais = Number(clamp(
            marketStats.biais + 0.02 * ((won ? 1 : 0) - estimated),
            0.75,
            1.25
          ).toFixed(4));
        }
        db.evaluation.derniereMiseAJour = new Date().toISOString();
        updated++;
      } catch (error) {
        console.error(`Validation du pronostic ${prediction.id} impossible :`, error.message);
      }
    }

    if (updated > 0) saveDB(db);
    res.json({ verifies: pending.length, misAJour: updated, evaluation: db.evaluation });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉMARRAGE
// =====================================================
app.listen(PORT, () => {
  console.log(`FlousFlous démarré sur le port ${PORT} | Saison ${SAISON} | Type ${TYPE_MATCH}`);
});
