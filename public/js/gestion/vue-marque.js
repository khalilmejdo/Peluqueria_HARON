/**
 * LA MARQUE — l'ecran de l'administrateur de la plateforme.
 *
 * C'est ici qu'une meme application devient LE salon d'un client : son nom,
 * son activite, son logo, sa palette, ses lettres, ses formes. Le gerant du
 * salon ne voit pas cet onglet ; il regle sa journee, pas son identite.
 *
 * L'apercu montre les choix du formulaire via les composants de la vitrine.
 * « Enregistrer » applique
 * tout d'un coup, puis recharge la page — la marque change tous les ecrans, y
 * compris ceux que le serveur a rendus.
 */
import { api, ErreurApi } from './api.js';
import { el, remplacer, annoncer } from './dom.js';
import { t } from '../langue.js';

/** Les polices de chaque typographie (les memes que server/core/theme.js). */
const POLICES = {
  CLASSIQUE: { titre: "'Cormorant Garamond', Georgia, serif", ui: "'Manrope', system-ui, sans-serif", casse: 'none', espacement: '0.005em', poids: '500' },
  PRESTIGE: { titre: "'Marcellus', Georgia, serif", ui: "'Jost', system-ui, sans-serif", casse: 'none', espacement: '0.04em', poids: '400' },
  MODERNE: { titre: "'Jost', system-ui, sans-serif", ui: "'Jost', system-ui, sans-serif", casse: 'uppercase', espacement: '0.14em', poids: '300' },
  COUTURE: { titre: "'Cormorant Garamond', Georgia, serif", ui: "'Manrope', system-ui, sans-serif", casse: 'none', espacement: '0em', poids: '500' },
  DOUCE: { titre: "'Jost', system-ui, sans-serif", ui: "'Manrope', system-ui, sans-serif", casse: 'none', espacement: '-0.02em', poids: '500' },
};
const RAYONS = { NETS: ['0px', '2px'], DOUX: ['8px', '14px'], ARRONDIS: ['999px', '22px'] };

