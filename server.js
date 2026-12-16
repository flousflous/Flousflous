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

// =====================================================
// OUTIL NHL
// =====================================================

async function nhlFetch(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "FlousFlous/1.0" }
  });

  if (!response.ok) {
    throw new Error(`Erreur NHL : ${response.status}`);
  }

  return response.json();
}

// =====================================================
// MATCHS DU JOUR
// =====================================================

app.get("/api/score", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur score :", error);
    res.status(500).json({
      error: "Impossible de récupérer les matchs"
    });
  }
});

// =====================================================
// BUTEURS
// =====================================================

app.get("/api/buteurs", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=goals&limit=50"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur buteurs :", error);
    res.status(500).json({
      error: "Impossible de récupérer les buteurs"
    });
  }
});

// =====================================================
// POINTS
// =====================================================

app.get("/api/points", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=points&limit=50"
    );

    res.json(data);
  } catch (error) {
    console.error("Erreur points :", error);
    res.status(500).json({
      error: "Impossible de récupérer les points"
    });
  }
});

// =====================================================
// TIREURS
// =====================================================

app.get("/api/tireurs", async (req, res) => {
  try {
    const url =
      "https://api.nhle.com/stats/rest/en/skater/summary" +
      "?isAggregate=true&isGame=false" +
      "&cayenneExp=seasonId%3D" + SAISON + "%20and%20gameTypeId%3D2" +
      "&sort=shots&dir=desc&limit=50";

    const data = await nhlFetch(url);
    const joueurs = Array.isArray(data) ? data : (data.data || []);

    const result = joueurs.map(player => {
      const nom = player.skaterFullName || "";
      const equipe = String(
        player.teamAbbrevs || player.teamAbbrev || ""
      ).split(",")[0].trim();

      return {
        ...player,
        id: player.playerId,
        firstName: {
          default: nom.split(" ").slice(0, -1).join(" ")
        },
        lastName: {
          default: nom.split(" ").slice(-1).join(" ")
        },
        teamAbbrev: equipe,
        headshot: equipe
          ? `https://assets.nhle.com/mugs/nhl/${SAISON}/${equipe}/${player.playerId}.png`
          : ""
      };
    });

    res.json(result);
  } catch (error) {
    console.error("Erreur tireurs :", error);
    res.status(500).json({
      error: "Impossible de récupérer les tireurs"
    });
  }
});

// =====================================================
// DERNIERS MATCHS DU JOUEUR
// =====================================================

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

// =====================================================
// STATISTIQUES BUTS ET POINTS
// =====================================================

function calculateStats(games, numberOfGames, playerId) {
  const selected = games.slice(0, numberOfGames);

  const buts = selected.reduce(
    (sum, game) => sum + (Number(game.goals) || 0), 0
  );

  const points = selected.reduce(
    (sum, game) => sum + (Number(game.points) || 0), 0
  );

  const tirs = selected.reduce(
    (sum, game) => sum + (Number(game.shots) || 0), 0
  );

  const matchsAvecBut = selected.filter(
    game => (Number(game.goals) || 0) > 0
  ).length;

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

// =====================================================
// ANALYSE JOUEUR
// =====================================================

app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);

    res.json({
      playerId: req.params.playerId,
      statistiques5: calculateStats(
        games, 5, req.params.playerId
      ),
      statistiques10: calculateStats(
        games, 10, req.params.playerId
      ),
      evolutionButs: games.slice(0, 10).reverse().map(game => ({
        date: game.gameDate,
        buts: Number(game.goals) || 0,
        points: Number(game.points) || 0
      }))
    });
  } catch (error) {
    console.error("Erreur analyse joueur :", error);
    res.status(500).json({
      error: "Impossible de récupérer les statistiques du joueur"
    });
  }
});

// =====================================================
// TIRS DU JOUEUR
// =====================================================

app.get("/api/tirs/:playerId", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);

    res.json(games.map(game => ({
      date: game.gameDate,
      tirs: Number(game.shots) || 0,
      buts: Number(game.goals) || 0,
      points: Number(game.points) || 0
    })));
  } catch (error) {
    console.error("Erreur tirs joueur :", error);
    res.status(500).json({
      error: "Impossible de récupérer les tirs du joueur"
    });
  }
});

