Voici la version complète et corrigée de ton fichier server.js (à noter également la correction de Const en const en première ligne pour éviter une ReferenceError au démarrage).
const express = require("express");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");

const app = express();
const PORT = process.env.PORT || 3000;
const SAISON = "20262027";

// Support d'un chemin de stockage persistant configurable (ex. disque Render monté sur /var/data/flousflous)
const DATA_DIR = process.env.FLOUSFLOUS_DATA_DIR
  ? path.resolve(process.env.FLOUSFLOUS_DATA_DIR)
  : path.join(__dirname, "data");
const LEARNING_FILE = path.join(DATA_DIR, "flousflous_learning.json");
const BACKUP_FILE = path.join(DATA_DIR, "flousflous_learning.backup.json");

app.use(express.json());
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =====================================================
// CONFIGURATION, CACHE ET PERSISTANCE D'APPRENTISSAGE
// =====================================================

const DUREE_CACHE = 10 * 60 * 1000;
const DUREE_CACHE_ROSTER = 30 * 60 * 1000;
const DUREE_CACHE_BOXSCORE = 5 * 60 * 1000;

const cacheLogs = new Map();
const cacheEquipes = new Map();
const cacheLeaders = new Map();
const cacheRosters = new Map();
const cacheBoxscores = new Map();

const MARCHES_GERES = [
  "buteur_05",
  "buteur_15",
  "passeur_05",
  "passeur_15",
  "points_05",
  "points_15",
  "duo_buteurs",
  "trio_buteurs"
];

function creerEtatApprentissageInitial() {
  const biaisParMarche = {};
  const statsParMarche = {};

  for (const marche of MARCHES_GERES) {
    // Biais log-rate calibré progressivement sur les résultats réels validés
    biaisParMarche[marche] = 0;
    statsParMarche[marche] = {
      total: 0,
      reussites: 0,
      annulesOuAbsents: 0,
      sommeProbPredite: 0,
      sommeErreurSignee: 0,
      sommeErreurAbsolue: 0,
      sommeBrier: 0
    };
  }

  return {
    version: 2,
    misAJourLe: new Date().toISOString(),
    dernierEnregistrementAuto: null,
    derniereValidationAuto: null,
    poids: {
      forme: 0.34,
      saison: 0.24,
      regularite: 0.14,
      tirsEtToi: 0.16,
      matchup: 0.12
    },
    biaisParMarche,
    statsParMarche,
    pronostics: [],
    historiqueValidation: []
  };
}

let learningState = creerEtatApprentissageInitial();
let saveQueue = Promise.resolve();

async function lireFichierJsonSecurise(filePath) {
  const raw = await fsp.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

async function chargerApprentissage() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const base = creerEtatApprentissageInitial();

  let parsed = null;
  try {
    parsed = await lireFichierJsonSecurise(LEARNING_FILE);
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("Lecture principale apprentissage échouée, tentative backup :", err.message);
    }
    try {
      parsed = await lireFichierJsonSecurise(BACKUP_FILE);
      console.log("État d'apprentissage restauré depuis le fichier de sauvegarde.");
    } catch (backupErr) {
      if (backupErr.code !== "ENOENT") {
        console.warn("Lecture backup apprentissage échouée :", backupErr.message);
      }
      parsed = null;
    }
  }

  if (parsed && typeof parsed === "object") {
    learningState = {
      ...base,
      ...parsed,
      poids: { ...base.poids, ...(parsed.poids || {}) },
      biaisParMarche: { ...base.biaisParMarche, ...(parsed.biaisParMarche || {}) },
      statsParMarche: { ...base.statsParMarche, ...(parsed.statsParMarche || {}) },
      pronostics: Array.isArray(parsed.pronostics) ? parsed.pronostics : [],
      historiqueValidation: Array.isArray(parsed.historiqueValidation) ? parsed.historiqueValidation : []
    };

    for (const marche of MARCHES_GERES) {
      if (!learningState.statsParMarche[marche]) {
        learningState.statsParMarche[marche] = { ...base.statsParMarche[marche] };
      } else {
        learningState.statsParMarche[marche] = {
          ...base.statsParMarche[marche],
          ...learningState.statsParMarche[marche]
        };
      }
      if (typeof learningState.biaisParMarche[marche] !== "number" || !Number.isFinite(learningState.biaisParMarche[marche])) {
        learningState.biaisParMarche[marche] = 0;
      }
    }
  } else {
    learningState = creerEtatApprentissageInitial();
    await sauvegarderApprentissage();
  }
}

function sauvegarderApprentissage() {
  learningState.misAJourLe = new Date().toISOString();
  const snapshotJson = JSON.stringify(learningState, null, 2);

  saveQueue = saveQueue
    .then(async () => {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tmpPath = `${LEARNING_FILE}.${process.pid}.tmp`;
      await fsp.writeFile(tmpPath, snapshotJson, "utf8");

      // Copie de secours avant remplacement atomique
      try {
        await fsp.copyFile(LEARNING_FILE, BACKUP_FILE);
      } catch (_) {
        // Ignoré si le fichier principal n'existe pas encore
      }

      await fsp.rename(tmpPath, LEARNING_FILE);
    })
    .catch(err => {
      console.error("Erreur sauvegarde apprentissage :", err.message);
    });

  return saveQueue;
}

