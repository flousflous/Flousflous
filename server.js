
const express = require("express");
const path = require("path");
const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Afficher l'interface du bot
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// API NHL
app.get("/api/score", async (req, res) => {
  try {
    const response = await fetch("https://api-web.nhle.com/v1/score/now");

    if (!response.ok) {
      return res.status(response.status).json({
        error: "NHL API error"
      });
    }

    const data = await response.json();
    res.json(data);

  } catch (error) {
    res.status(500).json({
      error: "Unable to retrieve NHL data"
    });
  }
});

app.listen(PORT, () => {
  console.log(`FlousFlous running on port ${PORT}`);
});
