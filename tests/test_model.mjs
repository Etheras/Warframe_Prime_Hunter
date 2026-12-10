/* Warframe Prime Hunter's model tests — no browser, no packages.
 *
 *     node --test tests/test_model.mjs
 *     python tests/test_build.py        # runs these too
 *
 * assets/model.js is the logic that used to sit inside click handlers and
 * render functions on both pages: what a relic opening is worth, which
 * refinement to take it to, which bucket an item is in, and how to read a
 * backup. Pulling it out was worth doing on its own — the two pages disagreed
 * about several of these — but the reason it is out is so this file can exist.
 *
 * These are the decisions a person acts on. The refinement advice tells you how
 * to spend a relic you cannot get back, and parseBackup decides how much of
 * your saved progress survives a restore. Neither had a single test before.
 *
 * node:test, node:assert and node:vm only, like tests/test_assets.mjs. This
 * file is the one that must stay meaningful when Playwright is not installed.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = (name) => fs.readFileSync(path.join(ROOT, "assets", name), "utf8");

/* model.js reads the squad odds from shared.js, so both are loaded into one
   context - which also checks they agree about that formula. shared.js touches
   a handful of browser globals on the way in, hence the stubs. */
function load() {
  const el = () => ({ style: {}, classList: { add() {}, toggle() {} }, dataset: {},
                      appendChild() {}, addEventListener() {}, hidden: false, className: "" });
  const store = new Map();
  const ctx = {
    window: { WFPRIME_DATA: {}, addEventListener() {} },
    document: { createElement: el, body: el(), addEventListener() {},
                querySelector: () => null },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    console: { info() {}, warn() {}, error() {} },
    Math, JSON, Object, Array, String, Number, Map, Set, Date, Infinity, isFinite,
    Error, TypeError,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(source("shared.js"), ctx);
  vm.runInContext(source("model.js"), ctx);
  return ctx.window.WFPrimeModel;
}

/* Cross-realm objects have this context's prototypes, so compare structure. */
const plain = (v) => JSON.parse(JSON.stringify(v));

/* A standard relic: three commons at 25.33, two uncommons at 11, one rare at 2,
   and the way each moves as the relic is refined. Real numbers from the
   dataset, because the whole point of the bottleneck rule is that it turns on
   where the curves cross. */
const COMMON = { Intact: 25.33, Exceptional: 23.33, Flawless: 20, Radiant: 16.67 };
const UNCOMMON = { Intact: 11, Exceptional: 13, Flawless: 17, Radiant: 20 };
const RARE = { Intact: 2, Exceptional: 4, Flawless: 6, Radiant: 10 };

const want = (chances, extra) => Object.assign({ chances, qty: 1, stillNeed: 1 }, extra);

// ── what a reward is ───────────────────────────────────────────────────────

test("rarity comes from the unrefined chance, not from DE's wording", () => {
  const M = load();
  assert.equal(M.rarityOf(COMMON), "Common");
  assert.equal(M.rarityOf(UNCOMMON), "Uncommon");
  assert.equal(M.rarityOf(RARE), "Rare");
  // the same rare at Radiant is still a rare, though its chance now reads 10%
  assert.equal(M.rarityOf({ Intact: 2, Radiant: 10 }), "Rare");
  assert.equal(M.rarityOf(null), "");
  assert.equal(M.rarityOf({}), "", "an unknown chance is not a rarity");
});

/* A part as the payload carries it: a list of the relics it drops in, each with
   its own chances. Rarity is a property of (part, relic), which is the whole
   reason a part needs a band rather than a word. */
const part = (...chances) => ({ relics: chances.map((c) => ({ chances: c })) });

test("a part that reads the same in every relic gets one rarity, not a band", () => {
  const M = load();
  assert.deepEqual(plain(M.partRarity(part(UNCOMMON, UNCOMMON, UNCOMMON))),
                   { lo: "Uncommon", hi: "Uncommon" });
  assert.equal(M.partRarityClass(part(UNCOMMON, UNCOMMON, UNCOMMON)), "Uncommon");
  assert.equal(M.partRarityClass(part(COMMON)), "Common");
  assert.equal(M.partRarityClass(part(RARE, RARE)), "Rare");
});

test("a part whose rarity differs between relics spans both ends", () => {
  const M = load();
  // the Ash Prime Systems shape: Rare in some relics, Uncommon in others
  assert.deepEqual(plain(M.partRarity(part(RARE, UNCOMMON, RARE))),
                   { lo: "Uncommon", hi: "Rare" });
  assert.equal(M.partRarityClass(part(RARE, UNCOMMON)), "Uncommon-Rare");
  assert.equal(M.partRarityClass(part(COMMON, UNCOMMON)), "Common-Uncommon");
  // order of the relics must not decide the order of the band
  assert.equal(M.partRarityClass(part(UNCOMMON, COMMON)), "Common-Uncommon");
});

test("a part spanning all three rarities collapses to the two ends", () => {
  const M = load();
  // three parts in the dataset do this, and one more is Common+Rare with no
  // middle. Both span the full range, so both get one tint rather than two.
  assert.equal(M.partRarityClass(part(COMMON, UNCOMMON, RARE)), "Common-Rare");
  assert.equal(M.partRarityClass(part(COMMON, RARE)), "Common-Rare");
});

test("a part with nothing to go on is not given a rarity", () => {
  const M = load();
  // the four akimbo second-weapon components carry no relics of their own
  assert.equal(M.partRarity({ relics: [] }), null);
  assert.equal(M.partRarity({}), null);
  assert.equal(M.partRarity(null), null);
  assert.equal(M.partRarityClass({ relics: [] }), "",
               "no rarity must leave the row uncoloured rather than guess");
  // a row carrying neither chances nor a word says nothing
  assert.equal(M.partRarity({ relics: [{}] }), null);
});

test("a relic paying the whole Prime does not repaint the part's rarity", () => {
  const M = load();
  // Carrier Prime's Cerebrum: Rare in its own relics, and Axi B13 pays the whole
  // sentinel at Common. That Common is the whole Prime's, not the Cerebrum's.
  const cerebrum = { relics: [{ chances: RARE }, { chances: COMMON, whole: true }] };
  assert.equal(M.partRarityClass(cerebrum), "Rare");
  assert.equal(M.partRarity({ relics: [{ chances: COMMON, whole: true }] }), null,
               "a part reached only through the whole Prime has no rarity of its own");
});

test("a part's band reads the chances, and falls back to the published word", () => {
  const M = load();
  // where a row has chances, they win - the rule rarityOf applies everywhere
  assert.equal(M.partRarityClass({ relics: [{ chances: RARE, rarity: "Common" }] }),
               "Rare", "the chance decides, not DE's wording");
  // where it has none, the published word is better than nothing
  assert.equal(M.partRarityClass({ relics: [{ rarity: "Uncommon" }] }), "Uncommon");
  assert.equal(M.partRarityClass({ relics: [{ chances: COMMON }, { rarity: "Rare" }] }),
               "Common-Rare");
});

test("the per-part advice is one end or the other, never the middle", () => {
  const M = load();
  assert.equal(M.refineAdvice(RARE).label, "Radiant", "a rare only gets better");
  assert.equal(M.refineAdvice(COMMON).label, "Intact", "a common only gets worse");
  assert.equal(M.refineAdvice(null), null);
  assert.equal(M.refineAdvice({ Intact: 0, Radiant: 5 }), null, "no basis to advise on");
});

// ── which refinement, over everything wanted ───────────────────────────────

test("refinement follows the bottleneck, not the best overall hit rate", () => {
  const M = load();
  // wanting a common and a rare from one relic. Intact has the better total
  // (27.33% vs 26.67%) and is the wrong answer: it leaves the rare at 50
  // expected openings, where Radiant needs 10.
  const both = [want(COMMON), want(RARE)];
  const pick = M.bestRefinement(both, {});
  assert.equal(pick.refinement, "Radiant");
  assert.equal(Math.round(pick.openings), 10, "expected openings for the scarcest thing");

  const intactTotal = M.relicValue(both, "Intact", false);
  const radiantTotal = M.relicValue(both, "Radiant", false);
  assert.ok(intactTotal > radiantTotal,
            "Intact really does have the better total - that is why this is a trap");
});

test("the middle steps win when two wanted rewards cross there", () => {
  const M = load();
  // an uncommon and a common: the rising and falling curves meet at Flawless
  const pick = M.bestRefinement([want(UNCOMMON), want(COMMON)], {});
  assert.equal(pick.refinement, "Flawless",
               "the answer is not always one of the two ends once you want two things");
});

test("Forma counts towards the total but never sets the bottleneck", () => {
  const M = load();
  const withForma = [want(RARE), want(COMMON, { bonus: true, qty: 2, stillNeed: 4 })];
  const pick = M.bestRefinement(withForma, {});
  assert.equal(pick.blocker.chances, RARE, "you are not blocked on Forma");
  assert.equal(pick.refinement, "Radiant");
});

test("a drop of two is only worth double when two are wanted", () => {
  const M = load();
  const one = M.relicValue([want(COMMON, { qty: 2, stillNeed: 1 })], "Intact", false);
  const two = M.relicValue([want(COMMON, { qty: 2, stillNeed: 2 })], "Intact", false);
  assert.ok(Math.abs(two - one * 2) < 1e-9, "min(qty, stillNeed) is the whole rule");
});

test("a squad raises the odds without changing which refinement wins", () => {
  const M = load();
  const solo = M.relicValue([want(RARE)], "Radiant", false);
  const squad = M.relicValue([want(RARE)], "Radiant", true);
  assert.ok(Math.abs(solo - 0.10) < 1e-9);
  assert.ok(Math.abs(squad - (1 - Math.pow(0.9, 4))) < 1e-9, "best of four rolls");
  assert.equal(M.bestRefinement([want(RARE)], { squad: true }).refinement, "Radiant");
});

test("a refinement the relic has no chance for is skipped, not counted as zero", () => {
  const M = load();
  const partial = [want({ Intact: 25.33 })];
  assert.equal(M.relicValue(partial, "Radiant", false), 0);
  assert.equal(M.bestRefinement(partial, {}).refinement, "Intact");
});

test("a whole-Prime drop is worth every part but pays out once", () => {
  const M = load();
  // Axi B13 pays the built Carrier Prime, so the build lists it under all four
  // parts. Worth four parts an opening; pays out 25.33% of the time, not 101%.
  const carrier = ["Blueprint", "Cerebrum", "Carapace", "Systems"].map(
    (p) => want(COMMON, { label: "Carrier Prime " + p, whole: "Carrier Prime" }));
  const forma = want(COMMON, { label: "Forma Blueprint", bonus: true });
  assert.ok(Math.abs(M.relicValue(carrier, "Intact", false) - 4 * 0.2533) < 1e-9);
  assert.ok(Math.abs(M.hitChance(carrier, "Intact", false) - 0.2533) < 1e-9);
  assert.ok(Math.abs(M.hitChance([...carrier, forma], "Intact", false) - 2 * 0.2533) < 1e-9,
            "a different reward in the same relic is a different draw");
  // with nothing whole, a hit is what the value already was
  const both = [want(RARE), want(COMMON)];
  assert.ok(Math.abs(M.hitChance(both, "Intact", false) -
                     M.relicValue(both, "Intact", false)) < 1e-9);
  // a 2x drop is one draw too, and a squad keeps the best of four of it
  assert.ok(Math.abs(M.hitChance([want(COMMON, { qty: 2, stillNeed: 2 })], "Intact", false)
                     - 0.2533) < 1e-9);
  assert.ok(Math.abs(M.hitChance(carrier, "Intact", true) - (1 - Math.pow(1 - 0.2533, 4)))
            < 1e-9);
  assert.equal(M.hitChance([want(COMMON, { stillNeed: 0 })], "Intact", false), 0,
               "nothing still wanted pays out nothing wanted");
});

// ── which bucket an item is in ─────────────────────────────────────────────

test("availability picks one bucket, in the order that matters", () => {
  const M = load();
  const of = (flags) => M.statusOf({ flags });
  assert.equal(of({ founder: true, farmable: true }), "founder", "never coming back wins");
  assert.equal(of({ resurgence: true, farmable: true }), "resurgence", "it has a deadline");
  assert.equal(of({ farmable: true, baro: true }), "farmable");
  // Gotva Prime is marked (S) on the wiki but is really a Baro item
  assert.equal(of({ baro: true, special: true }), "baro");
  assert.equal(of({ special: true }), "special");
  assert.equal(of({}), "vaulted");
  assert.equal(M.statusOf({}), "vaulted", "an item with no flags at all");
});

test("a filter reads every bucket an item is in, not just the one it shows as", () => {
  /* One bucket is right for the badge, the sort and the heading. It was wrong
     for the sidebar: filtering on the primary alone meant unticking *Farmable*
     also hid Lex Prime from the *Baro Ki'Teer* box that was still ticked, and
     nothing on screen said where it had gone. */
  const M = load();
  /* Joined rather than compared as arrays: the model runs in its own vm
     context, so its Array is not this file's and deepStrictEqual refuses two
     lists that hold the same strings. */
  const of = (flags) => M.bucketsOf({ flags }).join(" ");
  // Lex Prime: its relics still drop, and Baro sells it too
  assert.equal(of({ farmable: true, baro: true }), "farmable baro");
  // Gotva Prime: a Baro item that the wiki also marks (S)
  assert.equal(of({ baro: true, special: true }), "baro special");
  assert.equal(of({ farmable: true }), "farmable");
  assert.equal(of({ founder: true, farmable: true }), "founder farmable");

  /* Vaulted is the absence of a source rather than one of them, so it is never
     one of several - an item with a live source is not also vaulted here, even
     when DE's own vaulted flag is set. */
  assert.equal(of({}), "vaulted", "no flags at all");
  assert.equal(of({ vaulted: true, resurgence: true }), "resurgence");

  // and the one it displays as is the first of them, so the two cannot drift
  assert.equal(M.statusOf({ flags: { farmable: true, baro: true } }), "farmable");
  assert.equal(M.statusOf({ flags: { baro: true, special: true } }), "baro");
});

// ── reading a backup ───────────────────────────────────────────────────────

const CATALOGUE = [
  { id: "warframe-xaku-prime", name: "Xaku Prime",
    parts: [{ name: "Blueprint", itemCount: 1 }, { name: "Chassis", itemCount: 1 },
            { name: "Systems", itemCount: 2 }] },
  { id: "primary-braton-prime", name: "Braton Prime",
    parts: [{ name: "Blueprint", itemCount: 1 }, { name: "Barrel", itemCount: 1 }] },
  { id: "warframe-excalibur-prime", name: "Excalibur Prime", parts: [] },
];

test("a backup restores what it should and counts what it could not", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify({
    format: 3,
    collected: ["warframe-xaku-prime", "warframe-gone-prime"],
    parts: {
      "warframe-xaku-prime": { Chassis: 1, Systems: 2, Wings: 1 },
      "item-that-left": { Blueprint: 1 },
    },
    wishlist: ["primary-braton-prime", "also-gone"],
  }), CATALOGUE);

  assert.deepEqual(plain(out.collected), ["warframe-xaku-prime"]);
  assert.deepEqual(plain(out.parts), { "warframe-xaku-prime": { Chassis: 1, Systems: 2 } },
                   "a part the catalogue no longer has is dropped, not kept");
  assert.deepEqual(plain(out.wishlist), ["primary-braton-prime"]);
  assert.equal(out.skipped, 4, "one item, one part, one whole item, one wish");
});

