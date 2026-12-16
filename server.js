
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = "20262027";
const TYPE_MATCH = 2;

app.use(express.json());
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =====================================================
// OUTILS NHL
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

function valeurNom(value) {
  if (!value) return "";

  if (typeof value === "string") return value;

  return value.default || value.fr || Object.values(value)[0] || "";
}

function nomJoueur(player) {
  const nomComplet =
    player.skaterFullName ||
    player.playerName ||
    player.fullName ||
    "";

  if (nomComplet) return nomComplet;

  return [
    valeurNom(player.firstName),
    valeurNom(player.lastName)
  ].filter(Boolean).join(" ");
}

function abbrevEquipe(player) {
  const value =
    player.teamAbbrevs ||
    player.teamAbbrev ||
    player.teamAbbreviation ||
    "";

  if (Array.isArray(value)) return value[0] || "";

  return String(value).split(",")[0].trim();
}

function photoJoueur(playerId, equipe) {
  return `https://assets.nhle.com/mugs/nhl/${SAISON}/${equipe || "NHL"}/${playerId}.png`;
}

function nombre(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function moyenne(games, stat) {
  if (!games.length) return 0;

  return games.reduce(
    (sum, game) => sum + nombre(game[stat]),
    0
  ) / games.length;
}

function frequence(games, stat, seuil) {
  if (!games.length) return 0;

  const reussites = games.filter(
    game => nombre(game[stat]) >= seuil
  ).length;

  return Math.round((reussites / games.length) * 100);
}

function statsJoueur(games, limite) {
  const derniers = games.slice(0, limite);

  const buts = derniers.reduce(
    (s, g) => s + nombre(g.goals), 0
  );

  const passes = derniers.reduce(
    (s, g) => s + nombre(g.assists), 0
  );

  const points = derniers.reduce(
    (s, g) => s + nombre(g.points), 0
  );

  const tirs = derniers.reduce(
    (s, g) => s + nombre(g.shots), 0
  );

  return {
    matchs: derniers.length,
    buts,
    passes,
    points,
    tirs,

    moyenneButs: Number(moyenne(derniers, "goals").toFixed(2)),
    moyennePasses: Number(moyenne(derniers, "assists").toFixed(2)),
    moyennePoints: Number(moyenne(derniers, "points").toFixed(2)),
    moyenneTirs: Number(moyenne(derniers, "shots").toFixed(2)),

    buteur15: frequence(derniers, "goals", 2),
    points15: frequence(derniers, "points", 2),
    passeur15: frequence(derniers, "assists", 2),

    matchsAvecBut: derniers.filter(
      g => nombre(g.goals) >= 1
    ).length,

    regulariteButs: frequence(derniers, "goals", 1)
  };
}

async function getPlayerGames(playerId) {
  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${playerId}/game-log/now`
  );

  return (data.gameLog || []).sort((a, b) =>
    String(b.gameDate).localeCompare(String(a.gameDate))
  );
}

async function getPlayerAnalysis(playerId) {
  const games = await getPlayerGames(playerId);

  return {
    statistiques5: statsJoueur(games, 5),
    statistiques10: statsJoueur(games, 10),

    evolutionButs: games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate,
      buts: nombre(game.goals),
      points: nombre(game.points),
      passes: nombre(game.assists)
    }))
  };
}

// =====================================================
// MATCHS DU JOUR ET MATCHS À VENIR
// =====================================================

function transformerMatch(game) {
  const home = game.homeTeam || {};
  const away = game.awayTeam || {};

  return {
    gameId: game.id || game.gameId,

    gameState:
      game.gameState ||
      game.gameScheduleState ||
      "",

    date:
      game.startTimeUTC ||
      game.gameDate ||
      "",

    homeTeam:
      home.abbrev ||
      home.teamAbbrev ||
      "",

    awayTeam:
      away.abbrev ||
      away.teamAbbrev ||
      "",

    homeName:
      valeurNom(home.name) ||
      home.commonName?.default ||
      home.abbrev ||
      "",

    awayName:
      valeurNom(away.name) ||
      away.commonName?.default ||
      away.abbrev ||
      "",

    homeScore: nombre(home.score),
    awayScore: nombre(away.score)
  };
}

async function getMatchsActifs() {
  const [scoreData, scheduleData] = await Promise.all([
    nhlFetch("https://api-web.nhle.com/v1/score/now")
      .catch(() => ({})),

    nhlFetch("https://api-web.nhle.com/v1/schedule/now")
      .catch(() => ({}))
  ]);

  const matchs = new Map();

  for (const game of scoreData.games || []) {
    const item = transformerMatch(game);

    if (item.gameId) {
      matchs.set(item.gameId, item);
    }
  }

  for (const week of scheduleData.gameWeek || []) {
    for (const game of week.games || []) {
      const item = transformerMatch(game);

      if (item.gameId && !matchs.has(item.gameId)) {
        matchs.set(item.gameId, item);
      }
    }
  }

  return [...matchs.values()].filter(match => {
    const state = String(match.gameState).toUpperCase();

    return (
      !["FINAL", "OFF"].includes(state) &&
      match.homeTeam &&
      match.awayTeam
    );
  });
}

// =====================================================
// CLASSEMENTS NHL
// =====================================================

async function getLeaders(sort, limit = 50) {
  const url =
    `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(sort)}&limit=${limit}`;

  const data = await nhlFetch(url);

  if (Array.isArray(data)) return data;

  return data[sort] || data.data || [];
}

app.get("/api/score", async (req, res) => {
  try {
    const data = await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    );

    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/buteurs", async (req, res) => {
  try {
    res.json(await getLeaders("goals"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/points", async (req, res) => {
  try {
    res.json(await getLeaders("points"));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// STATISTIQUES DES JOUEURS
// =====================================================

app.get("/api/joueur/:playerId", async (req, res) => {
  try {
    res.json(await getPlayerAnalysis(req.params.playerId));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// JOUEURS DES MATCHS À VENIR
// =====================================================

async function getJoueursDesMatchs(categorie = "goals") {
  const matchs = await getMatchsActifs();

  if (!matchs.length) return [];

  const url =
    `https://api.nhle.com/stats/rest/en/skater/summary?isAggregate=true&isGame=false&cayenneExp=seasonId%3D${SAISON}%20and%20gameTypeId%3D${TYPE_MATCH}&sort=${encodeURIComponent(categorie)}&dir=desc&limit=500`;

  const data = await nhlFetch(url);
  const lignes = data.data || [];

  const equipesActives = new Set();

  const matchParEquipe = new Map();

  matchs.forEach(match => {
    equipesActives.add(match.homeTeam);
    equipesActives.add(match.awayTeam);

    matchParEquipe.set(match.homeTeam, match);
    matchParEquipe.set(match.awayTeam, match);
  });

  const joueurs = lignes
    .map(player => {
      const id = player.playerId;
      const equipe = abbrevEquipe(player);

      return {
        id,
        playerId: id,

        nom: nomJoueur(player),
        name: nomJoueur(player),

        equipe,
        team: equipe,

        position:
          player.positionCode ||
          player.position ||
          "",

        butsSaison: nombre(player.goals),
        passesSaison: nombre(player.assists),
        pointsSaison: nombre(player.points),
        tirsSaison: nombre(player.shots),

        photo: id ? photoJoueur(id, equipe) : ""
      };
    })
    .filter(player =>
      player.id &&
      player.nom &&
      equipesActives.has(player.equipe)
    );

  const selection = [];

  for (const equipe of equipesActives) {
    const joueursEquipe = joueurs
      .filter(player => player.equipe === equipe)
      .sort((a, b) => {
        if (categorie === "assists") {
          return b.passesSaison - a.passesSaison;
        }

        if (categorie === "points") {
          return b.pointsSaison - a.pointsSaison;
        }

        return b.butsSaison - a.butsSaison;
      })
      .slice(0, 12);

    const match = matchParEquipe.get(equipe);

    joueursEquipe.forEach(player => {
      selection.push({
        ...player,
        match
      });
    });
  }

  const uniques = [
    ...new Map(selection.map(p => [p.id, p])).values()
  ];

  const analyses = await Promise.all(
    uniques.map(async player => {
      try {
        const games = await getPlayerGames(player.id);

        const stats5 = statsJoueur(games, 5);
        const stats10 = statsJoueur(games, 10);

        return {
          ...player,

          stats5,
          stats10,

          buts5: stats5.buts,
          buts10: stats10.buts,

          moyenneButs5: stats5.moyenneButs,
          moyenneButs10: stats10.moyenneButs,

          moyennePasses5: stats5.moyennePasses,
          moyennePasses10: stats10.moyennePasses,

          moyennePoints5: stats5.moyennePoints,
          moyennePoints10: stats10.moyennePoints,

          buteur15: stats5.buteur15,
          points15: stats5.points15,
          passeur15: stats5.passeur15
        };
      } catch {
        return {
          ...player,

          stats5: statsJoueur([], 5),
          stats10: statsJoueur([], 10),

          buts5: 0,
          buts10: 0,

          moyenneButs5: 0,
          moyenneButs10: 0,

          moyennePasses5: 0,
          moyennePasses10: 0,

          moyennePoints5: 0,
          moyennePoints10: 0,

          buteur15: 0,
          points15: 0,
          passeur15: 0
        };
      }
    })
  );

  return analyses;
}

