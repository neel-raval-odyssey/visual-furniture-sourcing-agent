# Visual sourcing web experience

The first usable interface for the Visual Furniture Sourcing Agent: a local Next.js workspace over the real saved sourcing records. Written for P1-006 on 2026-10-27; simple view added in P1-006.1 (same day).

**Scope.** This is a local development experience over saved evidence. It does not run live marketplace discovery or paid model inference, and it is not a deployable multi-user application.

## 1. User flow

Two layers over the same saved records and services.

**Simple view (default, for buyers, designers and presentations):**

```
/sourcing  "Find furniture that looks like this." + the saved example photo
  ├─ Explore example results ─→ /sourcing/results/<case>/<run>                       closest design, other designs, not-yet-compared
  │                                └─ Compare designs ─→ …/compare/<listing id>        both photos, verdict, similar / different
  └─ Upload your own photo ───→ /sourcing/uploads/<upload id>                        "Photo saved successfully. Image analysis is the next step."
```

**Advanced workspace (for developers and researchers),** linked discreetly in the header and footer:

```
/sourcing/workspace ─ references (photo, readiness) ─┬─ /sourcing/references/<case>        fingerprint, runs, "Run using saved evidence"
                     upload a photo ─────────────────┤    └─ /sourcing/references/<case>/runs/<run>        results + recorded stage progress
                                                     │          └─ …/candidates/<listing id>                 side-by-side comparison + evidence
                                                     └─ /sourcing/uploads/<upload id>
```

All P1-006 deep links under `/sourcing/references/…` are unchanged.

## 2. Routes and components

**Pages** (`apps/web/src/app/sourcing/`, all server components):

| Page | Purpose |
|---|---|
| `page.tsx` | Simple start screen: the promise, the saved example photo, "Explore example results", and photo upload |
| `results/[caseId]/[runId]/page.tsx` | Simple results: closest design, other designs, not-yet-compared products, technical details collapsed |
| `results/[caseId]/[runId]/compare/[listingId]/page.tsx` | Compare designs: both photos, verdict, most important difference, similar / different, detail behind disclosures |
| `workspace/page.tsx` | Advanced workspace: references with readiness, provider status, upload, and staged uploads |
| `references/[caseId]/page.tsx` | The saved Luna fingerprint (structure, appearance and distinctive features, each labelled with its certainty), runs, next action |
| `references/[caseId]/runs/[runId]/page.tsx` | Results: overview counts; the closest verified design next to the reference; verified candidates in Sol order (with an optional SigLIP retrieval order via `?sort=retrieval`); unverified candidates listed separately; the recorded stage timeline; warnings, follow-ups and model provenance |
| `…/candidates/[listingId]/page.tsx` | Comparison: reference and candidate photos (full-size view, no overlays), grouped Sol evidence, product and supplier facts |
| `find/[caseId]/page.tsx` | Find similar products for an analysed photo: automatic search (available only when a source is eligible) and its saved searches with real stages; record products by hand, add missing photos as a new version; compare only once a product has a photo |
| `find/[caseId]/search/page.tsx` | Confirmation before an automatic search: source, what is sent (text only), charges and cap, limits, photo handling, supplier/price provenance. Viewing it sends nothing; "Confirm and search" is shown only when eligible ([automated-sourcing-live-provider.md](automated-sourcing-live-provider.md)) |
| `uploads/[uploadId]/page.tsx` | A staged upload and its analysis: ready, confirming, analyzing, analyzed (plain-English furniture summary), not identified, failed or uncertain |
| `layout.tsx` | The shell and the local-access explanation |

**API routes** (`apps/web/src/app/api/sourcing/`, Node runtime):

| Method and route | Purpose |
|---|---|
| `GET evidence/[...parts]` | Private images by evidence id |
| `POST uploads` | Stage a photo |
| `POST intake/[caseId]` | Operator-assisted product intake: start, revise, save, photo, remove, complete, discard ([new-reference-candidate-acquisition.md](new-reference-candidate-acquisition.md)) |
| `GET`/`POST uploads/[uploadId]/analysis` | Analysis status (read-only); one confirmed GPT-6 Luna analysis, or finishing an already-paid save |
| `POST discovery/[caseId]` | Automatic product search (`{action:"start", requestKey, confirmed:true}`) or photo preparation (`{action:"images", discoveryId}`). Eligibility is checked on the server for every call; a repeated request key returns the same search; one unfinished search per case |
| `POST runs` | Offline run from saved evidence; optional `discoveryId` compares a saved automatic search instead of the hand-collected list |
| `GET runs/[caseId]/[runId]` | Stage states, for bounded polling |