// =====================================================
// STATISTIQUES TIRS 5 ET 10 MATCHS
// =====================================================

function calculateShots(games, numberOfGames, playerId) {
  const selected = games.slice(0, numberOfGames);

  const tirs = selected.reduce(
    (sum, game) => sum + (Number(game.shots) || 0), 0
  );

  const matchsAvecTirs = selected.filter(
    game => (Number(game.shots) || 0) > 0
  ).length;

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
      tirs: Number(game.shots) || 0,
      buts: Number(game.goals) || 0,
      points: Number(game.points) || 0
    }))
  };
}

app.get("/api/tirs/:playerId/stats5", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);
    res.json(calculateShots(games, 5, req.params.playerId));
  } catch (error) {
    console.error("Erreur stats tirs 5 :", error);
    res.status(500).json({
      error: "Impossible de calculer les tirs sur 5 matchs"
    });
  }
});

app.get("/api/tirs/:playerId/stats10", async (req, res) => {
  try {
    const games = await getPlayerGames(req.params.playerId);
    res.json(calculateShots(games, 10, req.params.playerId));
  } catch (error) {
    console.error("Erreur stats tirs 10 :", error);
    res.status(500).json({
      error: "Impossible de calculer les tirs sur 10 matchs"
    });
  }
});

// =====================================================
// OUTILS PRONOSTICS
// =====================================================

function factorielle(n) {
  let resultat = 1;

  for (let i = 2; i <= n; i++) {
    resultat *= i;
  }

  return resultat;
}

function probabilitePoisson(moyenneButs, seuil) {
  if (!Number.isFinite(moyenneButs) || moyenneButs <= 0) {
    return 0;
  }

  let cumul = 0;

  for (let k = 0; k < seuil; k++) {
    cumul +=
      Math.exp(-moyenneButs) *
      Math.pow(moyenneButs, k) /
      factorielle(k);
  }

  return Math.max(
    0,
    Math.min(100, Math.round((1 - cumul) * 100))
  );
}

function moyenne(games, stat) {
  if (!games.length) return 0;

  const total = games.reduce(
    (sum, game) => sum + (Number(game[stat]) || 0),
    0
  );

  return total / games.length;
}

function frequenceSeuil(games, stat, seuil) {
  if (!games.length) return 0;

  const nombre = games.filter(
    game => (Number(game[stat]) || 0) >= seuil
  ).length;

  return Math.round((nombre / games.length) * 100);
}

function getTeamAbbrev(team) {
  return (
    team?.abbrev ||
    team?.teamAbbrev ||
    team?.abbreviation ||
    ""
  ).toUpperCase();
}

// =====================================================
// NOUVEAU : RÉCUPÉRER LES MATCHS DU CALENDRIER NHL
// =====================================================

function transformerMatch(game) {
  const home = getTeamAbbrev(game.homeTeam);
  const away = getTeamAbbrev(game.awayTeam);

  if (!home || !away) return null;

  return {
    gameId: game.id || game.gameId,
    gameState: game.gameState || "FUT",
    home,
    away,
    homeName:
      game.homeTeam?.commonName?.default ||
      game.homeTeam?.placeName?.default ||
      home,
    awayName:
      game.awayTeam?.commonName?.default ||
      game.awayTeam?.placeName?.default ||
      away,
    date: game.startTimeUTC || game.gameDate
  };
}

