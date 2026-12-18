# Visual Furniture Sourcing Agent

An AI-powered furniture sourcing application. Given a reference photo of a piece of furniture from any source, it discovers candidate Alibaba listings, compares design similarity, and returns ranked products with seller information.

> Status: early development.
> - **Real:** image understanding (GPT-6 Luna), usable from a local CLI.
> - **Implemented, awaiting first authorized live run:** analysing a newly uploaded photo in the web app (one explicitly confirmed GPT-6 Luna request; the result becomes a saved reference). See [docs/new-photo-image-understanding.md](docs/new-photo-image-understanding.md).
> - **Implemented, awaiting first authorized live run:** automated Alibaba.com discovery through a third-party provider (Apify Actor `scrapewise/alibaba-com-scraper`, not an official Alibaba.com API; `pnpm discover:marketplace`).
> - **Real, operator-assisted:** Alibaba.com candidate intake. A person finds candidates with Alibaba Lens or Alibaba.com search and records them in a private manifest; the app imports them and searches nothing itself.
> - **Real, local:** visual shortlisting. SigLIP 2 image embeddings rank recorded candidates by cosine similarity to the reference (a retrieval signal, not a verified match).
> - **Real:** detailed visual verification with GPT-6.1 Sol (`pnpm verify:visual`; paid requests only with `--live` and an explicit cap), run on the four Ettrick candidates.
> - **Real, offline:** end-to-end orchestration (`pnpm source:auto`) from a saved reference to a consolidated sourcing result.
> - **Synthetic stubs:** mock discovery fixtures and mock visual verification. Real candidates without a Sol result are reported as "not assessed".
> - **Provisional:** ranking.
> - **Real, local:** a web interface for saved sourcing results — a plain-language simple view plus an advanced workspace with offline runs and private photo staging (`pnpm dev:local`).
> - **Real, local:** operator-assisted product intake for a newly analysed photo in the web app (`/sourcing/find/<case>`), producing a standard candidate manifest for the existing shortlisting and sourcing steps. See [docs/new-reference-candidate-acquisition.md](docs/new-reference-candidate-acquisition.md).
> - **Blocked:** automated marketplace discovery. No authorized source exists. The implemented scraper (Apify) and the implemented keyword search through an external search index (Exa, P1-009) both fail the project-policy check; see [docs/marketplace-source-authorization.md](docs/marketplace-source-authorization.md) and [docs/automated-sourcing-live-provider.md](docs/automated-sourcing-live-provider.md).
> - **Not available yet:** live end-to-end Alibaba sourcing.

## Requirements

- Node.js ≥ 22 (required by the OpenAI SDK; see `.nvmrc`)
- pnpm 10 (`corepack enable` will pick up the version from `package.json`)
- Python 3.11+ (3.13 tested) for the local SigLIP 2 component in `services/vision` only

## Getting started

```sh
pnpm install
pnpm dev        # http://localhost:3000
```

## Environment variables

`.env.example` at the repository root lists the environment variables the project uses. New variables are added there as integrations are implemented.

| Variable | Needed for | Default |
| --- | --- | --- |
| `OPENAI_API_KEY` | `pnpm analyze:image --live`; "Analyze this photo" in the local web app | — |
| `OPENAI_IMAGE_UNDERSTANDING_MODEL` | Image analysis | `gpt-6-luna` |

Put real values in your own private env file. Next.js loads env files from its app directory, not from the repository root, so variables for the web app go in `apps/web/.env.local`. All `.env` and `.env.*` files except `.env.example` are git-ignored. Never commit real credentials.

## Commands

Run from the repository root:

