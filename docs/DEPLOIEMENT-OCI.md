# Déploiement sur Oracle Cloud — offre Always Free

Écrit pour être suivi de bout en bout, une fois, sans rien connaître d'OCI.

Le résultat : l'application en HTTPS sur votre nom de domaine, sur une machine
gratuite, avec les sauvegardes qui tournent toutes les nuits.

Comptez **une à deux heures**, dont une bonne partie à attendre.

---

## Ce qu'on va utiliser dans l'offre gratuite

| Ressource | Ce qu'on prend | Limite Always Free |
|---|---|---|
| Machine **Ampere A1** (ARM) | 2 cœurs, 12 Go | 4 cœurs et 24 Go, répartissables |
| Disque | 100 Go | 200 Go au total |
| Réseau sortant | quelques Go | 10 To par mois |
| Object Storage *(facultatif)* | les sauvegardes | 20 Go |

Un salon, c'est quelques dizaines de tickets par jour. **2 cœurs et 12 Go sont
déjà très au-dessus du besoin** : prenez-les parce qu'ils sont gratuits, pas
parce qu'il les faut.

> ⚠️ **Prenez bien une machine ARM (Ampere A1), pas AMD.** Les deux instances
> AMD « Micro » gratuites n'ont que 1 Go de mémoire : PostgreSQL et
> l'application y tiendraient à peine et le moindre pic ferait tomber le tout.

L'application est prête pour ARM : sa seule dépendance (`pg`) est en JavaScript
pur, sans rien à compiler, et les trois images de base — `node:24.22.1-alpine`,
`postgres:16-alpine`, `caddy:2-alpine` — existent toutes en `linux/arm64`.
L'image se construit **sur la machine**, donc l'architecture est forcément la
bonne et il n'y a aucun registre à gérer.

---

## 1. Avant de commencer

Il vous faut :

- un compte Oracle Cloud (la création demande une carte bancaire pour
  vérification ; les ressources *Always Free* ne sont pas facturées) ;
- **un nom de domaine**, celui que le QR Code de la vitrine encodera. C'est la
  seule décision irréversible de cette page : une fois l'affiche imprimée,
  l'adresse ne change plus. Voir [`DEPLOIEMENT.md`](DEPLOIEMENT.md) §1.

---

## 2. Créer la machine

Console OCI → **Compute** → **Instances** → *Create instance*.

| Champ | Valeur |
|---|---|
| Image | **Ubuntu 22.04** (ou 24.04) |
| Shape | *Change shape* → **Ampere** → `VM.Standard.A1.Flex` |
| OCPU / mémoire | **2** et **12 Go** |
| Boot volume | 100 Go, *VPU 10* |
| Clé SSH | ajoutez votre clé publique |

Notez l'**adresse IP publique** à la fin.

### « Out of capacity »

C'est le message le plus fréquent d'OCI sur les machines ARM gratuites : la
région n'a plus de A1 disponible à cet instant. Ce n'est pas une erreur de votre
part.

- réessayez à un autre moment de la journée, ou un autre jour ;
- essayez un autre **domaine de disponibilité** (AD-1, AD-2, AD-3) dans la liste
  déroulante ;
- en dernier recours, demandez 1 cœur / 6 Go : c'est plus facile à obtenir, et
  largement suffisant.

---

## 3. Ouvrir les ports, et régler la taille des paquets

Trois réglages, et chacun coûte une soirée quand on l'oublie. Les deux premiers
sont les **deux pare-feux** d'OCI — n'ouvrir que le premier ne sert à rien. Le
troisième, la taille des segments TCP, ne se voit pas du tout depuis un bureau :
il ne casse que les réseaux mobiles.

### a. Le réseau (côté Oracle)

Console → **Networking** → *Virtual Cloud Networks* → votre VCN → *Subnets* →
votre sous-réseau → *Security Lists* → *Default Security List* → **Add Ingress
Rules** :

| Source CIDR | Protocole | Port |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

### b. La machine elle-même (iptables)

Les images Ubuntu d'Oracle arrivent avec des règles `iptables` qui **bloquent
tout sauf le 22**. En SSH sur la machine :

```bash
sudo iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save        # sinon tout est perdu au redémarrage
sudo iptables -L INPUT -n --line-numbers
```