function sauvegarderApprentissageSynchroneSecours() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      `${LEARNING_FILE}.emergency.json`,
      JSON.stringify(learningState, null, 2),
      "utf8"
    );
  } catch (_) {
    // Ignoré lors de l'arrêt du processus
  }
}

process.on("SIGTERM", () => {
  sauvegarderApprentissageSynchroneSecours();
});
process.on("SIGINT", () => {
  sauvegarderApprentissageSynchroneSecours();
  process.exit(0);
});

// =====================================================
// OUTILS GÉNÉRAUX ET NORMALISATION NHL
// =====================================================

async function nhlFetch(url, timeoutMs = 15000) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "FlousFlous/3.1",
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    throw new Error(`Erreur NHL (${response.status}) sur ${url}`);
  }

  return response.json();
}

function valeurNom(value) {
  if (!value) return "";
  if (typeof value === "string") return value.trim();

  return String(
    value.default ||
    value.fr ||
    Object.values(value)[0] ||
    ""
  ).trim();
}

function nomJoueur(player) {
  if (!player || typeof player !== "object") return "";

  const complet =
    valeurNom(player.skaterFullName) ||
    valeurNom(player.playerName) ||
    valeurNom(player.fullName) ||
    valeurNom(player.name) ||
    "";

  if (complet) return complet;

  return [
    valeurNom(player.firstName),
    valeurNom(player.lastName)
  ].filter(Boolean).join(" ").trim();
}

function normaliserAbbrev(code) {
  if (!code) return "";
  const clean = String(code).toUpperCase().trim();
  const aliases = {
    MON: "MTL",
    LAK: "LA",
    TBL: "TB",
    NJD: "NJ",
    SJS: "SJ",
    VEG: "VGK",
    PHX: "ARI",
    UTA: "UTA"
  };
  return aliases[clean] || clean;
}

function abbrevEquipe(player) {
  if (!player || typeof player !== "object") return "";
  const value =
    player.teamAbbrevs ||
    player.teamAbbrev ||
    player.teamAbbreviation ||
    player.currentTeamAbbrev ||
    player.team?.abbrev ||
    "";

  if (Array.isArray(value)) {
    return normaliserAbbrev(value[value.length - 1] || value[0] || "");
  }

  const parts = String(value)
    .split(",")
    .map(s => normaliserAbbrev(s))
    .filter(Boolean);

  return parts[parts.length - 1] || "";
}

function photoJoueur(id, equipe) {
  const cleanTeam = normaliserAbbrev(equipe) || "NHL";
  return `https://assets.nhle.com/mugs/nhl/${SAISON}/${cleanTeam}/${encodeURIComponent(id)}.png`;
}