/* The two pages disagreed over exactly this file until 2026-08-27: the
   collection view retracted a tick its own parts did not account for and the
   planner kept it, so restoring one backup gave two different collections. It
   is reachable without anyone hand-editing anything — tick a Prime, then let a
   rebuild rename or add one of its parts, and the next backup written says both
   things. Neither page corrects it now; `parseBackup` counts it and they say so
   in the same words. */
test("a tick the file's own parts do not account for is counted, never corrected", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify({
    format: 3,
    collected: ["warframe-xaku-prime", "primary-braton-prime", "warframe-excalibur-prime"],
    parts: {
      "warframe-xaku-prime": { Blueprint: 1, Chassis: 1 },      // Systems needs 2, has none
      "primary-braton-prime": { Blueprint: 1, Barrel: 1 },      // complete
    },
  }), CATALOGUE);

  assert.deepEqual(plain(out.collected),
                   ["warframe-xaku-prime", "primary-braton-prime", "warframe-excalibur-prime"],
                   "a restore reproduces the file — it is not the place to retract a claim");
  assert.equal(out.unfinished, 1,
               "Xaku is short of Systems; Braton is complete and Excalibur has no parts to be short of");
  assert.match(M.unfinishedNote(out.unfinished), /1 Prime is ticked but its parts are incomplete/);
  assert.match(M.unfinishedNote(2), /2 Primes are ticked but their parts are incomplete/);
  assert.equal(M.unfinishedNote(0), "", "and nothing at all to say when there is nothing to say");
});

