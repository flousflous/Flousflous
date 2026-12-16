
const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use(express.static(__dirname));

// SCORES
app.get("/api/score", async (req, res) => {
  try {
    const response = await fetch("https://api-web.nhle.com/v1/score/now");
    if (!response.ok) throw new Error("Erreur NHL");
    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les matchs" });
  }
});

// BUTEURS
app.get("/api/buteurs", async (req, res) => {
  try {
    const response = await fetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=goals&limit=50"
    );
    if (!response.ok) throw new Error("Erreur NHL");
    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les buteurs" });
  }
});

// HISTORIQUE DES TIRS
async function getPlayerGames(playerId) {
  const response = await fetch(
    `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
  );

  if (!response.ok) throw new Error("Erreur statistiques NHL");

  const data = await response.json();

  const games = data.gameLog || data.seasonGameLog || [];

  return [...games]
    .sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate));
}

// TIRS LIVE
app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant invalide" });
    }

    const games = await getPlayerGames(playerId);

    res.json(games);
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les tirs" });
  }
});

// CALCUL DES TIRS SUR 5 OU 10 MATCHS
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
    playerId,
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
      adversaire: game.opponentAbbrev,
      tirs: Number(game.shots) || 0
    }))
  };
}

// TIRS SUR 5 MATCHS
app.get("/api/tirs/:playerId/stats5", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant invalide" });
    }

    const games = await getPlayerGames(playerId);

    res.json(calculateShots(games, 5, playerId));
  } catch (error) {
    res.status(500).json({ error: "Erreur calcul tirs sur 5 matchs" });
  }
});

// TIRS SUR 10 MATCHS
app.get("/api/tirs/:playerId/stats10", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant invalide" });
    }

    const games = await getPlayerGames(playerId);

    res.json(calculateShots(games, 10, playerId));
  } catch (error) {
    res.status(500).json({ error: "Erreur calcul tirs sur 10 matchs" });
  }
});

app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
