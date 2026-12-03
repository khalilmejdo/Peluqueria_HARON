/**
 * Connexion du personnel.
 *
 * Un salon, deux ou trois comptes. La protection tient a trois choses :
 *   - le debit par adresse IP, qui arrete un robot ;
 *   - le verrouillage du compte apres plusieurs echecs, qui arrete le bourrage
 *     d'identifiants meme depuis mille adresses differentes ;
 *   - un temps de reponse identique pour un identifiant inconnu et un mot de
 *     passe faux, qui empeche de deviner quels comptes existent.
 */
import { Router } from '../http/router.js';
import { validate } from '../core/validate.js';
import { one, execute, transaction } from '../db/index.js';
import { config } from '../core/config.js';
import { log } from '../core/logger.js';
import { unauthorized, AppError, badRequest } from '../core/errors.js';
import { verifyPassword, hashPassword, needsRehash, DerivationImpossible, DUMMY_HASH, decrypt, hashToken } from '../core/crypto.js';
import { pasTotp } from '../core/totp.js';
import { PROFILES } from '../core/ratelimit.js';
import {
  SESSION_COOKIE, createSession, revokeSession, revokeAllUserSessions,
  makeCsrfToken, listActiveSessions,
} from '../core/session.js';
import { role as roleParCode } from '../core/roles.js';
import { t } from '../core/langue.js';
import { nomDuSalon, lireTous } from '../core/reglages.js';

export const authRoutes = new Router();

/**
 * Le meme refus pour un identifiant inconnu et pour un mot de passe faux.
 *
 * C'est une FONCTION, pas une constante de module : une constante serait
 * evaluee au chargement du fichier et figerait la phrase dans la langue du
 * demarrage. Un salon passe en francais aurait continue a refuser en espagnol
 * jusqu'au prochain redemarrage — sur l'ecran de connexion, c'est-a-dire le
 * premier ecran que voit le personnel.
 */
const refus = () => t('acces.identifiantsIncorrects');

function profil(user, csrfToken) {
  return {
    utilisateur: {
      id: user.id,
      identifiant: user.identifiant,
      nomComplet: user.nomComplet ?? user.nom_complet,
      role: user.role,
      roleLibelle: roleParCode(user.role)?.libelle ?? user.role,
      doitChangerMotDePasse: user.doitChangerMotDePasse ?? user.doit_changer_mot_de_passe ?? false,
    },
    csrfToken,
    /*
     * LA LONGUEUR MINIMALE VIENT DU SERVEUR, ET DE LUI SEUL.
     *
     * Elle etait ecrite « 12 » en dur a trois endroits du navigateur : le
     * `minlength` du champ, la phrase d'aide sous le champ, et l'invite de
     * reinitialisation. Un deploiement qui remonte PASSWORD_MIN_LENGTH les
     * aurait tous les trois laisses mentir, et le gerant aurait vu son mot de
     * passe refuse par un serveur qui demandait plus que ce que l'ecran annoncait.
     */
    motDePasseMin: config.security.passwordMinLength,
    // Le nom du salon, pour la barre de l'espace de gestion : il y etait ecrit
    // en dur, « Peluquería HARON », quel que soit le salon.
    salon: nomDuSalon(),
  };
}

/**
 * Connexion.
 *
 * `skipCsrf` : il n'y a pas encore de session, donc pas de jeton a verifier.
 * Le controle d'origine, lui, s'applique bien (voir server/index.js).
 */