test("an old bare-array backup can never contradict itself", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify(
    ["warframe-xaku-prime", "primary-braton-prime"]), CATALOGUE);
  assert.equal(out.legacy, true);
  assert.equal(out.unfinished, 0,
               "its parts are derived from the ticks, so counting before that fill would report every one");
});

test("a part count is clamped to what the part actually needs", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify({
    collected: [],
    parts: { "warframe-xaku-prime": { Systems: 99, Chassis: -3, Blueprint: 1 } },
  }), CATALOGUE);
  assert.deepEqual(plain(out.parts),
                   { "warframe-xaku-prime": { Systems: 2, Blueprint: 1 } },
                   "99 clamps to the 2 it needs; a negative count is dropped entirely");
});

test("an old bare-array backup means 'these are complete'", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify(
    ["warframe-xaku-prime", "warframe-excalibur-prime"]), CATALOGUE);
  assert.equal(out.legacy, true);
  assert.deepEqual(plain(out.parts),
                   { "warframe-xaku-prime": { Blueprint: 1, Chassis: 1, Systems: 2 } },
                   "parts are filled in from the catalogue, at the count each needs");
  assert.ok(!("warframe-excalibur-prime" in out.parts),
            "an item with no parts stays a plain tick");
});

test("only the planner options we recognise come back", () => {
  const M = load();
  /* `runMode` is in this file on purpose: it was a real option until
     2026-08-24, so backups in the wild carry it, and an option that stopped
     existing has to be dropped rather than restored into a setting nothing
     reads. Same path as `somethingElse` — not named, not kept. `aya`, `event`
     and `railjack` joined it on 2026-09-24, when those switches were retired;
     `caches` replaced them. */
  const out = M.parseBackup(JSON.stringify({
    collected: [],
    plan: { squad: true, aya: false, event: true, railjack: false, caches: true,
            formaNeed: 3, runMode: "aabcaa",
            minutes: { Defense: 2, Spy: 4.5 },
            somethingElse: "ignored", __proto__: "nope" },
  }), CATALOGUE);
  assert.deepEqual(plain(out.plan),
                   { squad: true, caches: true, formaNeed: 3,
                     minutes: { Defense: 2, Spy: 4.5 } },
                   "both pages' options survive, and nothing else does");
});