| Command          | Description                                 |
| ---------------- | ------------------------------------------- |
| `pnpm dev`       | Start the Next.js dev server                |
| `pnpm dev:local` | Start the local sourcing interface (private data enabled, loopback only): simple view at http://localhost:3000/sourcing, advanced workspace at `/sourcing/workspace` |
| `pnpm build`     | Production build of the web app             |
| `pnpm start`     | Serve the production build                  |
| `pnpm lint`      | Run ESLint                                  |
| `pnpm typecheck` | Generate Next.js route types and run `tsc`  |
| `pnpm test`      | Run unit tests (Vitest)                     |
| `pnpm demo:pipeline` | Run one synthetic sourcing workflow and print a summary (mock data only) |
| `pnpm analyze:image --file <path>` | Validate a local photo and show the request settings (dry run, no API call). Add `--live` for one paid GPT-6 Luna request; `--case <id> --output <file.json>` saves an evaluation record |
| `pnpm eval:images` | Offline image-understanding evaluation: reads saved runs and reviews and writes `report.json` and `report.md` (see [evals/image-understanding](evals/image-understanding/README.md)) |
| `pnpm source:candidates --case <id> --prepare\|--validate\|--run` | Operator-assisted Alibaba.com candidate intake from a saved fingerprint (offline; see [docs/alibaba-candidate-intake.md](docs/alibaba-candidate-intake.md)) |
| `pnpm shortlist:images --case <id> [--dry-run] [--top-k <n>]` | Rank a case's recorded candidates by SigLIP 2 image-embedding cosine similarity (local model; see [docs/visual-shortlisting.md](docs/visual-shortlisting.md)) |
| `pnpm verify:visual --case <id> [--dry-run\|--report]` | Detailed visual verification with GPT-6.1 Sol. Dry run by default; `--live` with `--listing-id`/`--all` and `--max-paid-requests` sends paid requests; `--report` compares saved results offline (see [docs/visual-verification.md](docs/visual-verification.md)) |
| `pnpm discover:products --case <id>` | Automatic product search from a photo's saved queries through Exa (an external search index restricted to Alibaba.com product pages). Dry run by default; `--live --confirm-paid-search` only when the source is eligible; `--status`, `--resume`, `--fetch-images` (see [docs/automated-sourcing-live-provider.md](docs/automated-sourcing-live-provider.md)) |
| `pnpm discover:marketplace --case <id> --provider apify --mode image\|keyword\|hybrid` | Automated candidate discovery via a third-party provider. Dry run by default; `--live` needs explicit caps and authorizations; `--resume`, `--replay` (offline), `--fetch-images` (see [docs/automated-marketplace-discovery.md](docs/automated-marketplace-discovery.md)) |
| `pnpm source:auto --case <id> --source curated\|provider-run\|provider-live --plan\|--run --offline` | Offline orchestration of the whole workflow into one sourcing result; also `--resume <run id> --offline` (see [docs/automated-sourcing-orchestration.md](docs/automated-sourcing-orchestration.md)) |
| `pnpm check`     | Lint, typecheck, test and build in sequence |

## Analysing a local furniture photo

```sh
# 1. Put your key in apps/web/.env.local (git-ignored):
#    OPENAI_API_KEY=...
# 2. Dry run: validates the file and prints the settings. Nothing is sent.
pnpm analyze:image --file "/path/to/chair.jpg"
# 3. Live: sends exactly one request to OpenAI (paid).
pnpm analyze:image --file "/path/to/chair.jpg" --live
#    Add --json for machine-readable output.
```

- **Input:**
  - JPEG, PNG or WebP, up to 10 MB. The format is detected from the file's content, not its extension.
  - Relative paths are resolved from the directory you run `pnpm` in.
  - The image bytes are sent unchanged as a base64 data URL with `detail: "high"`. They are not uploaded to storage, copied into the repo or logged.
- **Request:**
  - Responses API with Structured Outputs, reasoning effort `low`, max 4096 output tokens, 60 s timeout.
  - **No automatic retries**, `store: false`, no tools.
- **Output:**
  - Category and subtype, observed structure and appearance, inferred and unknown attributes, distinctive features, search queries, provenance and token usage.
  - The model output is not verified; inferred attributes are labelled as such.
- **Exit codes:** `0` success; `1` analysis failed (e.g. no furniture found, refusal, API error); `2` usage, input or configuration error.
- **Common errors:**
  - `OPENAI_API_KEY is not set`: add it to `apps/web/.env.local`.
  - `[authentication]` (401): invalid key.
  - `[permission]` (403) or `[model_not_found]` (404): the key's project has no access to the model.
  - `[rate_limit]` (429): rate limit or quota exceeded.
  - `[bad_request]` (400): e.g. the image was rejected by the API.
  - `No fingerprint produced`: the model reported no furniture, an ambiguous target or an unreadable image.

