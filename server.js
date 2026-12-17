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
// CONFIGURATION ET OUTILS
// =====================================================

const DUREE_CACHE = 10 * 60 * 1000;
const cacheLogs = new Map();
const cacheEquipes = new Map();
const cacheLeaders = new Map();

async function nhlFetch(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "FlousFlous/2.0" },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Erreur NHL : ${response.status}`);
  }

  return response.json();
}

function valeurNom(value) {
  if (!value) return "";
  if (typeof value === "string") return value;

  return value.default ||
    value.fr ||
    Object.values(value)[0] ||
    "";
}

function nomJoueur(player) {
  const complet =
    player.skaterFullName ||
    player.playerName ||
    player.fullName ||
    player.name ||
    "";

  if (complet) return complet;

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
    player.team?.abbrev ||
    "";

  if (Array.isArray(value)) return value[0] || "";

  return String(value).split(",")[0].trim();
}

function photoJoueur(id, equipe) {
  return `https://assets.nhle.com/mugs/nhl/${SAISON}/${equipe || "NHL"}/${id}.png`;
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

  return Math.round(reussites / games.length * 100);
}

function calculerMoyennePonderee(stats5, stats10, champMoyenne) {
  const m5 = Math.max(0, nombre(stats5?.[champMoyenne]));
  const m10 = Math.max(0, nombre(stats10?.[champMoyenne]));
  const n5 = nombre(stats5?.matchs);
  const n10 = nombre(stats10?.matchs);

  let estimee = 0;

  if (n5 > 0 && n10 > 0) {
    estimee = m5 * 0.4 + m10 * 0.6;
  } else if (n10 > 0) {
    estimee = m10;
  } else if (n5 > 0) {
    estimee = m5;
  }

  return Number(estimee.toFixed(3));
}

// =====================================================
// PROBABILITÉS POISSON (ESTIMATIONS INDICATIVES)
// =====================================================

function probabilitePoisson(moyenneEstimee, seuil) {
  const lambda = Math.max(0, nombre(moyenneEstimee));

  if (seuil <= 0) return 100;
  if (lambda <= 0) return 0;

  let cumul = 0;

  for (let i = 0; i < seuil; i++) {
    let factorielle = 1;

    for (let j = 2; j <= i; j++) {
      factorielle *= j;
    }

    cumul +=
      Math.exp(-lambda) *
      Math.pow(lambda, i) /
      factorielle;
  }

  return Math.max(
    0,
    Math.min(100, Math.round((1 - cumul) * 100))
  );
}

// =====================================================
// ESTIMATION DES BUTS, PASSES ET POINTS INDIVIDUELS
// =====================================================

function calculerProbabilitesButs(stats5, stats10) {
  const moyenneButsEstimee = calculerMoyennePonderee(
    stats5,
    stats10,
    "moyenneButs"
  );

  return {
    moyenneButsEstimee,
    probabiliteBut1: probabilitePoisson(moyenneButsEstimee, 1),
    probabiliteBut2: probabilitePoisson(moyenneButsEstimee, 2)
  };
}

function calculerProbabilitesPasses(stats5, stats10) {
  const moyennePassesEstimee = calculerMoyennePonderee(
    stats5,
    stats10,
    "moyennePasses"
  );

  return {
    moyennePassesEstimee,
    probabilitePasse1: probabilitePoisson(moyennePassesEstimee, 1),
    probabilitePasse2: probabilitePoisson(moyennePassesEstimee, 2)
  };
}

function calculerProbabilitesPoints(stats5, stats10) {
  const moyennePointsEstimee = calculerMoyennePonderee(
    stats5,
    stats10,
    "moyennePoints"
  );

  return {
    moyennePointsEstimee,
    probabilitePoint1: probabilitePoisson(moyennePointsEstimee, 1),
    probabilitePoint2: probabilitePoisson(moyennePointsEstimee, 2)
  };
}

// =====================================================
// STATISTIQUES JOUEURS
// =====================================================

function statsJoueur(games, limite) {
  const derniers = games.slice(0, limite);

  const buts = derniers.reduce(
    (sum, game) => sum + nombre(game.goals), 0
  );

  const passes = derniers.reduce(
    (sum, game) => sum + nombre(game.assists), 0
  );

  const points = derniers.reduce(
    (sum, game) => sum + nombre(game.points), 0
  );

  const tirs = derniers.reduce(
    (sum, game) => sum + nombre(game.shots), 0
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
      game => nombre(game.goals) >= 1
    ).length,

    regulariteButs: frequence(derniers, "goals", 1)
  };
}