function nombre(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    if (/^\d{1,2}:\d{2}$/.test(value.trim())) {
      const [m, s] = value.trim().split(":").map(Number);
      return Number((m + s / 60).toFixed(2));
    }
    const cleaned = value.replace(",", ".").trim();
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function extraireMinutesGlace(game) {
  if (!game || typeof game !== "object") return 0;
  const raw =
    game.toi ??
    game.timeOnIce ??
    game.evenStrengthTimeOnIce ??
    game.powerPlayTimeOnIce ??
    0;
  return nombre(raw);
}

function moyenne(games, stat) {
  if (!Array.isArray(games) || !games.length) return 0;
  const somme = games.reduce((sum, game) => {
    if (stat === "toiMinutes") return sum + extraireMinutesGlace(game);
    return sum + nombre(game?.[stat]);
  }, 0);
  return somme / games.length;
}

function frequence(games, stat, seuil) {
  if (!Array.isArray(games) || !games.length) return 0;
  const reussites = games.filter(game => nombre(game?.[stat]) >= seuil).length;
  return Math.round((reussites / games.length) * 100);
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
// MODÈLES STATISTIQUES (POISSON + BINOMIAL NÉGATIF + CALIBRATION)
// =====================================================

function probabilitePoisson(moyenneEstimee, seuil) {
  const lambda = Math.max(0, nombre(moyenneEstimee));

  if (seuil <= 0) return 100;
  if (lambda <= 0) return 0;

  let cumul = 0;
  let terme = Math.exp(-lambda);
  cumul += terme;

  for (let i = 1; i < seuil; i++) {
    terme = (terme * lambda) / i;
    cumul += terme;
  }

  return Math.max(0, Math.min(100, Math.round((1 - cumul) * 100)));
}

function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7
  ];
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  z -= 1;
  let x = p[0];
  for (let i = 1; i < g + 2; i++) {
    x += p[i] / (z + i);
  }
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function probabiliteNegBin(moyenneEstimee, seuil, dispersionR = 3.5) {
  const mu = Math.max(0, nombre(moyenneEstimee));
  if (seuil <= 0) return 100;
  if (mu <= 0) return 0;

  const r = Math.max(0.4, nombre(dispersionR) || 3.5);
  let cumul = 0;

  for (let k = 0; k < seuil; k++) {
    const logPmk =
      logGamma(k + r) -
      logGamma(r) -
      logGamma(k + 1) +
      r * Math.log(r / (r + mu)) +
      k * Math.log(mu / (r + mu));
    cumul += Math.exp(logPmk);
  }

  return Math.max(0, Math.min(100, Math.round((1 - cumul) * 100)));
}

function probabiliteHybrideCalibree(moyenneEstimee, seuil, marche = null, dispersionR = 3.5) {
  const muBase = Math.max(0, nombre(moyenneEstimee));
  if (seuil <= 0) return 100;
  if (muBase <= 0) return 0;

  const biais = marche ? nombre(learningState.biaisParMarche[marche]) : 0;
  const muAjuste = Math.max(0.005, muBase * Math.exp(Math.max(-0.5, Math.min(0.5, biais))));

  const pNb = probabiliteNegBin(muAjuste, seuil, dispersionR);
  const pPois = probabilitePoisson(muAjuste, seuil);

  const hybride = Math.round(pNb * 0.65 + pPois * 0.35);
  return Math.max(0, Math.min(100, hybride));
}

// =====================================================
// STATISTIQUES JOUEURS ET ANALYSE MULTI-FACTEURS
// =====================================================

function statsJoueur(games, limite) {
  const derniers = Array.isArray(games) ? games.slice(0, limite) : [];

  const buts = derniers.reduce((sum, game) => sum + nombre(game.goals), 0);
  const passes = derniers.reduce((sum, game) => sum + nombre(game.assists), 0);
  const points = derniers.reduce((sum, game) => sum + nombre(game.points), 0);
  const tirs = derniers.reduce((sum, game) => sum + nombre(game.shots), 0);
  const toiMoyen = Number(moyenne(derniers, "toiMinutes").toFixed(1));

  return {
    matchs: derniers.length,
    buts,
    passes,
    points,
    tirs,
    toiMoyen,

    moyenneButs: Number(moyenne(derniers, "goals").toFixed(2)),
    moyennePasses: Number(moyenne(derniers, "assists").toFixed(2)),
    moyennePoints: Number(moyenne(derniers, "points").toFixed(2)),
    moyenneTirs: Number(moyenne(derniers, "shots").toFixed(2)),

    buteur15: frequence(derniers, "goals", 2),
    points15: frequence(derniers, "points", 2),
    passeur15: frequence(derniers, "assists", 2),

    matchsAvecBut: derniers.filter(game => nombre(game.goals) >= 1).length,
    matchsAvecPasse: derniers.filter(game => nombre(game.assists) >= 1).length,
    matchsAvecPoint: derniers.filter(game => nombre(game.points) >= 1).length,

    regulariteButs: frequence(derniers, "goals", 1),
    regularitePasses: frequence(derniers, "assists", 1),
    regularitePoints: frequence(derniers, "points", 1)
  };
}

function calculerFacteursContextuels({
  player,
  games,
  stats5,
  stats10,
  match,
  statsEquipeJoueur,
  statsEquipeAdverse
}) {
  const poids = learningState.poids;
  const gList = Array.isArray(games) ? games : [];
  const gpSaison = Math.max(1, gList.length);

  const butsTotauxSaison = gList.length
    ? gList.reduce((s, g) => s + nombre(g.goals), 0)
    : nombre(player?.butsSaison);
  const passesTotalesSaison = gList.length
    ? gList.reduce((s, g) => s + nombre(g.assists), 0)
    : nombre(player?.passesSaison);
  const pointsTotauxSaison = gList.length
    ? gList.reduce((s, g) => s + nombre(g.points), 0)
    : nombre(player?.pointsSaison);

  const saisonButsParMatch = butsTotauxSaison / gpSaison;
  const saisonPassesParMatch = passesTotalesSaison / gpSaison;
  const saisonPointsParMatch = pointsTotauxSaison / gpSaison;

  const formeButs = calculerMoyennePonderee(stats5, stats10, "moyenneButs");
  const formePasses = calculerMoyennePonderee(stats5, stats10, "moyennePasses");
  const formePoints = calculerMoyennePonderee(stats5, stats10, "moyennePoints");

  const regButsRate = nombre(stats10?.regulariteButs) / 100;
  const regPassesRate = nombre(stats10?.regularitePasses) / 100;
  const regPointsRate = nombre(stats10?.regularitePoints) / 100;

  const tirs10 = nombre(stats10?.moyenneTirs);
  const tirs5 = nombre(stats5?.moyenneTirs);
  const volumeTirs = tirs10 > 0 ? (tirs5 * 0.45 + tirs10 * 0.55) : 0;

  const toi5 = nombre(stats5?.toiMoyen);
  const toi10 = nombre(stats10?.toiMoyen);
  const toiRef = toi5 > 0 && toi10 > 0 ? toi5 * 0.4 + toi10 * 0.6 : (toi10 || toi5);
  const facteurToi = toiRef > 0
    ? Math.max(0.8, Math.min(1.25, 0.85 + toiRef / 55))
    : 1.0;

  const equipeJoueur = normaliserAbbrev(player?.equipe || player?.team);
  const estDomicile = match && normaliserAbbrev(match.homeTeam) === equipeJoueur;
  const bonusDomicile = match ? (estDomicile ? 1.04 : 0.965) : 1.0;

  const defAdverseMoy = nombre(statsEquipeAdverse?.statistiques10?.moyenneButsContre);
  const facteurDefense = defAdverseMoy > 0
    ? Math.max(0.75, Math.min(1.3, defAdverseMoy / 3.05))
    : 1.0;

  const offEquipeMoy = nombre(statsEquipeJoueur?.statistiques10?.moyenneButsPour);
  const facteurAttaqueEquipe = offEquipeMoy > 0
    ? Math.max(0.8, Math.min(1.25, offEquipeMoy / 3.05))
    : 1.0;

  const adversaireAbbrev = match
    ? (estDomicile ? normaliserAbbrev(match.awayTeam) : normaliserAbbrev(match.homeTeam))
    : "";

  const h2hGames = adversaireAbbrev
    ? gList.filter(g => {
        const opp = normaliserAbbrev(
          g.opponentAbbrev || g.opponent?.abbrev || g.oppAbbrev || ""
        );
        return opp === adversaireAbbrev;
      })
    : [];

  const h2hButsMoy = h2hGames.length ? moyenne(h2hGames, "goals") : null;
  const h2hPassesMoy = h2hGames.length ? moyenne(h2hGames, "assists") : null;
  const h2hPointsMoy = h2hGames.length ? moyenne(h2hGames, "points") : null;

  const tendanceButs = nombre(stats5?.moyenneButs) - nombre(stats10?.moyenneButs);
  const tendancePasses = nombre(stats5?.moyennePasses) - nombre(stats10?.moyennePasses);
  const tendancePoints = nombre(stats5?.moyennePoints) - nombre(stats10?.moyennePoints);

  const sommePoidsPrincipaux = Math.max(0.01, poids.forme + poids.saison);

  function combinerRate(forme, saison, regRate, tirsRate, h2hRate, mode) {
    const baseCombine =
      forme * (poids.forme / sommePoidsPrincipaux) +
      saison * (poids.saison / sommePoidsPrincipaux);

    const regRef = mode === "goals" ? regRate * 0.72 : mode === "assists" ? regRate * 0.85 : regRate * 1.15;
    const tirsRef = mode === "goals" ? volumeTirs * 0.105 : mode === "points" ? volumeTirs * 0.24 : volumeTirs * 0.14;

    let rate =
      baseCombine * 0.72 +
      regRef * Math.min(0.22, poids.regularite) +
      tirsRef * Math.min(0.18, poids.tirsEtToi);

    if (h2hRate !== null && h2hGames.length >= 2) {
      rate = rate * 0.85 + h2hRate * 0.15;
    }

    const matchupMult =
      bonusDomicile *
      Math.pow(facteurDefense, 0.55 + poids.matchup * 0.6) *
      Math.pow(facteurAttaqueEquipe, 0.35) *
      Math.pow(facteurToi, 0.65);

    return Number(Math.max(0.01, rate * matchupMult).toFixed(3));
  }

  const moyenneButsEstimee = combinerRate(formeButs, saisonButsParMatch, regButsRate, tirs10, h2hButsMoy, "goals");
  const moyennePassesEstimee = combinerRate(formePasses, saisonPassesParMatch, regPassesRate, tirs10, h2hPassesMoy, "assists");
  const moyennePointsEstimee = combinerRate(formePoints, saisonPointsParMatch, regPointsRate, tirs10, h2hPointsMoy, "points");

  return {
    moyenneButsEstimee,
    moyennePassesEstimee,
    moyennePointsEstimee,
    contexte: {
      estDomicile: match ? Boolean(estDomicile) : null,
      adversaire: adversaireAbbrev || null,
      matchsJouesSaison: gpSaison,
      saisonButsParMatch: Number(saisonButsParMatch.toFixed(2)),
      saisonPassesParMatch: Number(saisonPassesParMatch.toFixed(2)),
      saisonPointsParMatch: Number(saisonPointsParMatch.toFixed(2)),
      tendanceButs: Number(tendanceButs.toFixed(2)),
      tendancePasses: Number(tendancePasses.toFixed(2)),
      tendancePoints: Number(tendancePoints.toFixed(2)),
      facteurDefenseAdverse: Number(facteurDefense.toFixed(2)),
      facteurAttaqueEquipe: Number(facteurAttaqueEquipe.toFixed(2)),
      facteurToi: Number(facteurToi.toFixed(2)),
      h2h: {
        matchs: h2hGames.length,
        butsMoy: h2hButsMoy !== null ? Number(h2hButsMoy.toFixed(2)) : null,
        passesMoy: h2hPassesMoy !== null ? Number(h2hPassesMoy.toFixed(2)) : null,
        pointsMoy: h2hPointsMoy !== null ? Number(h2hPointsMoy.toFixed(2)) : null
      }
    }
  };
}

function calculerProbabilitesButs(stats5, stats10, moyenneOverride = null) {
  const moyenneButsEstimee = moyenneOverride !== null
    ? Number(nombre(moyenneOverride).toFixed(3))
    : calculerMoyennePonderee(stats5, stats10, "moyenneButs");

  return {
    moyenneButsEstimee,
    probabiliteBut1: probabiliteHybrideCalibree(moyenneButsEstimee, 1, "buteur_05", 3.2),
    probabiliteBut2: probabiliteHybrideCalibree(moyenneButsEstimee, 2, "buteur_15", 2.4)
  };
}

function calculerProbabilitesPasses(stats5, stats10, moyenneOverride = null) {
  const moyennePassesEstimee = moyenneOverride !== null
    ? Number(nombre(moyenneOverride).toFixed(3))
    : calculerMoyennePonderee(stats5, stats10, "moyennePasses");

  return {
    moyennePassesEstimee,
    probabilitePasse1: probabiliteHybrideCalibree(moyennePassesEstimee, 1, "passeur_05", 3.5),
    probabilitePasse2: probabiliteHybrideCalibree(moyennePassesEstimee, 2, "passeur_15", 2.6)
  };
}

function calculerProbabilitesPoints(stats5, stats10, moyenneOverride = null) {
  const moyennePointsEstimee = moyenneOverride !== null
    ? Number(nombre(moyenneOverride).toFixed(3))
    : calculerMoyennePonderee(stats5, stats10, "moyennePoints");

  return {
    moyennePointsEstimee,
    probabilitePoint1: probabiliteHybrideCalibree(moyennePointsEstimee, 1, "points_05", 4.0),
    probabilitePoint2: probabiliteHybrideCalibree(moyennePointsEstimee, 2, "points_15", 3.0)
  };
}

// =====================================================
// HISTORIQUES JOUEURS, ROSTERS, BLESSURES & CACHE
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
    .filter(game => game && game.gameDate)
    .sort((a, b) => String(b.gameDate).localeCompare(String(a.gameDate)));

  cacheLogs.set(id, {
    date: maintenant,
    games
  });

  return games;
}