test("saved state loses the retired switches on the way in", () => {
  /* A browser that saved before 2026-09-24 still holds `aya`, `event` and
     `railjack`. `migrateCapped` is the hook both saved state and a restored
     backup pass through, so it is where they go - otherwise every later save
     and backup would carry three settings nothing reads. */
  const M = load();
  const o = { squad: true, aya: false, event: true, railjack: false, capped: true };
  assert.deepEqual(plain(M.migrateCapped(o)), { squad: true, capped: true });
  assert.deepEqual(plain(M.RETIRED_PLAN_OPTIONS), ["event", "railjack", "aya"]);
});

test("the effort weights are carried by a backup, since they are typed by hand", () => {
  /* Twenty numbers a player measured themselves are the most expensive thing in
     the store to lose and the only thing here that cannot be recovered from the
     game. Dropping them silently is the failure worth guarding against - the
     dialog promises "planner options" and this is one. */
  const M = load();
  const out = M.parseBackup({ collected: [], plan: { minutes: { Survival: 12 } } },
                            CATALOGUE);
  assert.deepEqual(plain(out.plan), { minutes: { Survival: 12 } });
});

test("materials are cleaned up rather than trusted", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify({
    collected: [],
    materials: [{ name: "Forma", have: "4", need: 2 },
                { name: "x".repeat(200), have: -5, need: "abc" },
                "not an object", null],
  }), CATALOGUE);
  assert.equal(out.materials.length, 2, "the junk entries are dropped");
  assert.deepEqual(plain(out.materials[0]), { name: "Forma", have: 4, need: 2 },
                   "a numeric string is a number");
  assert.equal(out.materials[1].name.length, 60, "a runaway name is truncated");
  assert.deepEqual(plain(out.materials[1]), { name: "x".repeat(60), have: 0, need: 0 });
});

test("absent sections come back as null, not as empty ones", () => {
  const M = load();
  const out = M.parseBackup(JSON.stringify({ collected: [] }), CATALOGUE);
  assert.equal(out.wishlist, null, "null means 'the backup did not carry this'");
  assert.equal(out.materials, null, "an empty array would wipe what you have");
  assert.equal(out.plan, null);
  assert.equal(out.filters, null);
});

