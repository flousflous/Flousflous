// =====================================================
// STATISTIQUES DES ÉQUIPES
// =====================================================

async function getStatsEquipe(equipe) {
  const cleanTeam = normaliserAbbrev(equipe);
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

  const games = (data.games || [])
    .filter(game =>
      ["FINAL", "OFF"].includes(String(game.gameState).toUpperCase())
    )
    .sort((a, b) => String(b.gameDate).localeCompare(String(a.gameDate)));

  function calculer(liste) {
    let butsPour = 0;
    let butsContre = 0;

    for (const game of liste) {
      const domicile = game.homeTeam || {};
      const exterieur = game.awayTeam || {};

      const estDomicile = normaliserAbbrev(domicile.abbrev) === cleanTeam;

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