## Importing Alibaba.com candidates for a reference

No authorized Alibaba.com search API is available to us, so candidates are found by hand and imported. This uses no OpenAI request and no network.

```sh
pnpm source:candidates --case ettrick-bed --prepare    # search handoff + blank evals/local/candidates/ettrick-bed.json
# Search with Alibaba Lens or Alibaba.com, then record listings in the manifest.
pnpm source:candidates --case ettrick-bed --validate   # offline validation
pnpm source:candidates --case ettrick-bed --run        # normalized candidates and suppliers; add --json for full output
```

- **Synthetic sample:** add `--synthetic --predictions evals/image-understanding/synthetic/predictions --candidates evals/candidates/synthetic` and use case `syn-bed-001`.
- **Detailed visual verification is not implemented yet:** every imported candidate is reported as "not assessed".

## Using the web workspace

A local Next.js interface over the saved sourcing records, in two layers over the same data:

- **Simple view** (`/sourcing`, the default): "Find furniture that looks like this." Start → Results → Compare designs for the saved example, in plain language, with the original Alibaba listings. Uploading a photo only saves it for later analysis.
- **Analyze a new photo:** upload a photo, then **Analyze this photo** on its page. After a confirmation that explains the charge, one GPT-6 Luna request turns it into a saved reference (it does not search for products). See [docs/new-photo-image-understanding.md](docs/new-photo-image-understanding.md).
- **Find products for a new photo:** after analysis, **Find similar products** → **Add product leads**: search Alibaba.com yourself, record each product with its supplier and a saved photo, finish, then compare (local, free). Comparing needs at least one product photo; missing photos can be added later with **Add product photos**, which saves a new version and keeps the old one. Products stay "detailed verification pending" until a separately approved Sol run.
- **Advanced workspace** (`/sourcing/workspace`): every reference and fingerprint, run history and progress, SigLIP and Sol results, full evidence, provenance and offline runs from saved evidence.

See [docs/visual-sourcing-web-experience.md](docs/visual-sourcing-web-experience.md).

```sh
pnpm dev:local     # local-only: VFSA_LOCAL_SOURCING_UI=1, bound to 127.0.0.1
# open http://localhost:3000/sourcing            (simple view)
#      http://localhost:3000/sourcing/workspace  (advanced workspace)
```

It makes no marketplace or paid model requests. Private data is never served by a production build.

## Running the whole sourcing workflow

`pnpm source:auto` composes the stages for one case: the saved fingerprint, candidates (curated manifest or a saved discovery run), image checks, SigLIP 2 shortlist (reused or computed locally), and saved Sol assessments, into one result. It runs offline only. See [docs/automated-sourcing-orchestration.md](docs/automated-sourcing-orchestration.md).

```sh
pnpm source:auto --case ettrick-bed --source curated --plan            # checks and decisions; writes nothing
pnpm source:auto --case ettrick-bed --source curated --run --offline   # evals/local/sourcing-runs/ettrick-bed/<run id>/result.md
```

## Discovering candidates automatically

Searches Alibaba.com through a configured third-party provider and saves a private candidate manifest that the existing commands read with `--candidates <run folder>`. Review the access and data-use limitations in [docs/automated-marketplace-discovery.md](docs/automated-marketplace-discovery.md) before any live run.

```sh
pnpm discover:marketplace --case ettrick-bed --provider apify --mode image --dry-run     # plan only; nothing sent
pnpm discover:marketplace --case ettrick-bed --provider apify --mode keyword --dry-run
```

## Searching the saved catalogue

On an analysed photo's "Find similar products" page, **Search saved catalogue** selects relevant products from the product lists already saved on this computer (by furniture type from the saved analysis), compares them with the photo locally with SigLIP 2, and reuses compatible saved Sol assessments. No marketplace search, image download or paid AI request. Details: [docs/visual-sourcing-web-experience.md](docs/visual-sourcing-web-experience.md) section 8a.

## Searching Alibaba.com with your photo (supervised browser window)

**Conversational sourcing:** `/sourcing` is a chat-style workspace. Send a photo, several photos or a PDF catalogue; each piece of furniture is recognised (including furniture sent before, in any catalogue), sourced through the autonomous pipeline below and shown with its recommendations, prices and minimum orders with their as-of dates. Conversations are kept. Furniture seen before reuses its analysis, comparisons and Sol assessments. Details: [docs/conversational-sourcing.md](docs/conversational-sourcing.md).

