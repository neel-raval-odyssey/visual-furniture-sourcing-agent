# Autonomous sourcing

The customer uploads a furniture photo. Everything after that runs without a
person: analysing the photo, finding products, reading their details,
comparing designs and ranking recommendations. The upload page shows progress
and opens the recommendations by itself. The supervised browser window, the
manual product list and the manual (confirmed) analysis remain as developer
tools, under "Developer tools".

## Lifecycle: what starts work, and what may cost money

| Event | What happens | Paid requests |
|---|---|---|
| Upload (`POST /api/sourcing/uploads`) | Stages the photo, records the job `evals/local/autonomous-runs/<case>/job.json` (exclusive create) before answering, then runs it in the background (`jobs.ts`) | Within the owner's budget only: one Luna analysis if `VFSA_AUTONOMOUS_ANALYSIS=1`, Sol up to the limits |
| Server start (`src/instrumentation.ts`) | Resumes jobs a stopped server left queued or running | Same budget; a request that may have been sent is never sent again |
| Opening the upload page | Reads the job's journal and follows it (polling); opens the recommendations once per browser session | None |
| Opening the Find page | Brings the free local part up to date when the saved evidence changed (`trigger: "visit"`); unchanged inputs reuse the finished run and write nothing | None, whatever the budget |
| Opening a results page | Reads files only | None |

Uploading exactly the same photo again does not pay for a second analysis: the
new upload's job notes the earlier upload and the page follows it.

## Architecture

Code: `apps/web/src/lib/sourcing/autonomous/`.

