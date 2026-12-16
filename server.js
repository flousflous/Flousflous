
const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use(express.static(__dirname));

app.get("/api/score", async (req, res) => {
  try {
    const response = await fetch("https://api-web.nhle.com/v1/score/now");

    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur NHL" });
    }

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les matchs" });
  }
});

app.get("/api/buteurs", async (req, res) => {
  try {
    const response = await fetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=goals&limit=50"
    );

    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur statistiques NHL" });
    }

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les buteurs" });
  }
});

app.get("/api/points", async (req, res) => {
  try {
    const response = await fetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=points&limit=50"
    );

    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur statistiques NHL" });
    }

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les points" });
  }
});

app.get("/api/joueur/:id", async (req, res) => {
  try {
    const id = req.params.id;

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({ error: "Identifiant invalide" });
    }

    const response = await fetch(
      `https://api-web.nhle.com/v1/player/${id}/game-log/now`
    );

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Statistiques du joueur indisponibles"
      });
    }

    const data = await response.json();

    const games = Array.isArray(data.gameLog) ? data.gameLog : [];

    games.sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate));

    const derniersMatchs = games.slice(0, 10);
    const cinqMatchs = derniersMatchs.slice(0, 5);

    function calculer(matchs) {
      const buts = matchs.reduce((total, m) => total + (Number(m.goals) || 0), 0);
      const tirs = matchs.reduce((total, m) => total + (Number(m.shots) || 0), 0);
      const points = matchs.reduce((total, m) => total + (Number(m.points) || 0), 0);

      const matchsAvecBut = matchs.filter(
        m => (Number(m.goals) || 0) > 0
      ).length;

      return {
        matchs: matchs.length,
        buts,
        tirs,
        points,
        matchsAvecBut,
        moyenneTirs: matchs.length
          ? Number((tirs / matchs.length).toFixed(1))
          : 0,
        regularite: matchs.length
          ? Math.round((matchsAvecBut / matchs.length) * 100)
          : 0
      };
    }

    res.json({
      playerId: id,
      statistiques5: calculer(cinqMatchs),
      statistiques10: calculer(derniersMatchs),
      evolutionButs: derniersMatchs.map(m => ({
        date: m.gameDate,
        buts: Number(m.goals) || 0
      })).reverse(),
      derniersMatchs
    });

  } catch (error) {
    res.status(500).json({
      error: "Impossible de récupérer les statistiques"
    });
  }
});

app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