function analyserDisponibiliteJoueur(rawPlayer, cleanTeam) {
  const id = rawPlayer.id || rawPlayer.playerId;
  const nom = nomJoueur(rawPlayer);
  const position = String(rawPlayer.positionCode || rawPlayer.position || "").toUpperCase();

  const statusRaw = String(
    rawPlayer.injuryStatus ||
    rawPlayer.status ||
    rawPlayer.rosterStatus ||
    rawPlayer.playerStatus ||
    ""
  ).trim();

  const descriptionRaw = String(
    rawPlayer.injuryDescription ||
    rawPlayer.injury ||
    rawPlayer.statusDescription ||
    ""
  ).trim();

  const statusUpper = statusRaw.toUpperCase();
  const estIndisponible = Boolean(descriptionRaw) || [
    "IR",
    "IR-LT",
    "LTIR",
    "INJURED",
    "INJURED RESERVE",
    "OUT",
    "DTD",
    "DAY-TO-DAY",
    "SUSPENDED",
    "NON-ROSTER"
  ].some(code => statusUpper === code || statusUpper.includes(code));

  return {
    id,
    playerId: id,
    nom,
    position,
    equipe: cleanTeam,
    disponible: !estIndisponible,
    statut: statusRaw || (estIndisponible ? "INDISPONIBLE" : "ACTIF"),
    blessure: descriptionRaw || (estIndisponible ? statusRaw : null)
  };
}