| Contract | What it does | Implementations |
|---|---|---|
| `DiscoverySource` (`evidence.ts`) | Finds Alibaba.com listing identities and, where its terms allow, evidence about them | `localReplaySource` (product records saved in this project: replay, not live discovery); `liveProviderSources` (one per provider in `discovery/authorization.ts`; each fails closed unless the project's authorization allows it) |
| `ProductEvidenceExtractor` (`extractors.ts`) | Turns one evidence document into normalised fields, each with provenance (document, locator, method, time, status) | In priority order: authorized provider record, saved project record, JSON-LD `Product`, Alibaba.com page profile with semantic text parsing |
| `SourcingOrchestrator` (`run.ts`) | Runs the whole workflow, journaled and resumable | `startAutonomousRun` (one run per photo at a time, across processes: `case-lock.ts`); the upload job (`jobs.ts`) |

Workflow (`run.ts`): reference (saved analysis, or one owner-enabled analysis) →
discovery (all sources) → extraction and quality checks (`normalize.ts`) →
comparison (the existing sourcing run: image checks, local SigLIP 2, reuse of
compatible saved Sol records) → new Sol comparisons within the owner's budget,
best SigLIP rank first → recommendations (a fresh result when new assessments
arrived). Journals and evidence: `evals/local/autonomous-runs/<case>/<run>/`
(`run.json`, `evidence.json`; git-ignored).

### Extraction

- **No guessing.** A value not in the evidence is `null` ("unavailable"). Where
  sources disagree, the value is withheld ("conflict") and the alternatives are
  kept. A value that fails a check is withheld ("rejected"). Within one page:
  two different sample prices, two different stated minimum orders, a price
  range, or a price that is both near sample wording and in a quantity block
  are withheld too. An attribute two sources disagree on is left out.
- **Numbers and currencies.** "1,552.59" and "1.552,59" are read; "1.552" (a
  decimal in one convention, a thousand in another) is not. Currency comes from
  an unambiguous symbol (₹, €, US$, CN¥ …) or a code from a closed list of
  currencies; three capital letters such as "FOB" or "MOQ" are never a
  currency.
- **Price tiers** keep their quantity ranges (`minQuantity`, `maxQuantity`, or
  open-ended), currency and unit. Sample prices are a separate field. Prices
  labelled as shipping, freight, tax, discount and so on are never unit prices.
  A bare "$" or "¥" leaves the currency unknown unless the page states it.
- **Checks:**
  - listing identity: every product id the document states must match the
    listing's own id, otherwise the document is rejected;
  - one storefront per page: two different storefronts mean no supplier is
    chosen;
  - coherent tiers: no overlaps, no inverted ranges, one currency, one unit;
  - minimum order consistent with the first tier. When the page doesn't state
    one, it's derived from the first tier's lowest quantity: provenance method
    `derived`, and the check is flagged;
  - pictures only from the product gallery on Alibaba.com's own hosts;
  - duplicates merged with every source kept.
- **Canonical addresses:** listing and storefront URLs lose tracking parameters
  (`spm`, `productId`, `from`, …). Mobile storefront hosts are normalised.
- **Page profile:**
  - the gallery selectors were observed on a real Alibaba.com product page on
    2026-11-04;
  - prices, minimum order, supplier and breadcrumb category are found
    semantically (a price beside a quantity range in one small block; a
    storefront link with a company-style name), outside recommendation,
    advertising, header and footer areas;
  - the HTML reader (`html.ts`) never runs scripts or loads anything;
  - JSON-LD identity comes from `productID` (or the URL), never from a SKU.
- **Fixtures are not evidence.** The test pages in `fixtures.ts` are
  hand-written (one uses the values the developer reported for listing
  11000004200656, with invented markup). Their results test the rules; they
  say nothing about accuracy on real pages, none of which has been tested. The
  orchestrator rejects any document marked `fixture`, and `toCandidateManifest`
  refuses anything not from an authorized provider.
- **No language model** is used in extraction.
- **Contract:** `to-manifest.ts` maps normalised products into the existing
  candidate manifest, validated by its schema.

## Owner budget (no customer approvals)

The application owner sets limits once in `apps/web/.env.local`. Everything
defaults to zero or off, and credentials alone enable nothing.

| Variable | Meaning | Default |
|---|---|---|
| `VFSA_AUTONOMOUS_SOL_PER_RUN` | New GPT-6.1 Sol comparisons the automatic work for one photo may send (a resumed run counts what was already sent) | 0 |
| `VFSA_AUTONOMOUS_SOL_PER_DAY` | Across all photos and processes, per rolling 24 hours | the per-photo value |
| `VFSA_AUTONOMOUS_MAX_LISTINGS` | Listings one run considers (at most 50) | 20 |
| `VFSA_AUTONOMOUS_ANALYSIS` | `1`: analyse a new upload with GPT-6 Luna once, automatically | off |
| `VFSA_AUTONOMOUS_LUNA_PER_DAY` | Automatic analyses across all uploads, per rolling 24 hours (each reserved in the ledger first) | 20 |
| `VFSA_AUTONOMOUS_LUNA_PER_UPLOAD` | Automatic analyses one upload or catalogue may use; further new furniture waits ("deferred") | 10 |

Page visits never use this budget; only the job an upload started (or its
resumption) does.

Every Sol request is reserved first in the shared ledger
`evals/local/autonomous-runs/paid-requests.jsonl` (`paid-ledger.ts`): under a
cross-process lock, with the per-photo and daily limits checked, and flushed to
disk (fsync) before the request may be sent. Concurrent runs of different
photos therefore cannot together exceed the daily limit. A reservation counts
unless it is settled `not_sent` (provably never sent). A request key (photo,
listing, both image hashes, Sol model and instructions) once reserved is never
reserved again automatically, and a product any earlier run of the photo tried
is skipped too: a crash, timeout or failure is not retried. An open reservation
left by a stopped run becomes `unknown`. An unreadable ledger stops all
unattended paid work.

Requests go through the existing `verify:visual` code with at most one paid
request each; it writes a pending record before sending and never re-sends a
pair that already has a record. The run journal marks each request "sending"
before it leaves. When the budget runs out, the results are delivered and the
remaining products are shown as not yet design-checked.

## What cannot run live yet

| Capability | Status | Needs |
|---|---|---|
| Live product discovery | Every provider fails closed. Exa is an external search index and the Apify actor is a scraper, both outside `AGENTS.md`. | An official Alibaba.com API or an approved partner, recorded in `POLICY_ALLOWED_ACQUISITION` and the private access record (a developer decision) |
| Product details from live pages | The page profile exists and is tested on fixtures only. No live page is read automatically. | Authorization covering automated reading of product pages, or a provider whose response includes these fields (`structuredRecordExtractor`) |
| Original product images | Not downloaded by the application | Image-transfer permission in the access record (the existing separate switch) |
| Connecting an authorized provider | Not wired. Even an eligible provider reports "authorized, but not yet connected", and the comparison stage reads only the saved catalogue | The provider's adapter returning listings (with `authorized_provider` evidence) from `discover`, `toCandidateManifest` for its products, and the comparison stage reading that manifest |
