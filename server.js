
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use(express.static(__dirname));

// RÉCUPÉRATION DES DONNÉES NHL
async function nhlFetch(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error("Erreur API NHL : " + response.status);
  }

  return response.json();
}

// SCORES DES MATCHS
app.get("/api/score", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur scores :", error.message);
    res.status(500).json({
      error: "Impossible de récupérer les matchs"
    });
  }
});

// CLASSEMENT DES BUTEURS
app.get("/api/buteurs", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=goals&limit=50"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur buteurs :", error.message);
    res.status(500).json({
      error: "Impossible de récupérer les buteurs"
    });
  }
});

// CLASSEMENT DES POINTS
app.get("/api/points", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=points&limit=50"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur points :", error.message);
    res.status(500).json({
      error: "Impossible de récupérer les points"
    });
  }
});

// HISTORIQUE DES MATCHS D'UN JOUEUR
async function getPlayerGames(playerId) {
  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
  );

  const games =
    data.gameLog ||
    data.seasonGameLog ||
    data.gameLogs ||
    [];

  return [...games].sort((a, b) => {
    return new Date(b.gameDate) - new Date(a.gameDate);
  });
}

// CALCUL DES STATISTIQUES
function calculateStats(games, numberOfGames, playerId) {
  const lastGames = games.slice(0, numberOfGames);

  const totalGoals = lastGames.reduce(
    (sum, game) => sum + (Number(game.goals) || 0),
    0
  );

  const totalPoints = lastGames.reduce(
    (sum, game) => sum + (Number(game.points) || 0),
    0
  );

  const totalShots = lastGames.reduce(
    (sum, game) => sum + (Number(game.shots) || 0),
    0
  );

  const gamesWithGoal = lastGames.filter(
    game => Number(game.goals) > 0
  ).length;

  return {
    playerId: String(playerId),
    matchs: lastGames.length,
    buts: totalGoals,
    points: totalPoints,
    tirs: totalShots,

    matchsAvecBut: gamesWithGoal,

    moyenneTirs: lastGames.length
      ? Number((totalShots / lastGames.length).toFixed(2))
      : 0,

    regularite: lastGames.length
      ? Math.round((gamesWithGoal / lastGames.length) * 100)
      : 0,

    derniersMatchs: lastGames.map(game => ({
      date: game.gameDate,
      adversaire: game.opponentAbbrev || "",
      buts: Number(game.goals) || 0,
      points: Number(game.points) || 0,
      tirs: Number(game.shots) || 0
    }))
  };
}

// ANALYSE COMPLÈTE D'UN JOUEUR
app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({
        error: "Identifiant joueur invalide"
      });
    }

    const games = await getPlayerGames(playerId);

    const statistiques5 = calculateStats(games, 5, playerId);
    const statistiques10 = calculateStats(games, 10, playerId);

    const evolutionButs = games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate,
      buts: Number(game.goals) || 0,
      points: Number(game.points) || 0,
      tirs: Number(game.shots) || 0
    }));

    res.json({
      playerId: String(playerId),
      statistiques5,
      statistiques10,
      evolutionButs
    });

  } catch (error) {
    console.error("Erreur analyse joueur :", error.message);
    res.status(500).json({
      error: "Impossible de charger l'analyse du joueur"
    });
  }
});

// HISTORIQUE DES TIRS
app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({
        error: "Identifiant invalide"
      });
    }

    const games = await getPlayerGames(playerId);

    res.json(games.map(game => ({
      date: game.gameDate,
      adversaire: game.opponentAbbrev || "",
      tirs: Number(game.shots) || 0
    })));

  } catch (error) {
    console.error("Erreur tirs :", error.message);
    res.status(500).json({
      error: "Impossible de récupérer les tirs"
    });
  }
});

// STATISTIQUES DES TIRS SUR 5 OU 10 MATCHS
function calculateShots(games, numberOfGames, playerId) {
  const lastGames = games.slice(0, numberOfGames);

  const total = lastGames.reduce(
    (sum, game) => sum + (Number(game.shots) || 0),
    0
  );

  const gamesWithShots = lastGames.filter(
    game => Number(game.shots) > 0
  ).length;

  return {
    playerId: String(playerId),
    matchs: lastGames.length,
    tirs: total,

    moyenneTirs: lastGames.length
      ? Number((total / lastGames.length).toFixed(2))
      : 0,

    matchsAvecTir: gamesWithShots,

    regularite: lastGames.length
      ? Math.round((gamesWithShots / lastGames.length) * 100)
      : 0,

    derniersMatchs: lastGames.map(game => ({
      date: game.gameDate,
      adversaire: game.opponentAbbrev || "",
      tirs: Number(game.shots) || 0
    }))
  };
}

// TIRS SUR 5 MATCHS
app.get("/api/tirs/:playerId/stats5", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({
        error: "Identifiant invalide"
      });
    }

    const games = await getPlayerGames(playerId);

    res.json(calculateShots(games, 5, playerId));

  } catch (error) {
    console.error("Erreur tirs 5 matchs :", error.message);
    res.status(500).json({
      error: "Erreur calcul tirs sur 5 matchs"
    });
  }
});

// TIRS SUR 10 MATCHS
app.get("/api/tirs/:playerId/stats10", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({
        error: "Identifiant invalide"
      });
    }

    const games = await getPlayerGames(playerId);

    res.json(calculateShots(games, 10, playerId));

  } catch (error) {
    console.error("Erreur tirs 10 matchs :", error.message);
    res.status(500).json({
      error: "Erreur calcul tirs sur 10 matchs"
    });
  }
});

// DÉMARRAGE DU SERVEUR
app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