async function getRosterEquipe(equipe) {
  const cleanTeam = normaliserAbbrev(equipe);
  if (!cleanTeam) return { joueurs: [], blessures: [] };

  const maintenant = Date.now();
  const cache = cacheRosters.get(cleanTeam);
  if (cache && maintenant - cache.date < DUREE_CACHE_ROSTER) {
    return cache.data;
  }

  try {
    const data = await nhlFetch(
      `https://api-web.nhle.com/v1/roster/${encodeURIComponent(cleanTeam)}/current`
    );

    const groupes = [
      ...(data.forwards || []),
      ...(data.defensemen || []),
      ...(data.goalies || [])
    ];

    const joueurs = groupes
      .map(p => analyserDisponibiliteJoueur(p, cleanTeam))
      .filter(j => j.id && j.nom);

    const blessures = joueurs.filter(j => !j.disponible);

    const payload = { joueurs, blessures };
    cacheRosters.set(cleanTeam, { date: maintenant, data: payload });
    return payload;
  } catch (error) {
    return { joueurs: [], blessures: [] };
  }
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

  const facteurs = calculerFacteursContextuels({
    player: { id: playerId },
    games,
    stats5,
    stats10,
    match: null,
    statsEquipeJoueur: null,
    statsEquipeAdverse: null
  });

  const probButs = calculerProbabilitesButs(stats5, stats10, facteurs.moyenneButsEstimee);
  const probPasses = calculerProbabilitesPasses(stats5, stats10, facteurs.moyennePassesEstimee);
  const probPoints = calculerProbabilitesPoints(stats5, stats10, facteurs.moyennePointsEstimee);

  return {
    playerId,
    statistiques5: stats5,
    statistiques10: stats10,
    contexte: facteurs.contexte,
    estimations: {
      ...probButs,
      ...probPasses,
      ...probPoints
    },
    evolutionButs: games.slice(0, 10).reverse().map(game => ({
      date: game.gameDate,
      adversaire: normaliserAbbrev(game.opponentAbbrev || game.opponent?.abbrev || ""),
      buts: nombre(game.goals),
      passes: nombre(game.assists),
      points: nombre(game.points),
      tirs: nombre(game.shots)
    }))
  };
}

// =====================================================
// MATCHS NHL & FILTRAGE DES MATCHS NON COMMENCÉS
// =====================================================

function transformerMatch(game) {
  const home = game.homeTeam || {};
  const away = game.awayTeam || {};

  const homeAbbrev = normaliserAbbrev(home.abbrev || home.teamAbbrev || "");
  const awayAbbrev = normaliserAbbrev(away.abbrev || away.teamAbbrev || "");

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

    homeTeam: homeAbbrev,
    awayTeam: awayAbbrev,

    homeName:
      valeurNom(home.name) ||
      valeurNom(home.commonName) ||
      homeAbbrev,

    awayName:
      valeurNom(away.name) ||
      valeurNom(away.commonName) ||
      awayAbbrev,

    homeScore: nombre(home.score),
    awayScore: nombre(away.score),

    match: `${homeAbbrev || "?"} - ${awayAbbrev || "?"}`
  };
}