La dernière commande dit où les règles ont atterri. Les deux `ACCEPT` doivent
apparaître **avant** la ligne `REJECT ... icmp-host-prohibited`.

C'est la raison du `1` : un numéro plus grand que la longueur de la chaîne place
la règle *après* le `REJECT`, où elle ne sert à rien — et `iptables` l'accepte
sans rien dire. La chaîne d'une image Ubuntu ne compte que cinq règles au
départ.

Sur une image **Oracle Linux**, c'est `firewalld` à la place :

```bash
sudo firewall-cmd --permanent --add-service=http --add-service=https
sudo firewall-cmd --reload
```

### c. La taille des segments TCP — **le piège invisible**

Une ligne à passer sur la machine, et il faut la passer :

```bash
sudo iptables -t mangle -A POSTROUTING -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
sudo netfilter-persistent save
```

**Sans elle, le salon marche en wifi et ne marche pas en 4G/5G.** C'est-à-dire
qu'il ne marche pas pour le client debout devant la vitrine, qui est justement
celui pour qui tout ce travail existe.

Ce qui se passe : Caddy répond à la poignée de main TLS par un gros paquet, qui
contient le certificat. Il l'envoie en segments de 1460 octets, la taille
normale sur un réseau à 1500. Beaucoup de chemins mobiles plafonnent plus bas —
1400, parfois moins — à cause des tunnels des opérateurs. Le paquet trop gros
est alors **jeté en silence** : les messages ICMP qui devraient l'annoncer sont
filtrés par presque tous les opérateurs.

Résultat : la connexion s'établit, puis plus rien. Pas d'erreur, pas de refus,
pas une ligne dans les journaux du serveur — **le navigateur tourne
indéfiniment**. C'est le pire genre de panne : celle qui ne laisse aucune trace.

La règle dit simplement à chaque nouvelle connexion de ne pas dépasser 1360
octets par segment. Elle ne coûte rien et ne se remarque pas.

> **Ce que ça a coûté à trouver**, le 24 septembre 2026, faute d'y avoir pensé :
> on a successivement soupçonné un filtrage de `duckdns.org` par l'opérateur
> (faux), un problème d'IPv6 (faux), et HTTP/3 (faux, mais corrigé au passage —
> voir le `Caddyfile`). Entre-temps l'adresse IP a été changée pour rien.
>
> La signature à reconnaître : **ça marche en wifi, ça tourne sans fin en
> mobile, et il n'y a d'erreur nulle part.** Un blocage DNS donne « serveur
> introuvable », un blocage réseau donne un délai dépassé. Un silence, lui,
> vient presque toujours d'un paquet trop gros.
>
> Test qui tranche en trente secondes, depuis le mobile :
> `https://<IP du serveur>/` doit donner une **erreur de certificat immédiate**.
> Si oui, TCP passe et le problème est plus haut — donc la taille des paquets.

Si 1360 ne suffisait pas, descendre à 1200 avant de chercher ailleurs :
certains réseaux 5G en IPv6 avec traduction d'adresses passent sous 1300.

---

## 4. Le nom de domaine

Chez votre registrar, un enregistrement **A** qui pointe vers l'adresse IP
publique de la machine :

```
file.peluqueria-haron.com.   A   <IP publique>
```

Attendez que ce soit propagé avant l'étape 7 — Caddy demandera le certificat et
Let's Encrypt doit pouvoir joindre le domaine :

```bash
dig +short file.peluqueria-haron.com
```

---

## 5. Installer Docker

```bash
ssh ubuntu@<IP publique>

sudo apt-get update && sudo apt-get upgrade -y
sudo apt-get install -y ca-certificates curl git

sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
  https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin

sudo usermod -aG docker $USER
sudo systemctl enable docker      # pour que tout reparte après un redémarrage
newgrp docker                     # ou déconnectez-vous et reconnectez-vous
```

---

## 6. Récupérer l'application et la configurer

```bash
sudo mkdir -p /opt/haron && sudo chown $USER:$USER /opt/haron
git clone https://github.com/khalilmejdo/Peluqueria_HARON.git /opt/haron
cd /opt/haron

# Les trois secrets, plus un mot de passe de départ
docker run --rm -v "$PWD":/app -w /app node:24.22.1-alpine node scripts/keygen.js
```

Puis créez le fichier `.env` :

