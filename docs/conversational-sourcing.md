# Conversational sourcing and the Persistent Furniture Registry

The customer opens `/sourcing` and sends a photo, several photos or a PDF catalogue. That is the only thing they do.
Each piece of furniture is recognised (including furniture sent before, in any earlier catalogue or conversation),
compared with products and ranked. Results stay in the conversation, so the customer can come back weeks later.
The supervised Alibaba.com window, manual product entry and the manual paid analysis are developer tools only.

Code: `apps/web/src/lib/sourcing/registry/`. UI: `components/sourcing/chat/`, pages `app/sourcing/page.tsx` and
`app/sourcing/chat/[conversationId]`. API: `app/api/sourcing/conversations/…`, `app/api/sourcing/registry/image/…`.

## Data model (`store.ts`)

Stored under `evals/local/registry/owners/<owner>/` (git-ignored). Every record carries its owner. Every read checks it, and
a record found in another owner's folder is refused. Identity matching never looks at another owner's records.

| Record | What it is |
|---|---|
| `FurnitureItem` (`fur-…`) | Canonical identity of one piece of furniture, independent of any catalogue, conversation or upload. Points to its sourcing **case** (the existing pipeline: analysis, SigLIP 2 comparison, Sol assessments, results). Holds possible-duplicate links and "different despite the look" links. |
| `Occurrence` (`occ-…`) | One appearance of a furniture item: its source document, page and region (fractions of the page, top-left origin), image hash and size, identity signals, and the identity decision with its evidence. |
| `SourceDocument` (`doc-…`) | One uploaded file (photo or PDF) or one earlier analysed reference: name, hash, size, pages, what was extracted or skipped and why, or why the file was not used. |
| `IngestionJob` (`ing-…`) | One upload (one or more files): durable, resumable, with one state per furniture picture and an event journal. |
| `Conversation` (`cnv-…`) | Messages (uploads, refinements, finished-job notes) and the active result filter. |
| Offers (`offers/<product id>.json`) | Supplier offers as append-only, as-of-dated snapshots (separate from visual intelligence). |
| `cache/siglip-pairs.jsonl` | SigLIP 2 look-alike scores, keyed by both image hashes, model id, model revision and protocol version (which fixes preprocessing). |

The owner is `VFSA_OWNER_ID` (default `local`). This is a local, single-user tool without sign-in. The ownership
checks are the isolation boundary until an access-control layer exists.

## Preservation and migration (`migrate.ts`)

Each earlier analysed, non-synthetic reference with a readable photo (Ettrick, the coffee table, the evaluation
photos) becomes a `legacy_reference` item of the default owner, pointing to its existing case. Nothing is moved,
copied over or rewritten. The case's analysis, comparisons, Sol records, sourcing runs, drafts and collections stay
where they are and are reused from there. It runs again only for references added since; a photo that cannot be read
(or is too small) is skipped and retried later.

## Ingestion (`ingest.ts`, `pdf.ts`)

- **One interface** for photos, photo batches and PDFs: `submit()` records documents, the message and one job before
  answering, idempotently by a client request id. A double submit or refresh never creates a second job.