authRoutes.post('/login', async (ctx) => {
  const data = validate(ctx.body, {
    identifiant: { type: 'string', required: true, max: 60, lower: true },
    motDePasse: { type: 'string', required: true, max: 200, trim: false },
    code: { type: 'string', max: 32 },
  });

  const ligne = await one(
    `SELECT id, identifiant, nom_complet, mot_de_passe_hash, role, actif,
            doit_changer_mot_de_passe, tentatives_echouees, verrouille_jusqu_a
       FROM utilisateurs WHERE identifiant_lower = $1`,
    [data.identifiant],
  );

  if (ligne?.verrouille_jusqu_a && new Date(ligne.verrouille_jusqu_a).getTime() > Date.now()) {
    const minutes = Math.ceil((new Date(ligne.verrouille_jusqu_a).getTime() - Date.now()) / 60000);
    throw new AppError(429, t('acces.compteBloque', { n: minutes }), { code: 'COMPTE_VERROUILLE' });
  }

  let correct = false;
  try {
    // Un identifiant inconnu coute le meme temps qu'un mot de passe faux :
    // sinon, la duree de la reponse dirait a l'attaquant quels comptes existent.
    correct = await verifyPassword(data.motDePasse, ligne?.mot_de_passe_hash || DUMMY_HASH);
  } catch (err) {
    if (err instanceof DerivationImpossible) {
      log.error('Verification du mot de passe impossible', { error: err.message });
      // Un incident machine n'est PAS une tentative ratee : ne pas verrouiller.
      throw new AppError(503, t('acces.serviceIndisponible'));
    }
    throw err;
  }

  if (!ligne || !correct) {
    if (ligne) await compterEchec(ligne);
    log.warn('Connexion refusee', { identifiant: data.identifiant, ip: ctx.ip });
    throw unauthorized(refus());
  }
  if (!ligne.actif) throw unauthorized(refus());

  const connexion = await transaction(async (tx) => {
    const actuel = await tx.one('SELECT * FROM utilisateurs WHERE id = $1 FOR UPDATE', [ligne.id]);
    if (!actuel?.actif || actuel.mot_de_passe_hash !== ligne.mot_de_passe_hash
      || (actuel.verrouille_jusqu_a && new Date(actuel.verrouille_jusqu_a).getTime() > Date.now())) {
      throw unauthorized(refus());
    }
    if (actuel.totp_secret) {
      if (!data.code) return { codeNecessaire: true };
      const secret = Buffer.from(decrypt(actuel.totp_secret) || '', 'base64');
      const pas = pasTotp(secret, data.code, actuel.totp_dernier_pas);
      const secours = /^[0-9a-f]{24}$/i.test(data.code) ? hashToken(data.code.toLowerCase()) : null;
      if (pas !== null) {
        await tx.execute('UPDATE utilisateurs SET totp_dernier_pas = $2 WHERE id = $1', [ligne.id, pas]);
      } else if (secours && actuel.totp_secours.includes(secours)) {
        await tx.execute('UPDATE utilisateurs SET totp_secours = array_remove(totp_secours, $2) WHERE id = $1', [ligne.id, secours]);
      } else {
        await compterEchec(ligne, tx);
        return { codeInvalide: true };
      }
    }
    await tx.execute(
      'UPDATE utilisateurs SET tentatives_echouees = 0, verrouille_jusqu_a = NULL, derniere_connexion_at = now() WHERE id = $1',
      [ligne.id],
    );
    if (needsRehash(actuel.mot_de_passe_hash)) {
      await tx.execute('UPDATE utilisateurs SET mot_de_passe_hash = $2 WHERE id = $1', [ligne.id, await hashPassword(data.motDePasse)]);
    }
    return { session: await createSession(ligne.id, { ip: ctx.ip, userAgent: ctx.userAgent, tx }), compte: actuel };
  });
  if (connexion.codeNecessaire) throw new AppError(422, t('acces.codeNecessaire'), { code: 'CODE_2FA_REQUIS' });
  if (connexion.codeInvalide) {
    throw new AppError(422, t('acces.codeInvalide'), { code: 'CODE_2FA_INVALIDE' });
  }
  const { session, compte } = connexion;

  ctx.setCookie(SESSION_COOKIE, session.token, { maxAge: Math.floor(config.security.sessionAbsoluteMs / 1000) });
  log.info('Connexion reussie', { identifiant: ligne.identifiant, ip: ctx.ip });
  await lireTous();
  ctx.ok(profil({
    id: ligne.id,
    identifiant: ligne.identifiant,
    nomComplet: ligne.nom_complet,
    role: compte.role,
    doitChangerMotDePasse: compte.doit_changer_mot_de_passe,
  }, session.csrfToken));
}, { public: true, skipCsrf: true, rateLimit: PROFILES.login });

/**
 * Un echec de plus, compte PAR LA BASE.
 *
 * L'ancien code ecrivait « valeur lue au debut de la requete + 1 » : dix
 * tentatives lancees au meme instant lisaient toutes 0 et ecrivaient toutes 1.
 * Chaque vague n'ajoutait qu'une unite, et le verrou « cinq essais » en
 * laissait passer cinquante par adresse. L'increment se fait desormais dans
 * l'UPDATE lui-meme, sous le verrou de ligne de PostgreSQL.
 */