// =====================================================
// HISTORIQUES JOUEURS ET CACHE
// =====================================================

async function getPlayerGames(playerId) {
  const id = String(playerId);
  const maintenant = Date.now();
  const cache = cacheLogs.get(id);

  if (cache && maintenant - cache.date < DUREE_CACHE) {
    return cache.games;
  }

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/player/${encodeURIComponent(id)}/game-log/now`
  );

  const games = (data.gameLog || [])
    .filter(game => game.gameDate)
    .sort((a, b) =>
      String(b.gameDate).localeCompare(String(a.gameDate))
    );

  cacheLogs.set(id, {
    date: maintenant,
    games
  });

  return games;
}

async function mapAvecLimite(items, limite, fonction) {
  const resultats = new Array(items.length);
  let index = 0;

  const travailleurs = Array.from(
    { length: Math.min(limite, items.length) },
    async () => {
      while (true) {
        const position = index++;

        if (position >= items.length) break;

        try {
          resultats[position] = await fonction(items[position]);
        } catch (error) {
          resultats[position] = null;
        }
      }
    }
  );

  await Promise.all(travailleurs);

  return resultats;
}

async function getPlayerAnalysis(playerId) {
  const games = await getPlayerGames(playerId);
  const stats5 = statsJoueur(games, 5);
  const stats10 = statsJoueur(games, 10);

  return {
    statistiques5: stats5,
    statistiques10: stats10,
    estimations: {
      ...calculerProbabilitesButs(stats5, stats10),
      ...calculerProbabilitesPasses(stats5, stats10),
      ...calculerProbabilitesPoints(stats5, stats10)
    },
    evolutionButs: games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate,
      buts: nombre(game.goals),
      points: nombre(game.points),
      passes: nombre(game.assists)
    }))
  };
}

// =====================================================
// MATCHS NHL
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
      valeurNom(home.commonName) ||
      home.abbrev ||
      "",

    awayName:
      valeurNom(away.name) ||
      valeurNom(away.commonName) ||
      away.abbrev ||
      "",

    homeScore: nombre(home.score),
    awayScore: nombre(away.score),

    match:
      `${home.abbrev || "?"} - ${away.abbrev || "?"}`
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

  const etatsTermines = [
    "FINAL",
    "OFF",
    "PPD",
    "POSTPONED",
    "CANCELLED"
  ];

  return [...matchs.values()].filter(match => {
    const state = String(match.gameState).toUpperCase();

    return (
      !etatsTermines.includes(state) &&
      match.homeTeam &&
      match.awayTeam
    );
  });
}

// =====================================================
// CLASSEMENTS NHL
// =====================================================

async function getLeaders(categorie, limit = 50) {
  const cle = `${categorie}_${limit}`;
  const maintenant = Date.now();
  const cache = cacheLeaders.get(cle);

  if (cache && maintenant - cache.date < DUREE_CACHE) {
    return cache.data;
  }

  const url =
    `https://api-web.nhle.com/v1/skater-stats-leaders/current?categories=${encodeURIComponent(categorie)}&limit=${limit}`;

  const data = await nhlFetch(url);

  let resultat = [];

  if (Array.isArray(data)) {
    resultat = data;
  } else if (Array.isArray(data[categorie])) {
    resultat = data[categorie];
  } else if (Array.isArray(data.data)) {
    resultat = data.data;
  } else if (Array.isArray(data.leaders)) {
    resultat = data.leaders;
  }

  cacheLeaders.set(cle, {
    date: maintenant,
    data: resultat
  });

  return resultat;
}

// =====================================================
// ROUTES DE BASE
// =====================================================