```bash
cat > .env <<'FIN'
DOMAINE=file.peluqueria-haron.com
COURRIEL_TLS=vous@exemple.com

APP_TIMEZONE=Europe/Madrid
TELEPHONE_INDICATIF_DEFAUT=34

POSTGRES_PASSWORD=<un mot de passe long, tiré au sort>

APP_SECRET=<collez ici>
APP_ENCRYPTION_KEY=<collez ici>
APP_PASSWORD_PEPPER=<collez ici>

BOOTSTRAP_ADMIN_USERNAME=haron
BOOTSTRAP_ADMIN_PASSWORD=<collez ici>

WHATSAPP_ACTIF=false
FIN

chmod 600 .env
```

> `PUBLIC_URL` et `ALLOWED_ORIGINS` sont déduits de `DOMAINE` : il n'y a rien
> d'autre à écrire. Le fichier `.env` est ignoré par git ; il ne partira jamais
> dans le dépôt.

---

## 7. Démarrer

```bash
export SOURCE_COMMIT=$(git rev-parse --short HEAD)
docker compose -f docker-compose.oci.yml up -d --build
docker compose -f docker-compose.oci.yml logs -f
```

La première construction prend quelques minutes sur ARM. Ensuite, dans les
journaux, vous devez voir :

```
Base joignable
Schema applique : 12 tables.
Compte gerant « haron » cree.
Serveur demarre
```

Caddy demande le certificat dans la foulée. Ouvrez
`https://file.peluqueria-haron.com` : la page d'accueil du salon doit
apparaître, en HTTPS, sans avertissement.

L'espace du salon est sur `/gestion`.

### Si le certificat ne vient pas

```bash
docker compose -f docker-compose.oci.yml logs caddy
```

Dans l'ordre de fréquence :

1. le port 80 n'est pas ouvert dans **l'un des deux** pare-feux (étape 3) ;
2. le domaine ne pointe pas encore sur la machine (`dig +short`) ;
3. trop d'essais ratés d'affilée : Let's Encrypt limite les demandes. Corrigez
   la vraie cause, puis attendez une heure.

---

## 8. Après la première connexion

1. Connectez-vous sur `/gestion` avec `BOOTSTRAP_ADMIN_USERNAME` et changez le
   mot de passe (l'application l'exige).
2. **Retirez `BOOTSTRAP_ADMIN_PASSWORD` du `.env`** et relancez :
   ```bash
   docker compose -f docker-compose.oci.yml up -d
   ```
3. **Ajustes → El salón** : nom, adresse, téléphone, WhatsApp, coordonnées,
   durée d'une coupe, fauteuils.

   L'adresse, le téléphone et le WhatsApp font apparaître les sections
   **Contacto** et **Cómo llegar** de la vitrine — laissés vides, ces blocs
   n'existent tout simplement pas, pour qu'un salon qui débute n'affiche jamais
   un cadre vide.

   Les **coordonnées** mènent le client *à la porte* ; une adresse en toutes
   lettres atterrit souvent au milieu de la rue. Dans Google Maps : appui long
   sur la porte du salon, ça copie `37.722876, -1.175190`. Collez tel quel — le
   point décimal, pas la virgule espagnole, sinon c'est refusé (`40,41 , -3,70`
   est indéchiffrable sans parier sur la position du salon).

4. **Ajustes → Horario de apertura** : une ouverture et une fermeture par jour,
   et, si le salon coupe à midi, les deux heures du **descanso**.

   Pendant la coupure, la prise de tour est refusée avec la bonne phrase — « on
   rouvre à 17:00 », et non « on ouvre à 10:00 », qui ferait croire au client
   qu'il a manqué l'ouverture. Le horaire s'affiche alors en deux tranches :
   `10:00 – 14:00 · 17:00 – 20:30`.

   Le descanso veut ses **deux** heures ou aucune : à moitié saisi, il fermerait
   le salon à l'heure du déjeuner ou pas du tout selon le champ oublié — c'est
   refusé à l'enregistrement.