function estMatchDejaCommenceOuTermine(match) {
  const state = String(match?.gameState || "").toUpperCase().trim();
  const etatsNonDemarres = ["FUT", "PRE", "SCHEDULED", "TBD"];

  if (etatsNonDemarres.includes(state)) {
    const startMs = Date.parse(match.date || "");
    if (Number.isFinite(startMs) && startMs <= Date.now() + 60 * 1000) {
      return true;
    }
    return false;
  }

  return true;
}

async function getTousMatchsScoreSchedule() {
  const [scoreData, scheduleData] = await Promise.all([
    nhlFetch("https://api-web.nhle.com/v1/score/now").catch(() => ({})),
    nhlFetch("https://api-web.nhle.com/v1/schedule/now").catch(() => ({}))
  ]);

  const matchs = new Map();

  for (const game of scoreData.games || []) {
    const item = transformerMatch(game);
    if (item.gameId) {
      matchs.set(String(item.gameId), item);
    }
  }

  for (const week of scheduleData.gameWeek || []) {
    for (const game of week.games || []) {
      const item = transformerMatch(game);
      if (item.gameId && !matchs.has(String(item.gameId))) {
        matchs.set(String(item.gameId), item);
      }
    }
  }

  return [...matchs.values()].filter(m => m.homeTeam && m.awayTeam);
}

