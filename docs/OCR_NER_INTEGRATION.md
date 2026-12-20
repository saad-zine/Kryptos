# Pipeline OCR / NER / floutage — documentation d'intégration

Ce module (`src/anonymizer/imaging/`) ajoute un pipeline multimodal au package
Python existant `anonymizer`. Il est **additif** : les détecteurs existants,
`detectors/ner.py` et l'OCR/NER de l'équipe ne sont pas modifiés. Côté web,
seuls un aperçu du PDF traité et un bouton de téléchargement ont été ajoutés
au parcours image/PDF existant.

## Ce que fait le pipeline

```
Image ou PDF scanné
   │
   ▼
documents.py       → pages BGR (EXIF appliqué, PDF rasterisé page par page)
   │
   ▼
preprocess.py      → OpenCV : resize borné (2560 px), deskew ±15°,
   │                 débruitage médian seulement si bruit estimé, CLAHE
   │                 + Transform inversible (processed → original)
   ├──────────────► rapidocr_engine.py  RapidOCR PP-OCRv5 Latin (fr/en,
   │                    accents conservés) ; ocr_engine.py EasyOCR pour
   │                    l'arabe + repli si RapidOCR/modèle absent ; les deux
   │                    sont fusionnés par CompositeOcrEngine si fr/en + ar
   │                    → blocs {text, bbox ORIGINALE, confidence, language,
   │                      orientation}
   │
   ├──────────────► faces.py        YuNet sur l'image ORIGINALE
   │                    multi-échelle (pleine image + tuiles + upscale),
   │                    marge 15 % → FaceBox[] (coordonnées originales)
   │
   ▼
mapping.py         → ordre de lecture (LTR/RTL), segments caractère → bloc
   │                 + entités NER → bbox(s), ou `resolved=False`
   ▼
faces.blur_faces   → flou des visages UNIQUEMENT (le texte n'est jamais masqué)
   │
   ▼
validation.py      → pixels hors visages inchangés + visages réellement floutés
   │
   ▼
output.py          → PDF : 1 page par page source, une seule représentation
                     du document : image finale (visages floutés) plein cadre
                     + couche texte OCR BRUTE invisible superposée aux bbox
```

### Règles importantes