async function compterEchec(ligne, tx = null) {
  const r = await (tx?.one ?? one)(
    `UPDATE utilisateurs
        SET tentatives_echouees = tentatives_echouees + 1,
            verrouille_jusqu_a = CASE WHEN tentatives_echouees + 1 >= $2
                                      THEN now() + make_interval(secs => $3)
                                      ELSE verrouille_jusqu_a END
      WHERE id = $1
  RETURNING tentatives_echouees`,
    [ligne.id, config.security.loginMaxAttempts, Math.round(config.security.loginLockoutMs / 1000)],
  );
  if (r && r.tentatives_echouees === config.security.loginMaxAttempts) {
    log.warn('Compte verrouille apres plusieurs echecs', { identifiant: ligne.identifiant, tentatives: r.tentatives_echouees });
  }
}

/** L'etat de la session courante : appele au chargement de l'espace de gestion. */
authRoutes.get('/session', async (ctx) => {
  // Le nom du salon voyage avec la session : on s assure qu il est lu.
  await lireTous();
  if (!ctx.user || !ctx.session) {
    ctx.ok({ utilisateur: null, csrfToken: null, motDePasseMin: config.security.passwordMinLength, salon: nomDuSalon() });
    return;
  }
  ctx.ok(profil(ctx.user, makeCsrfToken(ctx.session.id, ctx.session.csrfSecret)));
}, { public: true });

authRoutes.post('/logout', async (ctx) => {
  if (ctx.session) await revokeSession(ctx.session.id, t('trace.deconnexion'));
  ctx.clearCookie(SESSION_COOKIE);
  ctx.noContent();
}, { allowDuringPasswordChange: true });

/** Changement de mot de passe : toutes les autres sessions du compte tombent. */
authRoutes.post('/mot-de-passe', async (ctx) => {
  const data = validate(ctx.body, {
    actuel: { type: 'string', required: true, max: 200, trim: false },
    nouveau: { type: 'string', required: true, max: 200, trim: false },
  });

  if (data.nouveau.length < config.security.passwordMinLength) {
    throw badRequest(t('acces.motDePasseCourt', { min: config.security.passwordMinLength }),
      { fields: { nouveau: t('compte.minCaracteres', { min: config.security.passwordMinLength }) } });
  }
  if (data.nouveau === data.actuel) {
    throw badRequest(t('acces.motDePasseIdentique'), { fields: { nouveau: t('acces.motDePasseIdentiqueChamp') } });
  }

  const ligne = await one('SELECT mot_de_passe_hash FROM utilisateurs WHERE id = $1', [ctx.user.id]);
  if (!ligne || !(await verifyPassword(data.actuel, ligne.mot_de_passe_hash))) {
    throw unauthorized(t('acces.motDePasseActuelFaux'));
  }

  const hash = await hashPassword(data.nouveau);
  await execute(
    'UPDATE utilisateurs SET mot_de_passe_hash = $2, doit_changer_mot_de_passe = FALSE WHERE id = $1',
    [ctx.user.id, hash],
  );
  await revokeAllUserSessions(ctx.user.id, t('trace.motDePasseChange'), { exceptSessionId: ctx.session?.id ?? null });
  log.info('Mot de passe change', { identifiant: ctx.user.identifiant });
  ctx.ok({ ok: true });
}, { allowDuringPasswordChange: true, rateLimit: PROFILES.administration });

/** Les appareils actuellement connectes sur ce compte. */
authRoutes.get('/sessions', async (ctx) => {
  const lignes = await listActiveSessions(ctx.user.id);
  ctx.ok({
    items: lignes.map((s) => ({
      id: s.id,
      courante: s.id === ctx.session?.id,
      ip: s.ip,
      appareil: String(s.user_agent || '').slice(0, 120),
      depuis: s.created_at,
      vueA: s.last_seen_at,
      expireA: s.expires_at,
    })),
  });
});

authRoutes.post('/sessions/fermer-les-autres', async (ctx) => {
  const n = await revokeAllUserSessions(ctx.user.id, t('trace.deconnexionDemandee'), { exceptSessionId: ctx.session?.id ?? null });
  ctx.ok({ fermees: n });
}, { rateLimit: PROFILES.administration });
