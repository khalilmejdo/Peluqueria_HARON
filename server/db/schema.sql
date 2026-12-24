-- =====================================================================
--  Peluqueria HARON - schema PostgreSQL
--
--  Ce fichier est REJOUE A CHAQUE DEMARRAGE : tout y est idempotent
--  (CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE).
--
--  La base garde les invariants que le code ne doit jamais pouvoir violer,
--  meme si deux gestes se croisent a la milliseconde :
--
--    1. deux clients ne peuvent pas occuper la meme position dans la file
--       d'une meme journee          -> index unique (jour, rang)
--    2. deux clients ne peuvent pas porter le meme numero dans la journee
--                                   -> index unique (jour, numero)
--    3. un fauteuil ne sert qu'un client a la fois
--                                   -> index unique partiel (jour, poste_id)
--    4. un ticket d'une journee close ne bouge plus
--                                   -> declencheur, erreur HR001
--    5. deux liens de suivi ne peuvent pas se confondre
--                                   -> index unique sur le condensat du jeton
--    6. la fiche de prix ne peut pas porter deux fois la meme prestation
--                                   -> index unique (nombre_lower)
-- =====================================================================

SET client_min_messages = warning;

-- ---------------------------------------------------------------------
--  Metadonnees applicatives
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_meta (
  key         text PRIMARY KEY,
  value       text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
--  Personnel
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS utilisateurs (
  id                        uuid PRIMARY KEY,
  identifiant               text NOT NULL,
  identifiant_lower         text NOT NULL,
  nom_complet               text NOT NULL,
  mot_de_passe_hash         text NOT NULL,
  role                      text NOT NULL,
  actif                     boolean NOT NULL DEFAULT TRUE,
  doit_changer_mot_de_passe boolean NOT NULL DEFAULT FALSE,
  tentatives_echouees       integer NOT NULL DEFAULT 0,
  verrouille_jusqu_a        timestamptz,
  derniere_connexion_at     timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- Trois roles. SUPERADMIN est le compte de l'EDITEUR de l'application (celui
-- qui l'installe et la vend a plusieurs salons) : il fait tout ce que fait le
-- gerant, et il est seul a pouvoir changer la MARQUE (nom, couleurs, logo,
-- activite, langue, monnaie).
--
-- La contrainte est refaite si elle ne connait pas encore SUPERADMIN : une base
-- d'avant ce role porte l'ancienne liste, et « ajouter si absente » ne la
-- mettrait jamais a jour.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'utilisateurs_role_admis'
             AND pg_get_constraintdef(oid) NOT LIKE '%SUPERADMIN%') THEN
    ALTER TABLE utilisateurs DROP CONSTRAINT utilisateurs_role_admis;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'utilisateurs_role_admis') THEN
    ALTER TABLE utilisateurs ADD CONSTRAINT utilisateurs_role_admis
      CHECK (role IN ('COIFFEUR', 'GERANT', 'SUPERADMIN'));
  END IF;
END $$;

ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS totp_secret text;
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS totp_dernier_pas bigint NOT NULL DEFAULT -1;
ALTER TABLE utilisateurs ADD COLUMN IF NOT EXISTS totp_secours text[] NOT NULL DEFAULT '{}';

CREATE UNIQUE INDEX IF NOT EXISTS utilisateurs_identifiant_unique ON utilisateurs (identifiant_lower);

-- ---------------------------------------------------------------------
--  Sessions du personnel
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id              uuid PRIMARY KEY,
  utilisateur_id  uuid NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
  token_hash      text NOT NULL,
  csrf_secret     text NOT NULL,
  ip              text,
  user_agent      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text
);

CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_unique ON sessions (token_hash);
CREATE INDEX IF NOT EXISTS sessions_utilisateur ON sessions (utilisateur_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS sessions_expiration ON sessions (expires_at);

-- ---------------------------------------------------------------------
--  Reglages du salon (cle / valeur, catalogue declare dans core/reglages.js)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reglages (
  cle         text PRIMARY KEY,
  valeur      text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES utilisateurs(id) ON DELETE SET NULL
);

-- ---------------------------------------------------------------------
--  Historique des styles publies
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS marque_versions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  precedent   jsonb NOT NULL,
  publie      jsonb NOT NULL,
  date        timestamptz NOT NULL DEFAULT now(),
  par         uuid REFERENCES utilisateurs(id) ON DELETE SET NULL
);