- **Coordonnées** : toutes les bbox publiques (`OcrBlock.bbox`, `FaceBox.bbox`,
  `ResolvedEntity.boxes`) sont dans le repère de l'image **originale**.
  `Transform` stocke la matrice `processed → original` et garantit l'aller-retour.
  `OcrBlock.orientation` est l'angle anti-horaire visuel (degrés) de la ligne de
  base OCR dans ce même repère, calculé depuis les 4 points du quad OCR mappés
  un à un (le resize et le deskew sont donc défaits aussi pour l'angle).
- **Texte jamais masqué** : le floutage ne touche que les boîtes de visages, et
  `validation.validate_blur` vérifie que tout pixel hors visage est identique.
- **Mapping honnête** : une entité qui couvre plusieurs blocs OCR est résolue
  vers l'union de ses blocs ; une entité dont les offsets ne correspondent à
  aucun bloc est marquée `resolved=False` avec une raison, jamais déplacée.
- **Statuts** :
  - `success` : OCR ok, visages ok, NER ok, aucune entité non résolue, validation ok.
  - `partial` : OCR ou visages en échec/indisponible, NER en échec, ou entité non résolue.
  - `failed` : validation qualité en échec ou aucune image produite.
  - `unavailable` : modèle YuNet absent.
- **Isolation des branches** : l'échec de l'OCR n'empêche pas le floutage des
  visages, et inversement ; l'erreur est consignée dans `PageAnalysis`.
- **Aucune PII dans les logs** : les messages ne contiennent que des compteurs,
  des statuts et des noms de classe d'exception.

## Utilisation

### CLI (image ou PDF → PDF téléchargeable)

```bash
uv run python -m anonymizer.imaging.cli scan.pdf -o anonymise.pdf
uv run python -m anonymizer.imaging.cli photo.jpg -o anonymise.pdf --blur-style pixelate
```

Le PDF contient uniquement l'image avec les visages floutés, sur laquelle est
superposée une couche texte OCR **invisible**, sélectionnable et copiable, calée
sur les bboxes des blocs OCR. Il n'y a **pas** de transcription visible sous
l'image ni de page texte séparée. Codes de sortie : `0` succès, `1` résultat
partiel (PDF écrit), `2` erreur (pas de PDF). Seuls des compteurs et statuts sont
affichés.

### Bibliothèque Python

```python
from anonymizer.imaging import (
    YuNetFaceDetector, analyze_document, build_ocr_engine, load_page_images,
)

images = load_page_images("scan.pdf")
document = analyze_document(
    images,
    ocr=build_ocr_engine(("fr", "en", "ar")),  # RapidOCR Latin + EasyOCR arabe
    faces=YuNetFaceDetector(),        # ou None si le modèle est absent
    ner=None,                         # brancher votre modèle ici (voir plus bas)
    output_pdf=True,
)
print(document.status, len(document.pages), len(document.pdf_bytes or b""))
open("anonymise.pdf", "wb").write(document.pdf_bytes)
```

## Brancher le modèle NER de l'équipe

Le pipeline ne dépend que du protocole `NerService` (`ner_adapter.py`) :

```python
from anonymizer.imaging.ner_adapter import NerEntity, NerRequest

class MonModeleNer:
    def detect(self, request: NerRequest) -> list[NerEntity]:
        # request.text : texte reconstruit en ordre de lecture
        # request.blocks : blocs OCR
        # request.segments : correspondance caractère -> index de bloc
        # request.language : langue dominante de la page
        returns = mon_modele(request.text)
        return [
            NerEntity(
                text=request.text[span.start:span.end],
                label=span.label,
                start=span.start,          # offsets dans request.text
                end=span.end,
                score=span.score,
            )
            for span in returns
        ]
```

Exigences du contrat :

- `start`/`end` sont des offsets de caractères dans `request.text`.
- `request.text[start:end]` doit être égal à `text.strip()` de l'entité.
- Une entité peut couvrir plusieurs blocs : le mapping gère l'union des bbox.
- Ne pas renvoyer d'offsets approximatifs : une entité mal alignée sera marquée
  `resolved=False` et fera passer la page en `partial`.

Adaptateurs fournis **uniquement pour les tests et la démonstration** :

- `ExistingEngineNerAdapter` : enveloppe le `DetectionEngine` regex/checksum
  existant. Ce n'est **pas** le NER final.
- `NullNerAdapter` : ne renvoie rien.

## Modèle YuNet

Le fichier ONNX n'est pas versionné (`models/*.onnx` est ignoré par Git).
`scripts/dev-all.mjs` le télécharge automatiquement s'il manque avant de
démarrer l'API. Sinon :

```bash
uv run python scripts/download_yunet.py
# ou
export ANONYMIZER_YUNET_MODEL=/chemin/face_detection_yunet_2023mar.onnx
```

Le détecteur YuNet tourne sur l'image originale, en pleine résolution puis par
tuiles recouvrantes (1280 px, chevauchement 25 %) pour ne pas manquer un petit
visage sur une grande page ; s'il ne trouve rien, il réessaie sur une copie
agrandie (×2 max). Chaque boîte est élargie de 15 % pour couvrir cheveux, menton
et oreilles, et le flou gaussien adapte sa force à la taille du visage.

Sans modèle, la branche visages est `unavailable` et la page passe en `partial`
(le pipeline ne prétend jamais que l'image est sûre). L'API retente le
chargement à la requête suivante : déposer le modèle dans `models/` pendant que
le serveur tourne suffit à activer le floutage.

## Modèle OCR (RapidOCR PP-OCRv5 Latin)

Pour le français et l'anglais, `build_ocr_engine` utilise RapidOCR
(`rapidocr-onnxruntime`) avec le modèle de reconnaissance PP-OCRv5 Latin, qui
conserve les accents (`Célia`, `Chargée`, `Expériences`). Le modèle de
reconnaissance n'est pas versionné avec le dépôt ; `scripts/dev-all.mjs` le
télécharge automatiquement s'il manque avant de démarrer l'API. Sinon :

```bash
uv run python scripts/download_ocr_models.py
# ou
export ANONYMIZER_RAPIDOCR_LATIN_MODEL=/chemin/latin_PP-OCRv5_rec_mobile.onnx
```

Le modèle de détection est inclus dans le paquet RapidOCR ; seul le modèle de
reconnaissance Latin (~8 Mo) est téléchargé. L'arabe reste pris en charge par
EasyOCR (modèles téléchargés au premier usage) ; quand `fr`/`en` et `ar` sont
demandés ensemble, `CompositeOcrEngine` exécute les deux moteurs sur la même
image et fusionne leurs blocs. Si le paquet RapidOCR ou le modèle Latin est
absent, tout bascule sur l'ancien moteur EasyOCR unique : le pipeline reste
fonctionnel, avec un texte français moins précis.

Pour un document uniquement latin, demander `--languages fr,en` (CLI) ou
`languages=fr,en` (API, formulaire) évite de charger et d'exécuter EasyOCR
pour l'arabe : le traitement reste nettement plus rapide.

## PDF de sortie

- 1 page PDF par page source, au format exact de l'image source (échelle 0,75
  px → pt, soit 96 dpi) ; une seule représentation visuelle du document.
- L'image finale (visages floutés, pixels du texte intacts) remplit la page ; il
  n'y a aucune transcription visible en dessous.
- Chaque bloc OCR est ajouté en **mode texte invisible** (`3 Tr`) à la position,
  la taille approximative, l'orientation (`orientation` du bloc) et dans l'ordre
  de lecture de son OCR, avec étirement horizontal pour couvrir la largeur de la
  bbox.
- **Fidélité à l'OCR, arabe et lignes mixtes comprises** : les glyphes invisibles
  sont des placeholders ASCII étirés sur la bbox, encapsulés dans un span PDF
  `/ActualText` encodé en UTF-16BE (`<FEFF…>`) contenant la chaîne OCR **exacte**.
  `page.get_text()` et la sélection renvoient donc le texte OCR brut non modifié,
  en ordre logique (accents, arabe RTL, chiffres et latin mêlés, erreurs OCR
  incluses), sans réordonnancement bidi par le lecteur. Vérifié avec MuPDF
  (PyMuPDF) dans les tests ; les autres lecteurs (navigateur, Acrobat, etc.)
  n'ont pas été testés ici et doivent prendre en charge `/ActualText` pour que
  la copie renvoie le texte logique exact.
- `PageAnalysis.text_anonymized = False` et avertissement explicite : la couche
  texte n'est **pas** anonymisée tant que le modèle NER n'est pas branché (le
  texte copié correspond à l'OCR brut).
- Métadonnées vidées : pas d'`Author`/`Producer`/`Creator`/`Subject`, date de
  création fixée au `2000-01-01T00:00:00Z`, image JPEG réencodée (pas d'EXIF).
- Police Unicode requise pour l'arabe : `ANONYMIZER_PDF_FONT` ou police système
  détectée (Arial sous Windows, DejaVu/Noto sous Linux).
- Limite connue : l'orientation est déduite du quad OCR ; le sens de lecture
  d'un texte strictement vertical (±90°) n'est pas distinguable par géométrie
  seule (convention +90° retenue). Les textes quasi-horizontaux et inclinés
  (cas courant) sont gérés.

## API HTTP optionnelle

L'API FastAPI vit dans `src/anonymizer/api/` et reste une **extra optionnelle** :

```bash
# installation + lancement local (modèles EasyOCR/YuNet requis)
uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000
```

Endpoints :

- `GET /health` → `{"status": "ok", ...}`
- `GET /v1/models` → `{"object": "list", "data": []}` (réponse minimale pour
  les outils locaux qui sondent un serveur compatible OpenAI sur le port 8000 ;
  ce service n'expose pas de modèles de chat)
- `GET /docs` → documentation interactive Swagger
- `POST /analyze` (`multipart/form-data`) :
  - `file` : image (png, jpg, jpeg, bmp, tif, tiff, webp) ou PDF scanné
  - `blur_style` : `gaussian` | `pixelate` | `solid` (défaut `gaussian`)
  - `dpi` : rasterisation PDF, 72 à 600 (défaut 200)
  - `languages` : sous-ensemble de `fr,en,ar` (défaut `fr,en,ar`)

Réponse nominale : `200 application/pdf` avec
`Content-Disposition: attachment; filename="anonymized.pdf"` et des en-têtes de
synthèse (exposés en CORS) :

| En-tête | Contenu |
|---|---|
| `X-Anonymizer-Status` | `success` / `partial` / `failed` |
| `X-Anonymizer-Pages`, `-Faces`, `-Entities`, `-Unresolved` | compteurs |
| `X-Anonymizer-Text-Anonymized` | toujours `false` aujourd'hui |
| `X-Anonymizer-Warnings` | avertissements (URL-encodés, chaînes contrôlées, sans PII) |

Codes d'erreur : `400` fichier indécodable/vide, `413` trop volumineux,
`415` type non supporté, `422` options invalides ou PDF non générable,
`500` échec d'analyse (message générique). Aucun texte OCR n'est renvoyé ni
journalisé dans les en-têtes ou erreurs.

Variables d'environnement :

- `ANONYMIZER_ALLOWED_ORIGINS` : origines CORS séparées par des virgules
  (défaut `http://localhost:3000,http://127.0.0.1:3000`)
- `ANONYMIZER_MAX_UPLOAD_MB` : taille max d'upload (défaut 25)
- `ANONYMIZER_YUNET_MODEL`, `ANONYMIZER_PDF_FONT`,
  `ANONYMIZER_RAPIDOCR_LATIN_MODEL` : voir plus haut

Les requêtes sont sérialisées par un verrou, car les readers EasyOCR ne sont
pas conçus pour des appels concurrents. Les modèles OCR/YuNet sont chargés
paresseusement au premier appel.

Exemple :

```bash
curl -f -X POST http://127.0.0.1:8000/analyze \
  -F "file=@scan.pdf" -F "blur_style=gaussian" \
  -D headers.txt -o anonymise.pdf
```

### Interface web

Dans `web/src/routes/anonymize.tsx`, un panneau optionnel « Optional: face-blurred
PDF (local Python service) » apparaît pour les images et PDFs, en plus du
parcours d'anonymisation dans le navigateur qui reste le défaut :

1. « Blur faces → PDF » envoie le fichier à `POST /analyze` ;
2. l'interface affiche les compteurs et le statut ; dès que le PDF est prêt, le
   panneau montre un **aperçu du PDF traité** (iframe sur le blob PDF, avec ses
   visages floutés et sa couche texte superposée) et un bouton « Download PDF »,
   accompagné de l'avertissement explicite que la couche texte est du texte OCR
   brut non anonymisé ; les avertissements et un message explicite apparaissent
   aussi si le statut n'est pas `success` ou si aucun visage n'a été flouté ;
   ce résultat ne remplace jamais la copie anonymisée sûre (PDF rasterisé) du
   parcours navigateur ;
3. en cas de service indisponible, un message explique la commande de
   lancement, sans bloquer l'OCR/anonymisation texte existante dans le
   navigateur.

L'URL de l'API se configure avec `VITE_ANONYMIZER_API_URL` (défaut
`http://localhost:8000`). Voir `web/.env.example`. Le reste de l'application
reste 100 % client : aucun comportement existant n'est modifié si le service
Python n'est pas lancé.

Pour lancer les deux en une seule commande :

```bash
cd web
npm run dev:all
```

(ou depuis la racine : `node scripts/dev-all.mjs`). Le lanceur télécharge les
modèles YuNet et PP-OCRv5 Latin s'ils manquent, démarre Uvicorn sur
`http://127.0.0.1:8000` et Vite sur `http://localhost:3000`, préfixe les logs
`[api]`/`[web]`, et arrête l'autre processus si l'un s'arrête ou sur `Ctrl+C`.
`ANONYMIZER_API_PORT` et `ANONYMIZER_WEB_PORT` permettent de changer les ports
par défaut. Si un port par défaut est déjà occupé (serveur resté ouvert ou autre
projet), le lanceur prend automatiquement le suivant libre (ex. 8001/3001) et
passe la bonne URL d'API à Vite, au lieu d'échouer avec `WinError 10048`.

## Prérequis et limites

- RapidOCR est bundlé avec son modèle de détection ; le modèle Latin est
  téléchargé par `scripts/download_ocr_models.py`. EasyOCR (arabe / repli)
  télécharge ses modèles au premier usage (réseau). Les tests unitaires
  injectent de faux moteurs et ne téléchargent rien.
- `pymupdf` est utilisé pour rasteriser les PDF d'entrée ; `fpdf2` écrit le PDF
  de sortie ; `opencv-python-headless` et `pillow` sont des dépendances directes.
  `pyproject.toml` surcharge la dépendance `opencv-python` de RapidOCR pour
  n'installer qu'une seule implémentation OpenCV (`headless`).
- La mission 7 (masquage des zones OCR) est **hors périmètre** : le texte n'est
  jamais masqué.
- L'arabe passe toujours par EasyOCR, perfectible sur les textes très serrés ou
  minuscules ; la passe de secours (1,5×) améliore le rappel mais rallonge les
  pages quasi vides. Le texte OCR n'est jamais utilisé pour flouter : seuls les
  visages sont masqués.
- `estimate_skew` ignore les gros composants pleins (photos, portraits) afin
  qu'un visage ou une illustration ne fasse pas pivoter à tort une page droite
  vers la limite ±15° ; un test couvre ce cas.
- La couche texte PDF superposée dépend de `/ActualText` pour la copie exacte
  des lignes arabes/mixtes ; le rendu visuel, lui, ne dépend d'aucune police
  arabe du lecteur. Limite connue : le sens de lecture d'un texte vertical
  ±90° n'est pas déterminé (convention +90°).
- La passe de secours EasyOCR ne s'applique qu'aux pages quasi vides (≤ 4 blocs
  ou ≤ 160 caractères) ; elle ne rattrape pas une page partiellement reconnue.
- L'API FastAPI et le bouton web existent (extra `api`), mais le service Python
  doit tourner séparément : le déploiement statique Vercel de `web/` ne
  l'héberge pas, et l'interface reste utilisable sans lui (fonctions
  navigateur inchangées).

## Tests

```bash
# suite rapide (aucun modèle, aucun réseau) — inclut tests/test_mandatory_cases.py
uv run --extra dev pytest

# tests d'intégration (YuNet présent ou dataset externe fourni)
uv run --extra dev pytest -m integration
```

`tests/test_mandatory_cases.py` couvre les cas obligatoires (personne + texte
français, personne + texte arabe, personne + texte anglais, plusieurs visages +
plusieurs blocs, blocs d'orientations différentes) : le texte visible est rendu
réellement dans l'image, les visages sont des zones dessinées, et les sorties
OCR/visages sont fournies de façon déterministe pour vérifier sans réseau ni
aléa : floutage réel des visages, pixels du texte intacts, couche PDF invisible
strictement identique au rendu sans texte, extraction/copie exacte égale à
l'OCR, alignement des spans sur les bboxes, orientation, sortie CLI et
téléchargement HTTP. Un E2E manuel avec les vrais modèles (RapidOCR PP-OCRv5
Latin, EasyOCR arabe, YuNet sur photo réelle) a aussi été exécuté sur des pages
synthétiques FR/EN/AR, multi-visages et texte incliné ±12–14° (vraie sortie
OCR, y compris CLI) : il confirme le floutage, la conservation du texte,
l'orientation et l'extraction exacte ; il n'est pas automatisé dans la suite
car il dépend de modèles non versionnés et EasyOCR arabe prend ~100 s par page
sur CPU.

Dataset de l'équipe : définir `ANONYMIZER_TEST_DATASET` vers un dossier
d'images/PDF avant de lancer les tests `integration`.

## OCR web : prétraitement, qualité PDF, hors-ligne et benchmark

Le parcours navigateur (`web/src/lib/ocr.ts`, `docling.worker.ts`) traite les
images et PDF scannés dans un Web Worker (l'interface reste réactive) et de
façon locale pour l'extraction de texte et les pièces jointes (`extractText`).
Le pipeline d'anonymisation de documents (`pdf-pipeline.ts`, `ocr-geometry.ts`)
garde Tesseract.js et sa géométrie mot à mot pour l'anglais, le français et
l'arabe afin de produire les boîtes de rédaction exactes :

- **Orientation EXIF** : `createImageBitmap(..., { imageOrientation: "from-image" })`
  redresse les photos avant OCR (côté worker et côté page avant envoi du bitmap).
- **Prétraitement** (`web/src/lib/ocr/preprocess.ts`) appliqué à chaque page
  avant Docling, dans le worker :
  1. redimensionnement borné (côté long max 2560 px ; petite image agrandie
     jusqu'à côté court 1000 px, facteur max ×2) pour les petits caractères ;
  2. deskew par profil de projection (±15°, pas 0,5°, seuil 0,3°) en ignorant
     les gros composants pleins (photos/illustrations) pour ne pas incliner une
     page droite ;
  3. débruitage médian 3×3 **seulement** si l'estimation de bruit (Immerkaer)
     dépasse 3,0 — un rendu propre n'est pas flouté ;
  4. contraste local type CLAHE (grille 8×8, clip 1,5) sur la luminance, la
     teinte étant conservée.
  Les étapes effectivement appliquées sont consignées par page.
- **Qualité du texte embarqué des PDF** (`web/src/lib/ocr/pdf-text-quality.ts`) :
  une page n'utilise son texte natif que si sa qualité est suffisante (au moins
  24 caractères, majorité de lettres/chiffres, mots réels, pas de caractères de
  remplacement `U+FFFD`, usage privé, caractères de contrôle, répétitions
  excessives ni fragments d'une lettre). Sinon la page est rasterisée à 2 px/pt
  et passée à l'OCR ; les pages sont traitées dans l'ordre et jointes par page.
- **Hors-ligne** (`web/src/lib/ocr/model-cache.ts`) : les modèles et le
  dictionnaire de reconnaissance uniquement sont mis en Cache Storage
  (`nemo-ocr-models-v1`) après le premier téléchargement. Les lancements
  suivants n'ont plus besoin du réseau ; aucun contenu de document n'est mis en
  cache ni envoyé. Un cache indisponible/plein retombe simplement sur le
  téléchargement en ligne.
- **Progression et annulation** : `OcrProgress` expose les étapes
  `loading`/`extracting`/`rendering`/`recognizing` avec page et nombre de pages.
  Un `AbortSignal` traverse `extractText` → `ocrFile` → worker ; annuler un
  travail déjà envoyé termine le worker WASM (seul moyen d'interrompre une
  exécution synchrone Docling/ONNX), le prochain démarrage crée un worker neuf.
  L'interface affiche un bouton **Cancel** et annule aussi lors d'un nouveau
  fichier, d'un changement de source ou au démontage.
- **Benchmark et fixtures** : `tests/fixtures/ocr/` contient 10 fixtures
  synthétiques déterministes (FR, EN, AR, mixte, page inclinée 4°, faible
  contraste, scan bruité, photo EXIF, tableau/formulaire, PDF scanné 2 pages ;
  identités fictives, aucune PII réelle) avec `manifest.json` et
  `generate_fixtures.py`. `training/ocr_bench.py` compare le baseline EasyOCR
  `en` seul, le moteur multilingue RapidOCR Latin + EasyOCR arabe brut, puis
  avec prétraitement (CER, WER, rappel de champs, latence) et écrit
  `training/ocr_bench.json`. Utiliser `--configs` pour ne lancer qu'une partie
  (EasyOCR arabe est lent sur CPU) ; un lancement partiel fusionne ses
  résultats dans un rapport existant sans effacer les autres configurations
  (`--replace` pour écraser, `--output` pour écrire ailleurs).

Tests associés : `web/src/lib/ocr/*.test.ts` (`npm test`) couvrent deskew,
débruitage conditionnel, contraste, qualité du texte PDF et cache hors-ligne ;
`tests/test_ocr_bench.py` couvre la matrice de fixtures, les métriques, les
pannes par page et le rapport enregistré.

Dernier résultat local CPU (10 fixtures synthétiques, 11 pages ; CER/WER plus
bas = mieux) :

| Configuration | CER | WER | Rappel de champs |
| --- | ---: | ---: | ---: |
| `baseline_eng_only_raw` | 0.179 | 0.227 | 0.758 |
| `multilingual_raw` | 0.069 | 0.086 | 0.900 |
| `multilingual_preprocessed` | 0.043 | 0.052 | 0.917 |

Détail par fixture, étapes de prétraitement et latences dans
`training/ocr_bench.json`. Les latences sont des temps mur mesurés sur CPU et
varient selon la charge de la machine.