async function getMatchsActifs() {
  const maintenant = Date.now();
  const matchsTrouves = new Map();

  // 1. Matchs du jour et matchs en cours.
  try {
    const score = await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    );

    for (const game of (score.games || [])) {
      const state = String(game.gameState || "").toUpperCase();

      if (["FINAL", "OFF"].includes(state)) continue;

      const match = transformerMatch(game);
      if (match) {
        matchsTrouves.set(String(match.gameId), match);
      }
    }
  } catch (error) {
    console.error("Erreur récupération score/now :", error.message);
  }

  // 2. Calendrier de la semaine : permet de trouver les prochains matchs.
  try {
    const schedule = await nhlFetch(
      "https://api-web.nhle.com/v1/schedule/now"
    );

    const semaines = schedule.gameWeek || [];

    for (const jour of semaines) {
      for (const game of (jour.games || [])) {
        const state = String(game.gameState || "").toUpperCase();

        if (["FINAL", "OFF"].includes(state)) continue;

        const match = transformerMatch(game);
        if (!match) continue;

        const dateMatch = new Date(match.date).getTime();

        // On conserve les matchs à venir et les matchs commencés
        // depuis moins de six heures.
        if (
          Number.isFinite(dateMatch) &&
          dateMatch < maintenant - 6 * 60 * 60 * 1000
        ) {
          continue;
        }

        matchsTrouves.set(String(match.gameId), match);
      }
    }
  } catch (error) {
    console.error("Erreur récupération schedule/now :", error.message);
  }

  const result = Array.from(matchsTrouves.values());

  result.sort((a, b) =>
    new Date(a.date) - new Date(b.date)
  );

  console.log("Matchs disponibles pour les pronostics :", result.length);

  return result;
}

// =====================================================
// RÉCUPÉRER LES JOUEURS DES MATCHS
// =====================================================

async function getJoueursDesMatchs(categorie) {
  const matchs = await getMatchsActifs();

  if (!matchs.length) {
    return { matchs: [], joueurs: [] };
  }

  const equipes = [
    ...new Set(
      matchs.flatMap(game => [game.home, game.away])
    )
  ];

  const url =
    "https://api.nhle.com/stats/rest/en/skater/summary" +
    "?isAggregate=true&isGame=false" +
    "&cayenneExp=seasonId%3D" + SAISON + "%20and%20gameTypeId%3D2" +
    "&sort=" + categorie +
    "&dir=desc&limit=200";

  const data = await nhlFetch(url);
  const classement = Array.isArray(data) ? data : (data.data || []);

  const joueurs = classement
    .map(player => {
      const equipe = String(
        player.teamAbbrevs || player.teamAbbrev || ""
      ).split(",")[0].trim().toUpperCase();

      return {
        id: player.playerId,
        nom: player.skaterFullName || "Joueur NHL",
        equipe,
        butsSaison: Number(player.goals) || 0,
        pointsSaison: Number(player.points) || 0,
        tirsSaison: Number(player.shots) || 0,
        headshot: equipe
          ? `https://assets.nhle.com/mugs/nhl/${SAISON}/${equipe}/${player.playerId}.png`
          : ""
      };
    })
    .filter(player => equipes.includes(player.equipe));

  // Maximum 8 joueurs par équipe.
  const selection = [];

  for (const equipe of equipes) {
    selection.push(
      ...joueurs
        .filter(player => player.equipe === equipe)
        .slice(0, 8)
    );
  }

  const joueursAvecStats = await Promise.all(
    selection.map(async player => {
      try {
        const games = await getPlayerGames(player.id);
        const derniers10 = games.slice(0, 10);
        const derniers5 = games.slice(0, 5);

        return {
          ...player,
          matchs5: derniers5.length,
          matchs10: derniers10.length,
          buts5: derniers5.reduce(
            (sum, game) => sum + (Number(game.goals) || 0), 0
          ),
          buts10: derniers10.reduce(
            (sum, game) => sum + (Number(game.goals) || 0), 0
          ),
          points5: derniers5.reduce(
            (sum, game) => sum + (Number(game.points) || 0), 0
          ),
          points10: derniers10.reduce(
            (sum, game) => sum + (Number(game.points) || 0), 0
          ),
          moyenneButs10: Number(
            moyenne(derniers10, "goals").toFixed(2)
          ),
          moyennePoints10: Number(
            moyenne(derniers10, "points").toFixed(2)
          ),
          buteur15: frequenceSeuil(derniers10, "goals", 2),
          points15: frequenceSeuil(derniers10, "points", 2)
        };
      } catch (error) {
        console.error(
          "Erreur statistiques joueur",
          player.nom,
          error.message
        );

        return null;
      }
    })
  );

  return {
    matchs,
    joueurs: joueursAvecStats.filter(Boolean)
  };
}

