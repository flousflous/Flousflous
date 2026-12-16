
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

// TIRS LIVE : HISTORIQUE DES MATCHS
app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant joueur invalide" });
    }

    const response = await fetch(
      `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
    );

    if (!response.ok) throw new Error("Erreur statistiques NHL");

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les tirs" });
  }
});

// ANALYSE DES TIRS SUR LES 5 DERNIERS MATCHS
app.get("/api/tirs/:playerId/stats5", async (req, res) => {
  try {
    const { playerId } = req.params;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant invalide" });
    }

    const response = await fetch(
      `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
    );

    if (!response.ok) throw new Error("Erreur NHL");

    const data = await response.json();

    const games = data.gameLog || data.seasonGameLog || [];

    const last5 = [...games]
      .sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate))
      .slice(0, 5);

    const total = last5.reduce(
      (sum, game) => sum + (Number(game.shots) || 0), 0
    );

    const gamesWithShots = last5.filter(
      game => Number(game.shots) > 0
    ).length;

    res.json({
      playerId,
      matchs: last5.length,
      tirs: total,
      moyenneTirs: last5.length
        ? Number((total / last5.length).toFixed(2))
        : 0,
      matchsAvecTir: gamesWithShots,
      regularite: last5.length
        ? Math.round((gamesWithShots / last5.length) * 100)
        : 0,
      derniersMatchs: last5.map(game => ({
        date: game.gameDate,
        adversaire: game.opponentAbbrev,
        tirs: Number(game.shots) || 0
      }))
    });

  } catch (error) {
    res.status(500).json({ error: "Impossible de calculer les tirs" });
  }
});

app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