-- ---------------------------------------------------------------------
--  Journees
--
--  Une ligne par journee d'ouverture. Elle porte les compteurs de la
--  journee : c'est la ligne qu'on VERROUILLE (SELECT ... FOR UPDATE) pour
--  attribuer un numero et un rang, ce qui serialise proprement deux prises
--  de tour simultanees sans verrouiller toute la table des tickets.
--
--  La duree moyenne d'une coupe y est figee a l'ouverture : les statistiques
--  d'une journee passee gardent le reglage qui etait celui du jour.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS journees (
  jour                   date PRIMARY KEY,
  ouverte                boolean NOT NULL DEFAULT TRUE,
  dernier_numero         integer NOT NULL DEFAULT 0,
  dernier_rang           integer NOT NULL DEFAULT 0,
  duree_moyenne_minutes  integer NOT NULL DEFAULT 20,
  ouverte_at             timestamptz NOT NULL DEFAULT now(),
  close_at               timestamptz,
  close_par              text
);

DO $$ BEGIN
  ALTER TABLE journees ADD CONSTRAINT journees_compteurs_positifs
    CHECK (dernier_numero >= 0 AND dernier_rang >= 0 AND duree_moyenne_minutes BETWEEN 1 AND 240);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS journees_ouvertes ON journees (jour) WHERE ouverte;

-- ---------------------------------------------------------------------
--  Fauteuils
--
--  Le salon en a un, deux ou cinq. Chaque fauteuil sert UN client a la
--  fois ; la file, elle, reste unique et commune a tous. C'est ce qui
--  distingue cette application d'un systeme de rendez-vous : le client
--  prend un tour, pas un fauteuil.
--
--  Un fauteuil desactive ne peut plus recevoir de client, mais son
--  historique reste : « qui a servi qui » se lit encore dans les tickets.
--  C'est pourquoi on desactive plutot que de supprimer des qu'un fauteuil
--  a servi au moins une fois.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS postes (
  id          uuid PRIMARY KEY,
  nom         text NOT NULL,
  nom_lower   text NOT NULL,
  coiffeur    text,
  ordre       integer NOT NULL DEFAULT 0,
  actif       boolean NOT NULL DEFAULT TRUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Ce fauteuil prend-il des rendez-vous ? Un salon garde souvent un fauteuil
-- pour les clients de passage : celui-la n'apparait pas dans les creneaux.
ALTER TABLE postes ADD COLUMN IF NOT EXISTS rdv boolean NOT NULL DEFAULT TRUE;

-- Deux fauteuils du meme nom rendraient la file incomprehensible a l'ecran.
CREATE UNIQUE INDEX IF NOT EXISTS postes_nom_unique ON postes (nom_lower);
CREATE INDEX IF NOT EXISTS postes_actifs ON postes (ordre, nom_lower) WHERE actif;
-- Le declencheur d'horodatage est pose en fin de fichier, avec les autres :
-- la fonction qu'il appelle n'existe pas encore a cet endroit.

-- ---------------------------------------------------------------------
--  Fermetures : conges, jours feries, fermeture exceptionnelle
--
--  Une periode fermee couvre ses deux bornes incluses. Pendant cette
--  periode, la prise de tour est refusee avec la date de reouverture ;
--  la file du jour, elle, continue de fonctionner normalement (un conge
--  declare pour la semaine prochaine ne gene pas le service d'aujourd'hui).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fermetures (
  id          uuid PRIMARY KEY,
  du          date NOT NULL,
  au          date NOT NULL,
  motif       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES utilisateurs(id) ON DELETE SET NULL
);

DO $$ BEGIN
  ALTER TABLE fermetures ADD CONSTRAINT fermetures_bornes_ordonnees CHECK (au >= du);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Deux periodes de conges ne peuvent pas se chevaucher : sinon, supprimer
-- l'une laisserait le salon fermé sans que personne comprenne pourquoi.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ATTENTION : ce bloc ne ressemble pas aux autres, et ce n'est pas un oubli.
--
-- Une contrainte EXCLUDE cree un INDEX qui porte son nom. La rejouer echoue
-- donc sur « relation ... already exists » (42P07, duplicate_table), et NON
-- sur 42710 (duplicate_object) comme une simple contrainte CHECK. Un
-- « EXCEPTION WHEN duplicate_object » ne la rattrape pas : le schema semble
-- idempotent, passe sur une base neuve, et fait echouer tout REDEMARRAGE.
--
-- On interroge donc le catalogue plutot que de deviner un code d'erreur.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fermetures_sans_chevauchement'
       AND conrelid = 'fermetures'::regclass
  ) THEN
    ALTER TABLE fermetures ADD CONSTRAINT fermetures_sans_chevauchement
      EXCLUDE USING gist (daterange(du, au, '[]') WITH &&);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS fermetures_periode ON fermetures (du, au);

