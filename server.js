const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = "20262027";

app.use(express.json());
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

async function nhlFetch(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "FlousFlous/1.0" }
  });

  if (!response.ok) {
    throw new Error(`Erreur NHL : ${response.status}`);
  }

  return response.json();
}

// MATCHS
app.get("/api/score", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    );
    res.json(data);
  } catch (error) {
    console.error("Erreur score :", error);
    res.status(500).json({ error: "Impossible de récupérer les matchs" });
  }
});

// BUTEURS
app.get("/api/buteurs", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=goals&limit=50"
    );
    res.json(data);
  } catch (error) {
    console.error("Erreur buteurs :", error);
    res.status(500).json({ error: "Impossible de récupérer les buteurs" });
  }
});

// POINTS
app.get("/api/points", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=points&limit=50"
    );
    res.json(data);
  } catch (error) {
    console.error("Erreur points :", error);
    res.status(500).json({ error: "Impossible de récupérer les points" });
  }
});

// TIREURS
app.get("/api/tireurs", async (req, res) => {
  try {
    const url =
      "https://api.nhle.com/stats/rest/en/skater/summary" +
      "?isAggregate=true&isGame=false" +
      `&cayenneExp=seasonId%3D${SAISON}%20and%20gameTypeId%3D2` +
      "&sort=shots&dir=desc&limit=50";

    const data = await nhlFetch(url);
    const joueurs = Array.isArray(data) ? data : (data.data || []);

    const result = joueurs.map(player => ({
      ...player,
      id: player.playerId,
      firstName: {
        default: (player.skaterFullName || "").split(" ").slice(0, -1).join(" ")
      },
      lastName: {
        default: (player.skaterFullName || "").split(" ").slice(-1).join(" ")
      }
    }));

    res.json(result);
  } catch (error) {
    console.error("Erreur tireurs :", error);
    res.status(500).json({ error: "Impossible de récupérer les tireurs" });
  }
});

// DERNIERS MATCHS DU JOUEUR
async function getPlayerGames(playerId) {
  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
  );

  const games =
    data.gameLog ||
    data.seasonGameLog ||
    data.gameLogs ||
    [];

  return games.sort((a, b) =>
    new Date(b.gameDate) - new Date(a.gameDate)
  );
}

// CALCUL DES STATISTIQUES
function calculateStats(games, numberOfGames, playerId) {
  const selected = games.slice(0, numberOfGames);

  const buts = selected.reduce((sum, game) => sum + (game.goals || 0), 0);
  const points = selected.reduce((sum, game) => sum + (game.points || 0), 0);
  const tirs = selected.reduce((sum, game) => sum + (game.shots || 0), 0);
  const matchsAvecBut = selected.filter(game => (game.goals || 0) > 0).length;

  return {
    playerId,
    matchs: selected.length,
    buts,
    points,
    tirs,
    matchsAvecBut,
    moyenneTirs: selected.length
      ? Number((tirs / selected.length).toFixed(2))
      : 0,
    regularite: selected.length
      ? Math.round((matchsAvecBut / selected.length) * 100)
      : 0,
    derniersMatchs: selected
  };
}

// ANALYSE JOUEUR : BUTS ET POINTS
app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);

    res.json({
      playerId: req.params.playerId,
      statistiques5: calculateStats(games, 5, req.params.playerId),
      statistiques10: calculateStats(games, 10, req.params.playerId),
      evolutionButs: games.slice(0, 10).reverse().map(game => ({
        date: game.gameDate,
        buts: game.goals || 0,
        points: game.points || 0
      }))
    });
  } catch (error) {
    console.error("Erreur analyse joueur :", error);
    res.status(500).json({ error: "Impossible de récupérer les statistiques du joueur" });
  }
});

// TIRS DU JOUEUR
app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);

    res.json(games.map(game => ({
      date: game.gameDate,
      tirs: game.shots || 0,
      buts: game.goals || 0,
      points: game.points || 0
    })));
  } catch (error) {
    console.error("Erreur tirs joueur :", error);
    res.status(500).json({ error: "Impossible de récupérer les tirs du joueur" });
  }
});

function calculateShots(games, numberOfGames, playerId) {
  const selected = games.slice(0, numberOfGames);
  const tirs = selected.reduce((sum, game) => sum + (game.shots || 0), 0);
  const matchsAvecTirs = selected.filter(game => (game.shots || 0) > 0).length;

  return {
    playerId,
    matchs: selected.length,
    tirs,
    moyenneTirs: selected.length
      ? Number((tirs / selected.length).toFixed(2))
      : 0,
    matchsAvecTirs,
    regularite: selected.length
      ? Math.round((matchsAvecTirs / selected.length) * 100)
      : 0,
    derniersMatchs: selected.map(game => ({
      date: game.gameDate,
      tirs: game.shots || 0,
      buts: game.goals || 0,
      points: game.points || 0
    }))
  };
}

// STATISTIQUES TIRS 5 MATCHS
app.get("/api/tirs/:playerId/stats5", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);
    res.json(calculateShots(games, 5, req.params.playerId));
  } catch (error) {
    console.error("Erreur stats tirs 5 :", error);
    res.status(500).json({ error: "Impossible de calculer les tirs sur 5 matchs" });
  }
});

// STATISTIQUES TIRS 10 MATCHS
app.get("/api/tirs/:playerId/stats10", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);
    res.json(calculateShots(games, 10, req.params.playerId));
  } catch (error) {
    console.error("Erreur stats tirs 10 :", error);
    res.status(500).json({ error: "Impossible de calculer les tirs sur 10 matchs" });
  }
});

// PROBABILITE ESTIMEE : AU MOINS 2 OU 3 BUTS CUMULES
function probabiliteButs(lambda, seuil) {
  if (lambda <= 0) return 0;

  let cumul = 0;
  for (let k = 0; k < seuil; k++) {
    cumul += Math.exp(-lambda) * Math.pow(lambda, k) / factorielle(k);
  }

  return Math.round((1 - cumul) * 100);
}

function factorielle(n) {
  let resultat = 1;
  for (let i = 2; i <= n; i++) resultat *= i;
  return resultat;
}

// RECUPERATION DES JOUEURS QUI JOUENT AUJOURD'HUI
async function getJoueursDesMatchs() {
  const score = await nhlFetch(
    "https://api-web.nhle.com/v1/score/now"
  );

  const matchs = (score.games || []).filter(game =>
    !["FINAL", "OFF"].includes(game.gameState)
  );

  if (matchs.length === 0) {
    return { matchs: [], joueurs: [] };
  }

  const url =
    "https://api.nhle.com/stats/rest/en/skater/summary" +
    "?isAggregate=true&isGame=false" +
    `&cayenneExp=seasonId%3D${SAISON}%20and%20gameTypeId%3D2` +
    "&sort=goals&dir=desc&limit=200";

  const data = await nhlFetch(url);
  const tousLesJoueurs = Array.isArray(data) ? data : (data.data || []);

  const equipes = new Set();

  matchs.forEach(game => {
    equipes