async function getMatchsActifs() {
  const tous = await getTousMatchsScoreSchedule();
  return tous.filter(match => !estMatchDejaCommenceOuTermine(match));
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
// STATISTIQUES DES ÉQUIPES
// =====================================================

async function getStatsEquipe(equipe) {
  const cleanTeam = normaliserAbbrev(equipe);
  if (!cleanTeam) {
    return {
      equipe: "",
      saison: SAISON,
      statistiques5: { matchs: 0, butsPour: 0, butsContre: 0, moyenneButsPour: 0, moyenneButsContre: 0 },
      statistiques10: { matchs: 0, butsPour: 0, butsContre: 0, moyenneButsPour: 0, moyenneButsContre: 0 }
    };
  }

  const maintenant = Date.now();
  const cache = cacheEquipes.get(cleanTeam);

  if (
    cache &&
    maintenant - cache.date < DUREE_CACHE &&
    cache.data?.statistiques10
  ) {
    return cache.data;
  }

  const data = await nhlFetch(
    `https://api-web.nhle.com/v1/club-schedule-season/${encodeURIComponent(cleanTeam)}/${SAISON}`
  );

  const games = (Array.isArray(data?.games) ? data.games : [])
    .filter(game =>
      ["FINAL", "OFF"].includes(String(game?.gameState || "").toUpperCase())
    )
    .sort((a, b) => String(b?.gameDate || "").localeCompare(String(a?.gameDate || "")));

  function calculer(liste) {
    let butsPour = 0;
    let butsContre = 0;

    for (const game of liste) {
      const domicile = game?.homeTeam || {};
      const exterieur = game?.awayTeam || {};

      const estDomicile = normaliserAbbrev(domicile.abbrev || domicile.teamAbbrev || "") === cleanTeam;
      const estExterieur = normaliserAbbrev(exterieur.abbrev || exterieur.teamAbbrev || "") === cleanTeam;

      if (!estDomicile && !estExterieur) continue;

      butsPour += nombre(estDomicile ? domicile.score : exterieur.score);
      butsContre += nombre(estDomicile ? exterieur.score : domicile.score);
    }

    const nb = liste.length;

    return {
      matchs: nb,
      butsPour,
      butsContre,
      moyenneButsPour: nb ? Number((butsPour / nb).toFixed(2)) : 0,
      moyenneButsContre: nb ? Number((butsContre / nb).toFixed(2)) : 0
    };
  }

  const statistiques5 = calculer(games.slice(0, 5));
  const statistiques10 = calculer(games.slice(0, 10));

  const payload = {
    equipe: cleanTeam,
    saison: SAISON,
    statistiques5,
    statistiques10
  };

  cacheEquipes.set(cleanTeam, {
    date: maintenant,
    data: payload
  });

  return payload;
}

// =====================================================
// ROUTES DE BASE
// =====================================================

app.get("/api/score", async (req, res) => {
  try {
    res.json(await nhlFetch("https://api-web.nhle.com/v1/score/now"));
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
// JOUEURS DES MATCHS À VENIR (VÉRIFICATION ÉQUIPE, MATCH & DISPONIBILITÉ)
// =====================================================

async function getJoueursDesMatchs(categorie = "goals") {
  const matchs = await getMatchsActifs();
  if (!matchs.length) return [];

  const equipesActives = new Set();
  const matchParEquipe = new Map();

  for (const match of matchs) {
    const h = normaliserAbbrev(match.homeTeam);
    const a = normaliserAbbrev(match.awayTeam);
    if (h) {
      equipesActives.add(h);
      matchParEquipe.set(h, match);
    }
    if (a) {
      equipesActives.add(a);
      matchParEquipe.set(a, match);
    }
  }

  const [listeButs, listePoints, listePasses] = await Promise.all([
    getLeaders("goals", 500).catch(() => []),
    getLeaders("points", 500).catch(() => []),
    getLeaders("assists", 500).catch(() => [])
  ]);

  const rostersEntries = await mapAvecLimite(
    [...equipesActives],
    6,
    async eq => [eq, await getRosterEquipe(eq)]
  );
  const rosterParEquipe = new Map(rostersEntries.filter(Boolean));
  const joueurRosterParId = new Map();

  for (const [eq, rosterInfo] of rosterParEquipe.entries()) {
    for (const j of rosterInfo.joueurs || []) {
      joueurRosterParId.set(String(j.id), j);
    }
  }

  const statsEquipeMap = new Map();
  await mapAvecLimite(
    [...equipesActives],
    6,
    async eq => {
      const st = await getStatsEquipe(eq).catch(() => null);
      if (st) statsEquipeMap.set(eq, st);
    }
  );

  const joueursParId = new Map();

  function integrerListe(liste, type) {
    for (const player of liste || []) {
      const id = player.id || player.playerId;
      if (!id) continue;
      const cle = String(id);

      const infoRoster = joueurRosterParId.get(cle);
      if (infoRoster && !infoRoster.disponible) {
        continue;
      }

      const equipeLeader = abbrevEquipe(player);
      const equipeRoster = infoRoster?.equipe || "";
      const equipe = equipeRoster || equipeLeader;

      if (!equipe || !equipesActives.has(equipe)) continue;
      if (equipeRoster && equipeLeader && equipeRoster !== equipeLeader) {
        continue;
      }

      const matchAssocie = matchParEquipe.get(equipe);
      if (!matchAssocie || estMatchDejaCommenceOuTermine(matchAssocie)) {
        continue;
      }

      if (!joueursParId.has(cle)) {
        const nom = infoRoster?.nom || nomJoueur(player);
        if (!nom) continue;

        joueursParId.set(cle, {
          id,
          playerId: id,
          nom,
          name: nom,
          equipe,
          team: equipe,
          position: infoRoster?.position || player.positionCode || player.position || "",
          butsSaison: 0,
          passesSaison: 0,
          pointsSaison: 0,
          tirsSaison: 0,
          disponible: true,
          statutDisponibilite: infoRoster?.statut || "ACTIF",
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

      if (type === "goals") joueur.butsSaison = Math.max(joueur.butsSaison, valeur);
      if (type === "assists") joueur.passesSaison = Math.max(joueur.passesSaison, valeur);
      if (type === "points") joueur.pointsSaison = Math.max(joueur.pointsSaison, valeur);

      if (!joueur.position) {
        joueur.position = infoRoster?.position || player.positionCode || player.position || "";
      }
    }
  }

  integrerListe(listeButs, "goals");
  integrerListe(listePoints, "points");
  integrerListe(listePasses, "assists");

  const joueurs = [...joueursParId.values()].filter(joueur => joueur.nom);
  const selection = [];

  for (const equipe of equipesActives) {
    const match = matchParEquipe.get(equipe);
    if (!match || estMatchDejaCommenceOuTermine(match)) continue;

    const joueursEquipe = joueurs
      .filter(player => normaliserAbbrev(player.equipe) === equipe)
      .sort((a, b) => {
        if (categorie === "assists") return b.passesSaison - a.passesSaison;
        if (categorie === "points") return b.pointsSaison - a.pointsSaison;
        return b.butsSaison - a.butsSaison;
      })
      .slice(0, 20);

    for (const player of joueursEquipe) {
      selection.push({
        ...player,
        match,
        gameId: match.gameId
      });
    }
  }

  const uniques = [
    ...new Map(selection.map(player => [String(player.id), player])).values()
  ];

  const analyses = await mapAvecLimite(
    uniques,
    6,
    async player => {
      const games = await getPlayerGames(player.id).catch(() => []);
      const stats5 = statsJoueur(games, 5);
      const stats10 = statsJoueur(games, 10);

      const match = player.match;
      const equipeJoueur = normaliserAbbrev(player.equipe);
      const adversaire = match
        ? (normaliserAbbrev(match.homeTeam) === equipeJoueur
            ? normaliserAbbrev(match.awayTeam)
            : normaliserAbbrev(match.homeTeam))
        : "";

      const statsEquipeJoueur = statsEquipeMap.get(equipeJoueur) || null;
      const statsEquipeAdverse = statsEquipeMap.get(adversaire) || null;

      const facteurs = calculerFacteursContextuels({
        player,
        games,
        stats5,
        stats10,
        match,
        statsEquipeJoueur,
        statsEquipeAdverse
      });

      const probabilitesButs = calculerProbabilitesButs(
        stats5,
        stats10,
        facteurs.moyenneButsEstimee
      );
      const probabilitesPasses = calculerProbabilitesPasses(
        stats5,
        stats10,
        facteurs.moyennePassesEstimee
      );
      const probabilitesPoints = calculerProbabilitesPoints(
        stats5,
        stats10,
        facteurs.moyennePointsEstimee
      );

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

        contexte: facteurs.contexte,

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
    joueurs.sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee);
    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/pronostics/points", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("points");
    joueurs.sort((a, b) => b.moyennePointsEstimee - a.moyennePointsEstimee);
    res.json(joueurs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/passeur", async (req, res) => {
  try {
    const joueurs = await getJoueursDesMatchs("assists");
    joueurs.sort((a, b) => b.moyennePassesEstimee - a.moyennePassesEstimee);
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
      .filter(player => String(player.position).toUpperCase() === "D")
      .sort((a, b) => b.moyenneButsEstimee - a.moyenneButsEstimee);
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
        probabiliteHybrideCalibree(
          player.moyenneButsEstimee ?? player.moyenneButs10,
          2,
          "buteur_15",
          2.4
        );

      return {
        ...player,
        probabiliteBut2: prob2,
        probabilite15: prob2
      };
    });

    resultats.sort((a, b) => b.probabilite15 - a.probabilite15);
    res.json(resultats.slice(0, 40));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// CRÉATION DES DUOS ET TRIOS (MÊME MATCH, SANS DOUBLONS)
// =====================================================

function creerCombinaisons(joueurs, taille, matchRef) {
  const resultats = [];
  const marcheCombinaison = taille === 2 ? "duo_buteurs" : "trio_buteurs";

  const joueursFiltres = [];
  const idsVus = new Set();

  for (const j of joueurs || []) {
    const idStr = String(j.id ?? j.playerId ?? "");
    if (!idStr || idsVus.has(idStr)) continue;

    const eqJoueur = normaliserAbbrev(j.equipe || j.team);
    const estDuMatch =
      matchRef &&
      (eqJoueur === normaliserAbbrev(matchRef.homeTeam) ||
        eqJoueur === normaliserAbbrev(matchRef.awayTeam));

    if (!estDuMatch) continue;
    idsVus.add(idStr);
    joueursFiltres.push(j);
  }

  function construire(depart, choix) {
    if (choix.length === taille) {
      const sommeMoyennesEstimees = Number(
        choix.reduce(
          (sum, player) =>
            sum +
            Math.max(
              0,
              nombre(
                player.moyenneButsEstimee ??
                  calculerMoyennePonderee(player.stats5, player.stats10, "moyenneButs")
              )
            ),
          0
        ).toFixed(3)
      );

      const facteurCorrelation = taille === 2 ? 0.94 : 0.9;
      const lambdaEffectif = Number((sommeMoyennesEstimees * facteurCorrelation).toFixed(3));

      const probCumul2 = probabiliteHybrideCalibree(lambdaEffectif, 2, "duo_buteurs", 4.0);
      const probCumul3 = probabiliteHybrideCalibree(lambdaEffectif, 3, "trio_buteurs", 3.5);

      resultats.push({
        nom: choix.map(player => player.nom).join(" + "),
        gameId: matchRef.gameId,
        match: matchRef,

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

        probabiliteButs2: probCumul2,
        probabiliteButs3: probCumul3,
        probabilite15: probCumul2,
        probabilite25: probCumul3,
        probabiliteCible: taille === 3 ? probCumul3 : probCumul2,
        marche: marcheCombinaison
      });

      return;
    }

    for (let i = depart; i < joueursFiltres.length; i++) {
      construire(i + 1, [...choix, joueursFiltres[i]]);
    }
  }

  construire(0, []);

  return resultats.sort((a, b) => {
    const cleA = taille === 3 ? a.probabiliteButs3 : a.probabiliteButs2;
    const cleB = taille === 3 ? b.probabiliteButs3 : b.probabiliteButs2;
    return cleB - cleA;
  });
}

async function construireCombinaisons(taille) {
  const joueurs = await getJoueursDesMatchs("goals");
  const matchs = await getMatchsActifs();

  const resultats = [];
  const clesCombinaisonsVues = new Set();

  for (const match of matchs) {
    if (estMatchDejaCommenceOuTermine(match)) continue;

    const homeAbbrev = normaliserAbbrev(match.homeTeam);
    const awayAbbrev = normaliserAbbrev(match.awayTeam);

    const joueursDomicile = joueurs
      .filter(player => normaliserAbbrev(player.equipe) === homeAbbrev)
      .sort(
        (a, b) =>
          nombre(b.moyenneButsEstimee ?? b.moyenneButs10) -
          nombre(a.moyenneButsEstimee ?? a.moyenneButs10)
      )
      .slice(0, 6);

    const joueursExterieur = joueurs
      .filter(player => normaliserAbbrev(player.equipe) === awayAbbrev)
      .sort(
        (a, b) =>
          nombre(b.moyenneButsEstimee ?? b.moyenneButs10) -
          nombre(a.moyenneButsEstimee ?? a.moyenneButs10)
      )
      .slice(0, 6);

    const joueursMatch = [...joueursDomicile, ...joueursExterieur];
    if (joueursMatch.length < taille) continue;

    const combinaisons = creerCombinaisons(joueursMatch, taille, match);

    for (const comb of combinaisons) {
      const idsTries = comb.joueurs
        .map(j => String(j.id))
        .sort()
        .join("_");
      const cleUnique = `${match.gameId || match.match}__${taille}__${idsTries}`;

      if (!clesCombinaisonsVues.has(cleUnique)) {
        clesCombinaisonsVues.add(cleUnique);
        resultats.push(comb);
      }
    }
  }

  return resultats
    .sort((a, b) => {
      const cleA = taille === 3 ? a.probabiliteButs3 : a.probabiliteButs2;
      const cleB = taille === 3 ? b.probabiliteButs3 : b.probabiliteButs2;
      return cleB - cleA;
    })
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

app.get("/api/equipe/:equipe", async (req, res) => {
  try {
    res.json(await getStatsEquipe(req.params.equipe));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DÉMARRAGE DU SERVEUR
// =====================================================

async function demarrerServeur() {
  await chargerApprentissage();
  app.listen(PORT, () => {
    console.log(`Serveur FlousFlous démarré sur le port ${PORT}`);
  });
}

demarrerServeur();