**Autonomous sourcing:** uploading a photo is the only step. The upload starts a background job: owner-enabled analysis, discovery from every available source, product-detail extraction with per-field provenance, local SigLIP 2 comparison, saved Sol reuse and owner-budgeted new Sol comparisons, then recommendations, which the upload page opens by itself. The customer approves nothing, and opening or refreshing a page never starts paid work. Live Alibaba.com discovery stays blocked until an authorized source exists, so results currently come from products saved on this computer (replay). Owner limits and the provider-access gap: [docs/autonomous-sourcing.md](docs/autonomous-sourcing.md). The supervised browser window and manual product entry below are developer tools.

On the "Find similar products" page, **Open Alibaba.com in a separate window** opens a dedicated, visible Chrome window. You search there yourself with Alibaba.com's camera (image) search and your photo, sign in or answer any check Alibaba.com shows, and open the products you like. The app lists the product tabs you opened; for the one you choose it records the address, identifies the product gallery's shown picture (or says it cannot), shows that picture's own address and size, and offers a verified screenshot of it. You can instead attach the original picture file you saved yourself. It adds the product to the product list only after you check the details and confirm. The app never clicks, types, scrolls or uploads on Alibaba.com and reads no page text. Requires Google Chrome. Details: [docs/visual-sourcing-web-experience.md](docs/visual-sourcing-web-experience.md) section 8b.

## Shortlisting candidates by image similarity

Needs the Python environment and a one-time model download ([services/vision/README.md](services/vision/README.md)). Inference runs locally; nothing is fetched or sent anywhere.

```sh
pnpm shortlist:images --case ettrick-bed --dry-run   # check inputs, images and environment; no model run
pnpm shortlist:images --case ettrick-bed --top-k 4   # embed, rank, save evals/local/shortlists/ettrick-bed-siglip2-base-patch16-384.{json,md}
```

Scores are raw cosine similarities between whole-image embeddings. They order candidates for review; they are not confidence, a match percentage or a verification.

## Verifying candidates with GPT-6.1 Sol

Compares the reference photo with each candidate photo, one pair per request, and records structural matches, mismatches and what could not be seen. Nothing is sent without `--live`.

```sh
pnpm verify:visual --case ettrick-bed --dry-run                                                       # plan, hashes, API key presence; no request
pnpm verify:visual --case ettrick-bed --listing-id alibaba-product-1601706922584 --live --max-paid-requests 1
pnpm verify:visual --case ettrick-bed --all --live --max-paid-requests 4                              # never retries; skips recorded pairs
pnpm verify:visual --case ettrick-bed --report                                                        # offline: Sol results beside SigLIP ranks
```

## Repository layout

```
apps/web/      Next.js app (App Router, TypeScript, Tailwind CSS, ESLint)
evals/         Shareable evaluation datasets and guides (evals/local/ is private and git-ignored)
services/      Python components (services/vision: local SigLIP 2 embeddings)
docs/          Architecture and evaluation documents
AGENTS.md      Rules for AI agents working in this repo
```

## Architecture summary

1. **Image understanding** — a vision model (GPT-6 Luna, implemented) describes the reference furniture: category, materials, style and distinguishing features.
2. **Candidate discovery** — an `AlibabaDiscoveryAdapter`. Candidates are operator-assisted (found on Alibaba.com by a person and imported) or discovered automatically through a third-party provider (Apify Actor; not an official Alibaba.com API; live use pending an access decision).
3. **Visual comparison** — SigLIP 2 image embeddings shortlist candidates by cosine similarity (implemented locally, Base Patch16-384 by default); GPT-6.1 Sol compares reference and candidate photos pairwise and produces structured assessments (implemented; first live run pending).
4. **Seller intelligence** — seller attributes from listing data are attached to each candidate.
5. **Results** — ranked products with similarity explanations and seller information.

Planned infrastructure: PostgreSQL and S3-compatible object storage. See [docs/architecture.md](docs/architecture.md) and [docs/evaluation-plan.md](docs/evaluation-plan.md).