export async function vueMarque(conteneur) {
  const donnees = await api.get('/api/marque');
  const valeurs = { ...donnees.valeurs };
  const regle = (cle) => donnees.catalogue.find((r) => r.cle === cle);
  const alerte = el('p.alerte.alerte--refus', { role: 'alert', hidden: true });

  const cadre = el('iframe.marque__cadre', {
    title: t('marque.apercu.titre'), sandbox: 'allow-same-origin',
  });
  const mobile = el('button.bouton.bouton--discret', { type: 'button', texte: t('marque.apercu.mobile'), 'aria-pressed': 'false' });
  const ordinateur = el('button.bouton.bouton--discret', { type: 'button', texte: t('marque.apercu.ordinateur'), 'aria-pressed': 'true' });
  const apercu = el('dialog.marque__dialog', { 'aria-label': t('marque.apercu.titre') },
    el('div.marque__outils', ordinateur, mobile,
      el('button.bouton.bouton--discret', { type: 'button', texte: t('commun.fermer'), surClick: () => apercu.close() })),
    cadre);
  function modeApercu(estMobile) {
    cadre.classList.toggle('marque__cadre--mobile', estMobile);
    mobile.setAttribute('aria-pressed', String(estMobile));
    ordinateur.setAttribute('aria-pressed', String(!estMobile));
  }
  mobile.addEventListener('click', () => modeApercu(true));
  ordinateur.addEventListener('click', () => modeApercu(false));
  const ouvrirApercu = () => {
    const params = new URLSearchParams(Object.entries(valeurs));
    cadre.src = '/api/marque/apercu?' + params;
    apercu.showModal();
  };
  apercu.addEventListener('close', () => cadre.removeAttribute('src'));

  /* ---------------- les champs ---------------- */

  const champTexte = (cle, { max = null } = {}) => {
    const r = regle(cle);
    const entree = el('input', { type: 'text', id: 'm-' + cle, value: valeurs[cle] ?? '', maxlength: max || r.maxLongueur || null });
    entree.addEventListener('input', () => { valeurs[cle] = entree.value; });
    return el('div.champ', el('label', { for: 'm-' + cle, texte: r.libelle }), entree,
      r.aide ? el('p.champ__aide', { texte: r.aide }) : null);
  };

  const champChoix = (cle, { surChangement = null } = {}) => {
    const r = regle(cle);
    const select = el('select', { id: 'm-' + cle },
      r.options.map((o) => el('option', { value: o.valeur, texte: o.libelle, selected: valeurs[cle] === o.valeur })));
    select.addEventListener('change', () => {
      valeurs[cle] = select.value;
      surChangement?.(select.value);
      });
    return el('div.champ', el('label', { for: 'm-' + cle, texte: r.libelle }), select,
      r.aide ? el('p.champ__aide', { texte: r.aide }) : null);
  };

  /** Des cartes a choisir : une seule cochee, comme des boutons radio. */
  const cartesAChoisir = (cle, rendreCarte) => {
    const r = regle(cle);
    const groupe = el('div.choix-marque', { role: 'radiogroup', 'aria-label': r.libelle });
    const peindre = () => remplacer(groupe, r.options.map((o) => {
      const carte = el('button.choix-marque__carte', {
        type: 'button', role: 'radio', 'aria-checked': valeurs[cle] === o.valeur ? 'true' : 'false',
        surClick: () => { valeurs[cle] = o.valeur; peindre(); surPalette(); },
      }, rendreCarte(o), el('span.choix-marque__nom', { texte: o.libelle.split(' — ')[0] }));
      return carte;
    }));
    peindre();
    return { noeud: el('div.champ', el('p.etiquette', { texte: r.libelle }), groupe, r.aide ? el('p.champ__aide', { texte: r.aide }) : null), peindre };
  };

  const pastille = (couleur) => {
    const p = el('span.nuancier__pastille');
    p.style.setProperty('background', couleur);
    return p;
  };

  const palettes = cartesAChoisir('marque.palette', (o) => {
    const p = donnees.palettes.find((x) => x.cle === o.valeur);
    if (!p) return el('span.nuancier.nuancier--perso', pastille(valeurs['marque.couleurFond']), pastille(valeurs['marque.couleurAccent']));
    const n = el('span.nuancier', pastille(p.surface), pastille(p.accent), pastille(p.texte));
    n.style.setProperty('background', p.fond);
    return n;
  });

  const couleur = (cle) => {
    const r = regle(cle);
    const entree = el('input', { type: 'color', id: 'm-' + cle, value: valeurs[cle] });
    entree.addEventListener('input', () => { valeurs[cle] = entree.value; palettes.peindre(); });
    return el('div.champ.champ--couleur', el('label', { for: 'm-' + cle, texte: r.libelle }), entree,
      r.aide ? el('p.champ__aide', { texte: r.aide }) : null);
  };
  const couleurs = el('div.marque__couleurs', couleur('marque.couleurFond'), couleur('marque.couleurAccent'));
  function surPalette() {
    couleurs.hidden = valeurs['marque.palette'] !== 'PERSO';
  }

  const typographies = cartesAChoisir('marque.typographie', (o) => {
    const e = el('span.echantillon', { texte: 'Aa' });
    const typo = POLICES[o.valeur] || POLICES.CLASSIQUE;
    e.style.setProperty('font-family', typo.titre);
    e.style.setProperty('text-transform', typo.casse);
    e.style.setProperty('font-weight', typo.poids);
    return e;
  });

  const angles = cartesAChoisir('marque.angles', (o) => {
    const e = el('span.forme');
    e.style.setProperty('border-radius', (RAYONS[o.valeur] || RAYONS.NETS)[1]);
    return e;
  });

  /** La composition de l'accueil, dessinee en miniature. */
  const accueils = cartesAChoisir('marque.accueil', (o) => (o.valeur === 'IMAGES'
    ? el('span.maquette.maquette--images', el('span.maquette__texte'), el('span.maquette__photo'), el('span.maquette__photo'))
    : o.valeur === 'FICHE'
      ? el('span.maquette.maquette--fiche', el('span.maquette__bande'), el('span.maquette__texte'), el('span.maquette__colonne'))
      : el('span.maquette', el('span.maquette__texte'))));

  function appliquerStyle(style) {
    for (const cle of ['palette', 'typographie', 'angles', 'accueil']) {
      valeurs['marque.' + cle] = style[cle];
    }
    for (const groupe of [accueils, palettes, typographies, angles]) groupe.peindre();
    surPalette();
  }

  const modeles = el('div.choix-marque', ...Object.entries(donnees.modeles).map(([cle, style]) => {
    const palette = donnees.palettes.find((p) => p.cle === style.palette);
    const couleurs = el('span.nuancier', { 'aria-hidden': 'true' });
    couleurs.style.backgroundColor = palette.fond;
    for (const couleur of [palette.surface, palette.accent, palette.texte]) {
      const pastille = el('span.nuancier__pastille');
      pastille.style.backgroundColor = couleur;
      couleurs.append(pastille);
    }
    const libelle = regle('marque.palette').options.find((o) => o.valeur === cle)?.libelle || cle;
    return el('button.choix-marque__carte', { type: 'button', surClick: () => {
      appliquerStyle(style);
      annoncer(libelle);
    } }, couleurs, el('strong', { texte: libelle }));
  }));

  /** Un nombre entier (l'indicatif du pays). */
  const champNombre = (cle) => {
    const r = regle(cle);
    const entree = el('input', { type: 'number', inputmode: 'numeric', id: 'm-' + cle, value: valeurs[cle] ?? '', min: r.min ?? null, max: r.max ?? null, step: 1 });
    entree.addEventListener('input', () => { valeurs[cle] = entree.value === '' ? '' : Number(entree.value); });
    return el('div.champ', el('label', { for: 'm-' + cle, texte: r.libelle }), entree,
      r.aide ? el('p.champ__aide', { texte: r.aide }) : null);
  };

  /* ---------------- le logo ---------------- */

  const zoneLogo = el('div.logo-marque');
  const peindreLogo = (logo) => remplacer(zoneLogo,
    logo
      ? el('img.logo-marque__image', { src: logo.src, alt: t('marque.logo.alt') })
      : el('p.texte-doux', { texte: t('marque.logo.aucun') }),
    el('div.logo-marque__actions',
      (() => {
        const fichier = el('input.visuellement-cache', { type: 'file', accept: 'image/png,image/jpeg,image/webp', id: 'm-logo' });
        fichier.addEventListener('change', async () => {
          if (!fichier.files[0]) return;
          alerte.hidden = true;
          try {
            peindreLogo(await api.envoyerFichier('/api/marque/logo', fichier.files[0]));
            annoncer(t('marque.logo.pose'));
          } catch (err) {
            alerte.textContent = err instanceof ErreurApi ? err.message : t('marque.echec');
            alerte.hidden = false;
          }
        });
        return [fichier, el('label.bouton.bouton--discret.bouton--petit', { for: 'm-logo', texte: t(logo ? 'marque.logo.remplacer' : 'marque.logo.choisir') })];
      })(),
      logo
        ? el('button.bouton.bouton--lien.bouton--danger', {
          type: 'button',
          texte: t('marque.logo.retirer'),
          surClick: async () => {
            await api.supprimer('/api/marque/logo').catch(() => {});
            peindreLogo(null);
          },
        })
        : null),
    el('p.champ__aide', { texte: t('marque.logo.aide') }));
  peindreLogo(donnees.logo);

  /* ---------------- enregistrer ---------------- */

  const enregistrer = el('button.bouton.bouton--principal', { type: 'submit', texte: t('marque.enregistrer') });
  const formulaire = el('form.marque__formulaire', {
    surSubmit: async (evenement) => {
      evenement.preventDefault();
      alerte.hidden = true;
      enregistrer.disabled = true;
      try {
        await api.put('/api/reglages', { valeurs });
        annoncer(t('marque.enregistree'));
        // La marque change TOUT, y compris ce que le serveur a rendu : on recharge.
        window.location.reload();
      } catch (err) {
        alerte.textContent = err instanceof ErreurApi ? err.message : t('marque.echec');
        alerte.hidden = false;
        enregistrer.disabled = false;
      }
    },
  },
  el('section.carte',
    el('h2.reglages__titre', { texte: t('marque.section.identite') }),
    champTexte('salon.nom'),
    champChoix('marque.activite', {
      // Changer d'activite PROPOSE son style ; on peut ensuite tout retoucher.
      surChangement: (activite) => {
        const style = donnees.styleDeLActivite[activite];
        if (!style) return;
        appliquerStyle(style);
      },
    }),
    el('div.marque__duo', champChoix('salon.idioma'), champChoix('salon.moneda')),
    champTexte('marque.monogramme', { max: 3 }),
    el('div.champ', el('p.etiquette', { texte: t('marque.logo.titre') }), zoneLogo)),
  el('section.carte',
    el('h2.reglages__titre', { texte: t('marque.section.style') }),
    el('p.etiquette', { texte: t('marque.modeles') }),
    modeles,
    el('button.bouton.bouton--discret', { type: 'button', texte: t('marque.apercu.ouvrir'), surClick: ouvrirApercu }),
    palettes.noeud,
    couleurs,
    typographies.noeud,
    angles.noeud,
    accueils.noeud),
  el('section.carte',
    el('h2.reglages__titre', { texte: t('marque.section.pays') }),
    el('div.marque__duo', champChoix('pays.fuseau'), champNombre('pays.indicatif'))),
  donnees.historique.length ? el('section.carte',
    el('h2.reglages__titre', { texte: t('marque.historique') }),
    el('ul', ...donnees.historique.filter((v) => v.par).map((v) => el('li', {
      texte: new Date(v.date).toLocaleString(document.documentElement.lang) + ' · ' + v.par + ' · ' + v.publie['marque.palette'],
    }))),
    el('button.bouton.bouton--discret', { type: 'button', texte: t('marque.retour'), surClick: async () => {
      if (!window.confirm(t('marque.retourConfirmer'))) return;
      try {
        await api.post('/api/marque/restaurer-style', { id: Number(donnees.historique[0].id) });
        window.location.reload();
      } catch (err) {
        alerte.textContent = err.message;
        alerte.hidden = false;
      }
    } })) : null,
  alerte,
  el('div.marque__pied', enregistrer, el('p.texte-doux', { texte: t('marque.noteRechargement') })));

  surPalette();

  remplacer(conteneur,
    el('div.enveloppe.marque',
      el('header.vue__tete',
        el('h1.titre-page', { texte: t('marque.titre') }),
        el('p.texte-doux', { texte: t('marque.intro') })),
      formulaire, apercu));
}