// =====================================================
// PRONOSTICS BUTEURS, PASSEURS ET POINTS
// =====================================================

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("goals");

    joueurs.sort(
      (a, b) => b.moyenneButs10 - a.moyenneButs10
    );

    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("points");

    joueurs.sort(
      (a, b) => b.moyennePoints10 - a.moyennePoints10
    );

    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("assists");

    joueurs.sort(
      (a, b) => b.moyennePasses10 - a.moyennePasses10
    );

    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉFENSEURS BUTEURS
// =====================================================

app.get("/api/defenseurs", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("goals");

    const defenseurs = joueurs
      .filter(player => player.position === "D")
      .sort(
        (a, b) => b.moyenneButs10 - a.moyenneButs10
      );

    res.json(defenseurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// PROBABILITÉS DES COMBINAISONS
// =====================================================

function factorielle(n) {
  let resultat = 1;

  for (let i = 2; i <= n; i++) {
    resultat *= i;
  }

  return resultat;
}

function probabilitePoisson(moyenneButs, seuil) {
  if (moyenneButs <= 0) return 0;

  let cumul = 0;

  for (let i = 0; i < seuil; i++) {
    cumul +=
      Math.exp(-moyenneButs) *
      Math.pow(moyenneButs, i) /
      factorielle(i);
  }

  return Math.round((1 - cumul) * 100);
}

function creerCombinaisons(joueurs, taille) {
  const resultats = [];

  function construire(depart, choix) {
    if (choix.length === taille) {
      const moyenneButs = choix.reduce(
        (sum, player) => sum + player.moyenneButs10,
        0
      );

      resultats.push({
        joueurs: choix.map(player => ({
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

          stats5: player.stats5,
          stats10: player.stats10
        })),

        moyenneButs: Number(moyenneButs.toFixed(2)),

        probabilite15: probabilitePoisson(
          moyenneButs,
          2
        ),

        probabilite25: probabilitePoisson(
          moyenneButs,
          3
        )
      });

      return;
    }

    for (let i = depart; i < joueurs.length; i++) {
      construire(i + 1, [...choix, joueurs[i]]);
    }
  }

  construire(0, []);

  return resultats.sort(
    (a, b) => b.probabilite15 - a.probabilite15
  );
}

async function construireCombinaisons(taille) {
  const joueurs = await getJoueursDesMatchs("goals");
  const matchs = await getMatchsActifs();

  const resultats = [];

  for (const match of matchs) {
    const joueursDomicile = joueurs
      .filter(player => player.equipe === match.homeTeam)
      .sort((a, b) => b.moyenneButs10 - a.moyenneButs10)
      .slice(0, 8);

    const joueursExterieur = joueurs
      .filter(player => player.equipe === match.awayTeam)
      .sort((a, b) => b.moyenneButs10 - a.moyenneButs10)
      .slice(0, 8);

    const joueursMatch = [
      ...joueursDomicile,
      ...joueursExterieur
    ];

    if (joueursMatch.length < taille) continue;

    const combinaisons = creerCombinaisons(
      joueursMatch,
      taille
    );

    resultats.push(
      ...combinaisons.map(combinaison => ({
        ...combinaison,
        match
      }))
    );
  }

  return resultats
    .sort(
      (a, b) => b.probabilite15 - a.probabilite15
    )
    .slice(0, 40);
}

app.get("/api/duos", async (req, res) => {
  try {
    res.json(await construireCombinaisons(2));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/trios", async (req, res) => {
  try {
    res.json(await construireCombinaisons(3));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// BUTS PAR ÉQUIPE : 5 ET 10 DERNIERS MATCHS
// =====================================================

async function getStatsEquipe(equipe) {
  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/club-schedule-season/${equipe}/${SAISON}`
  );

  const games = (data.games || [])
    .filter(game =>
      ["FINAL", "OFF"].includes(
        String(game.gameState).toUpperCase()
      )
    )
    .sort((a, b) =>
      String(b.gameDate).localeCompare(String(a.gameDate))
    );

  const derniers5 = games.slice(0, 5);
  const derniers10 = games.slice(0, 10);

  function calculer(liste) {
    let butsPour = 0;
    let butsContre = 0;

    liste.forEach(game => {
      const domicile = game.homeTeam || {};
      const exterieur = game.awayTeam || {};

      const estDomicile = domicile.abbrev === equipe;

      butsPour += nombre(
        estDomicile ? domicile.score : exterieur.score
      );

      butsContre += nombre(
        estDomicile ? exterieur.score : domicile.score
      );
    });

    return {
      matchs: liste.length,

      butsPour,
      butsContre,

      moyenneButsPour: liste.length
        ? Number((butsPour / liste.length).toFixed(2))
        : 0,

      moyenneButsContre: liste.length
        ? Number((butsContre / liste.length).toFixed(2))
        : 0
    };
  }

  return {
    equipe,
    statistiques5: calculer(derniers5),
    statistiques10: calculer(derniers10)
  };
}

app.get("/api/equipes/buts", async (req, res) => {
  try {
    const matchs = await getMatchsActifs();

    const equipes = [
      ...new Set(
        matchs.flatMap(match => [
          match.homeTeam,
          match.awayTeam
        ])
      )
    ];

    const resultats = await Promise.all(
      equipes.map(async equipe => {
        try {
          return await getStatsEquipe(equipe);
        } catch {
          return {
            equipe,
            statistiques5: null,
            statistiques10: null
          };
        }
      })
    );

    res.json(resultats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// TOTAL DE BUTS PAR MATCH
// =====================================================

app.get("/api/matchs/buts", async (req, res) => {
  try {
    const matchs = await getMatchsActifs();

    const resultats = await Promise.all(
      matchs.map(async match => {
        try {
          const [domicile, exterieur] = await Promise.all([
            getStatsEquipe(match.homeTeam),
            getStatsEquipe(match.awayTeam)
          ]);

          const butsAttendusDomicile =
            (
              domicile.statistiques10.moyenneButsPour +
              exterieur.statistiques10.moyenneButsContre
            ) / 2;

          const butsAttendusExterieur =
            (
              exterieur.statistiques10.moyenneButsPour +
              domicile.statistiques10.moyenneButsContre
            ) / 2;

          const totalEstime =
            butsAttendusDomicile + butsAttendusExterieur;

          return {
            ...match,

            moyenneButsDomicile: Number(
              butsAttendusDomicile.toFixed(2)
            ),

            moyenneButsExterieur: Number(
              butsAttendusExterieur.toFixed(2)
            ),

            totalEstime: Number(totalEstime.toFixed(2)),

            statistiquesDomicile: domicile,
            statistiquesExterieur: exterieur
          };
        } catch {
          return {
            ...match,
            totalEstime: null
          };
        }
      })
    );

    res.json(resultats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉMARRAGE
// =====================================================

app.listen(PORT, () => {
  console.log(`FlousFlous démarré sur le port ${PORT}`);
});