-- ---------------------------------------------------------------------
--  Fiche de prix
--
--  La liste affichee en vitrine, tenue depuis l'espace de gestion.
--
--  Le prix est un ENTIER DE CENTIMES, jamais un flottant. « 14,90 € » se
--  stocke 1490. Un prix en nombre a virgule flottante finit toujours par
--  afficher 14,899999999999999 a quelqu'un, et une somme de flottants ne
--  tombe pas juste : sur de l'argent, on ne prend pas ce risque.
--
--  « ordre » n'est pas unique, volontairement : monter une ligne se fait en
--  echangeant deux valeurs, et un index unique obligerait a passer par une
--  valeur intermediaire. L'affichage tranche les egalites par le nom, donc
--  l'ordre reste deterministe.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tarifas (
  id          uuid PRIMARY KEY,
  nombre      text NOT NULL,
  nombre_lower text NOT NULL,
  precio_cts  integer NOT NULL,
  nota        text,
  ordre       integer NOT NULL DEFAULT 0,
  visible     boolean NOT NULL DEFAULT TRUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- L'icone de la ligne, comme sur un tableau de barbier. C'est un NOM choisi
-- dans une liste fermee (« tijeras », « barba »...), pas un fichier : le
-- dessin vit dans le code, il suit les couleurs du theme et ne se telecharge
-- pas. Une valeur inconnue s'affiche sans icone plutot que cassee.
ALTER TABLE tarifas ADD COLUMN IF NOT EXISTS icono text;

-- La DUREE de la prestation, en minutes. C'est elle qui rend l'attente
-- annoncee juste : une coupe et une barbe ne prennent pas le meme temps, et
-- une file de six barbes n'a rien a voir avec une file de six queratinas.
--
-- Quinze par defaut : la valeur qui etait implicite avant cette colonne, donc
-- une base existante ne change pas de comportement en la recevant.
ALTER TABLE tarifas ADD COLUMN IF NOT EXISTS duracion_min integer NOT NULL DEFAULT 15;