5. Onglet **Tarifas** → vos vrais prix. Les lignes créées au premier démarrage
   sont des ordres de grandeur, pas une vérité.

   Sur une base **déjà en service**, l'amorçage ne touche plus à la table — il
   protège ainsi les prix que vous avez saisis. Pour y charger d'un coup la
   fiche du salon écrite dans le code :

   ```bash
   docker compose -f docker-compose.oci.yml exec app npm run tarifas
   # rien n'est écrit : le script affiche seulement ce qui changerait
   docker compose -f docker-compose.oci.yml exec app npm run tarifas -- --remplacer
   ```

   `--remplacer` **vide la table** avant d'écrire : c'est voulu, une fusion sur
   les noms laisserait des doublons proches (« Corte » / « Corte normal »)
   qu'on ne verrait qu'en vitrine. Aucun ticket ne référence un tarif.

   Pour retirer les données de démonstration (aperçu ; ajouter `--appliquer` pour le faire,
   toutes les options sont en tête de `scripts/nettoyer-demo.js`) :

   ```bash
   docker compose -f docker-compose.oci.yml exec app npm run nettoyer-demo -- --durees
   ```
6. Onglet **QR Code** → vérifiez l'adresse, **scannez-la avec un téléphone**,
   puis imprimez l'affiche.

---

## 8 bis. Les photos du salon

Elles se gèrent **depuis l'espace de gestion**, onglet « Galería / Galerie » :
on appuie sur « Ajouter des photos », on choisit dans la pellicule du
téléphone, et elles sont en ligne. Le téléphone réduit chaque photo à
2 000 pixels avant de l'envoyer : quelques centaines de Ko, même prise en
12 mégapixels, donc un envoi rapide avec peu de réseau et une vitrine légère.

Dans le même onglet : la légende de chaque photo, l'ordre, masquer sans
supprimer, et **la photo de couverture** — celle qui s'affiche en grand dans
l'arche, en haut de la page d'accueil. La première photo envoyée le devient
d'office. Sans aucune photo, l'arche montre un dessin du salon, et la section
galerie n'apparaît pas.

Un interrupteur retire toute la galerie de la vitrine sans rien effacer
(« Réglages > Sections de la page d'accueil », ou en tête de l'onglet).

Les photos ne sont **pas** dans l'image Docker : `/opt/haron/photos` est monté
en volume, **en écriture**, sur `/app/data/photos`. Un redéploiement ne les
touche pas. Le dossier doit appartenir à l'utilisateur 1000 (celui du
conteneur, et `ubuntu` sur l'hôte) : `scripts/deployer.sh` le crée ainsi. S'il
a été créé par `root`, l'onglet Galerie le dit, avec la commande :

```bash
sudo chown -R 1000:1000 /opt/haron/photos
```

Les photos déposées **à la main** par `scp` avant l'existence de cet écran sont
reprises d'elles-mêmes au démarrage suivant : chacune est renommée sous un
identifiant aléatoire et entre dans la galerie, son ancien nom devenant sa
légende (`01-nuestro-salon.jpg` → « Nuestro salon »).

Sécurité : le **type** d'une photo se lit dans ses octets, jamais dans son
extension — un fichier HTML renommé en `.jpg` est refusé, et SVG n'est pas
admis. Une photo masquée ou supprimée rend 404, y compris à qui aurait gardé
son adresse. Vingt-quatre photos au plus.

---

## 8 ter. Les avis sur le téléphone du personnel

Le coiffeur a les mains dans les cheveux d'un client. Quelqu'un prend son tour
depuis la rue, ou **annule** le sien depuis son lien de suivi. Sans avis, il ne
l'apprend qu'en s'arrêtant pour regarder l'écran — et une place libérée qu'on
ne voit pas passer, c'est un nom appelé dans le vide et trois minutes perdues
devant un salon plein.

Deux étapes, une seule fois.

**1. Les clés, sur le serveur :**

```bash
cd /opt/haron
docker compose -f docker-compose.oci.yml exec app npm run avisos:cles
```

Collez les trois lignes dans `/opt/haron/.env` (en remplaçant l'adresse de
courriel par la vôtre), puis redéployez :

```bash
cd /opt/haron && ./scripts/deployer.sh --forcer
```

**2. Sur chaque téléphone**, ouvrez `/gestion`, onglet **La fila**, et tout en
bas : carte « Avisos en este aparato » → **Activar los avisos** → **Probar**.

> **L'abonnement appartient à l'APPAREIL, pas au compte.** Le même coiffeur doit
> l'activer sur son téléphone *et* sur la tablette du comptoir s'il veut les
> deux. C'est voulu : il ne porte pas la tablette dans sa poche.
>
> **Sur iPhone**, il faut d'abord *Ajouter à l'écran d'accueil* : Safari
> n'autorise les avis que depuis une page installée.
>
> **Un tour saisi au comptoir ne déclenche aucun avis** — c'est le coiffeur
> lui-même qui vient de le taper, le client devant lui.