**Components** (`apps/web/src/components/sourcing/`):

| Component | Role |
|---|---|
| `primitives.tsx` | Icons (inline SVG), badges (icon, text and colour, never colour alone), notices, links, data rows |
| `evidence-image.tsx` | Client component: loading and error states, full-size dialog |
| `candidate-card.tsx` | One candidate card |
| `evidence-sections.tsx` | Evidence groups, including partial structural differences |
| `product-details.tsx` | Marketplace-reported facts, with optional details collapsible |
| `stage-timeline.tsx` | The recorded stage states |
| `run-offline-button.tsx` | Client component |
| `upload-dropzone.tsx` | Client component |
| `run-refresher.tsx` | Client component: bounded polling |
| `simple/start.tsx`, `simple/results.tsx`, `simple/compare.tsx` | The three simple screens, as data-in views (the pages only load records) |
| `simple/parts.tsx` | Product card, difference note, disclosure, buttons, the saved-example note |

**Styling:** Tailwind v4 theme tokens in `src/app/globals.css` (ivory, graphite and walnut accent, with status colours) and system font stacks (a serif for headings). No UI or icon library was added, and no web fonts are fetched.

## 3. Data access

`apps/web/src/lib/sourcing/ui/` is server-only and reuses the existing validators:

| Module | Contents |
|---|---|
| `data.ts` | Lists references (saved Luna runs, plus any case with sourcing runs), runs (`run.json` via `loadRunJournal`, with stale `running` journals marked interrupted) and run detail (`result.json` via the new boundary validator `orchestration/result-schema.ts`) |
| `evidence.ts` | Evidence ids → bytes (section 6) |
| `uploads.ts` | Upload staging (section 7) |
| `offline-run.ts` | The P1-005 orchestrator (section 8) |
| `labels.ts` | Presentation vocabulary |
| `simple.ts` | Simple-view models: featured example, plain verdicts, similarities and differences, short titles, balanced grids |
| `local-access.ts`, `page-gate.ts` | The local-only guard |

Pages receive presentation data only: no local paths, raw model payloads or credentials. There is no second source of truth: every view is derived from `result.json` and `run.json`.

## 4. Local setup

```sh
pnpm install
pnpm dev:local          # VFSA_LOCAL_SOURCING_UI=1 next dev -H 127.0.0.1
# open http://localhost:3000/sourcing
```

- **Opt-in flag:** `VFSA_LOCAL_SOURCING_UI=1` is required. Without it, pages show an explanation and the API routes return 403.
- **Repository root:** found automatically (the folder with `pnpm-workspace.yaml`). Override with `VFSA_REPO_ROOT`.
- **No API keys are needed.**
- **`agentRules: false`** in `next.config.ts` stops `next dev` from writing an `apps/web/AGENTS.md`; the project's agent rules stay in the root `AGENTS.md`.

## 5. How runs are found

- **Runs:** `evals/local/sourcing-runs/<case>/<run id>/`, where the run id must match `src-<timestamp>-<hex>` and the case a lower-case slug.
- **Routes:** resolved from those identifiers only, never from a path.
- **Bad records:** invalid journals or results appear as "Unreadable record", with the validation message.

## 6. Local image serving

`GET /api/sourcing/evidence/…` takes an evidence id, never a path:

| Evidence id | Image |
|---|---|
| `reference/<case>` | The reference photo found through `images.json`; served only if its SHA-256 equals the saved Luna run's hash |
| `candidate/<case>/<run>/<listing>` | The image recorded for that listing in that run's `result.json`, resolved from the run journal's own source (curated manifest or discovery run folder) |
| `upload/<upload id>` | A staged upload |
| `intake/<case>/<intake>/<product>` | A product photo in a draft product list (hash-checked) |
| `collection/<case>/<n>` | The photo of the n-th product in the current saved list (confined to the candidates folder) |
| `discovery/<case>/<search>/<n>` | The cached photo of the n-th product of a saved automatic search (confined to that search's folder; file name re-checked against the SHA-256) |

**Each file must:**
- be inside its approved folder (`evals/local/candidates`, `evals/local/discovery` or `evals/discovery`, under `<case>/`), with symlinks and escapes refused;
- be a regular file of at most 15 MB;
- still match the SHA-256 recorded for it (otherwise 409);
- be PNG, JPEG or WebP, checked from the bytes.

**Responses:**
- headers `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`;
- errors are JSON without local paths.

**Local-only access** (`local-access.ts`):
- the flag above, and never when `NODE_ENV=production`;
- loopback `Host` only (`localhost`, `127.0.0.1`, `[::1]`), which also blocks DNS rebinding;
- mutations also require a same-origin loopback `Origin`, so no cross-site form posts;
- pages apply the same gate before reading any record.

Bind the dev server to loopback (`pnpm dev:local` does).

## 7. Upload staging

`POST /api/sourcing/uploads` (multipart, field `file`):
- **Checks:** at most 10 MB; the real format from its signature (PNG, JPEG or WebP); structure and dimensions via `image-input/inspect.ts`. Corrupt or unsupported files return 422 with a message.
- **Storage:**
  - `evals/local/uploads/<upl-…>/image.<ext>` plus `upload.json` (id, time, SHA-256, type, size, sanitized original name used for display only);
  - a fresh id and folder each time, with exclusive writes, so nothing is ever overwritten.
- **What it doesn't do:** send anything anywhere, run Luna, or search.

The upload page says **"Photo saved successfully"** and offers **Analyze this photo**: one explicitly confirmed GPT-6 Luna request that turns the photo into a saved reference (P1-007, see [new-photo-image-understanding.md](new-photo-image-understanding.md)). `upload.json` itself is never changed; its `awaiting_image_understanding` status is the staging status, and the analysis state lives in the upload's attempt journal. AVIF is not accepted for upload: the local conversion path lives in `services/vision` and is used only for discovered listing images.

## 8. Offline sourcing from the UI

**"Run using saved evidence"** sends `POST /api/sourcing/runs` with `{caseId, mode: "offline-saved-evidence"}`. It then calls the P1-005 `runOrchestration` directly, over the case's curated manifest; there is no CLI and no shell.

- **What it reuses:** compatible SigLIP shortlists and Sol records. It may run SigLIP 2 locally with an already-cached checkpoint; nothing is downloaded.
- **What it never does:** marketplace, image-download or paid requests. The orchestrator has no such capability.
- **One run at a time:** one run per case. The case is reserved before any asynchronous work, so simultaneous clicks are refused (409).
- **History:** earlier runs are kept, and each run has a new id.
- **Honest progress:** the button's pending state lasts exactly as long as the request.

The run page polls `GET /api/sourcing/runs/<case>/<run>` only while the journal says `running`: every 2 s, at most 90 times, stopping at a terminal state. There is no queue or worker.

## 8a. Saved catalogue (local catalogue mode)

"Search saved catalogue" on the find page searches product records already saved on this computer, then compares the relevant ones with the photo locally. It is a second candidate source behind the same contracts a live provider uses, not live Alibaba discovery (which stays blocked until a source is authorized).

- **Catalogue:** every completed, valid, genuine manifest in `evals/local/candidates/*.json`. Invalid, unfinished, synthetic and catalogue-result manifests are skipped with a recorded reason. The originals are only read.
- **Selection** (`discovery/providers/local-catalogue/`): the furniture type from the saved Luna fingerprint (subtype, then category, then queries) against each product's title or recorded category. Same type first, then explicitly related types (for example a side table for a coffee table); different or unrecognised types are excluded with a reason. Shared descriptive words only order ties. One record per product identity; at most 20. SigLIP 2 does the visual ranking.
- **Photos:** each selected product's first usable local photo is checked (confined to its folder, real PNG/JPEG/WebP) and copied under its SHA-256. Products without a usable photo stay as uncompared leads. A copied photo that later changes fails the comparison.
- **Records:** `evals/local/discovery/<case>/<disc-id>/` with `run.json` (provider `local-catalogue`, access `local_catalogue`, cost 0), `catalogue-matches.json` (every decision with originating manifest, index, manifest hash, original photo path and hash), a `provider_api` manifest `<case>.json`, the copied photos and `import-summary.json`.
- **Comparison:** the normal offline sourcing run over that folder (`provider-run` source): SigLIP 2 locally (cached checkpoint only), compatible saved Sol records reused by case, listing, image hash and settings; missing ones stay pending with the exact `verify:visual` command. No marketplace, image-download or paid request.
- **Repeats:** unchanged inputs return the earlier search and comparison (no new inference). Route: `POST /api/sourcing/catalogue/[caseId]` with `{ "action": "search" }` (local, same-origin only).

## 8b. Supervised Alibaba.com browser window

"Open Alibaba.com in a separate window" on the find page is operator-assisted intake with a browser assistant, not automated discovery. It is not a discovery provider, and the provider authorization gate is unchanged.

- **Who does what:** the person searches Alibaba.com's own website in a dedicated, visible Chrome window: camera (image) search with the reference photo, sign-in, any check Alibaba.com shows, and opening listings. The application opens and closes the window, lists which tabs are Alibaba.com product pages (addresses and titles from the browser, no page content), and, on "Add this product" for one tab, records its address, identifies the product gallery's shown picture and what the page says about it, and offers a verified screenshot of it when possible. It never clicks, types, scrolls, navigates, uploads, reads page text or reads cookies (`browser-assist/chrome-driver.ts`; a test pins the DevTools commands it may send).
- **Identifying the picture** (`browser-assist/picture-locator.ts`): only the product gallery is examined, using the structure observed on a real Alibaba.com product page: `#productImageMain` › `[data-testid="product-image-view"]` › `[role="group"][aria-roledescription="slide"]` › `[data-testid="main-image-media-frame"]` › `[data-testid="media-image"]` › `.current-main-image` › `img`. The gallery is a carousel whose other slides lie beside the shown one, clipped by the gallery and under the title and price panel. A picture is accepted only if it is loaded, not on a hidden slide, visible after clipping by every clipping ancestor, and what the browser actually paints at 90% or more of sampled points of its area (a hit test). Gallery controls may sit over it; the title and price panel or anything else large outside the gallery may not. If the gallery is missing, nothing qualifies, or two pictures qualify, nothing is offered ("fails closed"), and the person can attach a photo themselves. There is no "largest picture on the page" fallback. (An earlier version measured visibility against the viewport only and captured the title and price panel on product 11000004200656; that journal entry records the method as `gallery_ambiguous`.)
- **What the page says about it:** for that one picture only: its displayed address (`currentSrc`, made absolute; protocol-relative addresses become https), `src`, its `srcset` variants, its pixel size (for a picture chosen from `srcset` by width, the chosen file's width, since browsers report a density-corrected `naturalWidth`), whether it loaded, and its slide number. Nothing is fetched. The review form shows these with the listing, and offers **Open the original picture** only for https addresses on Alibaba's picture hosts (`alicdn.com`, `alibaba.com`).
- **Photo choices on confirmation:** (1) the screenshot, when one was offered; (2) **a picture file the person saved**: they open the original picture in their own browser, save it, and attach the file. The file goes through the usual product-photo checks (type, size, SHA-256). The journal records its fingerprint, size and whether it matches the page's picture size, and the product's notes say it was attached by the operator, not downloaded by the application. (3) No photo. The application never downloads Alibaba-hosted pictures itself: that would sit behind the data-use authorization gate, which is unchanged.
- **Screenshot (optional):** taken only of the identified picture's visible area. Small gallery controls over it (heart, zoom, arrows) are hidden with temporary inline styles, and rounded corners up to the gallery view are squared. The exact original style attributes are restored straight afterwards, including after a failure; a timer in the page restores them after 4 s if the app disconnects. Before and after the screenshot, the area must show only the picture at 97% or more of sampled points, the picture must not have moved or changed, and anything outside the gallery over it must be absent. Otherwise the screenshot is discarded and the reason shown; a valid PNG alone is never taken as success. Resolution follows the picture file's own pixels (at most 4× and 2,048 px per side), never enlarged. At the gallery's display ratio (960 px files at 452 CSS px), Chrome resamples, so a screenshot is a close rendering, not the file's exact pixels; the attached original file is the cleaner evidence.
- **Tests:** `pnpm test` covers identification (shown versus clipped slides, the price-panel case, missing gallery, ambiguity, unloaded and hidden pictures), address handling, the driver's command sequence and checks, photo import through the route, and the review panel offline. `pnpm test:chrome` (opt-in) runs real headless Chrome over the private pipe on generated local pages with the observed gallery structure: shown slide versus neighbours under the price panel, a moved carousel, `aria-hidden` slides, responsive variants on 1× and 2× displays, scrolling, a small picture, lazy loading, a covering panel, a moving carousel, a page without the gallery, and a failed screenshot. No network address is used.
- **Why this scope:** Alibaba.com's terms prohibit systematic retrieval of site content into a collection without written permission, and project rules allow automated Alibaba discovery only through an authorized integration. Each product is chosen and confirmed individually, at most 20 per session.
- **Browser:** system Chrome started with `--remote-debugging-pipe` (no debugging port that other programs could attach to), no automation flags, and a dedicated profile outside the project (`~/.vfsa/alibaba-browser-profile` by default, `VFSA_BROWSER_PROFILE_DIR`), so sign-in data never enters project files.
- **Review:** one capture at a time awaits review. The person checks the title (suggested from the tab title), types supplier, price and MOQ as shown, and chooses whether to keep the picture. Discarded, unreviewed or interrupted captures are deleted. Addresses are validated as Alibaba.com product-detail pages (tracking parameters removed), and duplicates of products already in the list are refused.
- **Records:** `evals/local/browser-sessions/<case>/<session>/session.json` journals every action (opened, captured, refused, confirmed, discarded, closed, interrupted) without cookies, passwords or the profile location. Confirmed products go into the existing product-list draft (a new version when a list already exists, so the saved list stays unchanged until "Save this version"), with a note recording the session and capture.
- **Comparison:** after the list is saved, the usual run compares products with photos (SigLIP 2 locally, compatible Sol records reused, new Sol requests only with separate approval).
- **Route:** `POST /api/sourcing/browser/[caseId]` with `action` = `start`, `tabs`, `capture`, `confirm`, `discard` or `close`; `GET ?session=&capture=` serves a capture awaiting review. Local, same-origin only.

## 9. How saved model evidence is shown

**Sol evidence** comes from `result.json` (which itself comes from saved records), grouped as:
- matching features;
- **partial structural differences** (for example Ettrick candidate 001's six arches versus seven), kept as their own group rather than folded into the matches;
- structural mismatches;
- appearance differences;
- visibility limitations;
- uncertain claims.

**Labels and links:**
- The design index, classification and confidence are each explained next to the score.
- "High confidence" is about the visual assessment, not supplier reliability.
- SigLIP rank and cosine appear in a separate, labelled "retrieval signal".

## 10. Verified versus unverified

- **Verified** candidates are ordered by the Sol index, ties by listing id, exactly as recorded.
- **Unverified** candidates (no image, missing, stale, failed or ambiguous assessment) are listed separately as "Not visually verified", with the reason and no score.
- **Retrieval order:** the optional SigLIP order lists every candidate, and the default verification order is one click away.
- **No hidden ranking factors:** price and supplier data never affect any order.

## 11. Marketplace-provider limitations

The workspace states: "Automated marketplace discovery is awaiting authorized provider access."
- **No live search button for a blocked source:** the Apify integration (P1-004) is not exposed. Automatic search (Exa, P1-009) shows a disabled button with its plain reason until the source is eligible; today it is blocked by project policy.
- **What saved discovery runs can show:** only what they recorded. Remote-only images remain "cannot be visually compared".

## 12. No automatic charges

**No route can:**
- call GPT-6.1 Sol;
- start provider discovery or download marketplace images, except `POST discovery/[caseId]` below.

**One exception, explicitly confirmed:** `POST /api/sourcing/uploads/<id>/analysis` with `{"action":"analyze","attemptKey":…}` sends one GPT-6 Luna request for one staged photo, after the user confirms a dialog that explains the charge. It is reserved durably, never retried and never repeated automatically ([new-photo-image-understanding.md](new-photo-image-understanding.md)).

**Second exception, explicitly confirmed and policy-gated:** `POST /api/sourcing/discovery/<case>` with `{"action":"start","requestKey":…,"confirmed":true}` sends at most four Exa search requests (one per saved query, never retried) after the confirmation page, and only when the source passes the eligibility check. Product photos are downloaded only with a separate image-retrieval approval. Today the check fails, so the route answers 409 and sends nothing.

**Also guaranteed:**
- **Rendering is read-only:** page rendering only reads files, and never runs a model; the analysis status endpoint is read-only too.
- **Keys are not permission:** the presence of `OPENAI_API_KEY`, `APIFY_TOKEN` or `EXA_API_KEY` never starts anything. Tests stub both, and assert that `fetch` is never called.

## 13. Testing and QA

**Automated tests** (Vitest; `.tsx` tests are now included, plus an `@` alias):

| File | Covers |
|---|---|
| `ui/data.test.ts` | Readiness, a validated run, partial verification, a missing photo, invalid results and journals, stale runs |
| `ui/routes.test.ts` | Evidence (valid, traversal, unknown ids, symlink, changed, missing, oversized, unsupported, disabled, production, non-loopback); uploads (valid, unique ids, wrong type, corrupt, oversized, cross-origin); offline run (orchestrator reuse, prior runs kept, duplicate concurrent submissions, unsupported modes, not eligible) |
| `components/sourcing/components.test.tsx` | Server rendering of cards (verified and unverified), evidence groups with partial differences, marketplace-claim wording, the stage vocabulary, the upload pre-check |
| `components/sourcing/simple/simple.test.tsx` | The simple view (section 13a) |

**Manual QA:**
- headless Chrome against `pnpm dev:local`, with DevTools-protocol mobile emulation;
- widths 1440, 768 and 390 px;
- no horizontal overflow measured on any page.

## 13a. The simple view

**Purpose:** someone who knows nothing about AI should understand the product in seconds: one promise, the saved example photo, one main action.

**What it shows, all from the saved `result.json` (nothing hard-coded):**
- **Featured example:** the genuine reference whose latest readable run compared the most products (`getFeaturedExample`); synthetic cases only if no genuine one exists, and then labelled.
- **Order:** the recorded verification order. The first verified product is "Closest design found"; the others follow in a grid sized to stay balanced (3 → one row, 4 → 2×2). Products without an assessment are listed separately as "Not yet compared", with the reason and no score.
- **Plain verdicts:** `exact_visual_design` → "Very close design" (with "not the same product or maker"), `close_variant` → "Close design", `similar_alternative` → "Similar alternative", `non_match` → "Different design", `insufficient_evidence` → "Not enough detail", no assessment → "Not yet compared". Nothing says "exact match", "identical", "same manufacturer" or "verified supplier".
- **Why it looks similar / what's different:** recorded evidence items, quoted as written. Similarities: structure before finish, defining before supporting. Differences: structural before colour or finish, then by importance, partial before mismatch. So Ettrick candidate 001 leads with "Headboard arch arrangement — Original: seven… This design: six…".
- **Short titles:** the marketplace title up to "with"/"for"/a comma, cut at a word boundary; the full title stays in a tooltip and in the product details.
- **Price and minimum order:** one secondary line, always "as listed".

**Hidden by default, one click away:** design index, classification and confidence wording, SigLIP rank and cosine, model and instruction versions, run id (results page: "Technical details"; compare page: "See detailed comparison", which also holds the full grouped evidence, and "Product and supplier details"). Each links to the matching advanced-workspace page.

**Honesty notes:** "This example uses saved Alibaba listings. Live marketplace search is not yet available." sits beside the main action and in the results header. Uploading is described as saving the photo for later analysis; there is no "Find suppliers" action for uploads.

**Tests** (`components/sourcing/simple/simple.test.tsx`): the start screen features the saved reference and links to its run; truthful empty states; results in saved order with no technical terms, scores or "exact" in the undisclosed content; the arch difference shown; unverified products unscored; detailed evidence and Alibaba links present; no request made by rendering. A read-only check against the genuine Ettrick records runs when they exist locally.

## 14. Current limitations

- **Local and single-user only:** no authentication.
- **No end-to-end flow for new photos:** an upload can be analysed into a saved reference (one confirmed Luna request), but it gets no candidates until authorized discovery or a curated manifest exists.
- **Curated candidates only:** offline runs from the UI use the curated candidate set; saved provider runs are viewable when they exist, but are run via `pnpm source:auto`.
- **Same-process lock:** the offline-run lock is per server process, backed by the journal's `running` state.
- **Long runs block the request:** a run that must recompute SigLIP keeps its request open while it does so.

## 15. Before any production deployment

1. Add authentication and per-user authorization.
2. Move private evidence to access-controlled storage with signed URLs.
3. Replace the local-only guard with real access control, plus CSRF tokens.
4. Run jobs out of process, with a durable lock.
5. Add audit logging.
6. Obtain explicit approval for paid steps (Luna, Sol) and authorized marketplace access, each with its own budget.
