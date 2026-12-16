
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
    const response = await fetch(
      "https://api-web.nhle.com/v1/score/now"
    );
    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur NHL" });
    }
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
    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur statistiques NHL" });
    }
    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les buteurs" });
  }
});

// TIRS DES JOUEURS
app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const playerId = req.params.playerId;

    if (!/^\d+$/.test(playerId)) {
      return res.status(400).json({ error: "Identifiant joueur invalide" });
    }

    const response = await fetch(
      `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
    );

    if (!response.ok) {
      return res.status(response.status).json({ error: "Erreur statistiques tirs NHL" });
    }

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({ error: "Impossible de récupérer les tirs" });
  }
});

app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