- **PDF catalogues:** each embedded product photo is one furniture picture, with its page and position (see "What a
  PDF catalogue yields" below). Pictures smaller than 96 px or than 2% of their page, and small pictures repeated on
  most pages (logos), are skipped with a reason. Encrypted, corrupt and unsupported content is reported, not guessed.
- **Limits:** 50 files, 10 MB per photo, 60 MB per PDF, 150 MB per upload, 300 furniture pictures per upload, 300 pages.
- **Per-item jobs:** identity, then the existing autonomous pipeline for the item's case, then offers. A failing item
  is recorded and the rest continue. Unfinished jobs resume at server start (`src/instrumentation.ts`), and finished
  items are never redone.

## Identity (`image-signals.ts`, `identity.ts`)

In order of cost and certainty:

1. **Identical:** the same file bytes or the same decoded pixels.
2. **Same picture:** the same photograph re-encoded (JPEG, WebP), resized, with margins changed, cropped by up to
   about 12% per side, or turned by up to about 3°.
   - **Method:** a content-box trim, then a crop-alignment search on 128×128 thumbnails. Close look-alikes also get a
     small-turn search: up to ±6°, refined to ¼°, run on the three closest only.
   - **Unturned thresholds:** correlation ≥ 0.97, fine correlation ≥ 0.98, largest local difference ≤ 1.0, mean colour
     difference ≤ 9 and palette novelty ≤ 0.035.
   - **Turned thresholds:** correlation ≥ 0.975, fine correlation ≥ 0.965, local difference ≤ 1.3, colour
     difference ≤ 18 and palette novelty ≤ 0.035.
3. **Look-alike:** kept as a separate item. When local SigLIP 2 scores the pair at 0.9 or more, the two are linked as
   possible duplicates. When both later have analyses whose observed structure differs, the link becomes "different
   despite the look".

**Calibration on the 12 saved real photos:**

- **Same picture:**
  - every JPEG, WebP, resized, margin and crop variant;
  - every 1–2° turn;
  - every 3° turn except one WebP copy (local difference 1.36), which stays a look-alike.
- **Not reliably matched:** turns of 5° combined with crops.
- **Negative controls kept apart:**
  - drawn chairs changed only in structure (arms, a leg fewer, another back), turned or not, at local difference ≥ 1.49;
  - real photos with part of the furniture painted out, at ≥ 1.55;
  - recolours (hue +40°, desaturated, darkened), at colour difference ≥ 11.3;
  - a recoloured seat or a whole table in the same scene, at palette novelty ≥ 0.043, against ≤ 0.028 for genuine copies;
  - mirrored photos.
- **Not told apart:** subtle hue shifts (about 20°) of near-neutral colours.

Each occurrence records what was established:

- **`level`:**
  - `same_image`: the only basis for a merge;
  - `possible_same_product`: a different photograph that looks alike, never merged;
  - `none`.
- **`transform`:** for example "identical file", "re-encoded or resized", "cropped" or "turned 3.5°".
- **The measurements:** correlation, fine correlation, local difference, colour difference, rotation and SigLIP score.

A high SigLIP score alone never merges anything, and neither does a similar analysis. Photos of the same product from
different angles stay separate, linked as possible duplicates. Pictures registered with an older signals version are
given current signals from their own picture before matching.

## What a PDF catalogue yields (`pdf.ts`)

| Structure (offline test catalogues) | Furniture present | Extracted | Missed |
|---|---|---|---|
| One product photo per page | 3 | 3 | 0 |
| Several separate photos on one page | 4 | 4 | 0 |
| Several products in one composite picture | 3 | 1 | 2 (one picture; not separated) |
| Scanned pages (one full-page picture each) | 3 | 2 | 1 (two products in one scan; flagged as a full-page picture) |
| Vector-drawn furniture | 3 | 1 | 2 (vector drawings are not read; a drawing-only page is flagged) |
| JPEG 2000 / JBIG2 pictures | 3 | 1 | 2 (reported as not supported) |
| Inline pictures in the page content | 2 | 2 | 0 |
| Rotated page (`/Rotate`) | 1 | 1 | 0 (position given as the page is shown) |

Supported:

- **Pictures:** embedded JPEG; 8- and 16-bit Flate or uncompressed pictures, including PNG predictors; ASCII-hex and
  ASCII-85; inverted decode ranges; and inline pictures.
- **Colour:** Gray, RGB, CMYK, ICC-based and Indexed.
- **File structure:** classic files, object streams, page rotation and nested drawing forms.
- **Damaged files:** whatever is readable is kept and the rest is reported. Encrypted files are refused.

Only embedded photographs are read. This is not complete catalogue understanding. There is no object detection, OCR
or rendering of vector art, so products in composites, multi-product scans and drawings are counted as missed, never
invented.

## Reuse (version-aware)

| Work | Reused when |
|---|---|
| GPT-6 Luna analysis | The picture belongs to an item whose case has a saved analysis. Each item records the analysis model and instructions version, and whether they are current. An older analysis is reused, and a new paid one is never started automatically. |
| SigLIP 2 comparison and results | The autonomous run's input key (analysis plus product evidence) and budget are unchanged. The existing comparison keys cover reference and candidate hashes, model revision and preprocessing. |
| Sol assessments | The existing verification key matches: case, listing, reference and candidate image hashes, model, instructions, detail and reasoning. A request ever reserved is never repeated automatically (`autonomous/paid-ledger.ts`). |
| SigLIP 2 look-alike scores | Same image pair, model id and revision, and protocol version. |
| Supplier offers | The same observation is one snapshot. A new observation is added and earlier ones are kept. |

**Freshness** is decided per field from its own as-of date, not from when results were computed. Defaults are
supplier relationship 90 days, minimum order and availability 30, and listed prices 14
(`VFSA_FRESHNESS_SUPPLIER_DAYS`, `…_MOQ_DAYS`, `…_PRICE_DAYS`). A stale field is shown with its date ("may have
changed"). Refreshing it needs an authorized source, and none is connected, so the refresh is counted as deferred and
nothing is requested. Visual assessments do not expire with time; only their evidence and model keys decide.

## Paid limits (owner configuration)

Automatic analysis stays off unless `VFSA_AUTONOMOUS_ANALYSIS=1`. When it is on, every analysis is reserved in the
shared ledger first, within these limits:

- **Per photo:** one analysis.
- **Per day:** `VFSA_AUTONOMOUS_LUNA_PER_DAY` (default 20).
- **Per upload:** `VFSA_AUTONOMOUS_LUNA_PER_UPLOAD` (default 10). Further new furniture in the upload waits
  ("deferred"), visibly.

Sol limits are unchanged (`docs/autonomous-sourcing.md`).

## Conversation UI

- **Composer:** takes files and an optional message.
- **Messages:** show the files sent, with previews and page counts.
- **Progress:** comes from the job journals, with no estimated percentages.
- **Furniture cards:** show where each piece was seen, whether it was seen before, its top products (design-check
  score or visual-similarity rank), and each price and minimum order with its own as-of date.
- **Refinement:** optional text narrows the results by price, minimum order, furniture type or design-checked, and
  sorts them, with a deterministic parser and no language model.
- **Status updates** never need a model.

Results come from products saved on this computer (replay). This is not live Alibaba.com discovery, which remains
blocked by the authorization policy.
