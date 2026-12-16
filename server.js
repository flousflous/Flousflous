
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

app.listen(PORT, () => {
  console.log("FlousFlous running on port " + PORT);
});