app.get("/api/score", async (req, res) => {
  try {
    res.json(await nhlFetch(
      "https://api-web.nhle.com/v1/score/now"
    ));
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
// STATISTIQUES INDIVIDUELLES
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

  const equipesActives = new Set();
  const matchParEquipe = new Map();

  matchs.forEach(match => {
    equipesActives.add(match.homeTeam);
    equipesActives.add(match.awayTeam);

    matchParEquipe.set(match.homeTeam, match);
    matchParEquipe.set(match.awayTeam, match);
  });

  const [listeButs, listePoints, listePasses] =
    await Promise.all([
      getLeaders("goals", 500).catch(() => []),
      getLeaders("points", 500).catch(() => []),
      getLeaders("assists", 500).catch(() => [])
    ]);

  const joueursParId = new Map();

  function integrerListe(liste, type) {
    for (const player of liste || []) {
      const id = player.id || player.playerId;
      const equipe = abbrevEquipe(player);

      if (!id || !equipe || !equipesActives.has(equipe)) {
        continue;
      }

      const cle = String(id);

      if (!joueursParId.has(cle)) {
        joueursParId.set(cle, {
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

          butsSaison: 0,
          passesSaison: 0,
          pointsSaison: 0,
          tirsSaison: 0,

          photo: photoJoueur(id, equipe)
        });
      }

      const joueur = joueursParId.get(cle);

      const valeur = nombre(
        player.value ??
        player.goals ??
        player.assists ??
        player.points
      );

      if (type === "goals") joueur.butsSaison = valeur;
      if (type === "assists") joueur.passesSaison = valeur;
      if (type === "points") joueur.pointsSaison = valeur;

      if (!joueur.position) {
        joueur.position =
          player.positionCode ||
          player.position ||
          "";
      }
    }
  }

  integrerListe(listeButs, "goals");
  integrerListe(listePoints, "points");
  integrerListe(listePasses, "assists");

  const joueurs = [...joueursParId.values()].filter(
    joueur => joueur.nom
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
      .slice(0, 20);

    const match = matchParEquipe.get(equipe);

    joueursEquipe.forEach(player => {
      selection.push({
        ...player,
        match
      });
    });
  }

  const uniques = [
    ...new Map(
      selection.map(player => [String(player.id), player])
    ).values()
  ];

  const analyses = await mapAvecLimite(
    uniques,
    6,
    async player => {
      const games = await getPlayerGames(player.id)
        .catch(() => []);

      const stats5 = statsJoueur(games, 5);
      const stats10 = statsJoueur(games, 10);

      const probabilitesButs = calculerProbabilitesButs(stats5, stats10);
      const probabilitesPasses = calculerProbabilitesPasses(stats5, stats10);
      const probabilitesPoints = calculerProbabilitesPoints(stats5, stats10);

      return {
        ...player,

        stats5,
        stats10,

        statistiques5: stats5,
        statistiques10: stats10,

        buts5: stats5.buts,
        buts10: stats10.buts,

        passes5: stats5.passes,
        passes10: stats10.passes,

        points5: stats5.points,
        points10: stats10.points,

        tirs5: stats5.tirs,
        tirs10: stats10.tirs,

        moyenneButs5: stats5.moyenneButs,
        moyenneButs10: stats10.moyenneButs,

        moyennePasses5: stats5.moyennePasses,
        moyennePasses10: stats10.moyennePasses,

        moyennePoints5: stats5.moyennePoints,
        moyennePoints10: stats10.moyennePoints,

        moyenneTirs5: stats5.moyenneTirs,
        moyenneTirs10: stats10.moyenneTirs,

        ...probabilitesButs,
        ...probabilitesPasses,
        ...probabilitesPoints,

        probabilite:
          categorie === "assists"
            ? probabilitesPasses.probabilitePasse1
            : categorie === "points"
              ? probabilitesPoints.probabilitePoint1
              : probabilitesButs.probabiliteBut1,

        probabilite15: probabilitesButs.probabiliteBut2,

        buteur15: stats5.buteur15,
        points15: stats5.points15,
        passeur15: stats5.passeur15,

        regularite: stats5.regulariteButs
      };
    }
  );

  return analyses.filter(Boolean);
}

// =====================================================
// PRONOSTICS BUTEURS, POINTS ET PASSEURS
// =====================================================

app.get("/api/pronostics/buteurs", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("goals");

    joueurs.sort(
      (a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee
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
      (a, b) => b.moyennePointsEstimee - a.moyennePointsEstimee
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
      (a, b) => b.moyennePassesEstimee - a.moyennePassesEstimee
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
        (a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee
      );

    res.json(defenseurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// PRONOSTIC INDIVIDUEL +1,5 BUT
// =====================================================

app.get("/api/pronostics/buteurs15", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("goals");

    const resultats = joueurs.map(player => {
      const prob2 =
        player.probabiliteBut2 ??
        probabilitePoisson(
          player.moyenneButsEstimee ?? player.moyenneButs10,
          2
        );

      return {
        ...player,
        probabiliteBut2: prob2,
        probabilite15: prob2
      };
    });

    resultats.sort(
      (a, b) => b.probabilite15 - a.probabilite15
    );

    res.json(resultats.slice(0, 40));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// CRÉATION DES DUOS ET TRIOS
// =====================================================

function creerCombinaisons(joueurs, taille) {
  const resultats = [];

  function construire(depart, choix) {
    if (choix.length === taille) {
      const sommeMoyennesEstimees = Number(
        choix.reduce(
          (sum, player) =>
            sum + Math.max(
              0,
              nombre(
                player.moyenneButsEstimee ??
                calculerMoyennePonderee(
                  player.stats5,
                  player.stats10,
                  "moyenneButs"
                )
              )
            ),
          0
        ).toFixed(3)
      );

      const probCumul2 = probabilitePoisson(sommeMoyennesEstimees, 2);
      const probCumul3 = probabilitePoisson(sommeMoyennesEstimees, 3);

      resultats.push({
        nom: choix.map(player => player.nom).join(" + "),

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
          moyenneButsEstimee: player.moyenneButsEstimee,

          stats5: player.stats5,
          stats10: player.stats10
        })),

        moyenneButs: Number(sommeMoyennesEstimees.toFixed(2)),
        moyenneButsCumuleeEstimee: sommeMoyennesEstimees,

        // Au moins 2 buts cumulés et au moins 3 buts cumulés (modèle de Poisson)
        probabiliteButs2: probCumul2,
        probabiliteButs3: probCumul3,
        probabilite15: probCumul2,
        probabilite25: probCumul3
      });

      return;
    }

    for (let i = depart; i < joueurs.length; i++) {
      construire(i + 1, [...choix, joueurs[i]]);
    }
  }

  construire(0, []);

  return resultats.sort(
    (a, b) => b.probabiliteButs2 - a.probabiliteButs2
  );
}

async function construireCombinaisons(taille) {
  const joueurs = await getJoueursDesMatchs("goals");
  const matchs = await getMatchsActifs();

  const resultats = [];

  for (const match of matchs) {
    const joueursDomicile = joueurs
      .filter(player => player.equipe === match.homeTeam)
      .sort(
        (a, b) =>
          (b.moyenneButsEstimee ?? b.moyenneButs10) -
          (a.moyenneButsEstimee ?? a.moyenneButs10)
      )
      .slice(0, 8);

    const joueursExterieur = joueurs
      .filter(player => player.equipe === match.awayTeam)
      .sort(
        (a, b) =>
          (b.moyenneButsEstimee ?? b.moyenneButs10) -
          (a.moyenneButsEstimee ?? a.moyenneButs10)
      )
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
      (a, b) => b.probabiliteButs2 - a.probabiliteButs2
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
// STATISTIQUES DES ÉQUIPES
// =====================================================

async function getStatsEquipe(equipe) {
  const maintenant = Date.now();
  const cache = cacheEquipes.get(equipe);

  if (
    cache &&
    maintenant - cache.date < DUREE_CACHE &&
    cache.data.statistiques10
  ) {
    return cache.data;
  }

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/club-schedule-season/${encodeURIComponent(equipe)}/${SAISON}`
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

  const resultat = {
    equipe,
    statistiques5: calculer(games.slice(0, 5)),
    statistiques10: calculer(games.slice(0, 10))
  };

  cacheEquipes.set(equipe, {
    date: maintenant,
    data: resultat
  });

  return resultat;
}

// =====================================================
// BUTS PAR ÉQUIPE : 5 ET 10 MATCHS
// =====================================================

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

    const resultats = await mapAvecLimite(
      equipes,
      6,
      async equipe => {
        try {
          return await getStatsEquipe(equipe);
        } catch (error) {
          return {
            equipe,
            statistiques5: null,
            statistiques10: null
          };
        }
      }
    );

    res.json(resultats.filter(Boolean));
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

    const resultats = await mapAvecLimite(
      matchs,
      6,
      async match => {
        try {
          const [domicile, exterieur] = await Promise.all([
            getStatsEquipe(match.homeTeam),
            getStatsEquipe(match.awayTeam)
          ]);

          if (
            !domicile.statistiques10 ||
            !exterieur.statistiques10
          ) {
            throw new Error(
              "Statistiques d'équipe indisponibles"
            );
          }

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
            butsAttendusDomicile +
            butsAttendusExterieur;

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
        } catch (error) {
          return {
            ...match,
            moyenneButsDomicile: null,
            moyenneButsExterieur: null,
            totalEstime: null
          };
        }
      }
    );

    res.json(resultats.filter(Boolean));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉMARRAGE
// =====================================================

app.listen(PORT, () => {
  console.log(
    `FlousFlous démarré sur le port ${PORT}`
  );
});