// =====================================================
// BUTEURS +1,5
// =====================================================

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const data = await getJoueursDesMatchs("goals");

    const result = data.joueurs
      .map(player => ({
        ...player,
        marche: "Buteur +1,5",
        probabilite15: player.buteur15
      }))
      .sort((a, b) => b.probabilite15 - a.probabilite15);

    res.json({
      matchs: data.matchs,
      pronostics: result
    });
  } catch (error) {
    console.error("Erreur pronostics buteurs :", error);
    res.status(500).json({
      error: "Impossible de calculer les pronostics buteurs"
    });
  }
});

// =====================================================
// POINTS JOUEUR +1,5
// =====================================================

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const data = await getJoueursDesMatchs("points");

    const result = data.joueurs
      .map(player => ({
        ...player,
        marche: "Points joueur +1,5",
        probabilite15: player.points15
      }))
      .sort((a, b) => b.probabilite15 - a.probabilite15);

    res.json({
      matchs: data.matchs,
      pronostics: result
    });
  } catch (error) {
    console.error("Erreur pronostics points :", error);
    res.status(500).json({
      error: "Impossible de calculer les pronostics points"
    });
  }
});

// =====================================================
// CRÉER LES COMBINAISONS DUOS ET TRIOS
// =====================================================

function creerCombinaisons(joueurs, taille) {
  const resultats = [];

  function parcourir(depart, combinaison) {
    if (combinaison.length === taille) {
      const moyenneButs = combinaison.reduce(
        (sum, player) => sum + player.moyenneButs10,
        0
      );

      resultats.push({
        joueurs: combinaison.map(player => ({
          id: player.id,
          nom: player.nom,
          equipe: player.equipe,
          headshot: player.headshot,
          buts5: player.buts5,
          buts10: player.buts10,
          moyenneButs10: player.moyenneButs10
        })),
        probabilite15: probabilitePoisson(moyenneButs, 2),
        probabilite25: probabilitePoisson(moyenneButs, 3)
      });

      return;
    }

    for (let i = depart; i < joueurs.length; i++) {
      combinaison.push(joueurs[i]);
      parcourir(i + 1, combinaison);
      combinaison.pop();
    }
  }

  parcourir(0, []);

  return resultats.sort(
    (a, b) => b.probabilite15 - a.probabilite15
  );
}

// =====================================================
// DUOS
// =====================================================

app.get("/api/duos", async (req, res) => {
  try {
    const data = await getJoueursDesMatchs("goals");

    const resultats = data.matchs.map(match => {
      const joueursMatch = data.joueurs.filter(
        player =>
          player.equipe === match.home ||
          player.equipe === match.away
      );

      return {
        match,
        combinaisons: creerCombinaisons(joueursMatch, 2).slice(0, 30)
      };
    });

    res.json({
      marche: "Duos buteurs",
      seuils: ["+1,5", "+2,5"],
      matchs: resultats
    });
  } catch (error) {
    console.error("Erreur duos :", error);
    res.status(500).json({
      error: "Impossible de calculer les duos"
    });
  }
});

// =====================================================
// TRIOS
// =====================================================

app.get("/api/trios", async (req, res) => {
  try {
    const data = await getJoueursDesMatchs("goals");

    const resultats = data.matchs.map(match => {
      const joueursMatch = data.joueurs.filter(
        player =>
          player.equipe === match.home ||
          player.equipe === match.away
      );

      return {
        match,
        combinaisons: creerCombinaisons(joueursMatch, 3).slice(0, 30)
      };
    });

    res.json({
      marche: "Trios buteurs",
      seuils: ["+1,5", "+2,5"],
      matchs: resultats
    });
  } catch (error) {
    console.error("Erreur trios :", error);
    res.status(500).json({
      error: "Impossible de calculer les trios"
    });
  }
});

// =====================================================
// DÉMARRAGE DU SERVEUR
// =====================================================

app.listen(PORT, () => {
  console.log(`FlousFlous démarré sur le port ${PORT}`);
});