> **Ne regénérez jamais les clés** une fois le salon en service. Chaque
> navigateur scelle la clé publique dans son abonnement : en changer rend
> muets, d'un coup et sans un mot, tous les appareils déjà abonnés.
>
> **Aucun paquet n'est installé** : le protocole (RFC 8291) est écrit à la main,
> avec `node:crypto`. Le contenu du message est chiffré de bout en bout entre
> le serveur et le navigateur du coiffeur — Google, Apple et Mozilla ne relaient
> qu'un paquet opaque, dont ils voient l'heure et la taille, jamais le nom d'un
> client. Le numéro de téléphone et le jeton de suivi n'y entrent jamais ; un
> test unitaire le vérifie.

---

## 8 quater. L'écran de la salle d'attente

Une télévision ou une tablette dans la salle, sur `https://<votre domaine>/pantalla` :
le tour en cours en très grand, les suivants dessous, et le QR Code en
permanence — un client debout voit la file avancer **et** peut prendre son tour
dans le même regard.

Ouvrez cette adresse dans le navigateur de l'écran et passez en plein écran
(`F11`). Il n'y a rien d'autre à faire : la page se met à jour toute seule, se
reconnecte après une coupure, et se recharge d'elle-même au changement de jour
— ce qui ramasse au passage la version déployée dans la nuit.

> **Aucun compte, et c'est délibéré.** Un téléviseur ne se reconnecte pas quand
> une session expire, et une session éternelle sur un appareil que tout le salon
> manipule serait pire que pas de session.
>
> C'est pourquoi cette page a sa **propre projection**, distincte de celle du
> personnel : il n'en sort qu'un numéro de tour, un nom et un nom de fauteuil.
> Jamais un numéro de téléphone, jamais un jeton de suivi, jamais une heure
> d'arrivée — l'heure d'arrivée dit qui poireaute depuis une heure, et ce n'est
> l'affaire de personne dans la salle. Des tests unitaires le vérifient sur la
> sortie entière.

**Ajustes → Pantalla del salón** règle ce qui s'affiche, en trois niveaux :

| Réglage | L'écran montre | L'adresse |
|---|---|---|
| *Solo los números* | `A012` | `/pantalla` |
| *Número y nombre de pila* (par défaut) | `A012 — Ana` | `/pantalla` |
| *Número, nombre y apellido* | `A012 — Ana Ruiz` | `/pantalla?k=…` |

> **Le troisième niveau ferme la page.** Un nom de famille sur un mur, dans une
> pièce où tout le monde se voit, n'est pas la même chose qu'un nom de famille
> sur une adresse que n'importe qui peut ouvrir depuis chez lui. Choisir ce
> niveau fabrique donc **automatiquement une clé** : l'écran ne répond plus
> qu'à `/pantalla?k=<clé>`, et toute autre demande reçoit un 404 — pas un
> « mauvaise clé », qui confirmerait que la page existe.
>
> C'est le même principe que le lien de suivi d'un client : pas de session à
> expirer sur un téléviseur, mais une adresse qu'on ne devine pas. L'onglet
> **Código QR** affiche l'adresse complète, clé comprise, avec un bouton pour
> la copier — c'est **elle** qu'il faut mettre dans le navigateur de l'écran.
>
> Si l'écran se voit depuis la rue, mettez *solo los números*.

Si la connexion tombe, la page le **dit** : un bandeau ambre et le contenu qui
pâlit. Un écran figé sur la file d'il y a deux heures a l'air juste — c'est
exactement le piège qu'on évite.

---

## 9. Les sauvegardes

```bash
crontab -e
```

```cron
15 3 * * * cd /opt/haron && ./scripts/sauvegarde.sh >> /var/log/haron-sauvegarde.log 2>&1
```

Le script écrit un dump dans `/opt/haron/sauvegardes/`, vérifie qu'il n'est pas
vide, et efface ceux de plus de quatorze jours.

### Recevoir les erreurs par courriel (Sentry)

