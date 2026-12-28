# Kryptos architecture

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#ffffff","primaryTextColor":"#000000","primaryBorderColor":"#000000","lineColor":"#000000","secondaryColor":"#ffffff","secondaryTextColor":"#000000","secondaryBorderColor":"#000000","tertiaryColor":"#ffffff","tertiaryTextColor":"#000000","tertiaryBorderColor":"#000000","background":"#ffffff","mainBkg":"#ffffff","nodeBorder":"#000000","clusterBkg":"#ffffff","clusterBorder":"#000000","edgeLabelBackground":"#ffffff","textColor":"#000000","fontFamily":"Arial, sans-serif"}}}%%
flowchart LR
  User([User])

  subgraph Browser["Browser — Kryptos web app"]
    direction TB
    Routes["Routes<br/>Dashboard · Anonymize · Chat · History · Settings · Docs"]
    Composer["Composer + live anonymized preview"]
    Detect["Detection orchestrator<br/>detect.ts"]
    LocalRules["Local masking<br/>regex/checksum rules · glossary · faker · ledger"]
    Docs["Document pipeline<br/>pdf-pipeline · Docling worker · Tesseract OCR · MediaPipe faces · canvas redaction"]
    Leak["Reply audit + leak scan<br/>leak.ts · chat-wire.ts"]
    Store[("Browser storage<br/>localStorage vault · IndexedDB history · Cache Storage")]
  end

  subgraph AppServer["TanStack Start server functions — local Node or Vercel Nitro"]
    Relay["Relay<br/>relay.ts — chat · model discovery · Groq detection"]
  end

  subgraph LocalServices["Optional local Python services"]
    NER["anonymizer.service :8123<br/>Fine-tuned NER model_v2 · PyTorch CUDA/CPU"]
    FaceAPI["FastAPI imaging API :8000<br/>OpenCV OCR · YuNet face blur · PDF/PNG"]
  end

  subgraph Azure["Azure hosting"]
    ACR["Azure Container Registry<br/>kryptosdetectsaad"]
    ACA["Azure Container App<br/>kryptos-detect · 4 vCPU / 8 GiB · port 8123"]
  end

  subgraph External["External services"]
    Provider["User's LLM provider API"]
    Groq["Groq API"]
    CDN["Public asset CDN<br/>OCR · MediaPipe · WASM models"]
  end

  subgraph Repo["Build and deploy"]
    Weights[("training/model_v2<br/>2.8 GB checkpoint")]
    Docker["Dockerfile.detect / Dockerfile.api"]
    GitHub["GitHub<br/>saad-zine/Kryptos"]
    CI["GitHub Actions CI<br/>typecheck · lint · tests · build"]
    Vercel["Vercel / Nitro web host"]
  end

  User --> Routes
  Routes --> Composer
  Routes --> Docs
  Routes --> Store

  Composer --> Detect
  Composer --> Leak
  Docs --> Detect
  Docs --> Store
  Docs -.->|"optional Blur faces → PDF"| FaceAPI

  Detect --> LocalRules
  Detect --> NER
  Detect --> Relay
  Detect --> Store
  Composer -->|"masked messages"| Relay
  Relay -->|"masked reply"| Leak
  Relay --> Provider
  Relay --> Groq
  Routes --> CDN
  Docs --> CDN

  NER --> Weights
  Weights --> Docker
  Docker --> ACR
  ACR --> ACA
  ACA -.->|"optional remote detector URL"| Detect

  GitHub --> CI
  GitHub --> Vercel
  Vercel --> Browser
  Browser -->|"user-triggered fetch"| Relay