test("something that is not a backup is refused, and says so", () => {
  const M = load();
  for (const bad of ['{"hello":"world"}', "null", '"a string"', "42",
                     '{"collected":"not an array"}']) {
    assert.throws(() => M.parseBackup(bad, CATALOGUE),
                  /doesn't look like a Prime Hunter backup/, `accepted ${bad}`);
  }
  assert.throws(() => M.parseBackup("{not json", CATALOGUE), SyntaxError);
});

test("an already-parsed object is accepted, so callers need not stringify", () => {
  const M = load();
  const out = M.parseBackup({ collected: ["warframe-xaku-prime"] }, CATALOGUE);
  assert.deepEqual(plain(out.collected), ["warframe-xaku-prime"]);
});

/* ── what a Void Trace is worth ───────────────────────────────────────────
 * traceValue answers the one question the ranking cannot see for itself: given
 * the player says they are short of traces, what is one worth? It is the rate
 * at which a marginal trace buys refinement uplift, taken at the best place in
 * the plan to spend it. Subjects here are hand-built plans with stated numbers
 * rather than anything read back out of the model, so the arithmetic is checked
 * against figures written down in the test.
 */

/* ── a relic handed over already Radiant ─────────────────────────────────
 * Two attempts to price this collapsed to zero on the live data and neither had
 * a test that could catch it, because both were exercised only through the page.
 * sourceValue lives in model.js now so the arithmetic is checked here. Subjects
 * are hand-built plans with stated numbers, never anything read back out of the
 * model.
 */

test("a Radiant source is flagged for the bonus while traces are tight", () => {
  const M = load();
  const rp = { value: 0.40, refinement: "Radiant",
               byRefinement: { Intact: 0.30, Radiant: 0.40 } };

  const tight = M.sourceValue({ refinement: "Radiant" }, rp, { capped: false });
  assert.equal(tight.bonus, true);
  assert.equal(tight.pre, true);
  /* The value stays the honest one. The uplift is NOT applied here: the ranked
     number is a count taken from the drop chances and never sees `value`, so a
     multiplier at this point moves the tooltip and leaves the ORDER alone --
     measured at +0.0% on all eleven nodes before it was moved. plan.js applies
     `radiantMultiplier` to the score and the rate, where CACHE_PENALTY goes. */
  assert.equal(tight.value, 0.40, "sourceValue reports the bonus, it does not apply it");

  const loose = M.sourceValue({ refinement: "Radiant" }, rp, { capped: true });
  assert.equal(loose.bonus, false, "no bonus once the reader is at the cap");
  assert.equal(loose.value, 0.40);

  /* The default side of the switch, and the reason `bonus` tests the option
     for FALSEness rather than truth. `capped` defaults off, so an options
     object that has never been touched has to behave like "not capped" - if
     this read `!!opts.capped` the bonus would vanish for everyone until they
     found the switch. */
  assert.equal(M.sourceValue({ refinement: "Radiant" }, rp, {}).bonus, true,
               "an untouched options object is not capped");

  assert.equal(M.RADIANT_BONUS, 0.25, "the judgement is one named constant");
});

test("the multiplier is weighted by how much of the node arrives Radiant", () => {
  const M = load();
  assert.equal(M.radiantMultiplier(1), 1.25, "a wholly pre-refined node -- all eleven are");
  assert.equal(M.radiantMultiplier(0), 1, "an ordinary node is untouched");
  assert.equal(M.radiantMultiplier(0.5), 1.125,
               "half pre-refined earns half the bonus, not all of it");
  // a share outside 0..1 must not become a wild multiplier
  assert.equal(M.radiantMultiplier(2), 1.25);
  assert.equal(M.radiantMultiplier(-1), 1);
  assert.equal(M.radiantMultiplier(null), 1);
  assert.equal(M.radiantMultiplier(undefined), 1);
});

test("the bonus cannot collapse to zero the way both previous attempts did", () => {
  /* They added a term derived from `cost(given) - cost(chosen)`. Every
     pre-refined node gives Radiant and bestRefinement picks Radiant for every
     live relic, so the term was 100 - 100 = 0 and the bonus never existed. A
     multiplier on the ranked figure cannot do that -- it does not depend on the
     plan's chosen refinement at all, which is the point of the shape. */
  const M = load();
  for (const chosen of ["Intact", "Exceptional", "Flawless", "Radiant"]) {
    const rp = { value: 0.4, refinement: chosen,
                 byRefinement: { Intact: 0.3, Exceptional: 0.34,
                                 Flawless: 0.37, Radiant: 0.4 } };
    const w = M.sourceValue({ refinement: "Radiant" }, rp, { capped: false });
    assert.equal(w.bonus, true,
                 `a Radiant source stopped earning it when the plan chose ${chosen}`);
  }
  assert.ok(M.radiantMultiplier(1) > 1, "and the multiplier is never 1x");
});

test("an ordinary source is untouched, whatever the traces setting", () => {
  const M = load();
  const rp = { value: 0.40, refinement: "Radiant",
               byRefinement: { Intact: 0.30, Radiant: 0.40 } };
  for (const traces of [true, false]) {
    const out = M.sourceValue({ planet: "Earth", node: "Cambria" }, rp, { traces });
    assert.equal(out.value, 0.40);
    assert.equal(out.pre, false);
    assert.equal(out.traces, 0);
  }
});

test("only Radiant earns the bonus, and a worse refinement still scores honestly", () => {
  const M = load();
  // wanted Radiant, given Exceptional: worth what you were actually handed
  const rp = { value: 0.40, refinement: "Radiant",
               byRefinement: { Intact: 0.30, Exceptional: 0.34, Radiant: 0.40 } };
  const given = M.sourceValue({ refinement: "Exceptional" }, rp, { capped: false });
  assert.equal(given.value, 0.34, "worth what you were actually handed");
  assert.equal(given.bonus, false, "no bonus below Radiant");

  /* Wanted Intact, given Radiant: still flagged, but what the multiplier acts on
     is the LOWER value, because refinement moved the common you were chasing
     away from you. 0.20 x 1.25 is 0.25, still well short of the 0.50 you wanted
     -- so the bonus cannot turn a worse relic into a better one. */
  const wantsCommon = { value: 0.50, refinement: "Intact",
                        byRefinement: { Intact: 0.50, Radiant: 0.20 } };
  const over = M.sourceValue({ refinement: "Radiant" }, wantsCommon, { capped: false });
  assert.equal(over.value, 0.20);
  assert.ok(over.value * M.radiantMultiplier(1) < wantsCommon.value,
            "a bonus on a worse relic must not make it better than what you wanted");
});

test("traces saved is the bill the node picks up, not the amount it overshoots", () => {
  /* This is why the row's "saving N Void Traces" clause had never printed: it
     was max(0, given - chosen), which is 0 whenever they match, which is always
     on the live data. */
  const M = load();
  const wantsRadiant = { value: 0.4, refinement: "Radiant",
                         byRefinement: { Intact: 0.3, Radiant: 0.4 } };
  assert.equal(M.sourceValue({ refinement: "Radiant" }, wantsRadiant, {}).traces, 100,
               "given exactly what the plan wanted still saves the whole bill");

  const wantsIntact = { value: 0.5, refinement: "Intact",
                        byRefinement: { Intact: 0.5, Radiant: 0.2 } };
  assert.equal(M.sourceValue({ refinement: "Radiant" }, wantsIntact, {}).traces, 0,
               "a plan spending nothing has no bill to pick up");

  const wantsRadiantGivenLess = { value: 0.4, refinement: "Radiant",
                                  byRefinement: { Exceptional: 0.34, Radiant: 0.4 } };
  assert.equal(M.sourceValue({ refinement: "Exceptional" }, wantsRadiantGivenLess, {}).traces,
               25, "capped at what you were given - you still top the rest up");
});

test("sourceValue survives being handed nothing", () => {
  const M = load();
  assert.equal(M.sourceValue(null, null, null).value, 0);
  assert.equal(M.sourceValue({ refinement: "Radiant" }, { value: 0.3 }, {}).value, 0.3,
               "a plan entry with no byRefinement map falls back to its own value");
});

test("the capped option survives a backup round trip", () => {
  const M = load();
  assert.ok(M.PLAN_OPTIONS.includes("capped"),
            "an option missing from PLAN_OPTIONS is silently dropped on restore");
  const out = M.parseBackup({ collected: [], plan: { capped: true, squad: false } },
                            CATALOGUE);
  assert.equal(out.plan.capped, true);
});

test("a backup written before the rename comes back the right way up", () => {
  /* `traces` became `capped` on 2026-09-05 and its sense inverted with it, so a
     straight copy of the old key would have restored every setting backwards -
     the reader who said "traces are tight" would come back capped, losing the
     Radiant bonus they had asked for. Both directions are asserted because
     inverting is exactly the kind of change that gets applied twice. */
  const M = load();
  const tight = M.parseBackup({ collected: [], plan: { traces: true } }, CATALOGUE);
  assert.equal(tight.plan.capped, false, "traces were tight, so not at the cap");
  assert.equal(tight.plan.traces, undefined, "and the old key does not come back");

  const loose = M.parseBackup({ collected: [], plan: { traces: false } }, CATALOGUE);
  assert.equal(loose.plan.capped, true, "traces were no constraint, so capped");

  /* A file carrying both is a file written after the rename by something that
     also kept the old key. The new one wins; migrating over it would undo a
     setting the reader had actually made. */
  const both = M.parseBackup({ collected: [], plan: { traces: true, capped: true } },
                             CATALOGUE);
  assert.equal(both.plan.capped, true, "an explicit new key is never overwritten");
});

test("the run overhead survives a backup round trip, zero included", () => {
  /* `runStart` and `runEnd` are the minutes a mission costs before and after the
     part anyone counts. They are the player's own measurements — as expensive to
     lose as the per-mission-type minutes beside them — so a backup has to carry
     them, and an option missing from PLAN_OPTIONS is dropped on restore without
     a word. That silence is what this guards.

     Zero is asserted deliberately: it is a real answer meaning "I do not count
     it", distinct from never having said. A round trip that turned a considered
     0 back into blank would quietly re-add the overhead to somebody's ranking. */
  const M = load();
  for (const key of ["runStart", "runEnd"]) {
    assert.ok(M.PLAN_OPTIONS.includes(key), `${key} is dropped on restore`);
  }
  const out = M.parseBackup(
    { collected: [], plan: { runStart: 0.3333, runEnd: 0 } }, CATALOGUE);
  assert.equal(out.plan.runStart, 0.3333, "20 seconds, kept to the precision given");
  assert.equal(out.plan.runEnd, 0, "and a deliberate zero is not a missing value");
});

test("a restored filter set is taken key by key, like the planner's options", () => {
  /* `filters` was the one section of a backup taken whole on a bare `typeof`
     while `plan` beside it had a strict allowlist — an inconsistency inside one
     function. The collection page does validate all of these where it reads
     them, so this is defence in depth rather than a hole; what it stops is the
     unrecognised keys being *stored*, and the next section somebody adds
     copying the loose one instead of the strict one. */
  const M = load();
  const out = M.parseBackup({
    collected: [],
    filters: {
      avail: { farmable: true, vaulted: false, "]:hover": true, bad: "yes" },
      cats: ["Warframes", 7, "Melee"],
      sort: "release",
      showCollected: true,
      hideVaultedRelics: false,
      andWhateverElse: { deep: [1, 2, 3] },
    },
  }, CATALOGUE);
  assert.deepEqual(Object.keys(plain(out.filters)).sort(),
                   ["avail", "cats", "hideVaultedRelics", "showCollected", "sort"],
                   "only the keys saveFilters writes come back");
  assert.deepEqual(plain(out.filters.avail), { farmable: true, vaulted: false, "]:hover": true },
                   "a non-boolean bucket is dropped; the page still checks the names");
  assert.deepEqual(plain(out.filters.cats), ["Warframes", "Melee"], "a non-string category goes");
});

test("a filter of the wrong type is dropped, never guessed at", () => {
  /* Coercing would be worse than dropping: a restore that quietly gives
     somebody a screen they did not save is harder to notice than one that
     falls back to the default. */
  const M = load();
  const out = M.parseBackup({
    collected: [],
    filters: { showMissing: "yes", sort: 3, cats: "Warframes", avail: ["farmable"] },
  }, CATALOGUE);
  assert.equal(out.filters, null,
               "nothing recognisable survived, so there is no filter set to save");
});

test("a filters section that is not an object is refused like any other", () => {
  const M = load();
  for (const bad of [null, "filters", 42, [1, 2]]) {
    const out = M.parseBackup({ collected: [], filters: bad }, CATALOGUE);
    assert.equal(out.filters, null, `${JSON.stringify(bad)} is not a filter set`);
  }
});

test("every key the collection page saves survives a filter round trip", () => {
  /* The failure this guards is silent and one-directional: a key missing from
     FILTER_SHAPE is dropped on restore without a word, exactly as an option
     missing from PLAN_OPTIONS is. Anything saveFilters writes has to be here. */
  const M = load();
  const saved = {
    avail: { farmable: true }, cats: ["Warframes"], sort: "name",
    showCollected: false, showMissing: true,
    hideVaultedRelics: true, hideOwnedParts: false,
  };
  for (const key of Object.keys(saved)) {
    assert.ok(key in M.FILTER_SHAPE, `${key} is dropped on restore`);
  }
  const out = M.parseBackup({ collected: [], filters: saved }, CATALOGUE);
  assert.deepEqual(plain(out.filters), saved, "and it comes back exactly as saved");
});

/* ── a relic that adds nothing to the one beside it ────────────────
   Apollo (Lua) as the owner found it on 2026-09-01: two wanted relics at the
   same odds, and `Axi A21` pays nothing `Axi D6` does not. Named here because
   this is the case the rule was written for and the numbers are the measured
   ones — not because these two relics matter more than any others. */
const APOLLO = () => [
  { name: "Axi D6", chance: 0.1429, value: 0.3,
    wants: ["Cedo Prime Barrel", "Dual Zoren Prime Blade"] },
  { name: "Axi A21", chance: 0.1429, value: 0.2, wants: ["Cedo Prime Barrel"] },
];

test("a relic wholly covered by a better one is discounted, not dropped", () => {
  const M = load();
  const c = M.creditRelics(APOLLO());
  assert.equal(c.spent.length, 1, "exactly one of the two adds nothing");
  assert.equal(c.spent[0].name, "Axi A21", "and it is the weaker of the two");
  assert.deepEqual(Array.from(c.spent[0].coveredBy), ["Axi D6"],
                   "the row has to be able to name what covers it");
  /* Not zero. One reward draw is one relic, so A21 is the copy you get when D6
     misses — worth little to this plan, worth something. */
  assert.ok(c.count > 0.1429, "the covering relic alone would be 0.1429");
  assert.equal(+c.count.toFixed(6), +(0.1429 + 0.1429 * M.REDUNDANCY_WEIGHT).toFixed(6));
});

test("a relic paying something of its own keeps every bit of its count", () => {
  /* The whole difference between a fix and a re-ranking. Discounting partial
     overlaps as well moves 139 of 234 nodes on a full farm list; this rule
     moves none of them, because no relic there is wholly covered. */
  const M = load();
  const rows = APOLLO();
  rows[1] = { name: "Axi A21", chance: 0.1429, value: 0.2,
              wants: ["Cedo Prime Barrel", "Gyre Prime Neuroptics"] };
  const c = M.creditRelics(rows);
  assert.deepEqual(plain(c.spent), [], "an overlap is not a redundancy");
  assert.equal(+c.count.toFixed(6), +(0.1429 * 2).toFixed(6),
               "both relics counted in full");
});

test("the discount lands on the weaker relic however the sources arrived", () => {
  /* Sources come off the drop tables in whatever order the build wrote them.
     A rule that discounted whichever it happened to see second would move the
     ranking when nothing about the game had changed. */
  const M = load();
  const forward = M.creditRelics(APOLLO());
  const backward = M.creditRelics(APOLLO().reverse());
  assert.equal(backward.spent[0].name, "Axi A21", "still the weaker one");
  assert.equal(backward.count, forward.count);
});

test("two relics alike in every way still resolve the same way twice", () => {
  /* Equal value and equal chance, so neither is the better relic. The tie has
     to break on something stable or the ranking flickers between builds. */
  const M = load();
  const twins = [
    { name: "Lith B2", chance: 0.11, value: 0.1, wants: ["Gyre Prime Neuroptics"] },
    { name: "Lith A1", chance: 0.11, value: 0.1, wants: ["Gyre Prime Neuroptics"] },
  ];
  const one = M.creditRelics(twins);
  const two = M.creditRelics(twins.slice().reverse());
  assert.equal(one.spent[0].name, two.spent[0].name);
  assert.equal(one.count, two.count);
});

test("the worth is discounted with the count, so the row cannot contradict itself", () => {
  /* `count` becomes the ranked relics-a-run and `worth` becomes the score
     beside it. Discounting one and not the other would put two numbers on one
     row that disagree about the same relic. */
  const M = load();
  const c = M.creditRelics(APOLLO());
  const full = 0.1429 * 0.3 + 0.1429 * 0.2;
  const kept = 0.1429 * 0.3 + 0.1429 * 0.2 * M.REDUNDANCY_WEIGHT;
  assert.ok(c.worth < full - 1e-9, "the redundant relic's value is discounted too");
  assert.equal(+c.worth.toFixed(6), +kept.toFixed(6));
});

test("the weight is the only thing deciding how hard the discount bites", () => {
  /* A judgement, not a measurement — the third in the model, beside
     CACHE_PENALTY and RADIANT_BONUS. Weight 1 has to reproduce exactly what
     shipped before this rule existed, or the discount is not the only change. */
  const M = load();
  assert.equal(M.creditRelics(APOLLO(), 1).count, 0.1429 * 2);
  assert.equal(M.creditRelics(APOLLO(), 0).count, 0.1429);
  assert.ok(M.REDUNDANCY_WEIGHT > 0 && M.REDUNDANCY_WEIGHT < 1,
            "a weight of 0 claims worthlessness and 1 is the defect");
});

test("nothing to compare against is not a redundancy", () => {
  const M = load();
  assert.deepEqual(plain(M.creditRelics([])), { count: 0, worth: 0, spent: [] });
  const lone = M.creditRelics([APOLLO()[0]]);
  assert.deepEqual(plain(lone.spent), []);
  assert.equal(lone.count, 0.1429);
  /* A relic wanted for nothing cannot be covered by anything, and must not
     silently cover everything else either. */
  const empty = M.creditRelics([{ name: "Lith Z9", chance: 0.1, value: 0, wants: [] },
                                ...APOLLO()]);
  assert.equal(empty.spent.length, 1, "still just A21");
  assert.equal(empty.spent[0].name, "Axi A21");
});

test("a part is named beside its Prime without saying the Prime twice", () => {
  const M = load();

  /* The case this exists for. One Prime of 167 carries its own name in its part
     names, so the search row read "Kavasa Prime Collar Kavasa Prime Band". */
  assert.equal(M.partLabel("Kavasa Prime Collar", "Kavasa Prime Band"), "Band");
  assert.equal(M.partLabel("Kavasa Prime Collar", "Kavasa Prime Buckle"), "Buckle");

  /* And the obvious rule does not work here, which is why it is word-by-word.
     "Kavasa Prime Band" does not start with "Kavasa Prime Collar" — neither
     string is a prefix of the other, and only the first two words are shared. */
  assert.ok(!"Kavasa Prime Band".startsWith("Kavasa Prime Collar"),
            "if this ever becomes true, the simpler rule would do");

  /* Every other Prime is untouched, which is the property that matters most:
     this must not quietly rewrite 166 labels to fix one. */
  assert.equal(M.partLabel("Ash Prime", "Neuroptics"), "Neuroptics");
  assert.equal(M.partLabel("Ash Prime", "Blueprint"), "Blueprint");
  assert.equal(M.partLabel("Kavasa Prime Collar", "Blueprint"), "Blueprint");
  assert.equal(M.partLabel("Volt Prime", "Chassis"), "Chassis");

  /* Whole words only. A Prime called "Ash" must not turn "Ashen Casing" into
     "en Casing", which a string-prefix rule would. */
  assert.equal(M.partLabel("Ash Prime", "Ashen Casing"), "Ashen Casing");

  /* Never empty: a label with nothing in it is worse than a repeated word, and
     the row would have no text to click. */
  assert.equal(M.partLabel("Blueprint", "Blueprint"), "Blueprint");
  assert.equal(M.partLabel("A B", "A B"), "A B");

  /* Case-insensitive, because the two names come from different upstreams -
     DE's export and the wiki - and neither guarantees the other's casing. */
  assert.equal(M.partLabel("KAVASA PRIME COLLAR", "Kavasa Prime Band"), "Band");

  // Missing or empty inputs answer rather than throw; callers concatenate blind.
  assert.equal(M.partLabel("", "Neuroptics"), "Neuroptics");
  assert.equal(M.partLabel("Ash Prime", ""), "");
  assert.equal(M.partLabel(undefined, undefined), "");
});

// ── what a spare is worth, which must never be part of the ranking ─────────

test("a spare's worth is an expected value over the relic's own reward table", () => {
  const M = load();
  /* Hand-built rather than taken from the payload, because the arithmetic is
     the claim: 20% of 100 ducats plus 80% of 15 is 32, and nothing about the
     real data makes that easier to check. */
  const relic = { rewards: [
    { item: "Rich Prime Blueprint", chances: { Intact: 20, Radiant: 50 }, ducats: 100, plat: 30 },
    { item: "Cheap Prime Systems", chances: { Intact: 80, Radiant: 50 }, ducats: 15, plat: 4 },
  ] };
  const v = M.spareValue(relic);
  assert.equal(Math.round(v.ducats * 100) / 100, 32);       // .2*100 + .8*15
  assert.equal(Math.round(v.plat * 100) / 100, 9.2);        // .2*30  + .8*4

  /* `Intact` and not the reader's chosen refinement, which is the decision this
     pins. Radiant odds on this relic are 50/50 and would give 57.5 ducats — so
     if this ever starts reading the plan's refinement, the number moves and
     this test says so rather than the ranking quietly shifting under a setting
     that has nothing to do with it. */
    assert.notEqual(Math.round(v.ducats * 100) / 100, 57.5);
});

test("a reward nobody priced is absent, and absent is not worth nothing", () => {
  const M = load();
  /* The distinction the whole thing rests on. Forma is in almost every relic
     and has no ducat value at all; counting it as 0 would drag every relic's
     average down by however much Forma happens to occupy, which is a claim
     about the relic that is not true. Skipping it says "of what we can price,
     this is the answer". */
  const withForma = { rewards: [
    { item: "Forma Blueprint", chances: { Intact: 75 } },
    { item: "Real Prime Barrel", chances: { Intact: 25 }, ducats: 40, plat: 10 },
  ] };
  assert.equal(M.spareValue(withForma).ducats, 10);     // .25 * 40, Forma skipped
  assert.equal(M.spareValue(withForma).plat, 2.5);

  // Nothing priced at all answers zero rather than throwing or returning null.
  assert.deepEqual(plain(M.spareValue({ rewards: [{ chances: { Intact: 100 } }] })),
                   { ducats: 0, plat: 0 });
  assert.deepEqual(plain(M.spareValue(null)), { ducats: 0, plat: 0 });
  assert.deepEqual(plain(M.spareValue({})), { ducats: 0, plat: 0 });

  // A quantity multiplies: "2 X Forma" pays twice, and so would a priced row.
  const two = { rewards: [{ chances: { Intact: 100 }, qty: 2, ducats: 15, plat: 3 }] };
  assert.equal(M.spareValue(two).ducats, 30);
});

test("a node's spare value is weighted by how often each relic arrives", () => {
  const M = load();
  /* A flat mean would call this node rich; it is not. The valuable relic turns
     up a twentieth as often as the cheap one, and a reader choosing between two
     equally-ranked nodes is choosing what they will actually be handed. */
  const relics = {
    "Axi RICH": { rewards: [{ chances: { Intact: 100 }, ducats: 100, plat: 50 }] },
    "Lith POOR": { rewards: [{ chances: { Intact: 100 }, ducats: 10, plat: 1 }] },
  };
  const rows = [{ name: "Axi RICH", chance: 0.05 }, { name: "Lith POOR", chance: 0.95 }];
  const v = M.nodeSpareValue(rows, relics);
  assert.equal(Math.round(v.ducats * 100) / 100, 14.5);    // not 55, the flat mean
  assert.ok(v.ducats < 55, "a flat mean would misreport this node as rich");

  // A relic the payload does not carry contributes nothing but does not throw,
  // which is the shape of a build where one source was unreachable.
  const partial = M.nodeSpareValue(
    [{ name: "Axi RICH", chance: 1 }, { name: "Axi MISSING", chance: 1 }], relics);
  assert.equal(partial.ducats, 50);            // (1*100 + 1*0) / 2

  // No rows, no chances, no relics: zero rather than NaN. `n.spareDucats` is
  // read by a comparator, and NaN in a comparator is a silently unstable sort.
  for (const empty of [M.nodeSpareValue([], relics), M.nodeSpareValue(null, null),
                       M.nodeSpareValue([{ name: "Axi RICH", chance: 0 }], relics)]) {
    assert.deepEqual(plain(empty), { ducats: 0, plat: 0 });
  }
});