DO $$ BEGIN
  ALTER TABLE tarifas ADD CONSTRAINT tarifas_duracion_plausible
    CHECK (duracion_min >= 1 AND duracion_min <= 240);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE tarifas ADD CONSTRAINT tarifas_prix_plausible
    CHECK (precio_cts >= 0 AND precio_cts <= 100000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE tarifas ADD CONSTRAINT tarifas_nom_non_vide
    CHECK (btrim(nombre) <> '');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- LA CARTE D'UNE MAISON, PAS UNE LISTE.
--
--   categoria     le chapitre de la carte (« Coupes », « Couleur », « Soins »).
--                 Libre : un institut de beaute n'a pas les chapitres d'un
--                 barbier. Vide = sans chapitre.
--   precio_desde  « a partir de » : une couleur depend de la longueur des
--                 cheveux, et un prix ferme serait un mensonge.
--   reservable    proposee a la prise de rendez-vous en ligne. Une mariee ou
--                 un lissage se reservent apres un echange, pas d'un clic.
ALTER TABLE tarifas ADD COLUMN IF NOT EXISTS categoria text;
ALTER TABLE tarifas ADD COLUMN IF NOT EXISTS precio_desde boolean NOT NULL DEFAULT FALSE;
ALTER TABLE tarifas ADD COLUMN IF NOT EXISTS reservable boolean NOT NULL DEFAULT TRUE;

-- Deux lignes du meme nom dans une fiche de prix affichee au mur : le client
-- ne saurait pas laquelle s'applique, et le coiffeur non plus.
CREATE UNIQUE INDEX IF NOT EXISTS tarifas_nom_unique ON tarifas (nombre_lower);
CREATE INDEX IF NOT EXISTS tarifas_visibles ON tarifas (ordre, nombre_lower) WHERE visible;

-- ---------------------------------------------------------------------
--  Tickets : la file
--
--  numero  : 1, 2, 3... dans la journee ; affiche « A001 », « A024 ».
--  rang    : ordre dans la file. JAMAIS REUTILISE. Un client remis en fin
--            de file pour retard recoit un rang NEUF, superieur a tous les
--            autres ; son numero, lui, ne change pas (c'est son ticket).
--            L'index unique (jour, rang) rend donc structurellement
--            impossible que deux clients actifs partagent une position.
--  statut  : WAITING     en attente
--            LATE        en attente, deja absent au moins une fois
--            CALLED      appele, on l'attend au fauteuil
--            IN_SERVICE  en cours de coupe
--            COMPLETED   servi
--            CANCELLED   annule (par le salon, ou a la cloture de la journee)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tickets (
  id              uuid PRIMARY KEY,
  jour            date NOT NULL REFERENCES journees(jour) ON DELETE RESTRICT,
  numero          integer NOT NULL,
  numero_affiche  text NOT NULL,
  rang            integer NOT NULL,
  prenom          text NOT NULL,
  nom             text NOT NULL,
  -- Numero WhatsApp : chiffre (AES-256-GCM), avec index aveugle pour
  -- reconnaitre « ce numero a deja un tour aujourd hui » sans dechiffrer,
  -- et les quatre derniers chiffres en clair pour l'affichage masque.
  telephone_enc   text NOT NULL,
  telephone_idx   text NOT NULL,
  telephone_fin   text NOT NULL,
  source          text NOT NULL,
  statut          text NOT NULL,
  retards         integer NOT NULL DEFAULT 0,
  -- DEUX choses distinctes, et il ne faut pas les confondre :
  --
  --   poste_choisi_id  le coiffeur que le CLIENT a choisi, en mode « une file
  --                    par coiffeur ». C'est sa file : il y revient toujours,
  --                    y compris apres une absence. Ne change jamais. Reste
  --                    NULL en file unique, ou le client ne choisit pas.
  --   poste_id         le fauteuil qui le SERT en ce moment, pose a l'appel.
  --                    Efface des qu'il quitte le fauteuil (absence), garde
  --                    apres coup : c'est lui qui dit « qui a servi qui ».
  --
  -- Un coiffeur libre peut donc depanner la file d'un collegue sans que le
  -- client change de coiffeur pour autant.
  poste_choisi_id uuid REFERENCES postes(id) ON DELETE RESTRICT,
  poste_id        uuid REFERENCES postes(id) ON DELETE RESTRICT,
  -- Lien de suivi. Deux colonnes, deux usages :
  --   jeton_hash : la cle de recherche. Un condensat SHA-256 ne se renverse
  --                pas : personne ne remonte d'un ticket vers son lien.
  --   jeton_enc  : le jeton chiffre (AES-256-GCM), UNIQUEMENT pour remettre le
  --                lien dans les messages WhatsApp qui suivent la confirmation.
  --                La cle vit dans l'environnement, jamais dans la base : un
  --                vol de la seule base ne donne donc aucun lien de suivi.
  jeton_hash      text NOT NULL,
  jeton_enc       text,
  arrive_at       timestamptz NOT NULL DEFAULT now(),
  file_depuis_at  timestamptz NOT NULL DEFAULT now(),
  statut_at       timestamptz NOT NULL DEFAULT now(),
  appele_at       timestamptz,
  service_at      timestamptz,
  termine_at      timestamptz,
  motif           text,
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE tickets ADD CONSTRAINT tickets_statut_admis
    CHECK (statut IN ('WAITING', 'LATE', 'CALLED', 'IN_SERVICE', 'COMPLETED', 'CANCELLED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- RDV : le client d'un rendez-vous, installe au fauteuil a son arrivee. Meme
-- reprise que pour les roles : une base d'avant les rendez-vous porte
-- l'ancienne liste.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_source_admise'
             AND pg_get_constraintdef(oid) NOT LIKE '%RDV%') THEN
    ALTER TABLE tickets DROP CONSTRAINT tickets_source_admise;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_source_admise') THEN
    ALTER TABLE tickets ADD CONSTRAINT tickets_source_admise
      CHECK (source IN ('ONLINE', 'QR', 'COMPTOIR', 'RDV'));
  END IF;
END $$;

DO $$ BEGIN
  ALTER TABLE tickets ADD CONSTRAINT tickets_compteurs_positifs
    CHECK (numero >= 1 AND rang >= 1 AND retards >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- INVARIANT 1 : jamais deux clients a la meme position dans la journee.
CREATE UNIQUE INDEX IF NOT EXISTS tickets_journee_rang ON tickets (jour, rang);
-- INVARIANT 2 : jamais deux clients avec le meme numero dans la journee.
CREATE UNIQUE INDEX IF NOT EXISTS tickets_journee_numero ON tickets (jour, numero);
-- INVARIANT 3 : un fauteuil ne sert qu'un client a la fois.
--
-- L'index porte sur (jour, poste_id) : deux fauteuils servent donc deux
-- clients en parallele, mais deux clients ne peuvent jamais atterrir sur le
-- meme fauteuil, quoi que fassent deux tablettes au meme instant.
--
-- L'ancien index portait sur (jour) seul, c'est-a-dire « un seul client dans
-- tout le salon ». Il est retire ici : le schema est rejoue a chaque
-- demarrage, et le laisser rendrait le second fauteuil inutilisable.
DROP INDEX IF EXISTS tickets_un_seul_en_cours;
CREATE UNIQUE INDEX IF NOT EXISTS tickets_un_client_par_poste
  ON tickets (jour, poste_id) WHERE statut IN ('CALLED', 'IN_SERVICE');

-- Un client appele est forcement sur un fauteuil : sans cela, l'index
-- ci-dessus laisserait passer plusieurs clients « nulle part ».
DO $$ BEGIN
  ALTER TABLE tickets ADD CONSTRAINT tickets_en_cours_sur_un_poste
    CHECK (statut NOT IN ('CALLED', 'IN_SERVICE') OR poste_id IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS tickets_poste ON tickets (poste_id, jour) WHERE poste_id IS NOT NULL;
-- La file d'un coiffeur : c'est LA requete du mode « une file par coiffeur ».
CREATE INDEX IF NOT EXISTS tickets_file_du_coiffeur ON tickets (jour, poste_choisi_id, rang)
  WHERE statut IN ('WAITING', 'LATE');
-- INVARIANT 5 : un lien de suivi designe un ticket et un seul.
CREATE UNIQUE INDEX IF NOT EXISTS tickets_jeton_unique ON tickets (jeton_hash);

-- La file du jour est LA requete de l'application : elle doit etre instantanee.
CREATE INDEX IF NOT EXISTS tickets_file_active ON tickets (jour, rang)
  WHERE statut IN ('WAITING', 'LATE', 'CALLED', 'IN_SERVICE');
-- Un numero qui redemande un tour dans la journee : recherche par index aveugle.
CREATE INDEX IF NOT EXISTS tickets_telephone_jour ON tickets (jour, telephone_idx);
CREATE INDEX IF NOT EXISTS tickets_jour_arrivee ON tickets (jour, arrive_at);

-- ---------------------------------------------------------------------
--  Historique d'un ticket
--
--  Chaque changement d'etat y laisse une ligne : c'est ce qui permet de dire
--  « Ahmed a ete appele a 10 h 12, absent, remis en fin de file, rappele a
--  10 h 41, servi a 10 h 43 ». Rien n'est jamais efface d'un ticket.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_evenements (
  id                  uuid PRIMARY KEY,
  ticket_id           uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  jour                date NOT NULL,
  statut              text NOT NULL,
  rang                integer,
  par_utilisateur_id  uuid REFERENCES utilisateurs(id) ON DELETE SET NULL,
  par_libelle         text,
  detail              text,
  at                  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_evenements_ticket ON ticket_evenements (ticket_id, at);
CREATE INDEX IF NOT EXISTS ticket_evenements_jour ON ticket_evenements (jour, at);

-- ---------------------------------------------------------------------
--  Boite d'envoi WhatsApp
--
--  Un message n'est jamais envoye depuis la route : il est ECRIT ICI DANS LA
--  MEME TRANSACTION que le geste metier. Un ROLLBACK n'annonce rien, un
--  COMMIT n'oublie rien. Une tache de fond vide la boite ; l'unicite
--  (ticket, type, passage) garantit qu'un client ne recoit jamais deux fois
--  le meme message, meme si le processus meurt en plein envoi.
--
--  « passage » vaut retards + 1 : un client rappele apres une absence recoit
--  bien un nouveau « c'est votre tour », et un seul.
--
--  Le contenu porte le lien de suivi EN CLAIR : il est donc chiffre, jamais
--  journalise, et efface des que le message est parti.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS envois_whatsapp (
  id                uuid PRIMARY KEY,
  ticket_id         uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  type              text NOT NULL,
  passage           integer NOT NULL DEFAULT 1,
  statut            text NOT NULL DEFAULT 'EN_ATTENTE',
  destinataire_enc  text NOT NULL,
  contenu_enc       text,
  essais            integer NOT NULL DEFAULT 0,
  derniere_erreur   text,
  prochain_essai    timestamptz NOT NULL DEFAULT now(),
  message_id        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  envoye_at         timestamptz
);

DO $$ BEGIN
  ALTER TABLE envois_whatsapp ADD CONSTRAINT envois_type_admis
    CHECK (type IN ('CONFIRMATION', 'APPROCHE', 'TOUR'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE envois_whatsapp ADD CONSTRAINT envois_statut_admis
    CHECK (statut IN ('EN_ATTENTE', 'ENVOYE', 'ECHEC', 'DESACTIVE'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS envois_unicite ON envois_whatsapp (ticket_id, type, passage);
CREATE INDEX IF NOT EXISTS envois_a_traiter ON envois_whatsapp (prochain_essai)
  WHERE statut = 'EN_ATTENTE';

-- ---------------------------------------------------------------------
--  INVARIANT 4 : un ticket d'une journee close ne bouge plus.
--
--  La file active est celle du jour. Une fois la journee close, ses tickets
--  deviennent de l'historique : les statistiques s'appuient dessus, et rien
--  ne doit pouvoir les reecrire - pas meme un onglet reste ouvert sur la
--  tablette du salon depuis la veille.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION haron_journee_close() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_ouverte boolean;
BEGIN
  -- L'effacement volontaire de l'historique, et lui seul, leve le verrou : il
  -- pose ce drapeau dans SA transaction (voir domain/purge.js).
  IF TG_OP = 'DELETE' AND current_setting('haron.purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  SELECT ouverte INTO v_ouverte FROM journees WHERE jour = COALESCE(NEW.jour, OLD.jour);
  IF v_ouverte IS NOT NULL AND v_ouverte = FALSE THEN
    RAISE EXCEPTION 'La jornada del % está cerrada: este turno pertenece al historial y ya no se puede modificar.',
      to_char(COALESCE(NEW.jour, OLD.jour), 'DD/MM/YYYY')
      USING ERRCODE = 'HR001';
  END IF;
  -- Sur un DELETE, NEW est nul : le rendre annulait la suppression EN SILENCE.
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS tickets_journee_close ON tickets;
CREATE TRIGGER tickets_journee_close
  BEFORE INSERT OR UPDATE OR DELETE ON tickets
  FOR EACH ROW EXECUTE FUNCTION haron_journee_close();

-- La cloture elle-meme doit pouvoir annuler les tickets restes actifs : elle
-- met les tickets a jour AVANT de passer la journee a « close », donc le
-- declencheur ne la gene pas. Voir server/domain/journee.js (cloturer).


-- ---------------------------------------------------------------------
--  Les prestations choisies par un client
--
--  TOUT EST FIGE A LA PRISE DE TOUR : le nom, la duree et le prix sont
--  RECOPIES ici, pas seulement references. Une tarifa renommee, renumerotee
--  ou supprimee le mois prochain ne doit pas reecrire ce qu'un client a
--  demande hier -- ni les chiffres du salon, qui s'appuient dessus.
--
--  La colonne tarifa_id reste pour relier les deux quand c'est possible, mais
--  elle s'efface toute seule si la ligne de prix disparait : la prestation,
--  elle, reste lisible.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_tarifas (
  id           uuid PRIMARY KEY,
  ticket_id    uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  tarifa_id    uuid REFERENCES tarifas(id) ON DELETE SET NULL,
  nombre       text NOT NULL,
  duracion_min integer NOT NULL,
  precio_cts   integer NOT NULL,
  ordre        integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ticket_tarifas_ticket ON ticket_tarifas (ticket_id, ordre);

-- La duree totale du ticket, en minutes : la somme de ses prestations, figee
-- elle aussi. NULL = le client n'a rien choisi ; l'attente retombe alors sur
-- la duree moyenne du salon, comme avant.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS duree_min integer;

DO $$ BEGIN
  ALTER TABLE tickets ADD CONSTRAINT tickets_duree_plausible
    CHECK (duree_min IS NULL OR (duree_min >= 1 AND duree_min <= 480));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------
--  Abonnements aux notifications du personnel
--
--  Une ligne = UN NAVIGATEUR sur UN appareil. Le meme coiffeur qui ouvre le
--  salon sur son telephone et sur la tablette du comptoir a deux lignes, et
--  c'est voulu : il veut etre prevenu sur les deux.
--
--  L'adresse d'abonnement (`endpoint`) est la cle reelle. Le navigateur la
--  renouvelle de lui-meme quand il le decide ; on remplace alors la ligne
--  plutot que d'en accumuler une de plus, sinon on envoie chaque tour pris a
--  une dizaine d'adresses mortes.
--
--  CE QU'IL Y A DEDANS. `p256dh` et `auth` sont les cles PUBLIQUES du
--  navigateur : elles ne servent qu'a chiffrer VERS lui. Elles ne donnent
--  acces a rien, et elles ne valent rien sans l'adresse d'abonnement. Aucun
--  numero de telephone, aucun jeton de suivi n'entre ici.
--
--  Effacer un compte efface ses abonnements : ON DELETE CASCADE. Un coiffeur
--  parti ne doit plus recevoir les tours du salon.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS abonnements_push (
  id               uuid PRIMARY KEY,
  utilisateur_id   uuid NOT NULL REFERENCES utilisateurs(id) ON DELETE CASCADE,
  endpoint         text NOT NULL,
  p256dh           text NOT NULL,
  auth             text NOT NULL,
  appareil         text,
  echecs           integer NOT NULL DEFAULT 0,
  derniere_erreur  text,
  dernier_envoi_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Une adresse d'abonnement n'appartient qu'a un seul appareil : la reprendre
-- signifie que le navigateur l'a renouvelee, ou que l'appareil a change de
-- mains. Dans les deux cas on remplace, on n'ajoute pas.
CREATE UNIQUE INDEX IF NOT EXISTS abonnements_push_endpoint ON abonnements_push (endpoint);
CREATE INDEX IF NOT EXISTS abonnements_push_utilisateur ON abonnements_push (utilisateur_id);

-- ---------------------------------------------------------------------
--  Photos du salon
--
--  Envoyees depuis l'espace de gestion, stockees sur disque sous un nom
--  ALEATOIRE (`fichier`), jamais sous le nom d'origine. La base porte l'ordre,
--  la legende et la visibilite ; le fichier ne porte que des octets.
--
--  `couverture` : la photo qui ouvre la vitrine, en grand. Une seule au plus —
--  garanti par l'index partiel, pas par le code. Deux couvertures ne se
--  choisiraient pas entre elles : la vitrine prendrait l'une au hasard.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS photos (
  id          uuid PRIMARY KEY,
  fichier     text NOT NULL UNIQUE,
  mime        text NOT NULL,
  taille      integer NOT NULL,
  largeur     integer,
  hauteur     integer,
  legende     text NOT NULL DEFAULT '',
  ordre       integer NOT NULL DEFAULT 0,
  visible     boolean NOT NULL DEFAULT TRUE,
  couverture  boolean NOT NULL DEFAULT FALSE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'photos_mime_admis') THEN
    ALTER TABLE photos ADD CONSTRAINT photos_mime_admis
      CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'photos_fichier_sur') THEN
    -- Le nom sur disque est reconstruit a partir de la base : il ne doit
    -- pouvoir designer AUCUN autre fichier que celui de la photo. La fin de
    -- chaine s'ecrit « \Z » et non avec un dollar : un dollar isole est pris
    -- pour un delimiteur casse par le controle du schema (schema-sql.test.js).
    ALTER TABLE photos ADD CONSTRAINT photos_fichier_sur
      CHECK (fichier ~ '^[0-9a-f-]{36}[.](jpg|png|webp)\Z');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS photos_une_couverture ON photos (couverture) WHERE couverture;
CREATE INDEX IF NOT EXISTS photos_ordre ON photos (ordre, created_at);

-- `usage` : une photo de la galerie, ou LE LOGO de la marque. Le logo passe
-- par le meme tuyau (type lu dans les octets, nom aleatoire, route publique)
-- mais ne se melange jamais a la galerie. Un seul logo, garanti par l'index.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS usage text NOT NULL DEFAULT 'GALERIE';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'photos_usage_admis') THEN
    ALTER TABLE photos ADD CONSTRAINT photos_usage_admis CHECK (usage IN ('GALERIE', 'LOGO'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS photos_un_logo ON photos (usage) WHERE usage = 'LOGO';

-- ---------------------------------------------------------------------
--  Rendez-vous
--
--  Un creneau reserve sur UN fauteuil. Le client qui a choisi « sans
--  preference » recoit quand meme un fauteuil precis a la reservation :
--  c'est ce qui permet a la base de garantir, seule, qu'aucun fauteuil ne
--  porte deux rendez-vous qui se chevauchent.
--
--  INVARIANT : la contrainte d'EXCLUSION. Deux clients qui valident le meme
--  creneau a la meme seconde : le second recoit une erreur 23P01, traduite
--  en « ce creneau vient d'etre pris ». Aucun verrou applicatif ne pourrait
--  le garantir aussi bien. btree_gist est une extension de confiance
--  (PostgreSQL 13+) : le proprietaire de la base peut la creer.
--
--  statut : CONFIRME  reserve
--           ARRIVE    le client est dans le salon
--           INSTALLE  il est au fauteuil (ticket_id porte la suite)
--           ANNULE    par le client ou par le salon (annule_par)
--           ABSENT    jamais venu
--
--  Le telephone est chiffre comme celui d'un ticket ; `telephone_idx` est
--  l'index aveugle qui permet de limiter les reservations par numero sans
--  jamais le stocker en clair. Le jeton du lien client n'est garde qu'en
--  empreinte (jeton_hash) et, chiffre, pour que le salon puisse le renvoyer.
-- ---------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS rendez_vous (
  id             uuid PRIMARY KEY,
  jour           date NOT NULL,
  debut          timestamptz NOT NULL,
  fin            timestamptz NOT NULL,
  poste_id       uuid NOT NULL REFERENCES postes(id) ON DELETE RESTRICT,
  poste_choisi   boolean NOT NULL DEFAULT FALSE,
  prenom         text NOT NULL,
  nom            text NOT NULL,
  telephone_enc  text NOT NULL,
  telephone_idx  text NOT NULL,
  telephone_fin  text NOT NULL,
  duree_min      integer NOT NULL,
  statut         text NOT NULL DEFAULT 'CONFIRME',
  source         text NOT NULL DEFAULT 'ONLINE',
  jeton_hash     text NOT NULL,
  jeton_enc      text,
  note           text,
  ticket_id      uuid REFERENCES tickets(id) ON DELETE SET NULL,
  annule_par     text,
  motif          text,
  statut_at      timestamptz NOT NULL DEFAULT now(),
  version        integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rendez_vous_statut_admis') THEN
    ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_statut_admis
      CHECK (statut IN ('CONFIRME', 'ARRIVE', 'INSTALLE', 'ANNULE', 'ABSENT'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rendez_vous_source_admise') THEN
    ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_source_admise
      CHECK (source IN ('ONLINE', 'SALON'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rendez_vous_bornes') THEN
    ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_bornes
      CHECK (fin > debut AND duree_min >= 5 AND duree_min <= 480);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rendez_vous_annule_par') THEN
    ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_annule_par
      CHECK (annule_par IS NULL OR annule_par IN ('CLIENT', 'SALON'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rendez_vous_sans_chevauchement') THEN
    ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_sans_chevauchement
      EXCLUDE USING gist (poste_id WITH =, tstzrange(debut, fin, '[)') WITH &&)
      WHERE (statut IN ('CONFIRME', 'ARRIVE', 'INSTALLE'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS rendez_vous_jeton ON rendez_vous (jeton_hash);
CREATE INDEX IF NOT EXISTS rendez_vous_jour ON rendez_vous (jour, debut);
CREATE INDEX IF NOT EXISTS rendez_vous_telephone ON rendez_vous (telephone_idx, jour);

-- Les prestations reservees, FIGEES a la reservation comme celles d'un ticket :
-- un prix change apres coup ne change pas ce qui a ete annonce au client.
CREATE TABLE IF NOT EXISTS rendez_vous_tarifas (
  id            uuid PRIMARY KEY,
  rendez_vous_id uuid NOT NULL REFERENCES rendez_vous(id) ON DELETE CASCADE,
  tarifa_id     uuid REFERENCES tarifas(id) ON DELETE SET NULL,
  nombre        text NOT NULL,
  duracion_min  integer NOT NULL,
  precio_cts    integer NOT NULL,
  precio_desde  boolean NOT NULL DEFAULT FALSE,
  ordre         integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS rendez_vous_tarifas_rdv ON rendez_vous_tarifas (rendez_vous_id, ordre);

-- ---------------------------------------------------------------------
--  Horodatage automatique
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION haron_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS utilisateurs_touch ON utilisateurs;
CREATE TRIGGER utilisateurs_touch BEFORE UPDATE ON utilisateurs
  FOR EACH ROW EXECUTE FUNCTION haron_touch_updated_at();

DROP TRIGGER IF EXISTS postes_touch ON postes;
CREATE TRIGGER postes_touch BEFORE UPDATE ON postes
  FOR EACH ROW EXECUTE FUNCTION haron_touch_updated_at();

DROP TRIGGER IF EXISTS tarifas_touch ON tarifas;
CREATE TRIGGER tarifas_touch BEFORE UPDATE ON tarifas
  FOR EACH ROW EXECUTE FUNCTION haron_touch_updated_at();

DROP TRIGGER IF EXISTS photos_touch ON photos;
CREATE TRIGGER photos_touch BEFORE UPDATE ON photos
  FOR EACH ROW EXECUTE FUNCTION haron_touch_updated_at();

DROP TRIGGER IF EXISTS rendez_vous_touch ON rendez_vous;
CREATE TRIGGER rendez_vous_touch BEFORE UPDATE ON rendez_vous
  FOR EACH ROW EXECUTE FUNCTION haron_touch_updated_at();

-- ---------------------------------------------------------------------------
--  FIDELITE : une carte par numero de telephone.
--
--  La cle est l'INDEX AVEUGLE du numero (le meme que tickets.telephone_idx),
--  jamais le numero : on ne remonte pas d'une carte a un telephone.
--  seances : celles qui ont ete servies pendant que le programme etait allume.
--  cadeaux : ceux qui ont deja ete REMIS. Ceux qui restent a remettre se
--            deduisent : floor(seances / objectif) - cadeaux.
--  A part des tickets, expres : la purge de l'historique n'y touche pas.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fidelite (
  telephone_idx text PRIMARY KEY,
  seances       integer NOT NULL DEFAULT 0 CHECK (seances >= 0),
  cadeaux       integer NOT NULL DEFAULT 0 CHECK (cadeaux >= 0),
  derniere_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Le condensat du lien /fidelite/<jeton>. Le jeton lui-meme n'est pas garde :
-- il se recalcule depuis la cle de l'application (voir domain/fidelite.js).
ALTER TABLE fidelite ADD COLUMN IF NOT EXISTS jeton_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS fidelite_jeton ON fidelite (jeton_hash);

-- ---------------------------------------------------------------------------
--  AVIS : un par visite, depose depuis le lien de suivi du client servi.
--
--  ticket_id n'est PAS une cle etrangere, expres : la purge de l'historique
--  efface les tickets et doit laisser les avis. Il ne sert qu'a garantir
--  « un avis par visite » (UNIQUE).
--  Seul le prenom est recopie : ni nom, ni telephone.
--  statut : ATTENTE (vient d'arriver) / PUBLIE (visible en vitrine) / MASQUE.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS avis (
  id          uuid PRIMARY KEY,
  ticket_id   uuid NOT NULL UNIQUE,
  prenom      text NOT NULL,
  note        smallint NOT NULL CHECK (note BETWEEN 1 AND 5),
  commentaire text NOT NULL DEFAULT '' CHECK (char_length(commentaire) <= 600),
  statut      text NOT NULL DEFAULT 'ATTENTE' CHECK (statut IN ('ATTENTE', 'PUBLIE', 'MASQUE')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS avis_publies ON avis (created_at DESC) WHERE statut = 'PUBLIE';