```

Solid lines are local or deliberate user-triggered calls; dashed lines are optional paths. Document content stays in the browser unless the user configures a provider/Groq key, uses the hosted free tier (server-held Groq key, 3 + 3 runs/day), or points the detector at the Azure-hosted NER endpoint.

## Tier gratuit hébergé et application desktop

- **Free tier web** (`web/src/lib/quota-*.ts`, `relay-hosted.ts`) : 3 anonymisations + 3 messages de chat par jour UTC et par visiteur, sans compte. Identité = cookie `httpOnly` signé (`kryptos_device`) + plafond par IP hachée ; compteurs journaliers dans Upstash Redis (fallback mémoire en dev). Les clés personnelles (BYOK) restent illimitées. Sans clé, le serveur relaie vers Groq avec `GROQ_API_KEY` (budget plafonné) et rembourse un essai échoué.
- **Kryptos Local** (`desktop/`) : shell **Tauri 2** (Rust) + trois sidecars Python empaquetés par PyInstaller (`kryptos-detect` :8123, `kryptos-relay` :8124, `kryptos-imaging` :8765), liés à `127.0.0.1`. Au premier lancement, le shell télécharge le bundle de modèles (~3,1 Go, reprise + SHA-256) depuis `KRYPTOS_MODEL_BASE_URL`, puis démarre les sidecars. Le front est le même SPA Vite (`npm run build:desktop`), avec `createHashHistory()` et un relais BYOK local ; aucune clé hébergée n'est embarquée. Sans clé API, le chat bascule automatiquement sur le tier gratuit du site public (`/api/free/quota`, `/api/free/chat`, `/api/free/chat-run`, `/api/free/refund` via CORS) : 3 messages Groq par jour UTC et par IP hachée, sans cookie ni compte, avec passes signés à usage unique ; l'anonymisation reste locale et illimitée. Les releases GitHub (`Kryptos-Setup.exe`, `Kryptos.dmg`, `Kryptos.AppImage`) sont produites par `.github/workflows/release.yml` avec un flux `latest.json` pour la vérification de mise à jour.

## Technologies et outils

### Front-end et interface
- **React 19**, **TypeScript**, **Vite 8**
- **TanStack Router / TanStack Start** pour les routes et les server functions
- **Tailwind CSS 4**, **Base UI**, **Lucide React**, **Motion**, **Recharts**
- **Zustand** pour l’état applicatif et la persistance locale
- **Zod** pour la validation des schémas et des entrées

### Traitement local des documents
- **PDF.js** et **pdf-lib** pour lire, analyser et reconstruire les PDF
- **Docling.rs WASM** dans un Web Worker pour l’extraction de documents
- **Tesseract.js** pour l’OCR directement dans le navigateur
- **MediaPipe Tasks Vision** pour la détection de visages
- **ONNX Runtime Web** pour l’inférence de modèles côté client
- **Canvas API** pour la pixelisation, le masquage et l’export PNG/PDF

### IA et détection de données personnelles
- Modèle **OpenAIPrivacyFilterForTokenClassification** fine-tuné
  (`OpenMed/privacy-filter-multilingual-v2`, ~1,4 Md de paramètres)
- **PyTorch** et **Hugging Face Transformers** pour l’inférence et l’entraînement
- Détecteurs locaux : règles regex, validation de checksums, glossaire, NER
- **Groq API** en mode détecteur optionnel ou mode LLM pur
- Relais multi-fournisseurs compatible **OpenAI, Anthropic, Gemini, Groq, xAI et API OpenAI-compatible**
- Streaming des réponses et audit des fuites de tokens

### Back-end et services Python
- **Python 3.11+**, **FastAPI**, **Uvicorn**, **python-multipart**
- **OpenCV**, **RapidOCR / ONNX Runtime**, **EasyOCR**
- **PyMuPDF**, **Pillow**, **NumPy**, **fpdf2**
- **YuNet** pour la détection de visages dans le pipeline image
- **Faker** pour générer des substituts réalistes
- **uv** pour la gestion des dépendances, **pytest** et **Ruff** pour les tests et le lint

### Stockage et confidentialité
- **localStorage** pour les réglages, clés API et le registre de tokens
- **IndexedDB** pour l’historique local des documents
- **Cache Storage** pour les modèles OCR et WASM
- Traitement local-first, avec sorties réseau uniquement sur action explicite de l’utilisateur

### DevOps, cloud et déploiement
- **Git** et **GitHub**
- **GitHub Actions** pour la CI : typecheck, lint, tests et build ; workflow `Release Kryptos Local` sur tag `v*`
- **Docker** : `Dockerfile.detect` pour le service NER, `Dockerfile.api` pour l’API image
- **Vercel / Nitro** pour l’hébergement de l’application web
- **Upstash Redis** (REST) pour les compteurs de quota du free tier, **Groq** avec clé plafonnée
- **Tauri 2**, **PyInstaller** et **GitHub Releases** pour l’application desktop Kryptos Local
- **Azure Container Registry** (`kryptosdetectsaad`)
- **Azure Container Apps** (`kryptos-detect`, 4 vCPU / 8 GiB, port 8123)
- **Node.js 24** pour le front-end et la CI