Sentry répond à **une** question : « l'application a-t-elle planté sur une
erreur, et laquelle ». Il ne répond pas à « le salon est-il tombé » — si le
processus est mort, il n'envoie plus rien. Les deux sections se complètent.

1. Créez un compte gratuit sur [sentry.io](https://sentry.io), un projet
   **Node.js**, et copiez son **DSN**.
2. Ajoutez-le au `.env`, puis redéployez :

```bash
echo 'SENTRY_DSN=https://xxxx@oNNNN.ingest.de.sentry.io/NNNNN' >> /opt/haron/.env
cd /opt/haron && ./scripts/deployer.sh --forcer
```

3. Dans Sentry : **Settings → Alerts**. La règle par défaut envoie déjà un
   courriel à la première occurrence de chaque nouvelle erreur.

> **Le `.env` n'entre pas tout seul dans le conteneur.** Posé à côté du fichier
> `docker-compose.oci.yml`, il sert à remplacer les `${...}` qui s'y trouvent —
> il n'est pas injecté dans l'application. Toute variable ajoutée au `.env` doit
> donc aussi figurer dans le bloc `environment:` du service `app`. `SENTRY_DSN`
> y manquait : les erreurs partaient dans le vide, et rien ne le disait.

Vérifiez dans **Cifras → Estado del servicio** : *Informe de errores* doit dire
**activo**.

> **Aucun paquet n'est installé.** L'application parle à Sentry en HTTP
> ordinaire — le dépôt n'a toujours qu'une seule dépendance.
>
> **Ce qui sort, et ce qui ne sort jamais.** Seules les erreurs *non gérées*
> partent : un refus métier (« ce fauteuil est occupé ») nomme parfois un
> client et reste ici. L'adresse est nettoyée avant l'envoi : `/ticket/<jeton>`
> devient littéralement `/ticket/<jeton>`, car ce jeton **est** le mot de passe
> du client. Un test unitaire le vérifie à chaque `npm test`.
>
> Une même erreur répétée n'est envoyée qu'une fois par tranche de dix minutes :
> mille lignes identiques ne disent rien de plus que la première, et la limite
> gratuite est vite atteinte.

#### Le battement : faire dire à Sentry que le salon est tombé

Le DSN ci-dessus couvre « l'application a planté ». Il ne couvre **pas** « le
salon ne répond plus » : si le processus est mort, il n'envoie plus rien.

Un **Cron Monitor** comble ce trou, et c'est le seul mécanisme qui alerte quand
la machine entière meurt — parce que Sentry remarque alors le **silence**.

1. Sentry → **Crons** → *Add Monitor* → type **Cron**
   - *Name* : `haron`
   - *Schedule* : `*/5 * * * *`
   - *Grace period* : 5 minutes, *Max runtime* : 2 minutes
   - *Timezone* : Europe/Madrid
2. Sentry affiche une adresse de check-in. Copiez-la — elle ressemble à :
   `https://oNNN.ingest.de.sentry.io/api/NNN/cron/haron/<clé>/`
3. Ajoutez-la à la ligne de cron, en `SENTRY_CRON_URL`.

Le script la ping à chaque passage : `ok` quand le salon répond, `error` sinon.
Si les deux battements manquent, Sentry envoie le courriel de lui-même.

### Savoir que le salon est tombé

Sans alerte, une panne à trois heures du matin s'apprend par un client devant
la porte. Cinq minutes à poser.

Choisissez un **sujet difficile à deviner** sur [ntfy.sh](https://ntfy.sh) —
chez eux, qui connaît le sujet lit les messages — puis installez l'application
ntfy sur votre téléphone et abonnez-vous à ce sujet.

```bash
crontab -e
```

```cron
*/5 * * * * cd /opt/haron && ALERTE_URL=https://ntfy.sh/haron-VOTRE-MOT-SECRET ALERTE_COURRIEL=vous@exemple.com SENTRY_CRON_URL=https://oNNN.ingest.de.sentry.io/api/NNN/cron/haron/CLE/ REPARER=1 ./scripts/surveillance.sh >> /opt/haron/surveillance.log 2>&1
```

Le script :

- interroge `/healthz` toutes les cinq minutes ;
- exige **deux échecs de suite** avant d'alerter — un réseau qui hoquette une
  fois n'est pas une panne, et une alerte qui crie pour rien finit par être
  ignorée, ce qui est pire que pas d'alerte ;
- alerte **une seule fois** par panne, puis une fois au retour ;
- avec `REPARER=1`, tente un `docker compose up -d` avant d'alerter — ce qui
  aurait suffi à plusieurs pannes ordinaires.

Vérifiez-le tout de suite, en le pointant sur une adresse morte :

```bash
ADRESSE_SANTE=https://peluqueria-haron.duckdns.org/inexistant ./scripts/surveillance.sh
./scripts/surveillance.sh    # deuxième échec : l'alerte part
```

### Les sortir de la machine

Une sauvegarde qui dort à côté de la base disparaît avec elle. Object Storage
offre 20 Go gratuits :

```bash
# une fois
sudo apt-get install -y python3-pip && pip3 install oci-cli
oci setup config
oci os bucket create --name sauvegardes-haron --compartment-id <votre OCID>

# puis, dans la ligne de cron, avant la commande :
SEAU_OCI=sauvegardes-haron
```

> 🔑 **La sauvegarde de la base ne suffit pas.** Les numéros WhatsApp et les
> liens de suivi y sont chiffrés avec `APP_ENCRYPTION_KEY`, qui vit dans `.env`,
> pas dans la base. **Gardez une copie de `.env` ailleurs** — sans elle, une
> restauration rend des numéros illisibles.

### Restaurer

```bash
cd /opt/haron
docker compose -f docker-compose.oci.yml exec -T base \
  pg_restore -U haron -d haron --clean --if-exists /sauvegardes/haron-2026-09-23_0315.dump
```

Essayez-la **au moins une fois**, sur une base jetable. Une sauvegarde jamais
restaurée n'est pas une sauvegarde.

---

## 9 bis. Héberger une seconde application sur la même machine

La machine peut servir plusieurs sites : le salon tient sur une fraction de ses
cœurs. Mais **la configuration de l'autre application ne doit jamais vivre dans
les fichiers suivis par git** — sinon chaque mise à jour du salon se retrouve
bloquée par elle, avec un message qui ne dit pas pourquoi.

Deux emplacements sont prévus pour ça. Tous deux sont ignorés par git : ce qu'on
y met reste sur la machine et ne part jamais dans le dépôt, qui est public.

### `caddy.d/*.caddy` — les autres sites

Le `Caddyfile` les importe tout seul. Un dossier vide est le cas normal d'une
installation qui n'héberge que le salon.

```bash
mkdir -p /opt/haron/caddy.d
nano /opt/haron/caddy.d/mon-autre-site.caddy
```

```caddyfile
mon-autre-site.example.org {
	encode zstd gzip
	reverse_proxy autre-app:3000
}
```

Caddy demandera son certificat exactement comme pour le salon.

### `docker-compose.local.yml` — ce qui n'appartient qu'à cette machine

Un réseau partagé avec l'autre application, un volume, un service de plus.
`deployer.sh` l'ajoute automatiquement s'il le trouve, en plus du fichier
principal.

```yaml
services:
  caddy:
    networks:
      - default
      - proxy

networks:
  proxy:
    external: true
```

> **Le nom du conteneur compte, et ça se paie cher.** Sur un réseau partagé,
> deux conteneurs nommés `app` se résolvent **au hasard** : le salon sert alors
> les pages de l'autre site une fois sur deux, sans la moindre erreur nulle
> part. C'est arrivé le 25 septembre 2026, et il a fallu regarder le titre de
> la page servie pour le voir.
>
> Le salon vise donc `haron-app`, un alias qui n'appartient qu'à lui (déclaré
> dans `docker-compose.oci.yml`). Donnez de même à l'autre application un alias
> qui lui est propre — `location-app`, par exemple — et employez-le dans son
> bloc Caddy. **Ne laissez jamais `app` des deux côtés.**

> **Un port ne se partage pas.** Ce sont les ports 80 et 443 du Caddy du salon
> qui servent tout le monde ; l'autre application ne les publie pas, elle est
> jointe par le réseau interne. Deux conteneurs qui réclament le 443 ne
> démarrent pas tous les deux, et le second échoue au lancement.

> **Pourquoi ces deux fichiers existent.** Le 25 septembre 2026, la
> configuration d'une seconde application avait été écrite directement dans le
> `Caddyfile` et dans `docker-compose.oci.yml`. Les deux sont suivis par git :
> le dossier est donc resté « sale » en permanence, et `deployer.sh` a refusé
> toutes les mises à jour du salon jusqu'à ce qu'on comprenne pourquoi. Jeter
> les modifications aurait mis l'autre application hors ligne.

---

## 10. Mettre à jour

```bash
cd /opt/haron && ./scripts/deployer.sh
```

Une seule commande, qui **vérifie et sait revenir en arrière** :

1. refuse de partir si des fichiers suivis par git sont modifiés — c'est
   exactement ce qui a fait échouer un `git pull` en silence le 24 septembre,
   et laissé le serveur deux versions en retard sans que rien ne le dise ;
2. demande au salon **quelle version il sert** (`/api/version`), étiquette
   l'image en place, puis tire, construit et démarre ;
3. attend que `/healthz` réponde — quatre-vingt-dix secondes au plus ;
4. **si le salon ne répond pas, il remet l'ancienne version, la redémarre, et
   le dit.** Un déploiement raté ne doit jamais laisser le salon à terre.

À la fin, il affiche la version réellement déployée et la commande exacte pour
revenir en arrière à la main. Si elle ne correspond pas à ce qui vient d'être
construit, il le dit et sort en erreur — une image non reconstruite ne doit pas
passer pour un déploiement réussi.

> **Il compare ce qui tourne, pas ce qui est sur le disque.** La première
> version comparait le `HEAD` de git avant et après son propre `git pull` :
> quelqu'un qui avait déjà tiré à la main tombait sur « déjà à jour, rien à
> faire » alors que le conteneur servait toujours l'ancienne image. Le défaut
> ne s'est vu qu'au `npm error Missing script` d'une commande ajoutée la veille.
>
> Le disque ne dit rien de ce qui est en service : seul le salon le sait.
> S'il ne répond pas du tout, le script reconstruit sans poser de question.
>
> `./scripts/deployer.sh --forcer` reconstruit même quand la version en service
> est déjà la bonne — utile après une modification du `Dockerfile` ou du `.env`.

Le schéma se réapplique tout seul, et il est idempotent. La file du jour, les
réglages, les fauteuils, les tarifs et les congés sont en base : **rien n'est
perdu**, même en pleine journée. Le `.env`, les photos et les sauvegardes sont
hors de git et hors de l'image — le script n'y touche pas.

> Les scripts sont enregistrés exécutables dans le dépôt : il n'y a **pas** de
> `chmod` à faire. Un `chmod +x` créerait au contraire une modification suivie
> par git, et `deployer.sh` refuserait alors de partir — à juste titre.

---

## 11. Surveiller

```bash
# état des conteneurs
docker compose -f docker-compose.oci.yml ps

# sonde de santé
curl -s https://file.peluqueria-haron.com/healthz

# journaux de l'application
docker compose -f docker-compose.oci.yml logs -f app

# place disque
df -h /
```

Dans l'application : **Chiffres → État du service** (gérant) dit si la base
accepte d'écrire, où en est la boîte WhatsApp, et combien d'écrans sont
connectés en direct.

---

## 12. À savoir sur l'offre gratuite

**Oracle peut récupérer une machine *Always Free* restée longtemps inactive.**
Un salon en service a du trafic tous les jours, le cas ne devrait donc pas se
présenter — mais vérifiez la politique en vigueur sur votre compte, et gardez
vos sauvegardes **hors de la machine** : c'est la seule vraie protection, contre
ce risque comme contre tous les autres.

Passer le compte en **Pay As You Go** ne coûte rien tant que vous restez dans
les limites *Always Free*, et lève cette contrainte. À vous de voir.

**Surveillez le quota de trafic sortant** (10 To/mois) si vous ajoutez un jour
des images lourdes. En l'état, l'application sert quelques dizaines de kilo-
octets par visite : il n'y a aucun risque d'en approcher.

---

## Ce guide en une page

```bash
# 1. machine ARM Ampere A1, Ubuntu 22.04, 2 OCPU / 12 Go
# 2. Security List : 80 et 443 en TCP depuis 0.0.0.0/0
# 3. sur la machine :
sudo iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
# 4. enregistrement DNS A vers l'IP publique
# 5. Docker (étape 5)
# 6. git clone, keygen, .env
# 7. docker compose -f docker-compose.oci.yml up -d --build
# 8. cron pour les sauvegardes
```
