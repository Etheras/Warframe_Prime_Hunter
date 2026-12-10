/* Prime Hunter's page tests — the ones that need a real browser.
 *
 *     node --test tests/test_pages.mjs
 *     python tests/test_build.py         # runs these too, if Playwright is here
 *
 * app.js and plan.js are DOM from top to bottom: 124 and 62 browser-API calls
 * between them, across `closest`, `innerHTML`, `dataset`, `<dialog>`,
 * FileReader, Blob and focus handling. Stubbing that is writing a browser
 * badly, so these drive a real one instead.
 *
 * **Entirely optional.** Playwright is a large download and Prime Hunter needs
 * nothing at all to run, so if it is not installed every test here skips and
 * the rest of the suite is unaffected:
 *
 *     npm install                        # from the repo root
 *     npx playwright install chromium
 *
 * The pages are served over http rather than opened from file://, because
 * localStorage is restricted on file:// in some browsers - which is the same
 * reason README tells people to use serve.cmd.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* Resolved at run time, not imported at the top: a missing Playwright must
   skip these tests, not fail the file on an unresolved import. */
let chromium = null;
try {
  ({ chromium } = await import("playwright"));
} catch {
  /* not installed - every test below skips */
}
const built = fs.existsSync(path.join(ROOT, "data", "prime-data.js"));
const why = !chromium ? "Playwright is not installed (npm install)"
  : !built ? "no dataset yet (run tools/build_data.py)" : null;

/* The same allowlist serve.py uses, minus everything else it does. Keeping the
   server here means these tests exercise the real pages, not a copy. */
const TYPES = { ".html": "text/html", ".js": "text/javascript",
                ".css": "text/css", ".png": "image/png" };

/* Every path this server was asked for. One test needs to count requests
   rather than inspect a page: "the fissure list is polled once" is a claim
   about the wire, and the DOM cannot answer it. */
const hits = [];

/* What `upstream.json` answers, set by whichever test is asking. serve.py
   generates that endpoint rather than reading a file, so there is nothing on
   disk for the static server below to find - and the one behaviour that needs
   it, the banner learning the answer after the page has painted, cannot be
   tested at all without something at that URL. null means "no such endpoint",
   which is the static-host and file:// case. */
let upstreamAnswer = null;

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    hits.push(rel);
    if (rel === "upstream.json") {
      if (!upstreamAnswer) { res.writeHead(404).end("no"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(upstreamAnswer));
      return;
    }
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404).end("no");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

/* One browser and one server for the file, a fresh page per test - a page
   carries localStorage, and a test that inherited another's saved collection
   would pass or fail depending on the order they ran in. */
let server, browser, origin;

test.before(async () => {
  if (why) return;
  server = await serve();
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

test.after(async () => {
  await browser?.close();
  server?.close();
});

/* Every page here opens exactly as it ships, on a cold profile. A context is
   its own browser as far as storage is concerned — empty localStorage, no
   cookies, nothing carried in — and one is made per test and closed the moment
   that test ends. So the app is never seen part-way through somebody else's
   session, and the only saved state anywhere is state a test wrote on purpose,
   for as long as that test is running.

   That is the whole of the arrangement, and it is why `open` takes no options:
   there is no state to opt out of. A test that needs a farm list, a rank or a
   restored backup writes one, asserts on it, and it goes when the profile does.

   Nothing is seeded ahead of load and no test inherits a state some other test
   wanted, which leaves two rules and only two:

   1. **A test that depends on a filter says so, on that filter.** `setCheck`
      reads the box and moves it only if it is not already where this test needs
      it — an intention rather than a flip, so it reads the same whether the
      default is on, off, or (like *Baro Ki'Teer*) decided by the calendar.
   2. **A test with no preference picks its subject from what is on screen**,
      on a property of the raw payload. `pickCard` does that; see its note.

   The alternative was tried first and is worth naming, because it looks tidier
   and is worse: seeding one everything-on state into `wfprimes.filters.v1`
   before the first load. It fixed the six failures of 2026-08-27 in one place —
   and it did so by making every test run against a screen no reader ever sees,
   so a test could quietly depend on *Vaulted* being on and never say which of
   the seven buckets it actually needed. The state a test needs is part of what
   it is asserting, and it belongs in the test.

   The five defaults that moved that afternoon are why this matters. *Vaulted*
   alone hides 113 of 167 Primes, *Founder* three more, and *Baro Ki'Teer* opens
   only the two days a fortnight he is on a relay — so 40 of 167 items are on
   screen as this file runs, and a test that names a Prime without saying which
   box shows it is asserting something about today's calendar. */

/* The real `<input>` sits under a styled `<span>` that swallows the pointer, so
   Playwright's own actionability check never sees it: `.check()` waits out the
   full timeout and reports a hang rather than a failure. Clicked through the
   page instead, and only when the box is not already where it is wanted. */
const setCheck = (target, selector, want) => target.evaluate(([sel, on]) => {
  const el = document.querySelector(sel);
  if (!el) throw new Error("no checkbox matches " + sel);
  if (el.checked !== on) el.click();
  return el.checked;
}, [selector, want]);

/* Several at once, in a fixed order so a re-render between two of them cannot
   change what the next one reads. */
async function setChecks(page, wanted) {
  for (const [sel, on] of Object.entries(wanted)) {
    const got = await setCheck(page, sel, on);
    assert.equal(got, on, `${sel} would not go ${on ? "on" : "off"}`);
  }
}

/* The whole catalogue, for the one test that is about the whole catalogue.
   Everything else should be asking for the single box it depends on. */
const AVAILABILITY = ["#f-farmable", "#f-railjack", "#f-resurgence", "#f-vaulted",
                      "#f-baro", "#f-special", "#f-founder"];
const showEverything = (page) => setChecks(page,
  Object.fromEntries([...AVAILABILITY, "#f-collected", "#f-missing"].map((s) => [s, true])));

/* The ids the grid is actually rendering, in the order it renders them. */
const shownIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll("#grid .card[data-id]")].map((el) => el.dataset.id));

/* A subject for a test that has no preference beyond needing *a card, with
   enough parts to work with*: the first one the page is showing whose payload
   entry qualifies.

   `page.locator("[data-id]").first()` was doing this job, and it is an
   assumption about the sort order wearing a subject's clothes — it holds while
   the newest Warframe has four parts and stops holding the day a one-part item
   leads the grid. Naming a Prime outright is the other wrong answer: a name is
   a claim that this particular Prime matters, and DE vault six of them a
   quarter. Neither is picked with the code under test — `parts.length` is raw
   payload, and the candidates are read off the DOM rather than out of a
   filter reimplemented here. */
async function pickCard(page, minParts) {
  const want = minParts || 1;
  const ids = await shownIds(page);
  assert.ok(ids.length, "the grid rendered no cards at all");
  const found = await page.evaluate(([shown, n]) => {
    const by = new Map((window.WFPRIME_DATA.items || []).map((i) => [i.id, i]));
    for (const id of shown) {
      const it = by.get(id);
      if (it && (it.parts || []).length >= n) {
        return { id: it.id, name: it.name, parts: it.parts.length };
      }
    }
    return null;
  }, [ids, want]);
  assert.ok(found, `none of the ${ids.length} cards on screen has ${want} parts ` +
                   `to work with — widen the filters or pick a different property`);
  return found;
}

/* The planner's version of the same idea. A test that only needs *something to
   rank* wants Primes whose relics are still dropping, and `farmableRelics` is a
   raw payload field — so this asks the data rather than naming a Prime, because
   which ones are farmable is precisely what DE change every quarter and a named
   one is a test with an expiry date on it.

   Writes the farm list and reloads, which is how the planner picks it up. */
async function wishFarmable(page, count) {
  const want = count || 1;
  const picked = await page.evaluate((n) => {
    const items = (window.WFPRIME_DATA.items || [])
      .filter((i) => (i.farmableRelics || []).length).slice(0, n);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(items.map((i) => i.id)));
    return items.map((i) => ({ id: i.id, name: i.name, parts: (i.parts || []).length }));
  }, want);
  assert.equal(picked.length, want,
               `wanted ${want} Prime(s) with relics still dropping, found ${picked.length}`);
  await page.reload({ waitUntil: "load" });
  return picked;
}

/* A Prime whose every relic still dropping drops only in Railjack caches, for
   the two tests about cache hunting. Chosen by `mode` in the relic table, never
   with `isRailjackCache`, which is what those tests check. Nyx Prime was named
   there until DE's 2026-12-09 update gave each of its parts a star-chart relic
   too; Valkyr, Cernos and Venka Prime still qualified that day.

   Writes the farm list and the given plan options, and reloads. */
async function wishCachesOnly(page, plan) {
  const found = await page.evaluate((opts) => {
    const D = window.WFPRIME_DATA;
    const it = (D.items || []).find((i) => {
      const live = (i.relics || []).filter((r) => D.relics[r] && !D.relics[r].vaulted);
      return live.length > 0 && live.every((r) => {
        const src = D.relics[r].sources || [];
        return src.length > 0 && src.every((s) => s.mode === "Caches");
      });
    });
    if (it) {
      localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
      localStorage.setItem("wfprimes.plan.v1", JSON.stringify(opts));
    }
    return it ? { id: it.id, name: it.name } : null;
  }, plan);
  assert.ok(found, "no Prime is left whose relics drop only in Railjack caches, " +
                   "so cache hunting is never the only route - these tests need " +
                   "a planted subject now rather than passing empty");
  await page.reload({ waitUntil: "load" });
  return found;
}

/* A Prime with no way in at all, for the tests about what the pages say then:
   relic parts, every relic vaulted, none of them on Varzia's or Baro's shelf,
   and no other route flagged on the item. Read from the relic table rather than
   from anything the pages decide. Ash Prime was named there until DE's
   2026-12-09 update gave it four new relics, all dropping.

   `among` limits the search to those ids - the cards on screen, for a test
   that has to click one. */
async function noWayIn(page, among) {
  const found = await page.evaluate((shown) => {
    const D = window.WFPRIME_DATA;
    const on = shown && new Set(shown);
    const routes = ["resurgence", "baro", "permanent", "special", "founder"];
    const it = (D.items || []).find((i) =>
      (!on || on.has(i.id)) && (i.relics || []).length > 0 &&
      !routes.some((k) => i.flags && i.flags[k]) &&
      i.relics.every((r) => {
        const rec = D.relics[r];
        return rec && rec.vaulted && !rec.resurgence && !rec.baro;
      }));
    return it ? { id: it.id, name: it.name } : null;
  }, among || null);
  assert.ok(found, "no Prime is left with no way in at all - every one has a " +
                   "relic dropping or on a shelf, so these tests need a planted " +
                   "subject now rather than passing empty");
  return found;
}

/* A ranked row that is NOT already a fissure, for the tests that open one and
   watch the badge arrive. The feed is live and currently carries dozens, so
   "the top row" is a coin toss every time it comes back up — this reads the
   shipped list instead of assuming it is empty. Returns DE's own name for the
   node, which is the key the badge is matched on. */
async function quietRow(page) {
  const key = await page.evaluate(() => {
    const live = new Set((window.WFPRIME_DATA.fissures || []).map((f) => f.node));
    for (const el of document.querySelectorAll("#planNodes .spot")) {
      const slot = el.querySelector(".fissure-slot");
      const node = slot && slot.dataset.node;
      if (node && !live.has(node)) return node;
    }
    return null;
  });
  assert.ok(key, "every ranked node already carries a fissure, so there is none " +
                 "left to watch one open on");
  return key;
}

const rowFor = (page, key) => page.locator("#planNodes .spot")
  .filter({ has: page.locator(`.fissure-slot[data-node="${key}"]`) }).first();

/* A cold profile, and a note of it so the test that asked for it can be made to
   clean it up. Every context in this file comes from here — `browser.newPage()`
   makes one implicitly and gives you no handle to close it, which is how a
   run ended holding fifty live profiles' worth of somebody's saved collection. */
const opened = [];
async function newProfile(options) {
  const context = await browser.newContext(options || {});
  opened.push(context);
  return context;
}

/* Closing the context is what clears the state, rather than reaching into
   localStorage and removing keys: it takes everything, including whatever the
   page wrote that the test never thought about. Errors are swallowed because a
   context a test has already closed itself is exactly the right outcome. */
async function closeProfiles() {
  const all = opened.splice(0, opened.length);
  await Promise.all(all.map((c) => c.close().catch(() => {})));
}

/* Every page in this file polls WFCD for live fissures, since 2026-09-08, and
   no test in this file may reach the real internet.

   The reason is not tidiness. A test that silently contacts `api.warframestat.us`
   passes or fails by what is running in Warframe at the moment it runs, which
   is the definition of a test that cannot be trusted — and the failure it
   produced when this landed was a five-second locator timeout with no mention
   of the network anywhere in it. Blocked here rather than in each test so it
   cannot be forgotten in the one that matters, and so `data/fissures.json`
   stays the path the existing tests exercise, which is what they were written
   about. `stageLiveFissures` is how a test opts back in on purpose. */
const LIVE_FEED_GLOB = "**api.warframestat.us**";

/* The default answer is the build's own list, which is the only neutral one.

   Three were tried before this. `route.abort()` and a CORS-blocked response are
   both logged by Chromium as console errors, and about half the tests in this
   file end with `assert.deepEqual(errors, [])`; so is a `503`, which is how
   that discovery was made — twenty-odd tests failing on one line of console
   noise that had nothing to do with any of them. An empty `200` is silent but
   not neutral: it would clear the fissure list every page load, which is a
   change to what every other test sees.

   Answering with `data/fissures.json` leaves the page exactly as it was before
   the live feed existed — the feed agrees with the build, `apply` finds nothing
   moved, and no test that is about something else has to know this exists. It
   also exercises the live path on every page rather than mocking it away, and
   the two shapes really do both parse, which is worth having asserted
   continuously: our normalised rows carry `ends`/`hard`/`storm`, WFCD's carry
   `expiry`/`isHard`/`isStorm`, and `normaliseFissures` reads either. */
const buildFissures = () => {
  try {
    const raw = fs.readFileSync(path.join(ROOT, "data", "fissures.json"), "utf8");
    return JSON.parse(raw).fissures || [];
  } catch { return []; }
};
const liveFeedAgrees = (route) => route.fulfill({
  contentType: "application/json",
  headers: { "Access-Control-Allow-Origin": "*" },
  body: JSON.stringify(buildFissures()),
});

async function open(page_url) {
  const page = await (await newProfile()).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.route(LIVE_FEED_GLOB, liveFeedAgrees);
  await page.goto(origin + page_url, { waitUntil: "load" });
  return { page, errors };
}

/* Answer the live feed with a staged list, in WFCD's own shape — a bare array
   whose rows carry `expiry`, `isHard` and `isStorm`. Deliberately NOT our
   normalised spelling: the page has to do that translation, and a helper that
   handed it the finished article would test nothing. */
const stageLiveFissures = (page, rows) =>
  page.route(LIVE_FEED_GLOB, (route) => route.fulfill({
    contentType: "application/json",
    headers: { "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify(rows),
  }));

/* Come back to the tab after the live feed's own window has elapsed.

   A bare `visibilitychange` no longer forces a fetch, and that is deliberate:
   since 2026-09-09 `pullLive` refuses to ask WFCD again inside the
   `max-age=120` their own response declares, because alt-tabbing between the
   game and the planner is what this tool is *for* and each return used to cost
   a request. So a test that wants the refresh has to be a reader who has been
   away longer than that, which is what this is.

   The window is read from the page rather than written here, so shortening it
   cannot leave this quietly asserting against a number the app stopped using.

   The shift is left in place on purpose. `Date.now` is read afterwards only by
   expiry arithmetic, which is comparing against fissures an hour out, and
   repeated calls compound correctly because each one re-wraps whatever it
   finds. `visibilitychange` is also the suite's ordinary repaint trigger —
   that half is untouched and still needs no clock. */
const returnAfterWindow = (page) => page.evaluate(() => {
  const shared = window.WFPrimeShared || {};
  const shift = (shared.LIVE_FISSURE_REFRESH_MS || 120000) + 5000;
  const real = Date.now;
  Date.now = () => real() + shift;
  document.dispatchEvent(new Event("visibilitychange"));
});

/* The option is passed only when there is a reason to skip. node:test checks
   whether `skip` is *present*, not whether it is truthy, so `{ skip: null }`
   silently skips the lot - which it duly did, reporting eight passes as eight
   skips with no reason given.

   The `finally` is the other half of the cold-start rule: whatever profiles
   this test opened are gone before the next one starts, whether it passed,
   failed or threw. Doing it here rather than in each test keeps it off the
   fifty places that would each have to remember. */
const runClean = (fn) => async (t) => {
  try { await fn(t); } finally { await closeProfiles(); }
};
const page_test = (name, fn) =>
  (why ? test(name, { skip: why }, fn) : test(name, runClean(fn)));

// ── the collection view ────────────────────────────────────────────────────

page_test("the collection renders, with no errors on the console", async () => {
  /* The one test that wants every card, so it is the one test that turns every
     box on. It opens on 40 of 167 as shipped — deliberately, because the page
     opens on what is left to go and get — and this is a claim about the
     catalogue rather than about the opening view, so it asks for the lot. */
  const { page, errors } = await open("/index.html");
  await showEverything(page);
  const total = await page.evaluate(() => window.WFPRIME_DATA.items.length);
  const cards = await page.locator("#grid .card[data-id]").count();
  assert.ok(total > 100, `the payload itself is short, at ${total} items`);
  assert.equal(cards, total,
               `with every bucket ticked the grid is the catalogue: ${cards} of ${total}`);
  assert.deepEqual(errors, []);
});

page_test("ticking a part is saved, and survives a reload", async () => {
  const { page } = await open("/index.html");
  const subject = await pickCard(page);                          // any card will do
  await page.locator(`[data-id="${subject.id}"]`).click();        // open the drawer
  await page.getByRole("button", { name: /add to farm list/i }).click();

  const saved = await page.evaluate(() => localStorage.getItem("wfprimes.wishlist.v1"));
  assert.match(saved, /\[".+"\]/, "the farm list must reach localStorage");

  await page.reload({ waitUntil: "load" });
  const after = await page.evaluate(() => localStorage.getItem("wfprimes.wishlist.v1"));
  assert.equal(after, saved, "and must still be there on the way back in");
});

page_test("banking a part keeps the focus on the button that was clicked", async () => {
  /* This used to call render() and then openItem(), rewriting the whole grid
     and then the whole drawer to change one number - and innerHTML destroys the
     element that had the focus, so activeElement fell back to <body> on every
     click. The scroll position was restored by hand and the focus was not, so
     ticking three parts from the keyboard meant tabbing in from the top of the
     page three times over.

     No preference about which Prime: the subject is the first card on screen
     with two parts or more, read off the payload rather than off whichever card
     the sort happens to lead with. */
  const { page, errors } = await open("/index.html");
  const subject = await pickCard(page, 2);
  await page.locator(`[data-id="${subject.id}"]`).click();

  /* Collected parts are hidden by default since 2026-08-27, which removes a
     part from the list the moment it is banked — so the button that was pressed
     is legitimately gone and cannot hold anything. Shown here so the original
     guarantee is tested exactly as written; the default's own behaviour is
     asserted below, because "the part vanished" must still not mean "the
     keyboard was thrown back to the top of the page".

     `#showOwned` lives in the drawer rather than the sidebar, so it exists only
     once a card is open — which is why this is set here and not on load. It
     reads *Shown* when on since 2026-09-24, the inverse of the saved setting. */
  const setHideOwned = (on) => setCheck(page, "#showOwned", !on);
  await setHideOwned(false);

  const own = page.locator("#drawerBody .part-own");
  assert.equal(await own.count(), subject.parts,
               `${subject.name} has ${subject.parts} parts and the drawer must offer them all`);

  const btn = own.nth(1);
  const part = await btn.getAttribute("data-part");
  await btn.focus();
  await page.keyboard.press("Enter");

  const focused = await page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el && el.tagName, part: el && el.dataset && el.dataset.part };
  });
  assert.equal(focused.tag, "BUTTON",
               "the focus must not fall back to the body, or the keyboard is lost");
  assert.equal(focused.part, part, "and it must still be the counter that was pressed");

  /* Now the default's path: banking a part makes it disappear, and the focus has
     to land on something in the drawer rather than on <body>. This is the same
     bug the paragraph at the top of this test describes, reachable by a new
     route, which is why it is asserted rather than assumed. */
  await setHideOwned(true);
  const still = page.locator("#drawerBody .part-own");
  if (await still.count() > 1) {
    await still.nth(0).focus();
    await page.keyboard.press("Enter");
    const after = await page.evaluate(() => {
      const el = document.activeElement;
      return { tag: el && el.tagName, inDrawer: !!(el && el.closest("#drawerBody")) };
    });
    assert.equal(after.tag, "BUTTON",
                 "hiding the banked part must not cost the keyboard its place");
    assert.ok(after.inDrawer, "and the focus must stay inside the drawer it was in");
  }

  const stored = await page.evaluate(() => localStorage.getItem("wfprimes.parts.v1"));
  assert.ok(stored && stored.includes(part), `${part} was pressed and not saved`);
  assert.deepEqual(errors, []);
});

page_test("a Prime with two sources survives unticking either of them", async () => {
  /* The bug: each item displays as ONE bucket, which is right for the badge and
     was wrong for the filter — a Prime filed under Farmable vanished when
     Farmable was unticked even though a second box covering it was still on,
     with nothing on screen saying where it had gone.

     **Both sources are staged now**, and that is a change of 2026-09-05 rather
     than a convenience. The second source used to be the wiki's Baro marker,
     which was an availability bucket; his box holds his live counter now, so a
     Prime is only in two buckets while he is actually carrying a relic for it.
     Staging is also what makes this deterministic — it used to depend on the
     fortnight, since his box opens two days in fourteen.

     The subject is asked for by property: farmable, with a relic that still
     drops, so putting that relic on his counter gives it a genuine second
     source. Never a named Prime — which this test did name until today. */
  const { page, errors } = await open("/index.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const it = D.items.find((i) => (i.flags || {}).farmable
      && (i.farmableRelics || []).length && !(i.flags || {}).vaulted);
    return it ? { id: it.id, name: it.name, relic: it.farmableRelics[0] } : null;
  });
  assert.ok(subject, "no farmable Prime with a relic still dropping to stage");

  /* Put that relic on his counter and put him on a relay. Every other `baro`
     flag is cleared first, or the payload's own shelf leaks into the scenario. */
  await page.addInitScript(([rname, act, exp]) => {
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) {
        if (next && next.relics) {
          Object.keys(next.relics).forEach((n) => { next.relics[n].baro = false; });
          if (next.relics[rname]) next.relics[rname].baro = true;
        }
        if (next && next.meta) {
          next.meta.baro = { activation: act, expiry: exp,
                             node: "EarthHUB", character: "Baro'Ki Teel" };
        }
        held = next;
      },
    });
  }, [subject.relic,
      new Date(Date.now() - 3600e3).toISOString(),
      new Date(Date.now() + 3600e3).toISOString()]);
  await page.reload({ waitUntil: "load" });

  await setChecks(page, { "#f-farmable": true, "#f-baro": true });
  const card = page.locator(`[data-id="${subject.id}"]`);
  await page.locator("#search").fill(subject.name);
  assert.equal(await card.count(), 1, "it has to be on screen before anything is unticked");

  await setCheck(page, "#f-farmable", false);
  assert.equal(await card.count(), 1,
               "he is carrying its relic, so his box holds it with Farmable off");

  await setChecks(page, { "#f-farmable": true, "#f-baro": false });
  assert.equal(await card.count(), 1,
               "and its OWN source holds it with his box off — this is the "
               + "two-source bug and it must not come back");

  /* And it must never pick up `vaulted`. That bucket is added to a Prime whose
     only source is the marker; this one has relics still dropping. */
  await setCheck(page, "#f-vaulted", true);
  await setCheck(page, "#f-farmable", false);
  assert.equal(await card.count(), 0,
               "Vaulted must not find a Prime with relics still dropping, "
               + "whatever Baro is doing");

  await setCheck(page, "#f-vaulted", false);
  await setCheck(page, "#f-baro", false);
  assert.equal(await card.count(), 0,
               "with both of its sources unticked it must finally go");
  assert.deepEqual(errors, []);
});

page_test("an akimbo asks for two of its sub-weapon, and can be given one", async () => {
  /* DE list the sub-weapon of an akimbo twice, one each, and saved progress is
     keyed on the part name - so the two entries shared one counter and there
     was nowhere to record having one of the two. Three clicks completed a
     four-part item.

     Named subject, and one of the few that earns it: the assertion below is
     Aklex Prime's own part list, spelled out, because the point is that the
     sub-weapon is named once and asked for twice. */
  const { page, errors } = await open("/index.html");
  /* Aklex Prime is a vaulted Baro item and nothing else. Both boxes, not one:
     since 2026-09-05 a Prime he only *sometimes* sells needs *Vaulted* beside
     *Baro Ki'Teer*, and whether he happens to be holding an Aklex relic today
     is a fact about the fortnight rather than about this test. */
  await setChecks(page, { "#f-baro": true, "#f-vaulted": true });
  await page.locator("#search").fill("Aklex Prime");
  await page.locator('[data-id="secondary-aklex-prime"]').click();

  const counters = page.locator("#drawerBody .part-own");
  const names = await counters.evaluateAll((els) => els.map((e) => e.dataset.part));
  assert.deepEqual(names, ["Blueprint", "Lex Prime", "Link"],
                   "one entry per part, and the sub-weapon named once");

  const sub = page.locator('#drawerBody .part-own[data-part="Lex Prime"]');
  assert.equal((await sub.innerText()).trim(), "0/2",
               "it needs two, so the counter has to be able to say so");
  await sub.click();
  assert.equal((await sub.innerText()).trim(), "1/2", "one banked is not two");

  const done = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]"));
  assert.ok(!done.includes("secondary-aklex-prime"),
            "holding one of the two Lex Primes it needs is not owning it");

  /* And the card says where a built weapon actually comes from. Scoped to the
     part it belongs to rather than taking the first `.relic-none` on the card:
     every relic that drops an Aklex part is vaulted, the drawer hides vaulted
     relics by default since 2026-08-27, and the Blueprint's "every relic
     is vaulted" note now sits above this one. Both are correct; only the
     selector was picking by position. */
    const note = await page.locator("#drawerBody .part")
    .filter({ has: page.locator('[data-part="Lex Prime"]') })
    .locator(".relic-none").innerText();
  assert.match(note, /Lex Prime/, "the row has to send you to the weapon itself");
  assert.deepEqual(errors, []);
});

page_test("a part keeps a rarity colour when every relic under it is hidden", async () => {
  /* The case this is about is the ordinary one rather than an edge: 95% of
     relics are vaulted, and the drawer hides vaulted relics by default, so
     most parts show no relic row at all — and the relic rows were where every
     rarity colour on this page lived. The band on the part head is what is left
     saying whether a spare is a bronze or a gold.

     Asked of the payload rather than of a named Prime. Any card on screen whose
     parts all carry relics will do, and which Primes those are is exactly what
     DE change every quarter. */
  const { page, errors } = await open("/index.html");
  const ids = await shownIds(page);
  assert.ok(ids.length, "the grid rendered no cards at all");
  const subject = await page.evaluate((shown) => {
    const by = new Map((window.WFPRIME_DATA.items || []).map((i) => [i.id, i]));
    for (const id of shown) {
      const it = by.get(id);
      const parts = (it && it.parts) || [];
      if (parts.length && parts.every((p) => ((p.relics || []).length))) {
        return { id: it.id, name: it.name, parts: parts.length };
      }
    }
    return null;
  }, ids);
  assert.ok(subject, "no card on screen has every one of its parts backed by a relic");

  await page.locator(`[data-id="${subject.id}"]`).click();
  // Stated rather than inherited, even though it is the default: this test is
  // about what survives the hiding, so the hiding has to be its own assertion.
  await setCheck(page, "#showVaulted", false);

  const rows = page.locator("#drawerBody .part");
  assert.equal(await rows.count(), subject.parts,
               `${subject.name} has ${subject.parts} parts and the drawer must show them all`);

  const bands = await rows.evaluateAll((els) => els.map((e) =>
    (String(e.className).match(/\brar-part-(\S+)/) || [])[1] || null));
  const BANDS = ["Common", "Uncommon", "Rare",
                 "Common-Uncommon", "Uncommon-Rare", "Common-Rare"];
  bands.forEach((b, i) => {
    assert.ok(b, `part ${i + 1} of ${subject.name} carries no rarity band at all`);
    assert.ok(BANDS.includes(b), `"${b}" is not one of the six bands`);
  });

  // and the thing it is protecting against: with vaulted relics hidden, this
  // part really does have no relic row of its own to take a colour from.
  const hidden = await rows.first().locator(".relic-row").count();
  const note = await rows.first().locator(".relic-none").count();
  assert.ok(hidden === 0 ? note > 0 : true,
            "a part showing no relic row must say why it is empty");
  assert.deepEqual(errors, []);
});

page_test("the Baro filter says when he is next on a relay, and never moves itself", async () => {
  /* He is on a relay two days a fortnight, so *Baro Ki'Teer* is the one bucket
     whose answer has a clock on it. The label says when — the half of the Baro
     proposal that is worth having: a live fact stated where it is read, rather
     than a live fact moving nine items between buckets under a reader who has
     touched nothing.

     The window is planted rather than read, because the shipped one is a real
     date and every assertion here would otherwise expire. `traderWindow` itself
     is tested against a frozen clock in test_assets.mjs; what this pins is that
     the label is wired to it and repaints. */
  const { page, errors } = await open("/index.html");

  const shipped = await page.evaluate(() => (window.WFPRIME_DATA.meta || {}).baro);
  assert.ok(shipped && shipped.activation && shipped.expiry,
            "meta.baro ships the window, and without it there is nothing to say");

  const label = page.locator("#baroWhen");
  assert.equal(await label.count(), 1, "the label needs somewhere to put it");

  /* Repainted on the same signal the fissure badges use, so no reload: a reload
     would prove the payload, and what is in question is the open tab. */
  const plant = (from, to) => page.evaluate(([a, b]) => {
    window.WFPRIME_DATA.meta.baro = a === null ? null : { activation: a, expiry: b };
    document.dispatchEvent(new Event("visibilitychange"));
  }, [from, to]);
  const hours = (n) => new Date(Date.now() + n * 3600000).toISOString();

  await plant(hours(24 * 6), hours(24 * 8));
  assert.match(await label.innerText(), /back in 6 days/,
               "six days out reads in days — untilText would have said 144h 00m");

  await plant(hours(-4), hours(20));
  assert.match(await label.innerText(), /here .* more/,
               "while he is actually there the label says so, not a countdown to it");

  /* The checkbox is decided once, at load, and this is why: he arrives while a
     tab is open twice a fortnight, and flipping it under the reader would move
     nine items between buckets with nothing on screen saying why. */
  const wasChecked = await page.locator("#f-baro").isChecked();
  await plant(hours(24 * 3), hours(24 * 5));
  assert.equal(await page.locator("#f-baro").isChecked(), wasChecked,
               "the label may change its mind; the filter may not");

  await plant(null, null);
  assert.equal((await label.innerText()).trim(), "",
               "no window means nothing said, rather than a guess");

  assert.deepEqual(errors, []);
});

page_test("a tooltip appears on hover and says something", async () => {
  const { page } = await open("/index.html");
  await page.locator("[data-tip]").first().hover();
  const tip = page.locator(".tip");
  await tip.waitFor({ state: "visible", timeout: 2000 });
  assert.ok((await tip.textContent()).trim().length > 0, "an empty tooltip is a bug");
});

page_test("the backup dialog opens and carries the collection", async () => {
  const { page } = await open("/index.html");
  const subject = await pickCard(page);                // any card will do
  await page.locator(`[data-id="${subject.id}"]`).click();
  await page.getByRole("button", { name: /mark as collected/i }).click();
  await page.keyboard.press("Escape");
  await page.locator("#dataBtn").click();

  const text = await page.locator("#dataArea").inputValue();
  const parsed = JSON.parse(text);
  assert.ok(parsed.collected?.length >= 1 || Object.keys(parsed.parts || {}).length >= 1,
            "a backup that does not contain the collection is worse than none");
});

page_test("a backup exported from one page restores on the other", async () => {
  // the round trip both pages validate through model.js. They used to have
  // their own copies of that validation, and the planner's was weaker - so the
  // same file restored differently depending on where you pasted it.
  const { page } = await open("/index.html");
  const subject = await pickCard(page);                // any card will do
  await page.locator(`[data-id="${subject.id}"]`).click();
  await page.getByRole("button", { name: /mark as collected/i }).click();
  await page.getByRole("button", { name: /add to farm list/i }).click();
  await page.keyboard.press("Escape");
  await page.locator("#dataBtn").click();
  const backup = await page.locator("#dataArea").inputValue();
  const expected = JSON.parse(backup);
  assert.ok(expected.collected.length >= 1, "nothing was collected to export");

  // a clean slate, then restore from the planner - its own profile, so "clean"
  // is a fact about the browser rather than something this test has to arrange
  const fresh = await (await newProfile()).newPage();
  await fresh.goto(origin + "/plan.html", { waitUntil: "load" });
  await fresh.locator("#dataBtn").click();
  await fresh.locator("#dataArea").fill(backup);
  await fresh.locator("#importBtn").click();
  await fresh.waitForTimeout(1200);                 // it reloads on success

  const restored = await fresh.evaluate(() => ({
    collected: JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]"),
    parts: JSON.parse(localStorage.getItem("wfprimes.parts.v1") || "{}"),
    wishlist: JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]"),
  }));
  assert.deepEqual(restored.collected, expected.collected);
  assert.deepEqual(restored.wishlist, expected.wishlist);
  assert.deepEqual(restored.parts, expected.parts,
                   "per-part progress must survive, not just the ticks");
});

page_test("a filter setting survives a reload", async () => {
  const { page } = await open("/index.html");
  const box = page.locator("#f-vaulted");
  const before = await box.isChecked();
  // the input is styled out of sight behind its own .pill span, so the label is
  // the click target - for Playwright and for anyone using the page
  await page.locator("label.check:has(#f-vaulted)").click();
  await page.reload({ waitUntil: "load" });
  assert.equal(await page.locator("#f-vaulted").isChecked(), !before,
               "filters are saved under their own key and must come back");
});

page_test("the default sort groups by category and leads with the newest", async () => {
  /* The default used to order each category by name, which answered a question
     nobody was asking - Ash Prime above Styanax Prime because A precedes S.
     Sorting on release instead puts what has come out lately at the top of each
     group, where the gaps in a collection actually are.

     The subjects are named rather than picked by anything app.js decides, and
     the raw data is asserted first so a wiki change that moved a date would say
     so rather than quietly making the test vacuous. Excalibur and Styanax are
     the discriminator on purpose: alphabetically Excalibur leads, by date it
     comes last, so the old comparator cannot pass this. */
  const { page, errors } = await open("/index.html");

  /* Both of this test's subjects are behind a box that is off by default since
     2026-08-27: Excalibur Prime is Founder-exclusive, and Kavasa Prime Collar —
     the one undated item, and the whole of the last assertion — is vaulted.
     Asked for by name here rather than swapping in whichever pair happens to be
     on screen, because "the alphabet must disagree with the dates" is a property
     of this pair and picking a visible one instead would be choosing the
     subject with the comparator under test. */
  await setChecks(page, { "#f-founder": true, "#f-vaulted": true });

  const raw = await page.evaluate(() => {
    const pick = (n) => {
      const i = window.WFPRIME_DATA.items.find((x) => x.name === n);
      return i && { id: i.id, name: i.name, cat: i.category, d: i.releaseDate };
    };
    return { cats: window.WFPRIME_DATA.categories.map((c) => c.name),
             oldest: pick("Excalibur Prime"), newest: pick("Styanax Prime"),
             undated: pick("Kavasa Prime Collar") };
  });
  assert.equal(raw.oldest.cat, raw.newest.cat, "the two must share a category to compare");
  assert.ok(raw.oldest.d < raw.newest.d, "Excalibur Prime must be the older of the pair");
  assert.ok(raw.oldest.name < raw.newest.name,
            "and the alphabet must disagree with the dates, or this proves nothing");
  assert.equal(raw.undated.d, null, "Kavasa Prime Collar is the subject because it has no date");

  assert.match(await page.locator("#sort option:checked").innerText(), /release date/i,
               "the reader is told what the order is, on the control that sets it");

  /* Walk the grid in document order: headings and cards are siblings, so the
     blocks are what the reader actually sees, not what a comparator claims. */
  const blocks = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll("#grid > *").forEach((el) => {
      if (el.classList.contains("cat-heading")) {
        out.push({ cat: el.childNodes[0].textContent.trim(), ids: [] });
      } else if (el.dataset.id && out.length) {
        out[out.length - 1].ids.push(el.dataset.id);
      }
    });
    return out;
  });
  assert.ok(blocks.length > 1, "the default sort has to render category headings");
  assert.deepEqual(blocks.map((b) => b.cat),
                   raw.cats.filter((c) => blocks.some((b) => b.cat === c)),
                   "the groups run in the payload's category order");

  const dates = await page.evaluate((ids) => {
    const byId = new Map(window.WFPRIME_DATA.items.map((i) => [i.id, i]));
    return ids.map((row) => row.map((id) => {
      const it = byId.get(id);
      return it.releaseDate || (it.unindexed ? "unindexed" : null);
    }));
  }, blocks.map((b) => b.ids));

  /* Three kinds, in this order (`byRelease` in shared.js): a Prime WFCD have not
     indexed yet, then dated ones newest first, then the one they know but never
     dated. Until 2026-09-24 "undated" was a single kind and went last, which put
     Citrine Prime, the newest Prime in the game, at the bottom of its group. */
  dates.forEach((row, i) => {
    const fresh = row.filter((d) => d === "unindexed");
    const seen = row.filter((d) => d !== null && d !== "unindexed");
    const undated = row.filter((d) => d === null);
    assert.deepEqual(row, [...fresh, ...seen, ...undated],
                     `${blocks[i].cat}: not unindexed first, then dated, then undated`);
    assert.deepEqual(seen, [...seen].sort().reverse(),
                     `${blocks[i].cat} is not newest-first on screen`);
  });

  const frames = blocks.find((b) => b.cat === raw.newest.cat).ids;
  assert.ok(frames.indexOf(raw.newest.id) < frames.indexOf(raw.oldest.id),
            "Styanax Prime is newer than Excalibur Prime and must lead it");

  const pets = blocks.find((b) => b.cat === raw.undated.cat).ids;
  assert.equal(pets[pets.length - 1], raw.undated.id,
               "the one item with no release date belongs at the end of its group");

  assert.deepEqual(errors, []);
});

page_test("a Mastery Rank set on one page is the same rank on the other", async () => {
  /* It is an account fact, not a view setting, so it lives in the shared plan
     store beside `squad` and the two pages cannot hold different answers. That
     is the property worth testing - a per-page copy would pass every
     single-page check and still be wrong. */
  const { page, errors } = await open("/index.html");

  const box = page.locator("#mrInput");
  const label = page.locator("#mrLabel");

  assert.equal(await box.inputValue(), "",
               "it starts unset, and shows nothing rather than claiming rank 0");
  assert.equal(await page.locator("#mrDown").isDisabled(), true,
               "there is nothing below unset to step down to");

  await page.locator("#mrUp").click();
  assert.equal(await box.inputValue(), "0",
               "the first press lands on Unranked, which is a real rank");
  assert.equal(await page.locator("#mrDown").isDisabled(), true,
               "and 0 is still the floor");

  for (let i = 0; i < 13; i++) await page.locator("#mrUp").click();
  assert.equal(await box.inputValue(), "13");
  assert.equal(await label.innerText(), "MR");

  const stored = await page.evaluate(
    () => JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}").mastery);
  assert.equal(stored, 13, "the rank has to reach the shared plan store");

  await page.locator("#mrDown").click();
  assert.equal(await box.inputValue(), "12", "and it steps back down");

  const plan = await (await page.context().newPage());
  await plan.goto(origin + "/plan.html", { waitUntil: "load" });
  assert.equal(await plan.locator("#mrInput").inputValue(), "12",
               "the planner reads the same account fact, not its own copy");
  assert.deepEqual(errors, []);
});

page_test("a rank can be typed straight in, and typing past 30 reaches Legendary", async () => {
  /* The steps are for nudging; nobody should press + twenty-six times to say
     they are MR 26. Committed on blur and on Enter rather than per keystroke,
     because MR 1 is a real rank with a real trace cap and a field that saved as
     you typed would store it on the way to MR 13. */
  const { page, errors } = await open("/index.html");
  const box = page.locator("#mrInput");
  const label = page.locator("#mrLabel");
  const saved = () => page.evaluate(
    () => JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}").mastery);

  await box.fill("26");
  assert.equal(await saved(), undefined, "nothing is written while it is still being typed");
  await box.press("Enter");
  assert.equal(await saved(), 26, "Enter commits it");
  assert.equal(await label.innerText(), "MR");

  /* In MR mode the typed number IS the rank, so 31 rolls over on its own —
     which is the only route into Legendary from the keyboard. */
  await box.fill("31");
  await box.press("Enter");
  assert.equal(await label.innerText(), "LR", "31 is Legendary, not MR 31");
  assert.equal(await box.inputValue(), "1", "and the box holds the Legendary number");
  assert.equal(await saved(), 31, "while the store keeps one integer");

  /* And back, because in LR mode the typed number is offset by 30. */
  await box.fill("0");
  await box.press("Enter");
  assert.equal(await label.innerText(), "MR");
  assert.equal(await box.inputValue(), "30", "LR 0 is really MR 30");

  /* Refused rather than guessed at: what was stored comes back. */
  await box.fill("nonsense");
  await box.blur();
  assert.equal(await box.inputValue(), "30", "a non-number puts back what was stored");
  assert.equal(await saved(), 30);

  /* Emptying it clears the rank, rather than meaning zero. */
  await box.fill("");
  await box.press("Enter");
  assert.equal(await saved(), null, "an emptied box is unset, not MR 0");
  assert.equal(await box.inputValue(), "");
  assert.deepEqual(errors, []);
});

page_test("the rank badge states the Void Trace cap it implies", async () => {
  /* (rank x 50) + 100, from `wiki.warframe.com/w/Void_Traces`. MR13 = 750 is
     the wiki's own worked example, so the number on screen is checked against
     the source rather than against our own arithmetic.

     It is on the badge's tooltip rather than under the planner's traces switch.
     That switch names both its ends already - *under 500*, *over 500* - so a
     sentence beneath it explaining 500 restated the control it sat under. A cap
     belongs to the rank, and the badge is where a reader asks what their rank
     means.

     The second half is the boundary: MR8 caps at exactly 500, so at or below it
     the far end of that switch cannot be reached. The badge says so and the
     switch stays enabled - this field informs and never filters. */
  const { page, errors } = await open("/plan.html");
  const tip = () => page.locator("#mrField").getAttribute("data-tip");

  assert.match(await tip(), /not set/, "with no rank given there is no cap to state");
  assert.equal(await page.locator("#traceCapNote").count(), 0,
               "and nothing is printed under the switch, which explains itself");

  const setRank = async (mr) => {
    await page.evaluate((n) => {
      const plan = JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}");
      plan.mastery = n;
      localStorage.setItem("wfprimes.plan.v1", JSON.stringify(plan));
    }, mr);
    await page.reload({ waitUntil: "load" });
  };

  await setRank(13);
  assert.equal(await page.locator("#mrInput").inputValue(), "13");
  const rich = await tip();
  assert.match(rich, /750/, "MR13 caps at 750 — the wiki's own worked example");
  assert.match(rich, /Hunter/, "and the badge names the rank DE gives it");
  assert.doesNotMatch(rich, /cannot hold more/, "750 clears the switch's 500 comfortably");

  /* Past 30 the wiki says nothing — read on `Void Traces` and `Mastery Rank` on
     2026-08-27 and on `Void Traces` again on 2026-09-01, Legendary unaddressed
     each time. The cap therefore HOLDS at the MR30 figure rather than counting
     on, the owner's decision of 2026-09-01; it used to read 1650 here, which was
     the arithmetic's answer to a question nobody has answered.

     Three things are asserted and the third is the one that matters most to a
     reader: the number, that it is named as an assumption rather than as
     something DE publish, and **which way it errs** — a Legendary player whose
     real cap is higher needs to know that, or a conservative guess silently
     becomes a wrong instruction. */
  await setRank(31);
  const legendary = await tip();
  assert.match(legendary, /1600/, "LR1 holds at the MR30 cap");
  assert.doesNotMatch(legendary, /1650/, "and does not keep counting");
  assert.match(legendary, /assumption/i,
               "a Legendary reader is told this is a guess, not a published figure");
  assert.match(legendary, /higher than this/i,
               "and told which way it is wrong if it is wrong — the cap can only "
               + "be understated, never overstated");
  assert.doesNotMatch(legendary, /rank × 50|rank x 50/i,
                      "the formula must not be quoted beside a number it no "
                      + "longer produces");

  await setRank(30);
  const known = await tip();
  assert.doesNotMatch(known, /assumption/i,
                      "MR30 is the wiki's own worked example, so nothing to hedge");
  assert.match(known, /1600/, "and it is the figure the plateau holds at");

  /* MR8 caps at exactly 500, and until 2026-09-05 this field said so and warned
     that the planner's switch — which split at 500 — had a far side this reader
     could not reach. The switch asks whether you are at your OWN ceiling now, so
     there is no unreachable side and the warning is gone. The cap itself is
     still stated, because that is this field's job. */
  await setRank(8);
  const poor = await tip();
  assert.match(poor, /500/, "the rank's own cap is still named");
  assert.doesNotMatch(poor, /cannot hold more/,
                      "the unreachable-far-side warning went with the 500 pivot");
  assert.doesNotMatch(poor, /Short on Void Traces/i,
                      "and so did the name of the switch it was about");

  assert.deepEqual(errors, []);
});

page_test("the search sits at the centre of the bar, whatever is beside it", async () => {
  /* It used to be a flex child with `flex:1`, which centres inside the space
     the neighbours leave rather than in the bar — so it drifted whenever the
     two sides differed, and adding the Mastery Rank field pushed it visibly
     right. The top bar is a three-track grid now with `minmax(0,1fr)` sides.

     Measured against `clientWidth`, not `innerWidth`: the latter includes the
     scrollbar, which is a 7px lie at this width and would make a correctly
     centred bar look wrong. The second half is the real guard — the centre must
     not move when a side changes width, which is the bug itself rather than one
     arrangement that happens to look right. */
  for (const [url, input] of [["/index.html", "#search"], ["/plan.html", "#addSearch"]]) {
    const { page, errors } = await open(url);
    const measure = () => page.evaluate((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { centre: r.left + r.width / 2, half: document.documentElement.clientWidth / 2 };
    }, input);

    const before = await measure();
    assert.ok(Math.abs(before.centre - before.half) <= 1,
              `${url}: search centre ${before.centre} is not the bar's centre ${before.half}`);

    const grew = await page.evaluate(() => {
      const h1 = document.querySelector(".brand h1");
      const was = h1.textContent;
      h1.textContent = was + " — and a great deal more besides";
      return was;
    });
    const after = await measure();
    assert.ok(Math.abs(after.centre - before.centre) <= 1,
              `${url}: the centre moved ${after.centre - before.centre}px when the left grew`);
    await page.evaluate((t) => { document.querySelector(".brand h1").textContent = t; }, grew);

    assert.equal(await page.locator(".topbar-right .viewtabs").count(), 1,
                 `${url}: Collection/Planner belong in the right-hand group`);
    assert.equal(await page.locator(".topbar #progressChip").count(), 0,
                 `${url}: the collected count is out of the bar`);
    assert.deepEqual(errors, []);
  }
});

page_test("the licence and privacy notice is at the foot of both pages, identically", async () => {
  /* It used to be built into the collection sidebar's data note, so the planner
     carried none of it — a licence notice on one page of two. One copy now, in
     `siteFooter`, and this asserts the two pages render the same string rather
     than merely that each has something: two attributions that drift apart is
     the failure this arrangement exists to prevent. */
  const read = async (url) => {
    const { page, errors } = await open(url);
    const foot = page.locator("#siteFoot");
    assert.equal(await foot.count(), 1, `${url} has no footer`);
    assert.deepEqual(errors, []);
    return (await foot.innerText()).replace(/\s+/g, " ").trim();
  };

  const collection = await read("/index.html");
  const planner = await read("/plan.html");

  assert.equal(collection, planner, "the two pages must carry the same notice");
  for (const claim of ["Digital Extremes", "Content Policy", "unofficial fan",
                       "sent nowhere", "CC BY-SA", "MIT"]) {
    assert.ok(collection.includes(claim), `the notice dropped "${claim}"`);
  }

  /* Quiet, but not below the floor the rule it replaced was solved for:
     attribution is the one thing on the page that is not ours to make hard to
     read. Colour is asserted rather than described because "low visibility"
     is exactly the instruction that erodes into unreadable. */
  const { page } = await open("/index.html");
  const style = await page.evaluate(() => {
    const p = document.querySelector("#siteFoot p");
    const cs = getComputedStyle(p);
    return { color: cs.color, size: parseFloat(cs.fontSize) };
  });
  assert.equal(style.color, "rgb(155, 161, 170)",
               "#9ba1aa is the solved 7:1 value and must not be dimmed further");
  assert.ok(style.size <= 11 && style.size >= 10,
            `small, but still a readable size — got ${style.size}px`);
});

page_test("the materials checklist keeps what you type in it", async () => {
  const { page } = await open("/index.html");
  await page.locator(".advanced summary").click();
  const first = page.locator("#matList input").first();
  await first.waitFor({ state: "visible", timeout: 2000 });
  await first.fill("7");
  await first.dispatchEvent("change");
  await page.reload({ waitUntil: "load" });
  await page.locator(".advanced summary").click();
  assert.equal(await page.locator("#matList input").first().inputValue(), "7");
});

/* The sort was one dropdown naming both the grouping and the ordering until
   2026-09-09, and is now a checkbox and a two-entry list — the same four
   combinations the owner asked for, spelled as 2x2 rather than as four lines. */

/* What the grid is showing, in render order, with how many parts each card
   still wants. Read off the DOM rather than recomputed from the payload,
   because the card's own `x/y` is what a reader sees and the sort has to agree
   with it. A card with no `.card-prog` is one of the seven Primes with no parts
   at all, and wants nothing. */
const shownProgress = (page) => page.evaluate(() =>
  [...document.querySelectorAll("#grid .card[data-id]")].map((el) => {
    const p = el.querySelector(".card-prog");
    if (!p) return { id: el.dataset.id, left: 0 };
    const [got, all] = p.textContent.trim().split("/").map(Number);
    return { id: el.dataset.id, left: all - got };
  }));

page_test("the sort offers every combination, and grouping is what makes headings",
          async () => {
  const { page, errors } = await open("/index.html");

  const options = await page.locator("#sort option").evaluateAll(
    (els) => els.map((e) => e.value));
  assert.deepEqual(options, ["release", "parts", "name"],
                   "the orderings are the ones the owner named - name added 2026-09-24");

  /* Four combinations, and the only thing the checkbox may change is whether
     the grid is broken into categories. Asserted both ways round for each
     ordering, so a heading that survived unticking would fail here rather than
     in whichever test happened to look next. */
  for (const sort of options) {
    await page.selectOption("#sort", sort);

    await setCheck(page, "#f-group", true);
    const grouped = await page.locator("#grid .cat-heading").count();
    assert.ok(grouped > 1,
              `grouped by ${sort} rendered ${grouped} category headings`);

    await setCheck(page, "#f-group", false);
    assert.equal(await page.locator("#grid .cat-heading").count(), 0,
                 `unticked, ${sort} still broke the grid into categories`);
  }
  assert.deepEqual(errors, []);
});

page_test("name orders the grid alphabetically, to check masteries against the profile",
          async () => {
  /* Kept for one job only: the in-game profile lists what the player has
     mastered alphabetically, and cross-checking it against this grid is easy
     only when the grid is in the same order. Owner's request, 2026-09-24. */
  const { page, errors } = await open("/index.html");
  await setCheck(page, "#f-group", false);
  await page.selectOption("#sort", "name");
  const names = await page.locator("#grid .card[data-id] .card-name").allInnerTexts();
  assert.ok(names.length > 5, `only ${names.length} cards on screen to order`);
  assert.deepEqual([...names].sort((a, b) => a.localeCompare(b)), names,
                   `the grid is not alphabetical: ${names.slice(0, 6).join(", ")}…`);
  assert.deepEqual(errors, []);
});

page_test("parts remaining orders on what is left, not on how many parts exist",
          async () => {
  /* The distinction matters and is easy to get wrong: 96 of the 167 Primes have
     four parts and 59 have three, so a sort that read `parts.length` would look
     right on a cold profile and never move again as the reader collected. */
  const { page } = await open("/index.html");
  await setCheck(page, "#f-group", false);
  await page.selectOption("#sort", "parts");

  const before = await shownProgress(page);
  assert.ok(before.length > 5, `only ${before.length} cards on screen to order`);
  const lefts = before.map((r) => r.left);
  assert.deepEqual([...lefts].sort((a, b) => a - b), lefts,
                   `the grid is not in ascending order of parts left: ${lefts.join(",")}`);

  /* Now move one, and the subject has to be one the sort is currently putting
     LAST — the card with the most left to find. `pickCard` is wrong here and
     was tried: it returns the first card on screen, which under an ascending
     sort is already at index 0 and cannot move up, so the assertion below
     failed on a working sort. The subject is still chosen on a property rather
     than named, it is just the far end of the property this test is about. */
  const worst = before.reduce((a, b) => (b.left > a.left ? b : a), before[0]);
  const wasAt = before.findIndex((r) => r.id === worst.id);
  assert.ok(worst.left > 0 && wasAt > 0,
            "every card on screen wants the same number of parts, so this test " +
            "cannot tell an ordering from a coincidence");

  await setCheck(page, "#f-collected", true);      // this test is about a claimed item
  await page.locator(`[data-tick="${worst.id}"]`).click();

  const after = await shownProgress(page);
  const nowAt = after.findIndex((r) => r.id === worst.id);
  assert.equal(after[nowAt].left, 0,
               `${worst.id} was claimed and still reports parts outstanding`);
  assert.ok(nowAt < wasAt,
            `${worst.id} went from ${wasAt} to ${nowAt} after being claimed — ` +
            "collecting it did not move it up the parts-remaining sort");
  const after_lefts = after.map((r) => r.left);
  assert.deepEqual([...after_lefts].sort((a, b) => a - b), after_lefts,
                   "the order stopped ascending once one item changed");
});

page_test("a sort saved before the grouping switch existed still opens grouped",
          async () => {
  /* `cat` meant "category, then release date" and no longer names anything. A
     reader carrying one has their list silently reordered unless it is
     translated, and they have no way to tell why — so it is translated. */
  const { page } = await open("/index.html");
  await page.evaluate(() => localStorage.setItem("wfprimes.filters.v1",
    JSON.stringify({ sort: "cat" })));
  await page.reload({ waitUntil: "load" });

  assert.equal(await page.locator("#sort").inputValue(), "release");
  assert.equal(await page.locator("#f-group").isChecked(), true);
  assert.ok(await page.locator("#grid .cat-heading").count() > 1,
            "a restored `cat` sort did not come back grouped");

  /* And the other survivor: `release` meant the flat list, so it must not come
     back grouped. Both directions, because a translation that grouped
     everything would pass the assertion above. */
  await page.evaluate(() => localStorage.setItem("wfprimes.filters.v1",
    JSON.stringify({ sort: "release" })));
  await page.reload({ waitUntil: "load" });
  assert.equal(await page.locator("#f-group").isChecked(), false,
               "a restored flat `release` sort came back grouped");
});

page_test("marking a screenful as wanted puts exactly that screenful on the farm list",
          async () => {
  const { page } = await open("/index.html");
  const shown = await shownIds(page);
  assert.ok(shown.length, "nothing on screen to want");

  await page.locator("#wantAllBtn").click();
  const wished = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]"));

  /* Only the ones with parts: a Prime with nothing to farm has no cross on its
     card either, and putting it on the list would hand the planner something it
     can rank no places for. */
  const wantable = await page.evaluate((ids) => {
    const by = new Map(window.WFPRIME_DATA.items.map((i) => [i.id, i]));
    return ids.filter((id) => ((by.get(id) || {}).parts || []).length);
  }, shown);
  assert.deepEqual([...wished].sort(), [...wantable].sort(),
                   "the farm list is not the screenful that was showing");
  assert.equal(await page.locator("#planCount").textContent(), String(wished.length),
               "the planner tab's count did not follow");
});

page_test("unmarking a screenful clears the claim, the parts and the want together",
          async () => {
  /* Owner's requirement, 2026-09-09: Unmark is the undo for both buttons beside
     it. Three slices, and this asserts all three, because clearing two of them
     leaves a reader with a farm list they cannot see any way to empty. */
  const { page } = await open("/index.html");
  await page.locator("#wantAllBtn").click();
  await page.locator("#markAllBtn").click();
  await setCheck(page, "#f-collected", true);   // the claim hides them otherwise

  const filled = await page.evaluate(() => ({
    wish: JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]").length,
    collected: JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]").length,
    parts: Object.keys(JSON.parse(localStorage.getItem("wfprimes.parts.v1") || "{}")).length,
  }));
  assert.ok(filled.wish && filled.collected && filled.parts,
            `nothing was set to clear: ${JSON.stringify(filled)}`);

  await page.locator("#clearAllBtn").click();
  const cleared = await page.evaluate(() => ({
    wish: JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]").length,
    collected: JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]").length,
    parts: Object.keys(JSON.parse(localStorage.getItem("wfprimes.parts.v1") || "{}")).length,
  }));
  assert.deepEqual(cleared, { wish: 0, collected: 0, parts: 0 },
                   "Unmark shown left one of the three slices behind");
  assert.equal(await page.locator("#planCount").isVisible(), false,
               "the planner tab still shows a count with an empty farm list");
});

// ── the planner ────────────────────────────────────────────────────────────

page_test("the planner ranks somewhere to go for a wanted Prime", async () => {
  const { page, errors } = await open("/plan.html");
  const [subject] = await wishFarmable(page);          // any farmable Prime will do

  const spots = page.locator(".spot");
  assert.ok(await spots.count() > 0,
            `${subject.name}'s relics are still dropping, so it must rank somewhere`);
  const first = await spots.first().innerText();
  assert.match(first, /[\d.]+\s*\nrelics \//, "every row carries its ranked figure");
  assert.deepEqual(errors, []);
});

page_test("the crack list narrows by tier without re-ranking itself", async () => {
  /* Asked for by the owner 2026-08-27, built 2026-09-01. The list is ranked
     correctly and stops being readable long before it stops being right: with
     every Prime on the farm list it holds 757 rows.

     What is under test is that it is a **filter** — the surviving rows keep the
     order they already had. A control that quietly re-ranked would be a
     different feature wearing this one's clothes. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    localStorage.setItem("wfprimes.wishlist.v1",
      JSON.stringify(window.WFPRIME_DATA.items.map((i) => i.id)));
  });
  await page.reload({ waitUntil: "load" });

  const names = () => page.evaluate(() =>
    [...document.querySelectorAll("#planRelics .relic-row .relic-name")]
      .map((el) => el.childNodes[0].textContent.trim()));

  const all = await names();
  assert.ok(all.length > 20, `expected a long list to narrow, got ${all.length}`);

  /* The subject is whichever tier the page is offering, not a named one: which
     tiers exist is payload, and a tier with nothing in it gets no tab at all. */
  const tier = await page.evaluate(() => {
    const t = document.querySelector("#relicTiers .tier-tab[data-tier]:not([data-tier=''])");
    return t ? t.dataset.tier : null;
  });
  assert.ok(tier, "a list this long must offer at least one tier tab");

  await page.click(`#relicTiers .tier-tab[data-tier="${tier}"]`);
  const shown = await names();
  assert.ok(shown.length, `${tier} was offered as a tab, so it must have rows`);
  assert.ok(shown.length < all.length, "a filter that hides nothing is not a filter");
  assert.ok(shown.every((n) => n.startsWith(tier + " ")),
            `every surviving row must be ${tier}`);

  /* The order, which is the actual claim. */
  assert.deepEqual(shown, all.filter((n) => n.startsWith(tier + " ")),
                   "the surviving rows must keep the order they had");
  assert.deepEqual(errors, []);
});

page_test("pressing a tier tab does not throw away the reader's focus", async () => {
  /* `STYLE.md §6`: a control must not rebuild the container it lives in.
     `innerHTML` on the strip would destroy the button being pressed, drop the
     focus to `<body>` and return a keyboard reader to the top of the page —
     which is why the strip and the list are painted by separate functions and
     only the list is repainted here. This is the test that keeps them separate. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    localStorage.setItem("wfprimes.wishlist.v1",
      JSON.stringify(window.WFPRIME_DATA.items.map((i) => i.id)));
  });
  await page.reload({ waitUntil: "load" });

  const tier = await page.evaluate(() => {
    const t = document.querySelector("#relicTiers .tier-tab[data-tier]:not([data-tier=''])");
    return t ? t.dataset.tier : null;
  });
  assert.ok(tier, "no tier tab to press");
  const sel = `#relicTiers .tier-tab[data-tier="${tier}"]`;

  const held = await page.evaluate((s) => {
    const el = document.querySelector(s);
    el.focus();
    el.click();
    return document.activeElement === el;
  }, sel);
  assert.ok(held, "the pressed tab still has the focus after the list repaints");

  /* And the strip itself survived, which is the same fact from the other side:
     an unrelated control keeps the state the reader gave it. */
  const pressed = await page.getAttribute(sel, "aria-pressed");
  assert.equal(pressed, "true", "the press is recorded on the button that was pressed");
  assert.deepEqual(errors, []);
});

page_test("every count in the strip agrees with the list under it", async () => {
  /* **Found by the owner on 2026-09-01, on the day the strip shipped.** The
     tier counts were computed once over the whole list and never moved, so
     unticking `Trade 717` left the tabs still claiming 195 Lith relics above a
     list holding ten. A count that disagrees with the rows beside it is worse
     than no count.

     The rule that fixes it, and what this asserts: **a facet's count ignores
     its own control and obeys every other one.** So `All` always equals the
     rows on screen when no tier is selected, and each tier tab equals the rows
     that tier would show.

     Asserted by arithmetic against the DOM rather than against expected
     numbers: which relics exist changes every time DE vault something, and a
     test carrying 195 in it would be rewriting itself every quarter. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    localStorage.setItem("wfprimes.wishlist.v1",
      JSON.stringify(window.WFPRIME_DATA.items.map((i) => i.id)));
  });
  await page.reload({ waitUntil: "load" });

  const read = () => page.evaluate(() => {
    const num = (el) => Number(el.querySelector(".n").textContent.trim());
    const tabs = {};
    document.querySelectorAll("#relicTiers .tier-tab").forEach((b) => {
      tabs[b.dataset.tier || "All"] = num(b);
    });
    const boxes = {};
    document.querySelectorAll("#relicErrands .mini-check").forEach((l) => {
      boxes[l.querySelector("input").id] = num(l.querySelector(".lbl"));
    });
    return { tabs, boxes,
      rows: document.querySelectorAll("#planRelics .relic-row").length };
  });

  const before = await read();
  assert.equal(before.tabs.All, before.rows,
               "with nothing narrowed, All must be the number of rows");
  assert.ok(before.boxes["p-trade"] > 0, "this farm list should hold trade-only relics");

  /* The reported bug, exactly: untick an errand and the tier counts must move
     with it. */
  await page.click("#relicErrands .mini-check:has(#p-trade)");
  const after = await read();
  assert.equal(after.tabs.All, after.rows, "All must still equal the rows on screen");
  assert.ok(after.tabs.All < before.tabs.All,
            "hiding an errand has to lower the totals above the list");
  for (const tier of Object.keys(after.tabs)) {
    if (tier === "All") continue;
    assert.ok(after.tabs[tier] <= before.tabs[tier],
              `${tier} cannot gain relics when an errand is hidden`);
  }
  /* And its own count does not move, because a control does not report on
     itself — that is the half of the original reasoning that was right. */
  assert.equal(after.boxes["p-trade"], before.boxes["p-trade"],
               "the Trade count ignores the Trade checkbox");

  /* Each tier tab claims exactly what pressing it shows. */
  for (const tier of Object.keys(after.tabs)) {
    if (tier === "All" || !after.tabs[tier]) continue;
    await page.click(`#relicTiers .tier-tab[data-tier="${tier}"]`);
    const now = await read();
    assert.equal(now.rows, after.tabs[tier],
                 `${tier} said ${after.tabs[tier]} and shows ${now.rows}`);
  }
  assert.deepEqual(errors, []);
});

page_test("a tier with nothing in it gets no tab", async () => {
  /* `STYLE.md §6` — only offer a control for something in front of you, the
     same rule that keeps the effort panel to the mission types actually ranked.
     Written after a mutation went unnoticed: showing all four tiers regardless
     passed every other test here, because a full farm list has all four.

     The subject is a Prime whose relics miss at least one tier, found in the
     payload — which tiers a Prime spans is raw data, and any named Prime would
     rot the next time DE vault something. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const TIERS = ["Lith", "Meso", "Neo", "Axi"];
    for (const it of D.items) {
      const relics = [...new Set((it.parts || [])
        .flatMap((p) => (p.relics || []).map((r) => r.relic)))]
        .filter((n) => D.relics[n]);
      /* **Every relic the payload knows for this Prime reaches the list**, and
         that is simpler than it used to be. This selection carried two
         work-arounds until 2026-09-08: it required at least one still-dropping
         relic and then narrowed to live-or-Varzia, because vaulted relics were
         filtered out unless the Prime was `stranded`, and the set that would be
         rendered was not the set the payload held. The crack list takes them
         all now — the *Trade* checkbox decides what is shown — so membership
         and existence are finally the same question and the filter does not
         have to be restated here.

         The teeth are unchanged: a tier with nothing in it must get no tab, in
         fixed order. It was written after a mutation that showed all four tiers
         went unnoticed, because a full farm list has all four. */
      const tiers = [...new Set(relics.map((n) => n.split(" ")[0]))];
      if (tiers.length && tiers.length < TIERS.length) {
        localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
        return { name: it.name, tiers: TIERS.filter((t) => tiers.includes(t)) };
      }
    }
    return null;
  });
  assert.ok(subject, "no Prime's relics span fewer than four tiers — " +
                     "pick another property rather than letting this pass vacuously");
  await page.reload({ waitUntil: "load" });

  const offered = await page.evaluate(() =>
    [...document.querySelectorAll("#relicTiers .tier-tab")]
      .map((b) => b.dataset.tier).filter(Boolean));
  assert.deepEqual(offered, subject.tiers,
    `${subject.name} has relics in ${subject.tiers.join(", ")} only, so those are ` +
    "the only tabs — and in that order, because a control that rearranges " +
    "itself under the reader is the other half of the same rule");
  assert.deepEqual(errors, []);
});

page_test("the errand boxes appear only when there is that errand to hide", async () => {
  /* `STYLE.md §6` — only offer a control for something in front of you.

     **The first assertion used to be "a farm list of farmable Primes has
     neither errand".** That stopped being true on 2026-09-08, when every wanted
     relic started reaching the crack list: a farmable Prime also has vaulted
     relics holding its parts, so the trade errand is there and its box belongs.
     Asserting the old absence would now be asserting the old bug.

     So the expectation is **derived from the payload for the list actually
     wished** rather than written down, which is stronger than what it replaced —
     it fails if a box appears for a category the list does not hold, *and* if
     one is missing for a category it does. */
  const { page, errors } = await open("/plan.html");
  const boxes = () => page.evaluate(() =>
    [...document.querySelectorAll("#relicErrands .mini-check input")].map((i) => i.id));

  await wishFarmable(page, 3);
  const holds = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const ids = JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]");
    const names = new Set();
    D.items.filter((i) => ids.includes(i.id)).forEach((i) =>
      (i.parts || []).forEach((p) => (p.relics || []).forEach((r) => names.add(r.relic))));
    const rec = (n) => D.relics[n] || {};
    return {
      varzia: [...names].some((n) => rec(n).resurgence),
      // Baro is asked as the page asks it: on his manifest AND on a relay now
      baro: [...names].some((n) => rec(n).baro),
      trade: [...names].some((n) => rec(n).vaulted && !rec(n).resurgence && !rec(n).baro),
    };
  });
  const shown = await boxes();
  assert.equal(shown.includes("p-varzia"), holds.varzia,
               `the Varzia box has to match whether the list holds one: ${shown.join()}`);
  assert.equal(shown.includes("p-trade"), holds.trade,
               `and the trade box likewise: ${shown.join()}`);
  assert.ok(!shown.includes("p-baro") || holds.baro,
            "a Baro box may only appear when he is on a relay with one of these");

  /* Now a Prime with no way in at all — every relic vaulted, not on Varzia's
     shelf, and no other route. Its whole crack list is trade-only. */
  const stranded = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const found = D.items.find((it) => {
      const f = it.flags || {};
      if (f.baro || f.special || f.founder || f.permanent) return false;
      const rs = (it.parts || []).flatMap((p) => (p.relics || []).map((r) => r.relic));
      return rs.length && rs.every((n) =>
        D.relics[n] && D.relics[n].vaulted && !D.relics[n].resurgence);
    });
    if (found) localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([found.id]));
    return found ? found.name : null;
  });
  assert.ok(stranded, "no Prime in the payload is fully stranded — pick another property");
  await page.reload({ waitUntil: "load" });
  assert.deepEqual(await boxes(), ["p-trade"],
                   `${stranded} has only trade-only relics, so only that box belongs`);

  /* And unticking it says why the list is empty, rather than blaming the vault
     for a decision the reader just made. */
  await page.click("#relicErrands .mini-check:has(#p-trade)");
  assert.equal(await page.locator("#planRelics .relic-row").count(), 0);
  const hint = await page.locator("#planRelics .hint").innerText();
  assert.match(hint, /hidden by the controls/,
               "an empty list caused by a filter must not read as an empty vault");
  assert.deepEqual(errors, []);
});

page_test("a row names the rotations that pay a relic, and prices the free one at the fissure's tier", async () => {
  /* Both halves reported by the owner on 2026-09-04, from a farm list wanting
     two relics.

     **`rot A+B+C` where only C pays.** Mithra's rotations A and B hold seven Neo
     relics and Aya; for a list wanting none of those Neo relics, A and B were
     still non-zero *because of the Aya*, and the letters said so as if a relic
     were there. Aya has its own chip on the same row, so it was being said
     twice and the louder saying was the wrong one.

     **A free relic of a tier you do not want.** Staying five rotations in a
     fissure pays a free relic **of that fissure's tier**. The value was priced
     at the best tier on offer instead — correct while the bonus was a flat
     addition to every endless node, and wrong once the run started being chosen
     by the fissure actually running there. The owner's words: *"the free relic
     is a Neo, while I don't need Neo relics."*

     Everything here is staged: the subject comes from raw payload properties,
     and the fissure is planted, so this does not depend on what DE happen to be
     running when the suite runs. */
  const { page, errors } = await open("/plan.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const tierOf = (n) => String(n).split(" ")[0];
    /* The subject has to be able to show the defect, or this test cannot fail.
       That means a node where **Aya drops in a rotation holding none of this
       Prime's relics** — the Mithra shape the owner reported. Picking merely
       "an endless node" found Olympus, which carries no Aya at all, so `rot`
       and `rotRelic` were identical there and reverting the fix still passed.
       Verified by doing exactly that. */
    const ayaAt = {};                       // "Node (Planet)" -> Set(rotations)
    (D.aya || []).forEach((a) => {
      const key = a.node + " (" + a.planet + ")";
      (ayaAt[key] = ayaAt[key] || new Set()).add(a.rotation);
    });

    for (const it of D.items) {
      const names = (it.relics || []).filter((n) => D.relics[n] && !D.relics[n].vaulted);
      if (!names.length) continue;
      const tiers = new Set(names.map(tierOf));
      // A tier this Prime wants nothing from, so a fissure of it is provably
      // unwanted however many tiers the Prime spans.
      const other = ["Lith", "Meso", "Neo", "Axi"].find((t) => !tiers.has(t));
      if (!other) continue;

      // Where this Prime's relics drop, per endless node, by rotation.
      const relicRots = {};
      names.forEach((rn) => (D.relics[rn].sources || []).forEach((s) => {
        if (s.kind !== "mission" || !s.rotation) return;
        if (!/Survival|Defense|Interception|Excavation|Disruption/i.test(s.mode || "")) return;
        const key = s.node + " (" + s.planet + ")";
        (relicRots[key] = relicRots[key] || new Set()).add(s.rotation);
      }));

      for (const node of Object.keys(relicRots)) {
        const aya = ayaAt[node];
        if (!aya) continue;
        // At least one rotation paying Aya and no relic of this Prime, and at
        // least one paying a relic — otherwise there is nothing to tell apart.
        const ayaOnly = [...aya].filter((r) => r && !relicRots[node].has(r));
        if (!ayaOnly.length || !relicRots[node].size) continue;
        return { item: it.id, name: it.name, wantTiers: [...tiers], fissureTier: other,
                 node, ayaOnly: ayaOnly.sort() };
      }
    }
    return null;
  });
  assert.ok(subject,
    "no Prime with an unused tier and an endless node paying Aya in a rotation it " +
    "wants nothing from — without that pair this test cannot fail");

  await page.addInitScript(([node, tier, id]) => {
    const staged = [{ node, tier, hard: false, storm: false,
                      ends: new Date(Date.now() + 3600e3).toISOString() }];
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) {
        // One fissure, on the subject's node, of a tier it wants nothing from.
        if (next) next.fissures = staged;
        held = next;
      },
    });
    /* `watchFissures` polls on load and splices the answer over the array in
       place, so staging the payload alone lasts about a second. The poll is
       answered with the same staged list instead — which also means the test
       exercises the refresh path rather than dodging it.

       **Both polls, since 2026-09-08.** There are two now: `data/fissures.json`
       here, and WFCD's live feed, which `stageLiveFissures` answers just below.
       Matching on `fissures.json` alone let the live one through to the default
       route — which serves the build's REAL fissure list — and it quietly
       overwrote this planted fissure a second after load. The test then failed
       on a subject that no longer had a fissure at all, saying so as a missing
       "free Neo" and naming nothing about the network. */
    const realFetch = window.fetch;
    window.fetch = (url, ...rest) =>
      (String(url).includes("fissures.json")
        ? Promise.resolve({ ok: true, json: () => Promise.resolve({ fissures: staged }) })
        : realFetch.call(window, url, ...rest));
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([id]));
  }, [subject.node, subject.fissureTier, subject.item]);
  /* The other half of the same staging, in WFCD's own spelling. Whichever poll
     answers first, the page sees one fissure on the subject's node — which is
     what "everything here is staged" has to mean now that there are two
     sources. */
  await stageLiveFissures(page, [{
    node: subject.node, tier: subject.fissureTier, isHard: false, isStorm: false,
    expiry: new Date(Date.now() + 3600e3).toISOString(),
  }]);
  await page.reload({ waitUntil: "load" });

  /* The list shows the top eight and hides the rest behind *Show all N places*.
     The subject is chosen for the shape it can prove, not for its rank, so the
     list is opened rather than the subject being picked from the visible few —
     which would be choosing the test's subject by the ranking it is testing. */
  const more = page.locator("#moreNodes");
  if (await more.count() && (await more.getAttribute("aria-expanded")) === "false") {
    await more.click();
  }
  const row = page.locator(`#planNodes .spot`)
    .filter({ hasText: subject.node.split(" (")[0] }).first();
  assert.equal(await row.count(), 1, `${subject.node} should be ranked for ${subject.name}`);
  const text = (await row.innerText()).replace(/\s+/g, " ");

  // ── the free relic is the fissure's tier, and is marked worth nothing ──
  assert.ok(text.includes(`free ${subject.fissureTier}`),
    `the free relic must name the fissure's tier — got ${JSON.stringify(text)}`);
  /* Asserted on the value, not on how the row is dressed. The row says only
     "+free Neo" in one colour — owner's call, 2026-09-04, after a ", unwanted"
     suffix and then a dim variant were both rejected — so the property that
     matters is that a tier holding nothing wanted is priced at nothing, which
     is what makes the node rank where it should. */
  const tip = await row.locator(".est", { hasText: `free ${subject.fissureTier}` })
    .getAttribute("data-tip");
  assert.ok(tip, `the free relic needs a tooltip — got ${JSON.stringify(text)}`);
  assert.match(tip, new RegExp(`0 are on your list`),
    `${subject.name} wants ${subject.wantTiers.join("/")} and no ${subject.fissureTier}, ` +
    `so none of that tier can be on the list — tooltip said ${JSON.stringify(tip)}`);
  assert.match(tip, /worth 0(\.0)?%/,
    `a tier with nothing wanted in it must be priced at nothing — ${JSON.stringify(tip)}`);

  // ── the rotation letters name rotations that pay a relic ──
  const letters = (text.match(/rot ([A-C+]+)/) || [])[1] || "";
  const truth = await page.evaluate(([node, id]) => {
    const D = window.WFPRIME_DATA;
    const it = D.items.find((i) => i.id === id);
    const rots = new Set();
    (it.relics || []).forEach((rn) => {
      const rec = D.relics[rn];
      if (!rec || rec.vaulted) return;
      (rec.sources || []).forEach((s) => {
        if (s.node + " (" + s.planet + ")" === node && s.rotation) rots.add(s.rotation);
      });
    });
    return [...rots].sort();
  }, [subject.node, subject.item]);

  /* Soundness, not equality. A rotation can drop a wanted relic and still be
     absent from the letters because the run cannot reach it — Disruption
     defending four conduits never sees rotation A — and those are reported
     separately as stranded. What must never happen is the reverse: a letter
     claimed for a rotation that drops nothing you want, which is the defect
     this test exists for. */
  const named = letters.split("+").filter(Boolean).sort();
  assert.ok(named.length, `no rotation letters on the row — got ${JSON.stringify(text)}`);
  assert.deepEqual(named.filter((r) => !truth.includes(r)), [],
    `every letter must be a rotation that drops a wanted relic at ${subject.node} — ` +
    `row said ${JSON.stringify(named)}, data says ${JSON.stringify(truth)}`);

  /* Aya-only rotations belong to the `aya` chip's tooltip, not to the letters.
     That placement is the owner's call of 2026-09-04: the row already says the
     word `aya`, so putting the letters beside `rot` said it twice — which was
     the original defect in a new shape. The subject was chosen to have at least
     one such rotation, so this cannot pass vacuously. */
  const ayaTip = await row.locator(".aya").getAttribute("data-tip");
  assert.ok(ayaTip, `the row must carry an aya chip — got ${JSON.stringify(text)}`);
  const ayaLetters = ((ayaTip.match(/rot ([A-C+]+) pays? Aya/) || [])[1] || "")
    .split("+").filter(Boolean);
  assert.deepEqual(ayaLetters.sort(), subject.ayaOnly,
    `the aya chip must name the rotations that pay only Aya — tooltip said ` +
    `${JSON.stringify(ayaLetters)}, data says ${JSON.stringify(subject.ayaOnly)}`);
  assert.deepEqual(ayaLetters.filter((r) => named.includes(r)), [],
    `a rotation cannot be both "pays a relic" and "aya only" — ${JSON.stringify(text)}`);
  assert.ok(!/\+aya/.test(text),
    `the aya letters belong in the chip's tooltip, not the row — got ${JSON.stringify(text)}`);
  assert.deepEqual(errors, []);
});

page_test("a Baro badge says whether he has it now, not whether he ever has", async () => {
  /* Reported by the owner on 2026-09-04, looking at five vaulted secondaries all
     badged `BARO` while he was on a relay selling a relic for exactly one of
     them. `flags.baro` is the wiki's marker for "he has sold this Prime before"
     — nine items carry it, and over his recorded history 271 of 313 visits
     carried no relic at all.

     Both halves are staged rather than waited for, for the same reason the crack
     list test stages them: the answer otherwise depends on the fortnight the
     suite is run in. */
  const { page, errors } = await open("/index.html");

  // Two subjects from raw payload properties: a Prime the staged shelf covers,
  // and one it does not. Never "the first card", and never a named Prime.
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const flagged = D.items.filter((it) => (it.flags || {}).baro
                                           && (it.relics || []).length);
    const mine = flagged.find((it) => it.relics.length);
    if (!mine) return null;
    const other = flagged.find((it) =>
      it.id !== mine.id && !it.relics.some((n) => mine.relics.includes(n)));
    return other ? { relic: mine.relics[0], mine: mine.id, other: other.id } : null;
  });
  assert.ok(subject, "no pair of Baro-flagged Primes with disjoint relics — pick another property");

  /* Clears every existing `baro` flag before setting the staged one. Without
     that this is not a controlled scenario: the payload on disk may genuinely
     have a relic on his shelf today, and the "he is not selling this" subject
     then correctly says he is — which is exactly how this test failed first. */
  const stage = (relic, from, to) => page.addInitScript(
    ([rname, act, exp]) => {
      let held;
      Object.defineProperty(window, "WFPRIME_DATA", {
        configurable: true,
        get() { return held; },
        set(next) {
          if (next && next.relics) {
            Object.keys(next.relics).forEach((n) => { next.relics[n].baro = false; });
            if (next.relics[rname]) next.relics[rname].baro = true;
          }
          if (next && next.meta) {
            next.meta.baro = { activation: act, expiry: exp,
                               node: "EarthHUB", character: "Baro'Ki Teel" };
          }
          held = next;
        },
      });
    }, [relic, from, to]);

  const badgesOf = (id) => page.evaluate((i) =>
    [...document.querySelectorAll(`[data-id="${i}"] .badge`)].map((b) => b.textContent.trim()),
    id);

  // ── He is here, holding a relic for one of the two. ──
  await stage(subject.relic,
              new Date(Date.now() - 3600e3).toISOString(),
              new Date(Date.now() + 3600e3).toISOString());
  await page.reload({ waitUntil: "load" });
  /* Both boxes: this test is about what the BADGES say, so it has to keep both
     subjects on screen whatever the filter rule is. Since 2026-09-05 a Prime he
     only sometimes sells needs *Vaulted* beside *Baro Ki'Teer*. */
  await setChecks(page, { "#f-baro": true, "#f-vaulted": true });

  const mineNow = await badgesOf(subject.mine);
  assert.ok(mineNow.some((b) => /HERE NOW/i.test(b)),
    `the Prime whose relic he is holding should say so — got ${JSON.stringify(mineNow)}`);
  const otherNow = await badgesOf(subject.other);
  assert.ok(otherNow.some((b) => /MAYBE/i.test(b)),
    `a Prime he has sold before but is not selling now must not claim he has it — got ${JSON.stringify(otherNow)}`);
  assert.ok(!otherNow.some((b) => /HERE NOW/i.test(b)),
    "being on the relay is not enough; he has to have this Prime's relic");

  // ── He has gone. Same payload, same relic flag, and nothing claims him. ──
  await stage(subject.relic,
              new Date(Date.now() - 7200e3).toISOString(),
              new Date(Date.now() - 60e3).toISOString());
  await page.reload({ waitUntil: "load" });
  /* Both boxes: this test is about what the BADGES say, so it has to keep both
     subjects on screen whatever the filter rule is. Since 2026-09-05 a Prime he
     only sometimes sells needs *Vaulted* beside *Baro Ki'Teer*. */
  await setChecks(page, { "#f-baro": true, "#f-vaulted": true });

  const after = await badgesOf(subject.mine);
  assert.ok(!after.some((b) => /HERE NOW/i.test(b)),
    `with him gone nothing may say he is here — got ${JSON.stringify(after)}`);
  assert.ok(after.some((b) => /MAYBE/i.test(b)),
    "the wiki marker is still true, and still says only that");
  assert.deepEqual(errors, []);
});

page_test("his box holds his counter, and the seven stay findable in Vaulted", async () => {
  /* Owner's call, 2026-09-05. His box is live, like every box beside it:
     `flags.farmable` is "can a relic for this be farmed right now" and
     `flags.resurgence` is Varzia's current rotation, so a *what can I get now*
     selection — Farmable, Resurgence, Railjack, Baro — has to mean that for all
     four. The wiki marker is the "might be, one day" version and it is a badge.

     The seven with no other source carry `vaulted` **statically**, so they never
     vanish: what they stop doing is claiming to be available. Whether a relic
     drops is a fact about the drop tables and does not move when his van does.

     Staged rather than waited for, the same way the badge test stages it — the
     answer otherwise depends on the fortnight the suite runs in. */
  const { page, errors } = await open("/index.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    /* Both subjects picked on raw payload properties. The "sometimes" one must
       be vaulted, because *Vaulted* is the box the rule pairs with — a
       Baro-marked Prime that is farmable instead (there is one) is held on
       screen by its own box and would prove nothing here. */
    const flagged = D.items.filter((it) => (it.flags || {}).baro
                                           && (it.relics || []).length);
    const now = flagged.find((it) => it.relics.length);
    if (!now) return null;
    const sometimes = flagged.find((it) => it.id !== now.id
      && (it.flags || {}).vaulted
      && !it.relics.some((n) => now.relics.includes(n)));
    return sometimes
      ? { relic: now.relics[0], now: now.id, sometimes: sometimes.id } : null;
  });
  assert.ok(subject,
            "need a Baro-flagged pair with disjoint relics, one of them vaulted");

  // He is on the relay, holding a relic for exactly one of the two.
  await page.addInitScript(([rname, act, exp]) => {
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) {
        if (next && next.relics) {
          Object.keys(next.relics).forEach((n) => { next.relics[n].baro = false; });
          if (next.relics[rname]) next.relics[rname].baro = true;
        }
        if (next && next.meta) {
          next.meta.baro = { activation: act, expiry: exp,
                             node: "EarthHUB", character: "Baro'Ki Teel" };
        }
        held = next;
      },
    });
  }, [subject.relic,
      new Date(Date.now() - 3600e3).toISOString(),
      new Date(Date.now() + 3600e3).toISOString()]);
  await page.reload({ waitUntil: "load" });

  const shown = (id) => page.locator(`[data-id="${id}"]`).count();

  /* **His box is his counter.** This is the assertion the whole arrangement is
     for: a reader ticking Farmable, Resurgence, Railjack and Baro is asking
     what they can get now, and seven Primes he is selling nothing for do not
     belong in that answer. */
  await setChecks(page, { "#f-baro": true, "#f-vaulted": false });
  assert.equal(await shown(subject.now), 1,
               "the Prime whose relic he is holding is on his counter");
  assert.equal(await shown(subject.sometimes), 0,
               "one he merely deals in is not — his box would otherwise put "
               + "nine Primes into a can-get-now list while carrying one relic");

  /* **And nothing is lost, which is what makes the above safe.** Both subjects
     are in *Vaulted* — including the one he is holding a relic for, because
     nothing drops it either way. That bucket is static: a version that moved it
     with his shelf was tried the same day and produced a card wearing a
     `VAULTED` badge that the *Vaulted* box would not show. */
  await setChecks(page, { "#f-baro": false, "#f-vaulted": true });
  assert.equal(await shown(subject.sometimes), 1,
               "the one he is not selling is still findable, under Vaulted");
  assert.equal(await shown(subject.now), 1,
               "and so is the one he is — being on his counter does not make a "
               + "Prime un-vaulted");

  /* The number beside his box is what he is carrying. Asserted as a relation
     rather than a figure — how many Primes carry the marker is a property of
     the wiki, and how many he is holding is a property of the fortnight. */
  const countOf = (k) => page.evaluate((key) =>
    Number(document.querySelector(`[data-count="${key}"]`).textContent), k);
  const flaggedTotal = await page.evaluate(() =>
    window.WFPRIME_DATA.items.filter((i) => (i.flags || {}).baro).length);
  /* Counted WITHOUT asking about `flags.baro`, which is the point: his box is
     driven by the shelf, so a Prime the wiki has never marked is in it the
     moment he carries a relic for it. Filtering this by the marker as well was
     this assertion's first mistake and it read 2 where the box held 5. */
  const sellingNow = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    return D.items.filter((i) =>
      (i.relics || []).some((n) => (D.relics[n] || {}).baro)).length;
  });
  assert.ok(sellingNow > 0 && sellingNow < flaggedTotal,
            `the staging should leave him carrying SOME but not all of the `
            + `${flaggedTotal} marked Primes — read ${sellingNow}`);

  await setChecks(page, { "#f-baro": true, "#f-vaulted": false });
  assert.equal(await countOf("baro"), sellingNow,
               "his box counts his counter, not the wiki's marker");

  /* **And ticking another box never removes anything**, which is the property
     the rejected design broke: one where his box meant all nine alone and only
     the live ones beside *Farmable* would have taken seven Primes off screen
     for ticking one more box. No other box in this sidebar can do that. */
  const seen = () => page.evaluate(() =>
    [...document.querySelectorAll("#grid .card[data-id]")].map((e) => e.dataset.id));
  const baroAlone = await seen();
  await setCheck(page, "#f-vaulted", true);
  const withVaulted = await seen();
  assert.ok(baroAlone.every((id) => withVaulted.includes(id)),
            "ticking Vaulted must only ever add — "
            + `${baroAlone.filter((id) => !withVaulted.includes(id))} went away`);
  assert.equal(await countOf("baro"), sellingNow,
               "and his number does not move when another box does");

  /* The live shelf shows up on the card, which is the whole division of labour:
     the bucket says what a Prime is, the badge says what today is. */
  const badgesOfCard = (id) => page.evaluate((i) =>
    [...document.querySelectorAll(`[data-id="${i}"] .badge`)].map((b) => b.textContent.trim()),
    id);
  const live = await badgesOfCard(subject.now);
  const idle = await badgesOfCard(subject.sometimes);
  assert.ok(live.some((b) => /HERE NOW/i.test(b)),
            `the one he is holding says so — got ${JSON.stringify(live)}`);
  assert.ok(idle.some((b) => /MAYBE/i.test(b)) && !idle.some((b) => /HERE NOW/i.test(b)),
            `and the other says only that he might — got ${JSON.stringify(idle)}`);

  assert.deepEqual(errors, []);
});

page_test("Baro's relic is on the crack list while he is here, and a trade after", async () => {
  /* The owner's decision of 2026-09-04: *we keep the relic as long as Baro is
     here, and then we forget he had it.*

     Both halves are staged rather than waited for. He is on a relay two days in
     fourteen, so a test that asserted what the calendar happens to say today
     would pass this week, fail on the 6th, and pass again around the 18th —
     the exact shape `CLAUDE.md` warns about. The window is replaced before the
     page loads instead, so the assertion is about the gate and not about the
     date the suite is run on.

     The subject is chosen from raw payload properties — a vaulted relic that is
     not on Varzia's shelf, and the Prime that wants it — never by asking the
     code under test what it thinks a Baro relic is. */
  const { page, errors } = await open("/plan.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    for (const it of D.items) {
      const names = (it.parts || []).flatMap((p) => (p.relics || []).map((r) => r.relic));
      const pick = names.find((n) => D.relics[n] && D.relics[n].vaulted
                                     && !D.relics[n].resurgence);
      if (pick) return { item: it.id, name: it.name, relic: pick };
    }
    return null;
  });
  assert.ok(subject, "no vaulted, non-Varzia relic in the payload — pick another property");

  /* Stage the world: this relic is on his manifest, and the window is whatever
     the half being tested needs. Installed as a setter so it lands on the
     payload the page's own data script assigns, before any of plan.js runs. */
  const stage = (relic, from, to) => page.addInitScript(
    ([rname, act, exp]) => {
      let held;
      Object.defineProperty(window, "WFPRIME_DATA", {
        configurable: true,
        get() { return held; },
        set(next) {
          // Cleared first, so the payload's own shelf cannot make this scenario
          // say something the test did not stage.
          if (next && next.relics) {
            Object.keys(next.relics).forEach((n) => { next.relics[n].baro = false; });
            if (next.relics[rname]) next.relics[rname].baro = true;
          }
          if (next && next.meta) {
            next.meta.baro = { activation: act, expiry: exp,
                               node: "EarthHUB", character: "Baro'Ki Teel" };
          }
          held = next;
        },
      });
    }, [relic, from, to]);

  await page.evaluate((id) =>
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([id])), subject.item);

  // ── He is here: an hour ago until an hour from now, whatever today is. ──
  await stage(subject.relic,
              new Date(Date.now() - 3600e3).toISOString(),
              new Date(Date.now() + 3600e3).toISOString());
  await page.reload({ waitUntil: "load" });

  const row = page.locator(`#planRelics .relic-row:has-text("${subject.relic}")`);
  assert.equal(await row.count(), 1,
    `${subject.relic} is vaulted, so it reaches the list only because Baro has it`);
  assert.equal(await row.locator(".from-baro").count(), 1,
    "the row says which shop, and it is his");
  assert.equal(await row.locator(".from-trade").count(), 0,
    "a relic he is selling today must not read as one another player has to give you");
  assert.equal(await page.locator("#relicErrands #p-baro").count(), 1,
    "his errand gets a control while the errand exists");

  /* Unticking it takes his relic away and leaves the rest — the box is a filter
     on his shelf, not on the vault. */
  await page.click("#relicErrands .mini-check:has(#p-baro)");
  assert.equal(await row.count(), 0, "his box hides his relic");

  // ── He has gone: the window closed a minute ago. Same payload, same relic. ──
  await stage(subject.relic,
              new Date(Date.now() - 7200e3).toISOString(),
              new Date(Date.now() - 60e3).toISOString());
  await page.reload({ waitUntil: "load" });

  assert.equal(await page.locator("#relicErrands #p-baro").count(), 0,
    "the control goes when he does — absent, not a box reading zero");
  const after = page.locator(`#planRelics .relic-row:has-text("${subject.relic}")`);
  assert.equal(await after.locator(".from-baro").count(), 0,
    "nothing remembers he had it");
  assert.equal(await after.locator(".from-trade").count(), await after.count(),
    "with him gone it is a vaulted relic again, and says so");
  assert.deepEqual(errors, []);
});

page_test("the crack-list controls survive a reload", async () => {
  /* Reported by the owner on 2026-09-01: Varzia's box came back ticked on every
     refresh. It was deliberate and documented — the tier and both errand boxes
     were held in plain variables on the argument that they are view state — and
     the owner reversed that decision, because a control you have to set on every
     visit is one the app is making you repeat.

     All three, not just the box that was reported: two adjacent checkboxes of
     identical shape behaving differently is worse than either behaviour.

     Asserted through an actual reload rather than by reading localStorage. What
     matters is what the reader sees on the next visit, and a value saved under a
     key nothing reads back would pass the storage check and fail the reader. */
  const { page, errors } = await open("/plan.html");
  /* Farmable Primes for the tier tabs, plus one with no way in at all for the
     Trade box — a farm list of farmable Primes has neither errand and so draws
     neither box, which the test above asserts outright. Appended to the
     wishlist rather than replacing it, so both halves are on screen at once. */
  await wishFarmable(page, 3);
  const stranded = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const found = D.items.find((it) => {
      const f = it.flags || {};
      if (f.baro || f.special || f.founder || f.permanent) return false;
      const rs = (it.parts || []).flatMap((p) => (p.relics || []).map((r) => r.relic));
      return rs.length && rs.every((n) =>
        D.relics[n] && D.relics[n].vaulted && !D.relics[n].resurgence);
    });
    if (!found) return null;
    const key = "wfprimes.wishlist.v1";
    const have = JSON.parse(localStorage.getItem(key) || "[]");
    localStorage.setItem(key, JSON.stringify(have.concat([found.id])));
    return found.name;
  });
  assert.ok(stranded, "no Prime in the payload is fully stranded — pick another property");
  await page.reload({ waitUntil: "load" });

  const tier = await page.evaluate(() => {
    const t = document.querySelector("#relicTiers .tier-tab[data-tier]:not([data-tier=''])");
    return t ? t.dataset.tier : null;
  });
  assert.ok(tier, "no tier tab to press — the crack list has fewer than two tiers");

  await page.click(`#relicTiers .tier-tab[data-tier="${tier}"]`);

  /* Whichever boxes this wishlist actually earned. Neither is always drawn —
     each appears only when there is that errand to hide — so untick what is
     there rather than assuming both, which is what `.mini-check:has(#p-trade)`
     hanging for thirty seconds was telling me. */
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll("#relicErrands .mini-check input")].map((i) => i.id));
  assert.ok(boxes.length, "no errand box on screen — nothing to assert persistence of");
  for (const id of boxes) await page.click(`#relicErrands .mini-check:has(#${id})`);

  await page.reload({ waitUntil: "load" });

  assert.equal(
    await page.locator(`#relicTiers .tier-tab[data-tier="${tier}"]`)
      .getAttribute("aria-pressed"), "true",
    "the tier came back unselected");
  for (const id of boxes) {
    assert.equal(await page.locator(`#relicErrands #${id}`).isChecked(), false,
                 `${id} came back ticked — the reported bug`);
  }
  assert.deepEqual(errors, []);
});

page_test("a relic that pays nothing another already does is discounted, and says so", async () => {
  /* The owner found this from the ranking on 2026-09-01: Apollo (Lua) sat at
     the top on 1.57 wanted relics a run, and its two relics covered two parts
     between them rather than three — `Axi A21` paid nothing `Axi D6` did not.
     The node was credited twice for one part.

     A discount the reader cannot see is the shape of defect this project keeps
     having to fix, so what is under test here is the *saying*, not the
     arithmetic — `tests/test_model.mjs` has the rule itself.

     The subject is read off the raw payload and never named: a Prime with two
     live relics that drop at one node in one rotation, where everything the
     second pays of this Prime the first pays too. 19 of the 167 qualify today
     and every one of them marks at least four nodes, but which ones qualify
     changes each time DE vault something. The whole ranking is expanded first,
     because a marked node is not always in the top eight. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const live = (n) => D.relics[n] && !D.relics[n].vaulted;
    for (const it of D.items) {
      const pays = new Map();          // relic -> the parts of THIS Prime it pays
      for (const p of it.parts || []) {
        for (const r of p.relics || []) {
          if (!live(r.relic)) continue;
          if (!pays.has(r.relic)) pays.set(r.relic, new Set());
          pays.get(r.relic).add(p.name);
        }
      }
      const spots = new Map();
      for (const name of pays.keys()) {
        spots.set(name, new Set((D.relics[name].sources || [])
          .filter((s) => s.kind === "mission")
          .map((s) => `${s.planet}|${s.node}|${s.mode}|${s.rotation || ""}`)));
      }
      const names = [...pays.keys()];
      for (const a of names) {
        for (const b of names) {
          if (a === b) continue;
          if (![...spots.get(b)].some((k) => spots.get(a).has(k))) continue;
          if (![...pays.get(b)].every((p) => pays.get(a).has(p))) continue;
          localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
          return { name: it.name, relics: names,
                   weight: window.WFPrimeModel.REDUNDANCY_WEIGHT };
        }
      }
    }
    return null;
  });
  assert.ok(subject, "no Prime has two live relics covering one another at a shared " +
                     "node — pick a different property rather than passing vacuously");
  await page.reload({ waitUntil: "load" });

  const more = page.locator("#moreNodes");
  if (await more.count()) await more.click();

  const marks = page.locator(".spot-meta .est").filter({ hasText: /overlap/ });
  const marked = await marks.count();
  assert.ok(marked > 0,
            `${subject.name} has a relic covered by another at a shared node, so at ` +
            "least one ranked row has to admit the discount it is scored under");

  const tip = await marks.first().getAttribute("data-tip");
  const said = tip.match(/^(.+) pays nothing (.+) does not\.$/m);
  assert.ok(said, `the marker has to name the relic and what covers it, not just ` +
                  `assert an overlap — got ${JSON.stringify(tip)}`);
  for (const name of [said[1], said[2]]) {
    assert.ok(subject.relics.includes(name),
              `${name} is not one of ${subject.name}'s live relics, so the row is ` +
              "naming something it did not weigh");
  }
  assert.ok(tip.includes(`Counted at ${Math.round(subject.weight * 100)}%`),
            "the row states the discount it applied, from the model's own constant");
  assert.deepEqual(errors, []);
});

page_test("a part you need two of says so on its chip in the crack list", async () => {
  /* The chip named the part and stopped, so farming for a pair looked exactly
     like farming for one — the only thing that moved was the openings figure
     above it, which is not where a reader looks to find out what they are
     collecting. 53 parts in the catalogue ask for more than one.

     The subject is chosen from the raw payload, never from the code under
     test: any part whose `itemCount` is above one and whose relic is still
     dropping. Which items qualify changes every time DE vault something, so
     picking one by name here would rot. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    for (const it of D.items) {
      for (const p of it.parts || []) {
        if ((p.itemCount || 1) <= 1) continue;
        const live = (p.relics || [])
          .map((r) => r.relic)
          .filter((n) => D.relics[n] && !D.relics[n].vaulted);
        if (!live.length) continue;
        localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
        return { label: `${it.name} ${p.name}`, want: p.itemCount, relic: live[0] };
      }
    }
    return null;
  });
  assert.ok(subject, "no live relic drops a part that is needed more than once — " +
                     "pick a different subject rather than letting this pass vacuously");
  await page.reload({ waitUntil: "load" });

  const chip = page.locator(".part-chip").filter({ hasText: subject.label }).first();
  assert.ok(await chip.count() > 0,
            `the crack list has to carry a chip for ${subject.label}`);
  assert.equal((await chip.locator(".qty").innerText()).trim(), `×${subject.want}`,
               `${subject.label} takes ${subject.want} to build, and nothing is ` +
               `banked, so the chip has to say so`);

  /* And the count is what you still need, not what the recipe asks for: bank
     one of the pair and the chip has to come down to match the openings figure
     beside it, which has always been priced on the shortfall. */
  await page.evaluate((s) => {
    const D = window.WFPRIME_DATA;
    const it = D.items.find((i) => `${i.name} ` === s.label.slice(0, i.name.length + 1));
    const part = s.label.slice((it ? it.name.length : 0) + 1);
    localStorage.setItem("wfprimes.parts.v1", JSON.stringify({ [it.id]: { [part]: 1 } }));
  }, subject);
  await page.reload({ waitUntil: "load" });

  const after = page.locator(".part-chip").filter({ hasText: subject.label }).first();
  assert.ok(await after.count() > 0, "the part is still wanted with one of two banked");
  assert.equal(await after.locator(".qty").count(), 0,
               "one still needed is not a quantity worth printing - the chip " +
               "must not keep saying ×2 once half the pair is banked");
  assert.deepEqual(errors, []);
});

page_test("the never-vaulted badge splits, because it means two things", async () => {
  /* The wiki's "Never Vaulted" marker covers 14 Primes, and six of them carry
     Digital Extremes' vaulted flag at the same time. Both are true: those six
     left the ordinary drop tables and their relics went into Railjack rather
     than into the vault, so they never become unobtainable and you cannot touch
     them without a ship. Saying "its relics keep dropping indefinitely" to
     someone with no Railjack is the failure being pinned here. */
  const { page } = await open("/index.html");
  /* The two halves of the marker are the two buckets, so those are the two
     boxes this test asks for: a never-vaulted Prime is *Farmable* unless a ship
     is the only way to it, in which case it is *Railjack*. Which is the split
     itself, restated as a filter — so a test about the split that did not tick
     both would be one default away from having nothing to open. */
  await setChecks(page, { "#f-farmable": true, "#f-railjack": true });
  /* The split itself is a claim about the whole payload, so it is counted over
     the whole payload. Only the two cards this then opens have to be on screen,
     and those are picked from what the page is showing rather than named — the
     marker covers fourteen Primes and any of them would do. */
  const split = await page.evaluate((shown) => {
    const D = window.WFPRIME_DATA, R = window.WFPrimeRotation;
    const on = new Set(shown);
    const marked = D.items.filter((i) => (i.flags || {}).permanent);
    const isRj = (i) => R.railjackOnly(i, D.relics);
    const pick = (list) => {
      const it = list.find((i) => on.has(i.id));
      return it ? { id: it.id, name: it.name } : {};
    };
    return {
      marked: marked.length,
      rj: marked.filter(isRj).map((i) => i.name).sort(),
      needsShip: pick(marked.filter(isRj)),
      plain: pick(marked.filter((i) => !isRj(i))),
    };
  }, await shownIds(page));
  assert.ok(split.marked > split.rj.length && split.rj.length > 0,
            "both halves of the marker have to exist, or there is nothing to split");
  assert.ok(split.rj.every((n) => /Prime$/.test(n)));
  assert.ok(split.needsShip.id && split.plain.id,
            "one of each half has to be on screen to open — got " +
            JSON.stringify({ needsShip: split.needsShip, plain: split.plain }));

  const shows = async (it, badge) => {
    await page.locator(`[data-id="${it.id}"]`).click();
    const text = await page.locator(".d-badges").innerText();
    await page.locator(".drawer-close").click();
    return text.includes(badge);
  };
  assert.ok(await shows(split.needsShip, "RAILJACK ONLY"),
            `${split.needsShip.name} can only be farmed with a ship and the card must say so`);
  assert.ok(await shows(split.plain, "NEVER VAULTED"),
            `${split.plain.name} really is never vaulted, and must keep saying so`);
});

page_test("a card whose relic drops only on Railjack still says where", async () => {
  /* The collection view answers "where does this item's relic drop", not "where
     should I go next", so it must not hide a node for being awkward. Nyx Prime's
     only unvaulted relic was Neo V9, which exists on eight Proxima nodes and
     nowhere on the star chart: filtering Railjack out left that card with no farm
     section at all, saying nothing where it could say "here, bring a ship". */
  const { page, errors } = await open("/index.html");
  /* Chosen by planet name, not by isRailjack. Picking the subject with the
     function under test makes the case vacuous - break the classifier, find no
     subject, return early, go green having checked nothing.

     Chosen from the cards on screen, too, and the box that puts them there is
     ticked outright rather than assumed: these six Primes are the whole of the
     *Railjack* bucket, so that checkbox is precisely the one this test depends
     on and precisely the one it should be saying it needs. */
  await setCheck(page, "#f-railjack", true);
  const only = await page.evaluate((shown) => {
    const D = window.WFPRIME_DATA;
    const on = new Set(shown);
    const proxima = (s) => /Proxima/i.test(s.planet || "");
    for (const it of D.items) {
      if (!on.has(it.id)) continue;
      for (const p of it.parts || []) {
        for (const r of p.relics || []) {
          const rec = D.relics[r.relic];
          if (!rec || rec.vaulted || !(rec.sources || []).length) continue;
          if (rec.sources.every(proxima)) return { id: it.id, name: it.name, relic: r.relic };
        }
      }
    }
    return null;
  }, await shownIds(page));
  assert.ok(only, "no live relic on screen drops only on Proxima - if that is " +
                  "really true now, delete this test rather than letting it pass empty");

  await page.locator(`[data-id="${only.id}"]`).click();
  const spots = page.locator(".drawer .spot");
  assert.ok(await spots.count() > 0,
            `${only.name} needs Proxima for ${only.relic}, and the card offered nowhere`);

  /* The claim is that the Proxima spot is *offered*, not that it is the best
     one, and that distinction is load-bearing rather than a weakening.

     `spots.first()` was the assertion, and it held only while the subject was a
     Prime with no other route: five items have a Proxima-only relic and Lex
     Prime is one of them, with Mars and Sedna live at the same time — so its
     best spot is an ordinary node with no badge at all, `.demand` never
     appears, and `innerText` waits out its full thirty seconds rather than
     failing. Measured, by hiding the *Railjack* bucket so Lex was the first
     subject left: thirty seconds, no message worth reading.

     Nor can the subject simply be narrowed to "every route is Proxima": no
     Prime qualifies. Nyx, Valkyr, Cernos and Venka reach the rest of their
     relics at Railjack nodes on ORDINARY planets - Beacon Shield Ring is on
     Venus - and telling those from Lex Prime's Mars means naming the node
     list `isRailjack` holds, which is picking the subject with the code under
     test by the back door. */
  const more = page.locator("#moreSpots");
  if (await more.count()) await more.click();          // past the top eight
  /* A row reads "Flexa (Caches) — Veil Proxima": node, mode, then planet. The
     planet is the half that matters here and it is the last of the three, so
     this matches the word rather than a shape around it. */
  const proximaSpot = spots.filter({ hasText: /Proxima/ }).first();
  assert.ok(await proximaSpot.count() > 0,
            `${only.relic} drops nowhere but Proxima, so ${only.name}'s card has ` +
            `to offer a Proxima node somewhere in its list`);
  /* The Railjack badge by name, because a row can carry more than one since
     2026-09-24: a Railjack *cache* row says CACHES as well. */
  const railjackBadge = proximaSpot.locator(".demand").filter({ hasText: /railjack/i });
  assert.equal(await railjackBadge.count(), 1,
               "a Proxima row must carry a Railjack badge - counted rather than " +
               "read, because innerText on a locator that never appears hangs for " +
               "thirty seconds instead of failing");
  // innerText, not textContent: the badge is uppercased in CSS, and what the
  // reader sees is the thing worth pinning
  assert.match(await railjackBadge.innerText(), /^RAILJACK$/,
               "a node that needs a ship has to say so, since for this relic it " +
               "is the only option");
  assert.deepEqual(errors, []);
});

page_test("the server decides who is told how to fix stale data", async () => {
  /* The exact bug: these tests run on 127.0.0.1, so the old hostname guess
     called every reader the owner. Reach the same server by any other address
     and it made the opposite mistake - warned you about something you could fix
     and did not say how. Only the server can see the peer, so only the server
     can answer, and it stamps the answer on the payload it already attaches.

     The server binds loopback only since 2026-09-01, so the second half of that
     is no longer reachable from here. The distinction is kept because it is
     about the request rather than the socket, and it is what still holds behind
     a proxy or a port forward.

     Injected before the page scripts run, which is where serve.py puts it. */
  const banner = async (upstream) => {
    /* A profile each, so the three readers below are three strangers rather
       than one browser being told three different things in turn. */
    const page = await (await newProfile()).newPage();
    await page.addInitScript((u) => { window.WFPRIME_UPSTREAM = u; }, upstream);
    await page.goto(origin + "/index.html", { waitUntil: "load" });
    const el = page.locator(".databar");
    const text = await el.count() ? await el.first().innerText() : "";
    return text;
  };
  const stale = { ok: true, stale: true, moved: ["droptables"] };

  const asOwner = await banner({ ...stale, owner: true });
  assert.match(asOwner, /Out of date/, "a moved upstream has to raise the banner");
  assert.match(asOwner, /refresh-data/,
               "whoever runs the server is the only one who can fix this");

  const asGuest = await banner({ ...stale, owner: false });
  assert.match(asGuest, /Out of date/, "a guest still gets the warning");
  assert.ok(!/refresh-data/.test(asGuest),
            "on 127.0.0.1 the old hostname guess called this reader the owner; " +
            "the server said otherwise and the server is right");

  /* No server at all - file:// or a static host. The one claim that needs an
     upstream answer must not be made without one; everything else the banner
     says comes from the build itself and is unaffected. On fresh data that
     means no banner, which is the correct amount to say. */
  const noServer = await banner(undefined);
  assert.ok(!/Out of date/.test(noServer),
            `nothing checked upstream, so nothing may claim it moved: ${noServer}`);
});

page_test("the banner learns an upstream answer that arrives after the page has", async () => {
  /* Serve-then-refresh, from the reader's side. The server no longer blocks the
     data file while it asks Digital Extremes whether they have moved on, so on
     a cold first load the answer planted on the payload is `checking: true` and
     the real one lands a moment later. Before 2026-09-01 the page had no way to
     hear it: the banner was drawn once from whatever was on `window`.

     The whole point of the change is that the first paint is not delayed, so
     both halves are asserted - nothing claimed at load, and the claim appearing
     without a reload. Checking only the second half would pass just as well if
     the server had gone back to blocking. */
  upstreamAnswer = { ok: true, stale: true, moved: ["droptables"], owner: true };
  try {
    const page = await (await newProfile()).newPage();
    await page.addInitScript(() => {
      window.WFPRIME_UPSTREAM = { ok: null, stale: false, checking: true, owner: true };
    });
    await page.goto(origin + "/index.html", { waitUntil: "load" });

    /* Nothing about upstream yet. `.databar` may well exist for a different
       reason - a build a fortnight old raises it on its own - so this asserts
       on what the bar says rather than on whether there is one. */
    const atLoad = await page.locator(".databar").count()
      ? await page.locator(".databar").first().innerText() : "";
    assert.ok(!/Out of date/.test(atLoad),
              `no check had returned yet, so nothing may claim it moved: ${atLoad}`);

    /* And then it arrives, with no reload and nothing clicked. */
    await page.locator("#upstreamBar").filter({ hasText: "Out of date" })
      .waitFor({ timeout: 15000 });
    const after = await page.locator("#upstreamBar").innerText();
    assert.match(after, /refresh-data/,
                 "the late answer carried owner: true, so it must say how to fix it");
    assert.equal(await page.locator("#upstreamBar").count(), 1,
                 "redrawing must replace the bar, not stack a second one under it");
  } finally {
    upstreamAnswer = null;
  }
});

page_test("a page stops asking once the upstream check has settled", async () => {
  /* The poll is bounded twice over: it stops on the first settled answer, and
     gives up after a dozen tries either way. A banner is an advisory, and a
     page that polls a dead server all afternoon to draw one has its priorities
     wrong - which is the failure mode a poll with no ceiling has by default. */
  upstreamAnswer = { ok: true, stale: false, moved: [], owner: true };
  try {
    const page = await (await newProfile()).newPage();
    await page.addInitScript(() => {
      window.WFPRIME_UPSTREAM = { ok: null, stale: false, checking: true, owner: true };
    });
    await page.goto(origin + "/index.html", { waitUntil: "load" });
    await page.waitForFunction(
      () => window.WFPRIME_UPSTREAM && !window.WFPRIME_UPSTREAM.checking,
      null, { timeout: 15000 });

    hits.length = 0;
    await page.waitForTimeout(3000);          // four poll intervals, and then some
    const polls = hits.filter((h) => h === "upstream.json").length;
    assert.equal(polls, 0,
                 `settled means settled; it asked ${polls} more times`);
  } finally {
    upstreamAnswer = null;
  }
});

page_test("a Steel Path node is ranked, and says so on the row", async () => {
  /* Deliberately not filtered. It gates entering a node, which by the usual rule
     would exclude it - but every Steel Path table carrying a relic is a Faceoff
     variant identical to its ordinary twin, so an option would have changed two
     duplicate rows and nothing else. The badge carries the whole message, which
     is what this pins: the node ranks, and the row says what it needs.

     **A Steel Path SOURCE and a Steel Path FISSURE are different questions, and
     `#p-steel` answers only the second.** This assertion used to be "there is no
     Steel Path checkbox", which was a proxy for the decision above and stopped
     being one on 2026-09-02, when a checkbox arrived for fissures. A fissure is
     not a drop-table row: it comes off the live worldstate as a flag on an
     *ordinary* node, so it is reachable only on a chart the reader may not be
     standing on, and unlike the Faceoff twins it offers something the ordinary
     node does not. What this test still owns is the source half - the Faceoff
     assertions below run with the box off and must not care about it. */
  const { page, errors } = await open("/plan.html");
  /* Pick the subject by node NAME, never by calling isSteelPath. Choosing the
     target with the function under test makes the whole case vacuous: break the
     classifier and there is no target, the early return fires, and the test goes
     green having checked nothing. That is not hypothetical - a one-character
     mutation to the regex passed this test before it was written this way. */
  const target = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const named = (s) => /\(Steel Path/i.test(s.node || "");
    const it = D.items.find((i) => (i.relics || []).some((r) => {
      const rec = D.relics[r];
      return rec && !rec.vaulted && (rec.sources || []).some(named);
    }));
    if (it) localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
    localStorage.removeItem("wfprimes.plan.v1");
    return it ? it.id : null;
  });
  assert.ok(target,
            "no live relic drops on a node named (Steel Path) - if DE really has " +
            "removed them all, delete this test rather than letting it pass empty");
  await page.reload({ waitUntil: "load" });

  assert.equal(await page.locator("#p-steel").count(), 1,
               "the Steel Path checkbox gates fissures and should be on the page");
  assert.equal(await page.locator("#p-steel").isChecked(), false,
               "Steel Path fissures are excluded by default, like Railjack");

  /* A Faceoff table is one reward a run against 22 relics, so it sorts well
     below anything endless and is out of sight of both the eight rows and the
     "+N more" hover. Rather than assert on something invisible, use the effort
     weights to bring it into view - which is what a player with those timings
     would see anyway. */
  await page.locator(".advanced > summary").click();
  await page.evaluate(() => {
    // re-query every time: each change re-renders the panel, so a list captured
    // up front is a list of detached nodes and setting .value on one does nothing
    const modes = Array.from(document.querySelectorAll(".effort-row input"))
      .map((el) => el.dataset.mode);
    modes.forEach((mode) => {
      const el = Array.from(document.querySelectorAll(".effort-row input"))
        .find((x) => x.dataset.mode === mode);
      if (!el) return;
      el.value = mode === "Special" ? "1" : "25";
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });

  /* Not filtered out - folded. A Steel Path Faceoff table is the same 22 relics
     at the same rates as its ordinary twin, which is exactly what makes two
     nodes one bet, so the pair collapses to a single row and the variant lives
     in that row's "+N same" list. Filtering and folding look alike from outside
     and are not: nothing was hidden, and the row that survived is the one you
     would rather run. */
  const faceoff = page.locator("#planNodes .spot").filter({ hasText: "Faceoff" });
  assert.ok(await faceoff.count() > 0, "Faceoff has to be on screen to test this");
  assert.equal(await page.locator("#planNodes .spot")
                         .filter({ hasText: "(Steel Path)" }).count(), 0,
               "a Steel Path twin should be folded into its ordinary version, " +
               "not shown as a second row for the same bet");

  const same = faceoff.first().locator(".same");
  assert.ok(await same.count() > 0, "the folded row has to say how many it stands for");
  assert.match(await same.first().evaluate((e) => e.dataset.tip), /Steel Path/,
               "and name the twin it folded, or the information is simply gone");

  // innerText, not textContent: the badge is uppercased in CSS
  const labels = await faceoff.first().locator(".demand").allInnerTexts();
  assert.ok(labels.includes("PVPVE"),
            `the surviving row keeps its own demands, got ${JSON.stringify(labels)}`);
  assert.deepEqual(errors, []);
});

page_test("a Railjack cache is scored at half, and the row says so", async () => {
  /* The only deliberate thumb on the scale in the model, so it has to be both
     applied and visible. The count on the same row must NOT move: what a run
     hands you is a fact, the penalty is only what we think it is worth going
     for, and a fact bent to suit an opinion would be a lie. */
  const { page, errors } = await open("/plan.html");
  /* A Prime whose every live route is a Railjack cache, so every ranked row is
     one and none of this depends on where a halved node happens to sort. Found
     by mode, never by calling isRailjackCache - see `wishCachesOnly`. */
  await wishCachesOnly(page, { caches: true });

  const row = page.locator("#planNodes .spot").filter({ hasText: "(Caches)" }).first();
  assert.ok(await row.count() > 0, "a Caches node has to be rankable with Caches counted");
  assert.match(await row.locator(".spot-meta").innerText(), /halved/,
               "a score moved by a judgement has to say so on the row");

  const halved = await page.evaluate(() => {
    const R = window.WFPrimeRotation;
    const rot = { A: 0.4, B: 0, C: 0, none: 0 };
    const cnt = { A: 0.4, B: 0, C: 0, none: 0 };
    const r = R.runValue(rot, "Caches", false, null, cnt);
    return { total: r.total, count: r.count, penalty: R.cachePenalty };
  });
  assert.equal(halved.penalty, 0.5);
  assert.ok(Math.abs(halved.count - halved.total) < 1e-12,
            "runValue itself must stay unpenalised - the planner applies it, " +
            "so the collection view and the counts are not quietly moved too");
  assert.deepEqual(errors, []);
});

page_test("cache hunting is forced in when it is the only route, and says so", async () => {
  /* The one place the planner could strand you. Nyx Prime's four parts all came
     from relics that dropped only in Railjack caches, so with the switch off the
     page found eight good places and discarded every one. It printed an empty
     heading at first, then an empty heading that named the switch — better,
     but an opt-in gate in front of the ONLY option is still a dead end.

     Owner's decision, 2026-08-25: force them in and mark them. Written for
     *Include Railjack*; since 2026-09-24 Railjack is always ranked and the
     switch is *Caches*, so the same rule gates the caches instead. */
  const { page, errors } = await open("/plan.html");
  /* Not found with isRailjackCache: picking the subject with the code under
     test makes the case vacuous - break the classifier, find no subject, go
     green having checked nothing. It was Nyx Prime by name while the switch
     was *Include Railjack*, which no simple property of the data could pick
     out; the *Caches* switch can be, by `mode`, and the name went stale when
     DE's 2026-12-09 update gave Nyx a star-chart relic for every part. */
  const { name: stranded } = await wishCachesOnly(page, { caches: false });

  const where = page.locator("#planNodes");
  assert.equal(await page.locator("#p-caches").isChecked(), false,
               "cache hunting must still be opt-in — this is an exception, not a default");

  const rows = await where.locator(".spot").count();
  assert.ok(rows > 0,
            `${stranded} has no route but Railjack, so its places must be ranked ` +
            `anyway rather than leaving the reader an empty list and a checkbox`);

  // every one of them says what it needs, and why it is here despite the switch
  const marks = await page.evaluate(() => [...document.querySelectorAll("#planNodes .spot")]
    .map((el) => ({
      demand: [...el.querySelectorAll(".demand")].map((d) => d.textContent.trim()),
      onlyRoute: [...el.querySelectorAll(".est")].some((e) => /only route/.test(e.textContent)),
    })));
  for (const m of marks) {
    // textContent, so this is the authored casing — the uppercase is CSS
    assert.ok(m.demand.some((d) => /railjack/i.test(d)) && m.demand.some((d) => /caches/i.test(d)),
              `a forced-in row must still say what it demands, got ${m.demand.join(",")}`);
    assert.ok(m.onlyRoute,
              "a row that overrode the reader's switch has to say so on the row");
  }

  /* The panel underneath must agree with the list. It counted `!vaulted` alone
     and said four relics were dropping beside an empty ranking; now that these
     rank, it has to keep counting them. */
  const needs = await page.locator("#planNeeds").innerText();
  assert.doesNotMatch(needs, /nowhere you have switched on/,
                      "nothing is switched off for this item any more");

  // the native box is hidden behind a styled span, so click the label a real
  // reader would click, not the input
  await page.locator("label:has(#p-caches)").click();
  assert.ok(await page.locator("#p-caches").isChecked());
  assert.ok(await where.locator(".spot").count() >= rows,
            "ticking the box cannot take places away");
  const stillMarked = await page.evaluate(() =>
    [...document.querySelectorAll("#planNodes .spot .est")]
      .some((e) => /only route/.test(e.textContent)));
  assert.equal(stillMarked, false,
               "with the switch ON nothing is being forced, so the mark must go");
  assert.deepEqual(await where.locator(".spot").first().locator(".demand").allInnerTexts(),
                   ["RAILJACK", "CACHES"], "and every one of them still says what it needs");
  assert.deepEqual(errors, []);
});

page_test("minutes per reward re-sort the list, and are remembered", async () => {
  /* The whole point of this option is that it changes the answer: ranking per
     run flatters anything long, and one player's timings moved Capture nodes up
     over a hundred places. A control that stores a number without moving a row
     would look like it worked. */
  const { page, errors } = await open("/plan.html");
  /* Both mission types this re-costs have to be on the list, so the subject is
     asked for by them rather than taken as the first farmable Prime: from DE's
     2026-12-09 update that was Ash Prime, whose new relics drop in neither, and
     the two boxes below were simply not there to fill. */
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const it = (D.items || []).find((i) => {
      const modes = new Set((i.farmableRelics || []).flatMap((r) =>
        ((D.relics[r] || {}).sources || []).map((s) => s.mode)));
      return modes.has("Survival") && modes.has("Capture");
    });
    if (it) localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
    return it ? it.name : null;
  });
  assert.ok(subject, "no farmable Prime reaches both a Survival and a Capture node");
  await page.reload({ waitUntil: "load" });

  const order = () => page.locator("#planNodes .spot-where").allInnerTexts();
  const before = await order();
  assert.ok(before.length > 1, "need a ranking before there is anything to re-rank");
  assert.match(await page.locator("#planNodes .spot-score").first().innerText(),
               /[\d.]+\s*\nrelics \/ reward/,
               "with nothing set, reward count is the default cost basis");

  // an endless mission made expensive per round has to fall behind a fast one
  await page.locator(".advanced > summary").click();
  const rows = page.locator(".effort-row input");
  assert.ok(await rows.count() > 0, "every mission type in the plan gets a box");
  /* A missing box is a failure, not a skip: skipping it silently is what made
     a stale subject read as "the rows say what they are now ranked on". */
  const set = async (mode, mins) => {
    const box = page.locator(`.effort-row input[data-mode="${mode}"]`);
    assert.ok(await box.count() > 0, `${subject}'s plan has no ${mode} box to fill`);
    await box.fill(String(mins));
    await box.blur();
  };
  await set("Survival", 12);
  await set("Capture", 2);

  assert.match(await page.locator("#planNodes .spot-score").first().innerText(),
               /[\d.]+\s*\nrelics \/ min/,
               "the rows say what they are now ranked on");
  assert.notDeepEqual(await order(), before,
                      "costing a long mission twelve minutes a round changed nothing");
  assert.ok(await page.locator("#planNodes .est").count() > 0,
            "a type with no minutes of its own is costed at the average, and says so");

  await page.reload({ waitUntil: "load" });
  assert.match(await page.locator("#planNodes .spot-score").first().innerText(),
               /relics \/ min/, "the weights did not survive a reload");

  await page.locator(".advanced > summary").click();
  await page.locator("#effortClear").click();
  assert.deepEqual(await order(), before,
                   "clearing puts the per-reward default back");
  assert.match(await page.locator("#planNodes .spot-score").first().innerText(),
               /relics \/ reward/, "and says so again");

  /* The default is a cost basis, not "no cost basis": a four-round Defense is
     costed four times a single-objective Capture even with every box empty.
     That is the whole of decision 3 - per run flattered anything long. */
  /* The objective count lives on the meta line - "rot A+B+C · 4 rounds · …" -
     rather than in the corner, which now carries only the ranked figure and the
     per-run count. Read it from where it actually is. */
  const basis = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll("#planNodes .spot"));
    return rows.map((s) => ({
      meta: s.querySelector(".spot-meta").textContent.trim(),
      alt: s.querySelector(".spot-alt").textContent.trim(),
      head: s.querySelector(".spot-score b").textContent.trim(),
    }));
  });
  const multi = basis.find((r) => /\b(\d+) (round|vault|cache|stage)s\b/.test(r.meta));
  assert.ok(multi, `no multi-objective row on screen to check: ${JSON.stringify(basis)}`);
  const perRun = Number(multi.alt.match(/^([\d.]+) a run/)[1]);
  const objectives = Number(multi.meta.match(/\b(\d+) (?:round|vault|cache|stage)s\b/)[1]);
  const shown = Number(multi.head);
  assert.ok(Math.abs(shown - perRun / objectives) < 0.01,
            `headline ${multi.head} should be ${perRun} over ${objectives} objectives`);
  assert.deepEqual(errors, []);
});

page_test("getting in and out is charged once a run, and only where minutes are given", async () => {
  /* The largest known distortion in the per-minute ranking, measured by the
     owner from their own runs: a mission start is about 20 seconds and an end
     about 15, so 35 seconds whatever the run is. Because it is fixed it lands
     almost entirely on the short missions — Capture's cost rises 38.9% and its
     rate falls 28%, against 1.9% for Survival — so part of Capture's winning
     margin was an accounting error.

     Three things are asserted, and the second is the one that could silently be
     wrong: that it is charged ONCE per run rather than once per objective. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page, 4);

  const setRun = (key, mins) => page.evaluate(([k, v]) => {
    const el = [...document.querySelectorAll("#effortRunRows input")]
      .find((x) => x.dataset.run === k);
    if (!el) throw new Error("no overhead field " + k);
    el.value = String(v);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, [key, mins]);

  const headline = () => page.evaluate(() => ({
    unit: [...document.querySelector("#planNodes .spot-score").childNodes]
      .filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join("").trim(),
    top: Number(document.querySelector("#planNodes .spot-score b").textContent),
  }));

  /* An overhead on its own must not convert the default ranking. With no
     per-type minutes the list is costed in reward *count*, and 35 seconds has no
     meaning in rewards — a reward is anything from a 45-second Defense wave to a
     five-minute Survival rotation. It is stored and it waits. */
  const before = await headline();
  assert.match(before.unit, /reward/, "the default is reward count, not minutes");
  await setRun("runStart", 0.5);
  await setRun("runEnd", 0.5);
  const still = await headline();
  assert.match(still.unit, /reward/,
               "an overhead alone cannot turn a reward count into minutes");
  assert.equal(still.top, before.top, "and it must not move a single figure");
  assert.equal(await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.plan.v1")).runStart), 0.5,
    "it is kept, though — waiting is not discarding");

  /* Now give one mission type real minutes, which is what unlocks per-minute
     ranking, and read the arithmetic off a row that has several objectives. */
  await page.locator(".advanced > summary").click();
  const multi = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#planNodes .spot")]
      .find((x) => /\b(\d+) (round|vault|cache|stage)s\b/.test(x.textContent));
    if (!el) return null;
    const m = el.textContent.match(/\b(\d+) (round|vault|cache|stage)s\b/);
    const mode = [...document.querySelectorAll("#effortRows input")].map((i) => i.dataset.mode);
    return { objectives: Number(m[1]),
             where: el.querySelector(".spot-where").childNodes[0].textContent.trim(),
             modes: mode };
  });
  assert.ok(multi && multi.objectives > 1, "need a multi-objective row to divide by");

  // every type the same, so the per-type figure is known whichever row wins
  const PER = 2;
  await page.evaluate((per) => {
    [...document.querySelectorAll("#effortRows input")].forEach((el) => {
      el.value = String(per);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }, PER);

  /* Read the arithmetic off a row with SEVERAL objectives, found by that
     property — not off whichever row happens to rank first. On a
     single-objective row `per × 1 + overhead` and `(per + overhead) × 1` are the
     same number, so the row cannot tell a once-per-run charge from a
     per-objective one, and the guard below fires on a test that proved nothing.
     It did exactly that on the first run of this test: the top row was a Capture
     and Capture is one objective. */
  const priced = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#planNodes .spot")]
      .find((x) => {
        const m = x.textContent.match(/\b(\d+) (?:round|vault|cache|stage)s\b/);
        return m && Number(m[1]) > 1;
      });
    if (!el) return null;
    const m = el.textContent.match(/\b(\d+) (?:round|vault|cache|stage)s\b/);
    return { objectives: Number(m[1]),
             where: el.querySelector(".spot-where").childNodes[0].textContent.trim(),
             perRun: Number((el.querySelector(".spot-alt").textContent.match(/([\d.]+) a run/) || [])[1]),
             headline: Number(el.querySelector(".spot-score b").textContent) };
  });
  assert.ok(priced && priced.objectives > 1,
            "no multi-objective row on screen, so nothing here can tell a " +
            "once-per-run charge from a per-objective one");
  const overhead = 1;                       // 0.5 in + 0.5 out
  const expected = priced.perRun / (PER * priced.objectives + overhead);
  assert.ok(Math.abs(priced.headline - expected) < 0.02,
            `cost must be per×objectives + overhead ONCE: ${priced.perRun} over ` +
            `(${PER}×${priced.objectives} + ${overhead}) = ${expected.toFixed(3)}, ` +
            `row says ${priced.headline}`);
  /* The failure this rules out: charging it per objective instead. On a
     multi-objective row the two differ by a lot, which is why the row is
     required to have more than one above. */
  const perObjective = priced.perRun / ((PER + overhead) * priced.objectives);
  assert.ok(Math.abs(priced.headline - perObjective) > 0.01,
            "an overhead charged per objective would give the same answer here, " +
            "so this row cannot tell the two apart — pick a longer one");

  // and it survives a reload, like every other number in that panel
  await page.reload({ waitUntil: "load" });
  assert.equal(await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.plan.v1")).runEnd), 0.5);

  /* Clear all means all of it. A number left behind here would go on moving the
     ranking after the reader believed they had reset it. */
  await page.locator(".advanced > summary").click();
  await page.locator("#effortClear").click();
  const cleared = await page.evaluate(() => JSON.parse(localStorage.getItem("wfprimes.plan.v1")));
  assert.equal(cleared.runStart, 0, "clear all has to clear the overhead too");
  assert.equal(cleared.runEnd, 0);
  assert.match((await headline()).unit, /reward/, "and the default comes back");

  assert.deepEqual(errors, []);
});

page_test("the collection view is untouched by the planner's run overhead", async () => {
  /* "Both pages agree" is a rule here, and this is a case where they legitimately
     differ — worth asserting for that reason rather than despite it. The drawer
     ranks per *run* and has no effort panel at all, so a number that only exists
     to divide minutes by cannot reach it. If it ever does, the two pages have
     started disagreeing about what a run costs. */
  const { page, errors } = await open("/index.html");
  const subject = await pickCard(page);
  const read = async () => {
    await page.locator(`[data-id="${subject.id}"]`).click();
    const spots = await page.locator(".drawer .spot .spot-score b").allInnerTexts();
    await page.keyboard.press("Escape");
    return spots;
  };

  const before = await read();
  assert.ok(before.length > 0, `${subject.name} has to offer somewhere to farm`);

  await page.evaluate(() => {
    const plan = JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}");
    plan.runStart = 5; plan.runEnd = 5;      // absurd on purpose
    plan.minutes = { Capture: 1, Defense: 1, Survival: 1 };
    localStorage.setItem("wfprimes.plan.v1", JSON.stringify(plan));
  });
  await page.reload({ waitUntil: "load" });

  assert.deepEqual(await read(), before,
                   "ten minutes of overhead moved a figure on a page that has no " +
                   "minutes in it at all");
  assert.equal(await page.locator("#effortRunRows").count(), 0,
               "and the collection view must not grow an effort panel by accident");
  assert.deepEqual(errors, []);
});

page_test("the two pages agree about what is on the farm list", async () => {
  const { page } = await open("/index.html");
  const subject = await pickCard(page);                // any card will do
  await page.locator(`[data-id="${subject.id}"]`).click();
  await page.getByRole("button", { name: /add to farm list/i }).click();
  const id = JSON.parse(await page.evaluate(
    () => localStorage.getItem("wfprimes.wishlist.v1")))[0];
  assert.equal(id, subject.id, "the card that was banked is the one that was stored");

  await page.goto(origin + "/plan.html", { waitUntil: "load" });
  const list = await page.locator("#wishlist").innerText();
  assert.ok(list.trim().length > 0 && !/empty/i.test(list),
            `the planner did not pick up ${id} from the shared store`);
});

page_test("a bounty row names the live rotation and how long it has left", async () => {
  const { page } = await open("/plan.html");
  const bounty = await page.evaluate(() => {
    const R = window.WFPrimeRotation;
    const groups = Object.keys((window.WFPRIME_DATA.meta.bounties || {}).groups || {});
    if (!groups.length) return null;
    const live = R.liveRotation(groups[0]);
    return { letter: live.letter, endsAt: live.endsAt, text: R.untilText(live.endsAt) };
  });
  if (!bounty) return;                       // a mirror build has no bounty data
  assert.match(bounty.letter, /^[ABC]$/);
  assert.ok(bounty.endsAt > Date.now(), "the window a countdown counts to must be ahead of now");
  assert.match(bounty.text, /^\d+ min$|^\d+h \d\dm$/);
});

page_test("a ranked node says when it is a fissure, and stops saying so", async () => {
  /* The badge is the only thing on this page with an expiry, and the failure
     that matters is the quiet one: a build from this morning still saying a node
     is a fissure when it shut at lunchtime. Nobody reads that as a bug — they
     fly there, find an ordinary mission, and conclude the tool is wrong about
     everything.

     The clock is the subject, so the fissures are planted rather than found: a
     real feed would have to be re-fetched to make anything expire, and the test
     would then be about the network. The node is read off the row the planner
     ranked rather than chosen here, so this cannot quietly pass by marking a
     node nobody is being sent to — and the Prime is whichever one the data
     offers, because nothing here is about any particular Prime. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page);

  const first = page.locator("#planNodes .spot").first();
  assert.ok(await first.count() > 0, "nothing ranked, so there is no row to mark");
  const key = await first.locator(".fissure-slot").getAttribute("data-node");
  assert.ok(key && /\(.+\)/.test(key),
            `the row has to carry the name DE use for the node, got ${key}`);

  /* Mutated in place: the page took a reference to this array at load, which is
     also why a reload would undo it. Toggling an option is how a render is
     asked for from out here — clicked in the page, because the real checkbox
     sits under a styled span that swallows a pointer. */
  const rerender = () => page.evaluate(() => document.querySelector("#p-squad").click());
  const plant = (node, mins) => page.evaluate(([n, m]) => {
    const list = window.WFPRIME_DATA.fissures;
    const at = (x) => new Date(Date.now() + x * 60000).toISOString();
    list.splice(0, list.length,
      { node: n, tier: "Neo", mode: "Survival", ends: at(m), hard: false, storm: false },
      { node: n, tier: "Axi", mode: "Defense", ends: at(-90), hard: false, storm: false });
  }, [node, mins]);

  /* Followed by its node from here on, not by being first. The rerender
     toggles the squad, which can reorder the top of the list: on 2026-10-01
     Akbronco Prime became farmable, became this test's subject, and the toggle
     put Mithra above Ur — so `first` was a different row from the one the
     fissure was planted on, and the badge was asserted somewhere it never was. */
  const row = rowFor(page, key);

  await plant(key, 90);
  await rerender();
  const badge = row.locator(".tag.fissure");
  assert.equal(await badge.count(), 1, `${key} is a fissure and the row does not say so`);
  const said = await badge.innerText();
  assert.match(said, /NEO/i, "the tier decides which relic to bring, so it is on the badge");
  assert.ok(!/AXI/i.test(said), `an expired fissure is still being named: ${said}`);
  assert.match(said, /1H 2\dM|1H 30M/i, "and how long is left, so it can be judged");

  await plant(key, -1);
  await rerender();
  assert.equal(await row.count(), 1, `${key} left the list, so no badge proves nothing`);
  assert.equal(await row.locator(".tag.fissure").count(), 0,
               "with it expired the row must stop claiming a fissure entirely");
  assert.deepEqual(errors, []);
});

page_test("the planner catches up the moment the tab comes back", async () => {
  /* An interval is not a clock. A background tab has its timers throttled to
     about once a minute, and the bounty tick deliberately does nothing at all
     while document.hidden - so a tab left open came back showing a countdown
     frozen where it was left and a ranking built for a rotation letter that had
     since turned over, and the interval could take another half-minute to
     notice.

     Only the visibilitychange handler is exercised here: the fissure is planted
     and NOTHING else is touched, so a badge appearing can only have come from
     the page catching itself up. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page);

  assert.ok(await page.locator("#planNodes .spot").count() > 0,
            "nothing ranked, so there is no row to mark");
  /* A row with no fissure on it yet — the feed is live and carries dozens, so
     the top row is a coin toss and "nothing should claim one" would fail on
     the truth. */
  const key = await quietRow(page);
  const row = rowFor(page, key);
  assert.equal(await row.locator(".tag.fissure").count(), 0,
               "no fissure has been planted yet, so nothing should claim one");

  await page.evaluate((n) => {
    window.WFPRIME_DATA.fissures.splice(0, window.WFPRIME_DATA.fissures.length, {
      node: n, tier: "Neo", mode: "Survival",
      ends: new Date(Date.now() + 45 * 60000).toISOString(), hard: false, storm: false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, key);

  assert.equal(await rowFor(page, key).locator(".tag.fissure").count(), 1,
               "coming back to the tab has to refresh what the clock decides");
  assert.deepEqual(errors, []);
});

page_test("the collection view names the node that is a fissure, as the planner does", async () => {
  /* `pickNode` takes the fissure test as an argument. The planner passed it and
     this page did not, so with a fissure live at a member that was not the
     lowest-level one the two named different nodes - and since the pick BECOMES
     the row, its level, planet and badges came with it.

     The group is read off the rendered tooltip rather than worked out here, so
     this cannot quietly pass by folding nothing: the member a fissure is planted
     at is one the page itself said was in the group and did not name. */
  const { page, errors } = await open("/index.html");

  /* No preference about which Prime: the subject is the first card on screen
     whose drawer folds a group with a member it did not name, which is the only
     shape the question can be asked in at all. Both the group and its members
     are read off the rendered tooltip rather than worked out here, so this
     cannot quietly pass by folding nothing. */
  // "  Cinxia (Ceres)  lvl 12–17" -> "Cinxia (Ceres)"
  const membersOf = (tip) => (tip || "").split("\n")
    .map((l) => (l.match(/^\s{2}(.+?\s\(.+?\))\s/) || [])[1])
    .filter(Boolean);

  let subject = null, group = null, other = null;
  for (const id of await shownIds(page)) {
    await page.locator(`[data-id="${id}"]`).click();
    const folded = await page.locator("#drawerBody .spot .same").first()
      .waitFor({ timeout: 3000 }).then(() => true, () => false);
    if (folded) {
      const g = await page.locator("#drawerBody .spot .same").first().evaluate((el) => ({
        tip: el.dataset.tip,
        named: el.closest(".spot").querySelector(".spot-where").childNodes[0].textContent.trim(),
      }));
      const alt = membersOf(g.tip).find((m) => !m.startsWith(g.named + " "));
      if (alt) { subject = id; group = g; other = alt; break; }
    }
    await page.keyboard.press("Escape");
  }
  assert.ok(subject, "no card on screen folds a group with a second member, so " +
                     "there is nowhere for a fissure to move the pick to");
  assert.ok(group.tip, "this test needs a folded group and the drawer showed none");
  const card = page.locator(`[data-id="${subject}"]`);

  await page.evaluate((n) => {
    window.WFPRIME_DATA.fissures.splice(0, window.WFPRIME_DATA.fissures.length, {
      node: n, tier: "Lith", mode: "Defense",
      ends: new Date(Date.now() + 40 * 60000).toISOString(), hard: false, storm: false,
    });
  }, other);
  await page.keyboard.press("Escape");
  await card.click();

  const after = await page.locator("#drawerBody .spot .same").first().evaluate((el) => ({
    tip: el.dataset.tip,
    named: el.closest(".spot").querySelector(".spot-where").childNodes[0].textContent.trim(),
  }));
  assert.equal(after.named + " ", other.slice(0, after.named.length + 1),
               `a fissure is live at ${other} and the row still names ${after.named}`);
  assert.match(after.tip, /the one that is a fissure right now/,
               "and it has to say why it named that one, in the planner's words");
  assert.deepEqual(errors, []);
});

page_test("banking the last part does not claim the Prime — a button does", async () => {
  /* It used to. Ticking off the fourth part on the planner wrote the Prime into
     the collected set on its own, and that is wrong in the direction that
     matters: a Prime is four parts *and* a build, so the app announced the hunt
     was over while the blueprint was still in the foundry.

     The parts are read off the page rather than counted here, so an item whose
     part list changes upstream cannot make this pass by finding nothing, and
     the Prime is whichever one the data offers — nothing here is about any
     particular one, only about a farm list that can be finished. */
  const { page, errors } = await open("/plan.html");
  const [subject] = await wishFarmable(page);
  const id = subject.id;
  assert.ok(subject.parts > 1, `${subject.name} has ${subject.parts} part(s) — ` +
                               `this needs one that takes several to finish`);

  const parts = page.locator("#wishlist .wish-part");
  assert.equal(await parts.count(), subject.parts,
               "the subject needs every one of its parts left to bank");

  // bank them one at a time; each click redraws the list, so re-query each time
  for (let guard = 0; guard < 20 && await parts.count() > 0; guard++) {
    await parts.first().click();
  }
  assert.equal(await parts.count(), 0, "every part should now be banked");

  const collectedAfterParts = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]"));
  assert.ok(!collectedAfterParts.includes(id),
            "banking every part must not decide you have built it");
  assert.match(await page.locator("#wishlist .wish-prog").first().innerText(), /^(\d+)\/\1$/,
               "the list is finished even though nothing has been claimed");

  const button = page.locator(`#wishlist [data-collect="${id}"]`);
  assert.equal(await button.count(), 1, "a finished list has to offer the claim");
  assert.match(await button.innerText(), /mark as collected/i);

  await button.click();
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]")),
    [id], "pressing it is what collects the Prime");
  assert.match(await button.innerText(), /collected/i);

  /* Reversible, because the alternative is a one-way action with no undo on a
     page you cannot undo it from. The parts stay banked either way. */
  await button.click();
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]")),
    [], "and pressing it again takes the claim back");
  assert.equal(await parts.count(), 0, "without disturbing a single banked part");
  assert.deepEqual(errors, []);
});

page_test("a part banked on the planner reaches an open collection tab", async () => {
  /* The two pages keep the same three slices of state, and until 2026-08-24
     they each kept their own copy of them. Only the planner listened for
     `storage`, so this direction was the broken one: tick a part there with the
     collection view open beside it and the collection view showed the old count
     until it was reloaded. The other way round worked. Nothing said that was
     deliberate — it was simply the half nobody wrote.

     Both pages now subscribe to one store in `shared.js`, and this asserts the
     direction that never worked rather than the one that always did.

     One browser context, two pages: `storage` fires between tabs of the same
     origin in the same profile, and the helper above makes a fresh context per
     page, which would put them in different profiles and fire nothing. */
  const context = await newProfile();
  const collection = await context.newPage();
  const planner = await context.newPage();
  const errors = [];
  for (const p of [collection, planner]) p.on("pageerror", (e) => errors.push(String(e)));

  await collection.goto(origin + "/index.html", { waitUntil: "load" });
  /* "The first item in the payload with two or more parts" was the subject, and
     that is a different Prime from the first one the page is SHOWING — it was
     vaulted, so the card the count is read off never rendered. Picked from the
     grid instead, which is the same helper every other card here uses. */
  const subject = await pickCard(collection, 2);
  const id = subject.id;
  await collection.evaluate((x) =>
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([x])), id);
  await collection.reload({ waitUntil: "load" });
  await planner.goto(origin + "/plan.html", { waitUntil: "load" });

  const card = collection.locator(`[data-id="${id}"] .card-prog`);
  assert.equal((await card.innerText()).trim(), `0/${subject.parts}`,
               "nothing is banked yet");

  await planner.locator("#wishlist .wish-part").first().click();

  /* No reload of the collection page anywhere in this test. If the count moves,
     it moved because the other tab said so. */
  await collection.locator(`[data-id="${id}"] .card-prog`).filter({ hasText: /^1\// })
    .waitFor({ timeout: 5000 });
  assert.match((await card.innerText()).trim(), /^1\//,
               "the collection view has to hear a part banked in the other tab");

  // and the other direction, which always worked, still does
  await collection.locator(`[data-id="${id}"]`).click();
  await collection.locator("#drawerBody .part-own").nth(1).click();
  await planner.locator("#wishlist .wish-prog").filter({ hasText: /^2\// })
    .waitFor({ timeout: 5000 });

  assert.deepEqual(errors, []);
  await context.close();
});

page_test("the ranked number, the order and the heading all say the same thing", async () => {
  /* The list was sorted on relics-per-objective with no way to ask for
     relics-per-run, and the two disagree whenever a long run is worth going on
     with. The rule the toggle has to keep is `STYLE.md §5`: the biggest number
     in a row is the one the row is sorted by — so flipping the sort has to move
     both numbers and relabel the heading, or the row claims an order it is not
     in.

     Everything here is read off the page. Nothing asserts a particular node,
     because which place wins is a fact about today's drop tables. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    const ids = window.WFPRIME_DATA.items
      .filter((i) => (i.farmableRelics || []).length).slice(0, 4).map((i) => i.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
  });
  await page.reload({ waitUntil: "load" });

  const read = () => page.evaluate(() => ({
    /* The sort control's own selected option, not a sub-heading. *Where to go*
       carried a `#planRankedOn` span naming the quantity until 2026-09-01; it
       was removed because the select beside it says the same words and is the
       thing that sets them. `STYLE.md §5` still holds — the list names what it
       ranks on — the name just lives on the control now, so that is where this
       reads it. */
    heading: document.querySelector("#p-sort").selectedOptions[0].textContent.trim(),
    // the label sits between the <b> and the .spot-alt as a bare text node
    unit: [...document.querySelector("#planNodes .spot-score").childNodes]
      .filter((n) => n.nodeType === 3).map((n) => n.textContent.trim())
      .join(" ").trim(),
    big: [...document.querySelectorAll("#planNodes .spot-score b")].map((b) => Number(b.textContent)),
    nodes: [...document.querySelectorAll("#planNodes .spot-where")]
      .map((e) => e.childNodes[0].textContent.trim()),
  }));

  const byObjective = await read();
  assert.ok(byObjective.big.length > 2, "not enough rows ranked to compare an order");
  assert.match(byObjective.heading, /per reward/);
  assert.match(byObjective.unit, /reward/);
  assert.deepEqual(byObjective.big, [...byObjective.big].sort((a, b) => b - a),
                   "the big numbers must be in descending order — that IS the order");

  await page.evaluate(() => {
    document.querySelector("#p-sort").value = "run";
    document.querySelector("#p-sort").dispatchEvent(new Event("change"));
  });

  const byRun = await read();
  assert.match(byRun.heading, /per run/, "a list that ranks on something says so in its heading");
  assert.match(byRun.unit, /run/, "and the unit beside the number has to agree");
  assert.deepEqual(byRun.big, [...byRun.big].sort((a, b) => b - a),
                   "still sorted by the number now shown largest");
  assert.notDeepEqual(byRun.big, byObjective.big,
                      "per run and per reward must not be the same number, or " +
                      "this toggle is measuring one thing twice");

  // and it survives a reload, because it lives in the planner's saved options
  await page.reload({ waitUntil: "load" });
  assert.match((await read()).heading, /per run/);
  assert.equal(await page.locator("#p-sort").inputValue(), "run");
  assert.deepEqual(errors, []);
});

page_test("a restored sort that is not a sort cannot reach the ranking", async () => {
  /* `sort` rides in on a backup: it is in `PLAN_OPTIONS`, which is a bare list
     with no shape check, on the stated reasoning that a planner option of the
     wrong type is a wrong *number* the page's own reads clamp. `sort` is the
     one entry in that list which is not a number, and its clamp was
     `SORTS[opts.sort] || SORTS.rate` — a bare property read on an object
     literal, so every name `Object.prototype` carries answers truthily.

     `"constructor"` is not a string anyone has to author maliciously. It is the
     first one a fuzzer finds, it is a plausible key in a hand-edited file, and
     the resulting object has no `key` and no `unit`, so the list is ordered on
     `undefined` while the row goes on printing numbers.

     **The collection page already does this correctly** and has since
     2026-09-01 — `Object.prototype.hasOwnProperty.call(SORTS, state.sort)` in
     `app.js`, with a comment explaining it. The planner does the same job one
     file away and kept the bare read. This pins the planner's half.

     The subjects are JavaScript facts rather than anything read off our own
     data, so none of them goes stale when a vault rotation turns over. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    const ids = window.WFPRIME_DATA.items
      .filter((i) => (i.farmableRelics || []).length).slice(0, 4).map((i) => i.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
  });

  /* The last is the ordinary unknown key, which has always fallen back
     correctly — it is here so the test says what right looks like as well as
     what wrong looked like. */
  for (const bad of ["constructor", "toString", "nonsense"]) {
    await page.evaluate((s) => {
      const plan = JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}");
      plan.sort = s;
      localStorage.setItem("wfprimes.plan.v1", JSON.stringify(plan));
    }, bad);
    await page.reload({ waitUntil: "load" });

    const seen = await page.evaluate(() => ({
      big: [...document.querySelectorAll("#planNodes .spot-score b")].map((b) => Number(b.textContent)),
      named: document.querySelector("#p-sort").selectedOptions.length
        ? document.querySelector("#p-sort").selectedOptions[0].textContent.trim() : "",
    }));

    assert.ok(seen.big.length > 2,
              `a plan carrying sort:"${bad}" still has to rank something`);
    assert.match(seen.named, /per (reward|minute|run)/,
                 `the control has to name a real sort, not "${bad}"`);
    /* `STYLE.md §5`: the list is ordered by the number the row shows largest.
       That is the assertion an unknown sort key actually breaks — the heading
       can be repaired by a <select> refusing an unknown value while the order
       stays arbitrary. */
    assert.deepEqual(seen.big, [...seen.big].sort((a, b) => b - a),
                     `sort:"${bad}" must fall back to a real order, not order on undefined`);
  }
  assert.deepEqual(errors, []);
});

page_test("a fissure changes how far the row says to run, on both pages", async () => {
  /* *How far you run* was a control with one answer for the whole list. It is
     decided per node now, and a live fissure is the one input that overrides
     the arithmetic: the free relic for reaching five rotations is value the
     rate cannot see, so a node carrying one is run to five and that is that.

     Both pages have to reach the same answer — they are two views of one model,
     and a run costed at six rounds on one page and five on the other is the
     kind of disagreement this project has had before. The node is read off the
     row the planner ranked, so this cannot pass by marking somewhere nobody is
     being sent. */
  const { page, errors } = await open("/plan.html");
  await page.evaluate(() => {
    const ids = window.WFPRIME_DATA.items
      .filter((i) => (i.farmableRelics || []).length).slice(0, 4).map((i) => i.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
  });
  await page.reload({ waitUntil: "load" });

  /* An endless row that is *not already a fissure*, because the whole test is
     what happens when one arrives. Picking the first endless row assumed the
     shipped fissure list was empty, which it was for the three days that feed
     was down — and the moment it came back the top-ranked endless node carried
     one, reported five rounds, and this failed on its own success. Select on a
     raw-data property instead of on whatever the ranking put first. */
  const key = await page.evaluate(() => {
    const live = new Set((window.WFPRIME_DATA.fissures || []).map((f) => f.node));
    for (const el of document.querySelectorAll("#planNodes .spot")) {
      if (!/\d+ rounds/.test(el.textContent)) continue;
      const node = (el.querySelector(".fissure-slot") || {}).dataset?.node;
      if (node && !live.has(node)) return node;
    }
    return null;
  });
  assert.ok(key, "no endless node ranked without a fissure already on it");
  /* Located on the node key, never on `hasText` of the node's name. `hasText`
     is a case-insensitive SUBSTRING match, so picking "Ani" also matched
     Tar-ani-s — and when the ranking changed on 2026-08-27 Taranis sorted above
     Ani, already carried a fissure, and reported the five rounds this asserts
     are six. The selection was already careful; the lookup was not, and a
     fuzzy lookup makes a careful selection worth nothing. */
  /* The baseline is read rather than asserted. It was pinned at `6 rounds`
     until 2026-09-01, when six rounds became a 4-man premade's option only —
     and this test is not about how long a non-fissure run is. It is about the
     fissure overriding whatever that length was, so the length is captured and
     the override is what gets asserted. */
  const endless = rowFor(page, key);
  const before = await endless.locator(".rounds").innerText();
  assert.ok(!/5 rounds/.test(before),
            `the baseline must differ from the fissure answer, got ${before}`);

  /* Two clicks, not one. This used to toggle `#p-squad` once to force a
     re-render and toggle it back at the end — which was harmless while that box
     only changed Disruption's rotation pattern, and stopped being harmless the
     moment it also decided run LENGTH. A single click would have re-rendered and
     changed the very number under test. Clicking twice re-renders twice and
     leaves the box exactly where it was found. */
  const rerender = () => page.evaluate(() => {
    const box = document.querySelector("#p-squad");
    box.click(); box.click();
  });
  await page.evaluate((n) => {
    window.WFPRIME_DATA.fissures.splice(0, window.WFPRIME_DATA.fissures.length, {
      node: n, tier: "Neo", mode: "Survival",
      ends: new Date(Date.now() + 50 * 60000).toISOString(), hard: false, storm: false,
    });
  }, key);
  await rerender();

  const row = rowFor(page, key);
  assert.match(await row.locator(".rounds").innerText(), /5 rounds/,
               "a fissure is up here, so the run goes to five rotations");
  /* Every `.est` on the row, not "the" one: a row can carry more than a single
     estimate note — a mission type costed at the average of the weights you did
     give also earns one — and `innerText` on a locator matching two throws a
     strict-mode violation rather than failing an assertion. Which row is picked
     depends on the ranking, so this must not assume a row's shape. */
  /* `+free <tier>` since 2026-09-04, where it used to read `+free relic`: the
     free relic is priced at the tier of the fissure that is actually running,
     so the row names it. */
  const notes = await row.locator(".est").allInnerTexts();
  assert.ok(notes.some((t) => /\+free (Lith|Meso|Neo|Axi)\b/.test(t)),
            `the row has to say what the fifth rotation bought, and of which tier, got ${JSON.stringify(notes)}`);
  /* No "put the box back" step any more — `rerender` never moved it. */

  assert.deepEqual(errors, []);
});

page_test("an open page picks up a fissure that opened after it loaded", async () => {
  /* The badges used to be fixed at load: a one-minute timer re-read a list that
     could only shrink, so a tab left open all evening retired fissures as they
     closed and never heard about one that opened.

     **Staged on the live feed since 2026-09-08, which is the path that now
     answers.** It used to stage `data/fissures.json`, and that file is still
     read — but only while WFCD is not answering, so staging it here would have
     tested the fallback while believing it tested the feature. The fallback has
     its own test below, and the precedence rule between them is asserted in
     `test_assets.mjs`.

     Rows are in WFCD's spelling on purpose — `expiry`, `isHard`, `isStorm` —
     because translating those is `normaliseFissures`'s whole job and handing
     the page our own spelling would skip it.

     The node is read off the row the planner ranked, so this cannot pass by
     marking somewhere nobody is being sent. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page);

  assert.ok(await page.locator("#planNodes .spot").count() > 0, "no row to mark");
  const key = await quietRow(page);
  const row = rowFor(page, key);
  assert.equal(await row.locator(".tag.fissure").count(), 0,
               "nothing is running there yet, so nothing should claim one");

  await stageLiveFissures(page, [
    { node: key, tier: "Neo", missionType: "Survival",
      expiry: new Date(Date.now() + 55 * 60000).toISOString(),
      isHard: false, isStorm: false },
  ]);
  // what returning to the tab does, for a reader who has been away long enough
  // that WFCD's own window has expired — see `returnAfterWindow`
  await returnAfterWindow(page);
  await rowFor(page, key).locator(".tag.fissure").waitFor({ timeout: 5000 });

  const said = await rowFor(page, key).locator(".tag.fissure").innerText();
  assert.match(said, /NEO/i, "the tier decides which relic to bring, so it is on the badge");
  assert.deepEqual(errors, []);
});

page_test("returning to the tab does not re-ask WFCD inside their own window", async () => {
  /* Hard rule 11: never ask again inside the freshness window the source
     declared. WFCD answer `Cache-Control: max-age=120` on the fissure feed, so
     two minutes is their number rather than one we picked.

     Measured on 2026-09-08, before the guard existed: ten `visibilitychange`
     events produced ten requests to WFCD in the same millisecond. Alt-tabbing
     between the game and the planner is the ordinary use of a farm planner, so
     that is the shape of a real session and not an edge case.

     Counted at the route, because that is the only place that can tell an
     intention apart from a request. Both halves are asserted deliberately: a
     guard that never lets go would pass the first assertion and make the tool
     wrong, which is the failure this could otherwise trade for. */
  const { page, errors } = await open("/plan.html");

  let asked = 0;
  await page.route(LIVE_FEED_GLOB, (route) => {
    asked += 1;
    return route.fulfill({
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: "[]",
    });
  });

  for (let i = 0; i < 10; i += 1) {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  }
  await page.waitForTimeout(400);
  assert.equal(asked, 0,
               `ten returns inside the declared window asked WFCD ${asked} times`);

  await returnAfterWindow(page);
  await page.waitForTimeout(400);
  assert.equal(asked, 1,
               "a reader back after the window expired must get a fresh list — " +
               "the guard is a window, not a mute");

  assert.deepEqual(errors, []);
});

page_test("a spare part shows what Baro pays and what a player pays, separately", async () => {
  /* Two answers to one question — what is a duplicate worth — from two
     unrelated places, and both are shown because they disagree constantly.
     Ducats are a fixed game constant published by Digital Extremes; the
     Platinum figure is warframe.market's weighted average of real trades.

     The subject is asked for by the property under test rather than named: a
     card the page is SHOWING whose payload entry has a part carrying both
     figures. A named Prime here would be a claim that this one matters plus an
     expiry date, and DE vault six a quarter. */
  const { page, errors } = await open("/index.html");
  const subject = await page.evaluate(() => {
    const shown = [...document.querySelectorAll("#grid .card[data-id]")]
      .map((el) => el.dataset.id);
    const by = new Map((window.WFPRIME_DATA.items || []).map((i) => [i.id, i]));
    for (const id of shown) {
      const it = by.get(id);
      const p = ((it && it.parts) || []).find((x) => x.ducats && x.plat);
      if (p) return { id: it.id, name: it.name, part: p.name,
                      ducats: p.ducats, plat: p.plat };
    }
    return null;
  });
  if (!subject) {
    /* Not a silent pass. A build made without warframe.market data is a real
       and supported state — the source is optional on purpose — but it is not
       this test passing, so it says so out loud. */
    assert.ok(await page.evaluate(() => (window.WFPRIME_DATA.items || [])
      .every((i) => ((i.parts) || []).every((p) => !p.plat))),
      "some part carries a Platinum price but none of the cards on screen does");
    console.log("    (no Platinum data in this build — badge test skipped)");
    return;
  }

  await page.locator(`[data-id="${subject.id}"]`).click();
  const meta = page.locator(".part-count").first();
  await meta.waitFor({ timeout: 5000 });

  const ducat = page.locator(".ducats").first();
  const plat = page.locator(".plat").first();
  assert.equal(await ducat.innerText(), `${subject.ducats}d`,
               "the Ducat badge is the payload's own figure");
  assert.equal(await plat.innerText(), `${subject.plat}p`,
               "and the Platinum badge is warframe.market's, not a recomputation");

  /* Both hoverable and both explained, which STYLE.md section 4 requires of
     anything carrying `cursor:help` — and the Platinum one has to say where
     the number comes from, because a price with no provenance reads as ours. */
  const tip = await plat.getAttribute("data-tip");
  assert.match(tip, /warframe\.market/, "a market price must name the market");
  assert.match(tip, /never affects the farm ranking/i,
               "the reader is told this is information, not a recommendation");
  assert.ok(await ducat.getAttribute("data-tip"),
            "a badge with cursor:help and no tooltip is the bug STYLE.md names");

  assert.deepEqual(errors, []);
});

page_test("with WFCD unreachable the page falls back to the file the build wrote", async () => {
  /* The other half of the test above, and the reason `data/fissures.json` is
     still written and still served. WFCD are a third party on someone else's
     budget: they can be down, blocked by an extension, or unreachable from
     whatever network the reader is on, and the page has to keep working.

     This is also the only place the fallback is driven in a real browser. The
     precedence *rule* — a build file must never land on top of a fresher live
     answer — is asserted in `test_assets.mjs`, where the clock can be moved;
     what is asserted here is the plainer half, that with nothing coming from
     WFCD the file still reaches the screen. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page);
  assert.ok(await page.locator("#planNodes .spot").count() > 0, "no row to mark");
  const key = await quietRow(page);
  assert.equal(await rowFor(page, key).locator(".tag.fissure").count(), 0,
               "nothing is running there yet, so nothing should claim one");

  /* A real outage, in the shape a real one has: the request fails outright.

     Then a reload, and it is load-bearing rather than tidying. `open()` lets
     the live feed answer, so by this point the page holds a live list two
     seconds old — and the precedence rule correctly refuses to put a build file
     on top of that. Taking WFCD down mid-session therefore proves nothing until
     the page has been started with it already down, which is the reader whose
     extension blocks it, or whose network does. The wishlist survives the
     reload because it is in `localStorage`, which is the same profile. */
  await page.route(LIVE_FEED_GLOB, (route) => route.abort());
  await page.route("**/data/fissures.json", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      generated: new Date().toISOString(),
      // The build's own spelling, which is the other branch of the normaliser.
      fissures: [{ node: key, tier: "Axi", ends: new Date(Date.now() + 55 * 60000).toISOString(),
                   hard: false, storm: false }],
    }),
  }));
  await page.reload({ waitUntil: "load" });
  await rowFor(page, key).locator(".tag.fissure").waitFor({ timeout: 5000 });
  const said = await rowFor(page, key).locator(".tag.fissure").innerText();
  assert.match(said, /AXI/i, "the fallback carries the tier the same as the live feed does");

  /* An aborted fetch is logged by the browser, and that is correct behaviour
     rather than a defect — so this test tolerates exactly that line and nothing
     else. Filtering the whole array would let a real error through. */
  assert.deepEqual(errors.filter((e) => !/Failed to load resource|net::ERR/.test(e)), []);
});

page_test("Ducats break a tie between equal nodes, and can never break anything else", async () => {
  /* The owner's rule, and the half that matters is the second one: *"Ducats are
     only listed for the users'/client's convenience to see. Never intended for
     them to affect something on our sorting. Build the tie-break only."*

     So there are two claims here and they pull in opposite directions — the
     tie-break has to actually fire, and it has to be incapable of moving a row
     that is not tied. Testing only the first would pass on a build where Ducats
     had quietly become the ranking.

     Driven through the page's own comparator rather than a copy of it: the
     rows are read off the rendered list, and the ordering claim is checked
     against the ranked figure the row displays. A reimplementation here would
     be a test of the test. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page, 6);
  const more = page.locator("#planNodes").locator("..").getByText(/show all/i).first();
  if (await more.count()) await more.click().catch(() => {});

  const rows = await page.evaluate(() =>
    [...document.querySelectorAll("#planNodes .spot")].map((el) => {
      const slot = el.querySelector(".fissure-slot");
      // The ranked figure the row leads with, as the reader sees it.
      const fig = (el.textContent.match(/([\d.]+)\s*relics?\s*\//) || [])[1];
      return { node: slot ? slot.dataset.node : null, figure: fig ? Number(fig) : null };
    }));
  assert.ok(rows.length > 2, `too few ranked rows to say anything: ${rows.length}`);

  /* **The safety property.** The list must be non-increasing on the number it
     is ranked by, from top to bottom, with no exceptions. A tie-break that had
     leaked into the ranking shows up here and nowhere else: it would lift a row
     with a smaller figure above one with a larger, which is precisely what
     "never move one above another" forbids.

     Compared with a tolerance, because these are rendered to two decimals and
     the comparator's own idea of a tie is 1e-12 — a strict `>=` on the printed
     figure would fail on rounding rather than on order. */
  const figured = rows.filter((r) => r.figure !== null);
  const wrong = figured.filter((r, i) =>
    i > 0 && r.figure > figured[i - 1].figure + 0.005);
  assert.deepEqual(wrong, [],
    "a row ranked below one with a smaller figure means a tie-break reached the ranking");

  /* And that it is doing something at all. Ties are common here by
     construction — DE write one relic table per tier and rotation shape, so
     many nodes are the same bet — and a build where no two rows share a figure
     would make the assertion above vacuous rather than reassuring. */
  const shared = figured.filter((r, i) =>
    i > 0 && Math.abs(r.figure - figured[i - 1].figure) < 1e-9).length;
  assert.ok(shared > 0,
    `no two ranked rows share a figure, so the tie-break was never exercised ` +
    `(${figured.length} rows) — this test proves nothing on this data`);

  assert.deepEqual(errors, []);
});

page_test("a refresh that finds a fissure re-ranks, and waits if you are typing", async () => {
  /* Reversed a deliberate decision on 2026-09-08, the owner's call. The refresh
     used to repaint badges only, so a ranking could sit there ignoring a feed
     the page had already fetched. It re-ranks now, and the rows moving is the
     accepted consequence of the answer changing.

     Two halves, and the second is the one that keeps it civil. `render` rebuilds
     the effort form through `innerHTML`, and `STYLE.md §6` forbids a control
     rebuilding the container it lives in — so a background refresh that lands
     while somebody is typing a number would destroy the focused element and
     return them to the top of the page. It defers instead.

     The subject is read off the row the planner ranked, so this cannot pass by
     marking somewhere nobody is being sent. */
  const { page, errors } = await open("/plan.html");
  await wishFarmable(page);
  /* Names without badges, and the ranked figures separately. Reading
     `allInnerTexts()` off the row was the first attempt and it conflates the
     two: `paintFissures` writes the badge into that same element, so a
     badges-only refresh changes the text without re-ranking anything, and an
     assertion on it passes for the wrong reason in one direction and fails for
     the wrong reason in the other. The figures are the honest signal — nothing
     but a re-render touches them. */
  const shape = () => page.evaluate(() => ({
    nodes: [...document.querySelectorAll("#planNodes .spot-where")]
      .map((e) => e.childNodes[0].textContent.trim()),
    figures: [...document.querySelectorAll("#planNodes .spot-score b")]
      .map((b) => b.textContent.trim()),
  }));
  const before = await shape();
  assert.ok(before.nodes.length > 2, "need a ranking before there is anything to re-rank");

  /* An **endless** row with no fissure on it yet, the same selection the
     "how far the row says to run" test uses and for the same reason: a fissure
     only changes the arithmetic where the run length is a choice. `quietRow`
     was the first attempt and it picked a one-run Faceoff node, where a fissure
     changes the badge and nothing else — so the figures were identical
     afterwards and the test failed against a working fix. */
  const key = await page.evaluate(() => {
    const live = new Set((window.WFPRIME_DATA.fissures || []).map((f) => f.node));
    for (const el of document.querySelectorAll("#planNodes .spot")) {
      if (!/\d+ rounds/.test(el.textContent)) continue;
      const node = (el.querySelector(".fissure-slot") || {}).dataset?.node;
      if (node && !live.has(node)) return node;
    }
    return null;
  });
  assert.ok(key, "no endless node ranked without a fissure already on it");
  // Staged on the live feed, for the reason given on the test above it.
  await stageLiveFissures(page, [
    { node: key, tier: "Neo", missionType: "Survival",
      expiry: new Date(Date.now() + 55 * 60000).toISOString(),
      isHard: false, isStorm: false },
  ]);

  /* The figure on the row we planted on, not the ranking's top eight.

     **The top eight is the wrong instrument and it took a second sighting to
     see it.** This test already records one round of exactly this mistake —
     `quietRow` picked a one-run node where a fissure moves the badge and
     nothing else — and the node selection was fixed while the measurement was
     left alone. It is invariant under a real re-rank: the list is sorted, so a
     row rising to the top can leave the *multiset* of visible values untouched.
     Measured 2026-09-09 on a live dataset, this row went 0.31 to 0.35, four
     rounds to five, and from third place to first, while the eight figures
     compared byte-identical and the assertion called that "no re-rank".

     One row's own number cannot do that, and needs no assumption about which
     rows are on screen or how many fissures the build happened to ship. */
  const figureOf = () => rowFor(page, key).locator(".spot-score b").first().innerText();
  const roundsOf = () => rowFor(page, key).innerText();
  const figureBefore = await figureOf();
  const roundsBefore = (await roundsOf()).match(/\d+ rounds/)?.[0];

  await returnAfterWindow(page);
  await rowFor(page, key).locator(".tag.fissure").waitFor({ timeout: 5000 });
  const after = await shape();
  assert.ok(after.nodes.length > 2, "the ranking has to still be there afterwards");

  const figureAfter = await figureOf();
  const roundsAfter = (await roundsOf()).match(/\d+ rounds/)?.[0];
  assert.notEqual(
    `${figureBefore}|${roundsBefore}`, `${figureAfter}|${roundsAfter}`,
    `a fissure the page has fetched has to reach the ranking, not just the ` +
    `badge: ${key} read ${figureBefore} over ${roundsBefore} before and ` +
    `${figureAfter} over ${roundsAfter} after`);

  /* Now the guard. Put the focus in an effort box, change the feed again, and
     the list must hold still — the reader is mid-number. */
  await page.locator(".advanced > summary").click();
  const box = page.locator("#effortRows .effort-row input").first();
  await box.focus();
  assert.equal(await page.evaluate(() => document.activeElement.tagName), "INPUT",
               "the focus has to actually be in the form for this half to mean anything");

  const held = await shape();
  await stageLiveFissures(page, []);
  /* Past the window again, so the feed really is re-read. A bare
     `visibilitychange` would be refused by the politeness guard, and this half
     would then hold still because nothing was fetched — passing for the
     opposite of the reason it is asserting. */
  await returnAfterWindow(page);
  await page.waitForTimeout(600);
  const while_typing = await shape();
  assert.deepEqual(while_typing.figures, held.figures,
                   "a background refresh must not re-rank under someone typing");
  assert.deepEqual(while_typing.nodes, held.nodes, "and must not reorder the rows either");
  /* And the same row-level figure the first half moved, for the same reason it
     was needed there: the eight sorted values can sit still through a re-rank,
     so on its own the check above can hold while the row it is really about
     has quietly gone back to what it was before the fissure landed. */
  assert.equal(await figureOf(), figureAfter,
               `${key} must still read the fissure-aware figure while typing`);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), "INPUT",
               "and it must not take the focus away either — that is the whole reason");
  assert.deepEqual(errors, []);
});

// ── the responsive rules, which only a real browser can answer ─────────────

page_test("the sidebar does not push the grid off screen on a phone", async () => {
  const { page } = await open("/index.html");
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `the page scrolls sideways by ${overflow}px at 375px wide`);
});

page_test("the four Faceoff tables are one bet and rank as one row", async () => {
  /* DE publish four Faceoff tables — Single Squad and Squad VS Squad, each with
     a Steel Path twin — and all four carry the SAME 22 relics at the SAME
     8.33%. `ROT.signature` folds nodes that are the same bet, so they should
     occupy one row rather than the top four.

     Worth a test of its own because the fold is the only thing standing between
     the ranking and four identical rows at the top: correcting Faceoff's length
     moved it from #14 to #1, so what used to be an invisible duplication is now
     the most visible thing on the page.

     The subject is chosen on the raw drop tables, never by asking the code under
     test what it thinks is foldable. */
  const { page, errors } = await open("/plan.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA, R = D.relics || {};
    const tables = new Map();
    Object.keys(R).forEach((n) => {
      if (R[n].vaulted) return;
      (R[n].sources || []).forEach((s) => {
        if (!/^Faceoff\b/.test(s.node || "")) return;
        if (!tables.has(s.node)) tables.set(s.node, []);
        tables.get(s.node).push(n + ":" + s.chance + "@" + (s.rotation || "-"));
      });
    });
    const sigs = new Set();
    tables.forEach((rows) => sigs.add(rows.sort().join(",")));
    // wishlist everything those relics can pay, so Faceoff actually ranks
    const wanted = new Set();
    tables.forEach((rows) => rows.forEach((r) => wanted.add(r.split(":")[0])));
    const ids = (D.items || []).filter((it) =>
      (it.parts || []).some((p) => (p.relics || []).some((r) => wanted.has(r.relic))))
      .map((it) => it.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
    return { tableCount: tables.size, distinctTables: sigs.size,
             names: [...tables.keys()] };
  });

  assert.equal(subject.tableCount, 4, "DE publish four Faceoff tables");
  assert.equal(subject.distinctTables, 1,
               "all four must be the same bet, or folding them would hide a choice");

  await page.reload({ waitUntil: "load" });

  const rows = await page.evaluate(() => [...document.querySelectorAll("#planNodes .spot")]
    .map((el) => el.querySelector(".spot-where").childNodes[0].textContent.trim()));
  const faceoff = rows.filter((r) => /^Faceoff/.test(r));
  assert.equal(faceoff.length, 1,
               `four identical tables must fold to one row, got ${faceoff.length}: ` +
               rows.join(" | "));

  // and the row has to say it stands for the others, or the fold hides them
  const same = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#planNodes .spot")]
      .find((x) => /^Faceoff/.test(x.querySelector(".spot-where").childNodes[0].textContent.trim()));
    const chip = el && el.querySelector(".same");
    return chip ? { text: chip.textContent.trim(), tip: chip.getAttribute("data-tip") } : null;
  });
  assert.ok(same, "a folded row must carry the +N same chip");
  assert.match(same.text, /\+3 same/, "three others folded into it");
  for (const n of subject.names.slice(1)) {
    assert.ok(same.tip.includes(n.split(" (")[0]),
              `the tooltip must name what was folded away, missing ${n}`);
  }
  assert.deepEqual(errors, []);
});

page_test("ranking per run does not undo the thumbs on the scale", async () => {
  /* The bug: the cache penalty and the Radiant lift were applied to `score` and
     `rate` and not to `perRun`, so switching the sort to *per run* ranked a node
     exactly where it would have sat with no thumb on it at all. The row promises
     (`STYLE.md §5`) that the biggest number is the one the list is ordered by —
     so whichever figure that is has to carry the adjustment.

     The subject is a node that hands relics over Radiant, picked on the raw
     `refinement` field rather than by asking the code under test. It is also the
     first end-to-end check that the 25% reaches a ranked number at all.

     **It used to read the subject out of the eight visible rows**, on the claim
     that "ESO appears ranked per run, which is the only view that can see it".
     That was true until 2026-09-01, when the six-round run became a 4-man
     premade's option and every per-run figure that depended on it fell — ESO
     included, straight out of the top eight. Where the subject ranks is not
     what this test is about, so it expands the list and finds it wherever it
     is. A test that needs a subject on screen should put it on screen. */
  const { page, errors } = await open("/plan.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA, R = D.relics || {};
    const byNode = new Map();
    Object.keys(R).forEach((n) => {
      if (R[n].vaulted) return;
      (R[n].sources || []).forEach((s) => {
        if (s.refinement !== "Radiant") return;
        if (!byNode.has(s.node)) byNode.set(s.node, new Set());
        byNode.get(s.node).add(n);
      });
    });
    const best = [...byNode.entries()].sort((a, b) => b[1].size - a[1].size)[0];
    if (!best) return { node: null };
    const wanted = best[1];
    const ids = (D.items || []).filter((it) =>
      (it.parts || []).some((p) => (p.relics || []).some((r) => wanted.has(r.relic))))
      .map((it) => it.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
    return { node: best[0], relics: wanted.size };
  });
  assert.ok(subject.node, "no live relic is handed over Radiant — subject gone");

  await page.reload({ waitUntil: "load" });
  await page.evaluate(() => {
    const s = document.querySelector("#p-sort");
    s.value = "run"; s.dispatchEvent(new Event("change"));
  });

  /* The headline figure and the raw count the tooltip quotes, off the same row.
     The tooltip is deliberately the UNADJUSTED fact, so the gap between the two
     is exactly the thumb. */
  const readRow = (node) => page.evaluate((name) => {
    const el = [...document.querySelectorAll("#planNodes .spot")]
      .find((x) => x.querySelector(".spot-where").childNodes[0].textContent.trim() === name);
    if (!el) return null;
    const tip = el.querySelector(".spot-score").getAttribute("data-tip") || "";
    const m = tip.match(/([\d.]+) wanted relics a run/);
    return { headline: Number(el.querySelector(".spot-score b").textContent),
             raw: m ? Number(m[1]) : null,
             saysLift: /Ranked figures \+(\d+)%/.test(tip),
             lift: (tip.match(/Ranked figures \+(\d+)%/) || [])[1] };
  }, node);

  const expand = async () => {
    const more = page.locator("#moreNodes");
    if (await more.count() && (await more.getAttribute("aria-expanded")) === "false") {
      await more.click();
    }
  };
  await expand();

  const on = await readRow(subject.node);
  assert.ok(on, `${subject.node} is not among the rows ranked per run, expanded`);
  assert.ok(on.raw, "could not read the raw count out of the tooltip");
  assert.ok(on.saysLift, "a row carrying the bonus must say so");
  assert.equal(on.lift, "25");

  // the headline per-run figure IS the lifted one — this is the fix
  assert.ok(Math.abs(on.headline / on.raw - 1.25) < 0.02,
            `per-run headline ${on.headline} should be 1.25x the raw ${on.raw}; ` +
            `got ${(on.headline / on.raw).toFixed(3)}x — the thumb is not reaching ` +
            `the sort key`);

  /* Untick the assumption and the node must fall. Its POSITION is what is
     asserted rather than its number, because losing the bonus drops it out of
     the eight visible rows entirely — which is itself the proof that the thumb
     was moving the order, and not merely a label. */
  /* Expand the list rather than scraping a tooltip. It used to read the next
     twenty out of `.more-nodes`'s data-tip, which was the only way to see past
     the eighth row; the chip is a button now and the whole ranking is real DOM,
     so the position is read off the rows themselves. */
  const order = async () => {
    const more = page.locator("#moreNodes");
    if (await more.count() && (await more.getAttribute("aria-expanded")) === "false") {
      await more.click();
    }
    return page.evaluate(() => [...document.querySelectorAll("#planNodes .spot")]
      .map((el) => el.querySelector(".spot-where").childNodes[0].textContent.trim()));
  };

  /* One click takes the bonus away, and since 2026-09-05 that click turns the
     switch ON rather than off: it asks *Capped Void Traces*, and being at the
     cap is what makes a free Radiant worth nothing. */
  const rankedWith = (await order()).indexOf(subject.node);
  await page.locator("label:has(#p-capped)").click();
  assert.equal(await page.locator("#p-capped").isChecked(), true);
  const rankedWithout = (await order()).indexOf(subject.node);

  assert.ok(rankedWith >= 0, "subject was not in the ranking to begin with");
  assert.ok(rankedWithout > rankedWith,
            `${subject.node} must fall when the bonus is taken away: ` +
            `#${rankedWith + 1} -> #${rankedWithout + 1}`);

  // if it is still on screen, its headline must be back to the raw count
  const off = await readRow(subject.node);
  if (off && off.raw) {
    assert.ok(Math.abs(off.headline - off.raw) < 0.02,
              `with no thumb the headline ${off.headline} must equal the raw ${off.raw}`);
  }

  assert.deepEqual(errors, []);
});

page_test("the ranking can be seen whole, not just its top eight", async () => {
  /* Eight is the right default and stays. What was missing was the way out of
     it: the rest lived in a tooltip, twenty of them as plain text, and past
     twenty-eight there was no way to see a place at all.

     That is not cosmetic. Three separate results this project measured were
     correct and unobservable purely because of it — Spy nodes reach no top eight
     on any item, and neither do the eleven that hand relics over Radiant. So
     this asserts the expander reaches them, not merely that a button toggles. */
  const { page, errors } = await open("/plan.html");

  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA, R = D.relics || {};
    // want everything live, so the ranking is long enough to need expanding
    const ids = (D.items || []).filter((it) =>
      (it.parts || []).some((p) => (p.relics || []).some((r) =>
        R[r.relic] && !R[r.relic].vaulted))).map((it) => it.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
    // a node that hands relics over Radiant, off the raw field
    const pre = new Set();
    Object.keys(R).forEach((n) => {
      if (R[n].vaulted) return;
      (R[n].sources || []).forEach((s) => {
        if (s.refinement === "Radiant") pre.add(s.node);
      });
    });
    return { preRefined: [...pre] };
  });
  assert.ok(subject.preRefined.length, "no node hands relics over Radiant any more");

  await page.reload({ waitUntil: "load" });

  const rows = () => page.evaluate(() => [...document.querySelectorAll("#planNodes .spot")]
    .map((el) => el.querySelector(".spot-where").childNodes[0].textContent.trim()));

  const eight = await rows();
  assert.equal(eight.length, 8, "the default is still the top eight");

  const button = page.locator("#moreNodes");
  assert.equal(await button.count(), 1, "a long ranking has to offer a way out of eight");
  assert.equal(await button.getAttribute("aria-expanded"), "false");
  const label = (await button.innerText()).trim();
  assert.match(label, /^Show all \d+ places$/,
               `the control has to say how much is behind it, got "${label}"`);
  const total = Number(label.match(/\d+/)[0]);
  assert.ok(total > 28,
            `only ${total} places ranked — the old tooltip showed 28, so this ` +
            `test would not prove anything past it`);

  await button.click();
  const all = await rows();
  assert.equal(all.length, total, "expanding has to show every place it counted");
  assert.equal(await page.locator("#moreNodes").getAttribute("aria-expanded"), "true");
  assert.deepEqual(all.slice(0, 8), eight,
                   "the order must not change — this reveals the ranking, it does not re-rank it");

  /* The point of the whole thing: a node that was unreachable through the
     interface is now reachable through it. */
  const foundPre = subject.preRefined.filter((n) => all.includes(n));
  assert.ok(foundPre.length,
            `expanding still does not reach any pre-refined node. Wanted one of ` +
            `${subject.preRefined.join(", ")}`);
  assert.ok(!subject.preRefined.some((n) => eight.includes(n)),
            "premise check: none of them was in the top eight to begin with");

  // and it collapses back
  await page.locator("#moreNodes").click();
  assert.equal((await rows()).length, 8, "and folds back to the default");
  assert.match((await page.locator("#moreNodes").innerText()).trim(), /^Show all/);

  assert.deepEqual(errors, []);
});

/* Every checkbox on both pages is a pill with its state written inside it since
   2026-09-24, owner's decision — `STYLE.md §6`. What a reader relies on is that
   the word in the pill is the state the box is in, so that is what is asserted:
   the pill's `::after` content, which is the word itself and is not animated,
   rather than a colour or a knob position, which are mid-transition in a pane
   that composites no frames. `content` resolves `attr()` to the string, so this
   reads exactly what is painted. */
async function pillWords(page, scope) {
  return page.evaluate((scope) =>
    [...document.querySelectorAll(`${scope} label input[type=checkbox]`)].map((box) => {
      const pill = box.nextElementSibling;
      const isPill = !!(pill && pill.classList.contains("pill"));
      const lbl = isPill ? pill.parentNode.querySelector(".lbl") : null;
      /* Lines the label's own text runs to, counted from the line boxes a Range
         over it reports. A label carrying an `em` (Baro's window) is two lines
         on purpose and says so in its markup, so it is not counted. */
      let lines = 1;
      if (lbl && !lbl.querySelector("em")) {
        const range = document.createRange();
        range.selectNodeContents(lbl);
        lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      }
      return {
        text: lbl ? lbl.textContent.trim() : null,
        lines,
        id: box.id || null,
        isPill,
        off: isPill ? pill.dataset.off : null,
        on: isPill ? pill.dataset.on : null,
        says: isPill ? getComputedStyle(pill, "::after").content.replace(/^"|"$/g, "") : null,
        checked: box.checked,
        labelFirst: isPill && lbl
          ? Number(getComputedStyle(lbl).order) < Number(getComputedStyle(pill).order)
          : false,
      };
    }), scope);
}

function assertPills(rows, where) {
  assert.ok(rows.length, `${where}: no checkbox found at all, so this proves nothing`);
  for (const r of rows) {
    const name = r.id || "(unnamed)";
    assert.ok(r.isPill, `${where}: #${name} is a checkbox with no pill beside it`);
    assert.ok(r.off && r.on && r.off !== r.on,
              `${where}: #${name} has to name both of its states, and differently`);
    assert.equal(r.says, r.checked ? r.on : r.off,
                 `${where}: #${name} says "${r.says}" while it is ${r.checked ? "on" : "off"}`);
    assert.ok(r.labelFirst, `${where}: #${name} puts its pill before its label`);
    /* The owner's objection to the first cut, 2026-09-24: a 78px pill left the
       sidebar's labels 86px and *Prime Resurgence* broke in two. Asserted on
       every label so a wider pill, a longer word or a new label brings it back
       as a failure rather than as a screenshot. */
    assert.equal(r.lines, 1, `${where}: "${r.text}" wraps onto ${r.lines} lines beside its pill`);
  }
}

page_test("every checkbox is a pill that says the state it is in", async () => {
  const { page, errors } = await open("/index.html");
  assert.equal(await page.locator(".box").count(), 0, "a tick box survived the switch");
  assertPills(await pillWords(page, "#sidebar"), "collection sidebar");

  const subject = await pickCard(page, 2);
  await page.locator(`[data-id="${subject.id}"]`).click();
  const drawer = await pillWords(page, "#drawerBody");
  assertPills(drawer, "collection drawer");
  /* The drawer's two are the ones whose sense was flipped: they were *Hide
     collected* / *Hide vaulted*, ticked meaning hidden, and read *Shown* when on
     now like everything else. The saved settings kept their old sense, so a
     wrong inversion shows up here as a default that reads the wrong word. */
  assert.deepEqual(drawer.map((r) => [r.id, r.says]),
                   [["showOwned", "Hidden"], ["showVaulted", "Hidden"]],
                   "both drawer lists ship hidden, and must say so");

  const plan = await open("/plan.html");
  assertPills(await pillWords(plan.page, ".plan-list"), "planner assumptions");
  assert.equal(await plan.page.locator(".box").count(), 0);

  /* One switch driven end to end, through its label as a reader would. The
     Void Traces one because its off state is the one the Radiant bonus lives on,
     so a default that moved would move a ranking. */
  const capped = plan.page.locator("#p-capped");
  assert.equal(await capped.isChecked(), false, "not capped is the default");
  const says = () => plan.page.evaluate(() =>
    getComputedStyle(document.querySelector("#p-capped + .pill"), "::after")
      .content.replace(/^"|"$/g, ""));
  assert.equal(await says(), "Room");
  await plan.page.locator("label:has(#p-capped)").click();
  assert.equal(await capped.isChecked(), true);
  assert.equal(await says(), "Capped", "the word follows the box");
  await plan.page.locator("label:has(#p-capped)").click();
  assert.equal(await says(), "Room", "and it toggles back");

  assert.deepEqual(errors, []);
  assert.deepEqual(plan.errors, []);
});

page_test("the collection drawer can show more than its eight best places", async () => {
  /* The planner's ranking got a way out of its top eight; this list was the same
     defect one page over and had no route to a ninth place at all -- not even the
     tooltip the planner used to have.

     Not hypothetical. No live relic drops ONLY at Spy -- the highest share is
     Meso V15 at 13 sources of 147 -- so a Spy node is outranked on every item and
     could not be seen here while its costing was being verified. The subject is
     chosen on the raw drop tables for that reason. */
  const { page, errors } = await open("/index.html");

  const subject = await page.evaluate((shown) => {
    const D = window.WFPRIME_DATA, R = D.relics || {};
    const on = new Set(shown);
    // the card on screen with the most distinct places behind it, so the fold
    // is real - and on screen, because the drawer is what is being opened
    let best = null;
    for (const it of D.items || []) {
      if (!on.has(it.id)) continue;
      const nodes = new Set();
      for (const p of it.parts || []) {
        for (const r of p.relics || []) {
          const rec = R[r.relic];
          if (!rec || rec.vaulted) continue;
          (rec.sources || []).forEach((s) => nodes.add(s.planet + "|" + s.node));
        }
      }
      if (!best || nodes.size > best.places) best = { id: it.id, name: it.name, places: nodes.size };
    }
    return best;
  }, await shownIds(page));
  assert.ok(subject && subject.places > 8,
            `no card on screen has more than eight places behind it ` +
            `(${JSON.stringify(subject)})`);

  await page.evaluate((id) => {
    document.querySelector(`[data-id="${id}"]`).click();
  }, subject.id);

  const rows = () => page.evaluate(() => [...document.querySelectorAll(".spots .spot")]
    .map((el) => el.querySelector(".spot-where").childNodes[0].textContent.trim()));

  const eight = await rows();
  assert.equal(eight.length, 8, "the drawer still opens on the top eight");

  const button = page.locator("#moreSpots");
  assert.equal(await button.count(), 1, "and offers a way past them");
  assert.equal(await button.getAttribute("aria-expanded"), "false");
  const label = (await button.innerText()).trim();
  assert.match(label, /^Show all \d+ places$/,
               `the control has to say how much is behind it, got "${label}"`);

  await button.click();
  const all = await rows();
  assert.ok(all.length > eight.length, "expanding has to show more");
  assert.equal(all.length, Number(label.match(/\d+/)[0]),
               "and exactly as many as it promised");
  assert.deepEqual(all.slice(0, 8), eight,
                   "the order must not change — this reveals the list, it does not re-rank it");
  assert.equal(await page.locator("#moreSpots").getAttribute("aria-expanded"), "true");

  // collapses again
  await page.locator("#moreSpots").click();
  assert.equal((await rows()).length, 8);

  /* Opening a DIFFERENT item starts folded again: eight is the answer to "where
     do I farm this", and carrying an expanded view across items would make the
     default stop meaning that. */
  await page.locator("#moreSpots").click();
  assert.equal((await rows()).length > 8, true, "expanded before switching item");
  const other = await page.evaluate((skip) => {
    const el = [...document.querySelectorAll("[data-id]")].find((c) => c.dataset.id !== skip);
    if (!el) return null;
    el.click();
    return el.dataset.id;
  }, subject.id);
  assert.ok(other, "no second item to open");
  const after = await page.locator(".spots .spot").count();
  assert.ok(after <= 8, `a freshly opened item must start folded, got ${after} rows`);

  assert.deepEqual(errors, []);
});

/* One file, two pages, one result. Until 2026-08-27 the collection view ended
   its import by retracting any tick the file's own parts did not account for and
   the planner kept it, so the same backup restored two different collections
   depending on which page you happened to be looking at. The file below is the
   shape that produced it, and it is reachable without hand-editing anything:
   tick a Prime, let a rebuild rename or add one of its parts, and the next
   backup written says both things. */
page_test("a self-contradictory backup restores the same way on both pages", async () => {
  const build = async (page) => page.evaluate(() => {
    const item = (window.WFPRIME_DATA.items || []).find((i) => (i.parts || []).length >= 2);
    const first = item.parts[0];
    return {
      id: item.id,
      partCount: item.parts.length,
      file: JSON.stringify({
        format: 3,
        exported: "2026-08-20T10:00:00.000Z",
        collected: [item.id],                                    // the claim
        parts: { [item.id]: { [first.name]: first.itemCount || 1 } },  // one of several
        wishlist: [], materials: [], filters: null, plan: {},
      }),
    };
  });

  const restore = async (url) => {
    const { page } = await open(url);
    const { id, file } = await build(page);
    await page.evaluate((text) => {
      document.querySelector("#dataBtn").click();
      document.querySelector("#dataArea").value = text;
      document.querySelector("#importBtn").click();
    }, file);
    await page.waitForTimeout(300);                    // before the reload at 700ms
    const message = await page.evaluate(() => document.querySelector("#dlgMsg").textContent);
    await page.waitForTimeout(1400);
    const stored = await page.evaluate(() => ({
      collected: JSON.parse(localStorage.getItem("wfprimes.collected.v1") || "[]"),
      parts: JSON.parse(localStorage.getItem("wfprimes.parts.v1") || "{}"),
    }));
    return { id, message, stored };
  };

  const collection = await restore("/index.html");
  const planner = await restore("/plan.html");

  assert.deepEqual(collection.stored.collected, [collection.id],
                   "the tick has to survive — a restore reproduces the file, it does not judge it");
  assert.deepEqual(planner.stored.collected, collection.stored.collected,
                   "and both pages have to agree about it, which is the whole point");
  assert.deepEqual(planner.stored.parts, collection.stored.parts);

  for (const [where, r] of [["collection", collection], ["planner", planner]]) {
    assert.match(r.message, /1 Prime is ticked but its parts are incomplete/,
                 `the ${where} page restored it silently, which is the other half of the bug`);
  }
  assert.equal(collection.message.includes("1 Prime is ticked but its parts are incomplete"),
               planner.message.includes("1 Prime is ticked but its parts are incomplete"),
               "and in the same words — two copies of a sentence are two sentences");
});

page_test("an event bounty says what a run costs, and only while it is running", async () => {
  /* Advanced Plague Star spends two event materials per run, which nothing on
     the row said — so a reader holding none could pick a run they cannot start.

     **Staged, never waited for.** Plague Star runs a fortnight a year and ends
     2026-09-23, so a test that read the real window would pass today and be
     meaningless by the time anyone read it. Both the window and the fee are
     planted, which makes the assertion about the gate rather than the date the
     suite happens to run on — the same reason the Baro tests plant `meta.baro`.

     Asked of the payload rather than of a named bounty: whichever event group
     the build actually carries will do, and which events exist is exactly what
     DE change. */
  const { page, errors } = await open("/plan.html");
  const group = await page.evaluate(() =>
    Object.keys((window.WFPRIME_DATA.meta.bounties || {}).events || {})[0] || null);
  assert.ok(group, "the payload carries no event bounty to stage");

  /* Every event row is rewritten, not just one. Plague Star is genuinely
     running while this is being written and genuinely carries a fee, so staging
     a single group left the real row in the same list saying the real thing —
     and the "not running" half passed for the wrong reason. Same trap the Baro
     staging names: clear the payload's own answer first, or it leaks in. */
  const plant = async (running) => {
    const now = Date.now();
    await page.addInitScript(([act, exp]) => {
      let held;
      Object.defineProperty(window, "WFPRIME_DATA", {
        configurable: true,
        get() { return held; },
        set(next) {
          const ev = next && next.meta && (next.meta.bounties || {}).events;
          Object.keys(ev || {}).forEach((g) => {
            ev[g].activation = act;
            ev[g].expiry = exp;
            ev[g].fee = ["Eidolon Phylaxis", "Infested Catalyst"];
          });
          held = next;
        },
      });
    }, [new Date(now - 3600e3).toISOString(),
        new Date(running ? now + 3600e3 : now - 60e3).toISOString()]);
    await page.reload({ waitUntil: "load" });
    await wishFarmable(page, 6);
    const more = page.locator("#moreNodes");
    if (await more.count()) await more.click();
    return {
      tips: await page.locator(".rot").evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-tip") || "").join("\n---\n")),
      rows: await page.locator("#planNodes .spot").evaluateAll((els, g) =>
        els.filter((e) => e.textContent.includes(g)).length, group),
    };
  };

  const live = await plant(true);
  assert.ok(live.rows > 0, `a running ${group} has to be on the list to say anything`);
  assert.match(live.tips, /Each run spends Eidolon Phylaxis and Infested Catalyst/,
               "a running event bounty has to say what starting it costs");

  /* The other half changed on 2026-09-24, when *Include event nodes* was
     retired. That switch used to keep an ended event's row on screen, so this
     asserted the row stayed and the fee went. With no switch, an event that is
     not running is not ranked at all - there is no run to price - so what is
     asserted now is that the row is gone, and with it any fee. */
  const over = await plant(false);
  assert.equal(over.rows, 0, `an ended ${group} must not be ranked, and has no switch to be`);
  assert.ok(!/Each run spends/.test(over.tips),
            "the price of a run nobody can start is not news");
  assert.deepEqual(errors, []);
});

page_test("a Prime Resurgence Prime gets a crack list, and is told why there is nowhere to run", async () => {
  /* A Resurgence relic is **vaulted by definition** — that is what being in
     Resurgence means — so `rec.vaulted` alone dropped all of them out of the
     plan, and putting one of these Primes on the farm list produced a planner
     with nothing whatever to say. Which reads as a broken page rather than a
     deliberate silence, and it was silent about exactly the Primes the
     collection view was busy badging as available.

     Both halves are asserted, because either alone is still wrong: *Where to go*
     must stay empty (these do not drop), and it must say so in terms that are
     true — the old fallback claimed "these relics drop, but nowhere you can
     reach", which names a problem the reader does not have. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const it = (window.WFPRIME_DATA.items || [])
      .find((i) => (i.flags || {}).resurgence && (i.relics || []).length);
    if (!it) return null;
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
    return it.name;
  });
  assert.ok(subject, "no Prime is in Resurgence in this build, so nothing to assert");
  await page.reload({ waitUntil: "load" });

  const rows = page.locator("#planRelics .relic-row");
  assert.ok(await rows.count() > 0,
            `${subject} is in Resurgence and its relics are buyable, so they must be crackable`);

  /* **Trade off first, and that is the point rather than a convenience.** Since
     2026-09-08 every wanted relic reaches this list, so a Resurgence Prime's
     own vaulted relics are here too and *"every row comes from Varzia"* is no
     longer true of the default view — it is true of the view this assertion is
     about. Unticking the box is how a test says which state it means
     (`CLAUDE.md`, *a page test must set the state it needs*), and it keeps the
     assertion exact instead of loosening it to "most rows". */
  await setCheck(page, "#p-trade", false);
  const varziaOnly = page.locator("#planRelics .relic-row");
  assert.ok(await varziaOnly.count() > 0, "unticking Trade must not empty her shelf");
  assert.equal(await page.locator("#planRelics .from-varzia").count(),
               await varziaOnly.count(),
               "with trade rows hidden every row comes from Varzia, and a row that " +
               "does not say so reads as a drop");
  await setCheck(page, "#p-trade", true);

  /* And it must be her shelf, not every relic that holds a part of a Prime she
     is offering. Those are different lists and the second was shipped as the
     first: 88 relics badged "from Varzia" against the six she was really
     selling, which sends the reader to Maroo's for a relic that is not there.

     The size is the assertion. A Prime Vault rotation is a handful of relics —
     six as this was written, and the tag carries between 8 and 28 rows across
     four refinements, so a couple of dozen is the ceiling. Anything past that
     means the shelf has stopped being read and the per-Prime guess is back. */
  const shelf = await page.evaluate(() =>
    Object.keys(window.WFPRIME_DATA.relics).filter((n) => window.WFPRIME_DATA.relics[n].resurgence));
  assert.ok(shelf.length > 0 && shelf.length <= 12,
            `Varzia stocks a rotation, not a catalogue — ${shelf.length} relics ` +
            `marked hers: ${shelf.join(", ")}`);


  assert.match(await page.locator("#planRelics .from-varzia").first().innerText(),
               /from Varzia/i, "the badge names where the relic comes from");

  /* **The empty case is conditional, and since 2026-09-24 the condition is the
     data, not a switch.** Until 2026-09-06 a Resurgence Prime produced an empty
     ranking whatever the options said. Half of that was right: ranking a place
     to run *these relics* would be invented, but ranking a place to farm the
     **Aya that buys them** is not — the owner's rule, where a targeted Aya is
     worth 100% because one Aya is one relic of your choosing.

     This reached the silence by switching *Count Aya drops* off. That switch was
     retired on 2026-09-24 and Aya is always counted, so the silence is now
     reached the only way left: a payload that carries no Aya at all, which is
     what a build without the Aya table would ship. Planted before load, the way
     the Baro tests plant `meta.baro`. The message, which is what this test was
     really protecting, is unchanged and still has to be true. */
  await page.addInitScript(() => {
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) { if (next) next.aya = []; held = next; },
    });
  });
  await page.reload({ waitUntil: "load" });
  assert.equal(await page.locator("#planNodes .spot").count(), 0,
               "with no Aya anywhere there is nothing here at all: these relics do not drop");
  const why = await page.locator("#planNodes .nowhere").innerText();
  assert.match(why, /Prime Resurgence/,
               `the reader has to be told why: ${why}`);
  assert.ok(!/relics drop, but nowhere you can reach/.test(why),
            "they do not drop at all — that message is true of a different situation");
  assert.deepEqual(errors, []);
});

page_test("a minute saved for a mission type off the list stops costing the list", async () => {
  /* Measured on the served page 2026-09-05 and fixed 2026-09-08. `opts.minutes`
     is keyed by mission type and survives whatever the panel renders, which is
     the owner's rule — *the row disappearing shouldn't discard the number*. What
     was wrong is that it went on being **used** while invisible: `effort()` read
     every saved key, so one value for a type with nothing ranked flipped the
     whole list to per-minute and became the assumed cost of every visible type.

     `Caches` is the subject because the *Caches* switch is the one left that
     takes a mission type off the list, and it is a control the reader owns - so
     the "not on the list" state is reachable without inventing a mission type.
     This was `Skirmish` under *Include Railjack* until 2026-09-24, when Railjack
     became always ranked.

     The farm list is chosen for it from the payload: Primes with a `Caches`
     route, every one of whose live relics ALSO drops somewhere that is not a
     cache. A relic that drops only in caches is forced onto the list whatever
     the switch says, which would make the "off" state unreachable. Asserted off
     the page too: if Caches ever ranks with the switch off, this says so. */
  const { page, errors } = await open("/plan.html");
  const subjects = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const live = (r) => D.relics[r] && !D.relics[r].vaulted;
    const srcs = (r) => (D.relics[r].sources || []).filter((s) => !s.access);
    const ok = (D.items || []).filter((it) => {
      const rel = (it.relics || []).filter(live);
      return rel.length &&
        rel.some((r) => srcs(r).some((s) => s.mode === "Caches")) &&
        rel.every((r) => srcs(r).some((s) => s.mode !== "Caches" && !/^Event:/.test(s.planet || "")));
    }).slice(0, 3).map((it) => it.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ok));
    const p = JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}");
    p.caches = true; p.minutes = {};
    localStorage.setItem("wfprimes.plan.v1", JSON.stringify(p));
    return ok;
  });
  assert.ok(subjects.length > 0,
            "no Prime has a cache route alongside other routes - pick another way to " +
            "reach the off-the-list state, do not delete the check");
  await page.reload({ waitUntil: "load" });

  const modeRows = () => page.evaluate(() =>
    [...document.querySelectorAll("#effortRows .effort-row .em-name")].map((e) => e.textContent));
  const state = () => page.evaluate(() => ({
    heading: document.querySelector("#p-sort").selectedOptions[0].textContent.trim(),
    note: (document.querySelector("#effortState") || {}).textContent || "",
    clearOffered: !(document.querySelector("#effortClear") || {}).hidden,
    rowsWithValue: [...document.querySelectorAll("#effortRows .effort-row input")]
      .filter((i) => i.value !== "").length,
  }));

  await page.locator(".advanced > summary").click();
  assert.ok((await modeRows()).includes("Caches"),
            "with Caches counted, Caches has to be one of the rows — otherwise there " +
            "is no way to reach the state this test is about");

  // give it a number, then take away the switch that puts it on the list
  await page.evaluate(() => {
    const p = JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}");
    p.minutes = { Caches: 9 }; p.caches = false;
    localStorage.setItem("wfprimes.plan.v1", JSON.stringify(p));
  });
  await page.reload({ waitUntil: "load" });
  await page.locator(".advanced > summary").click();

  const rows = await modeRows();
  assert.ok(rows.length > 0, "there still has to be a form to look at");
  assert.ok(!rows.includes("Caches"), "Caches on Ignore takes Caches off the list");

  const after = await state();
  assert.equal(after.rowsWithValue, 0, "nothing on screen carries a number");
  assert.match(after.heading, /per reward/,
               "so the ranking must stay on reward count — a value nobody can see " +
               "must not decide the basis of the whole list");
  assert.doesNotMatch(after.note, /\d+ set/,
                      `and the note must not count it: ${after.note}`);
  /* The escape hatch is deliberately NOT filtered: the value is inert now, but
     it is still in the reader's saved options and something has to be able to
     remove it. */
  assert.ok(after.clearOffered, "clear all still has to reach a value the rows cannot");

  // and it is kept, not discarded — the owner's rule — so it counts again
  assert.deepEqual(await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.plan.v1")).minutes), { Caches: 9 },
    "the number survives; it is only stopped from counting while it is off the list");
  await setCheck(page, "#p-caches", true);
  const back = await state();
  assert.match(back.heading, /per minute/, "and it counts again the moment Caches returns");
  assert.deepEqual(errors, []);
});

page_test("a relic on sale is never described as one you have to trade for", async () => {
  /* Owner-reported 2026-09-06 from the deployed site. `noNodes` tested
     `every(resurgence)` before `every(vaulted)`, which was the right test while
     Varzia was the only counter in the game. Baro's relic arrived on 2026-09-04
     and his relics are `vaulted` and **not** `resurgence`, so one of them failed
     the first branch and dropped the whole plan into the second — which told a
     reader holding a Baro relic and a Varzia relic to go and **trade** for two
     things that were both on sale that afternoon, with `FROM BARO` and
     `FROM VARZIA` badges rendered two inches away.

     Everything here is staged rather than read live: Baro is on the relay two
     days a fortnight and his real window expires while this is being written,
     so a test that waited for him would pass today and hang tomorrow. The
     subjects are still chosen by a payload property — non-farmable Primes with
     exactly ONE relic, so the whole plan is that relic and the branch under test
     is the one that fires.

     The payload's Aya is emptied throughout. With Aya present, a Varzia relic on
     the list generates Aya nodes (see the test below), and `noNodes` is not
     reached at all — which is correct, and not what this test is about. This
     switched *Count Aya drops* off until that switch was retired on
     2026-09-24; Aya is always counted now, so the staging does it instead. */
  const { page } = await open("/plan.html");
  const picked = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const solo = (D.items || []).filter((i) =>
      (i.relics || []).length === 1 && !(i.flags || {}).farmable);
    return solo.length >= 2
      ? { baroItem: solo[0].id, baroRelic: solo[0].relics[0],
          shelfItem: solo[1].id, shelfRelic: solo[1].relics[0],
          names: [solo[0].name, solo[1].name] }
      : null;
  });
  assert.ok(picked, "need two non-farmable Primes with a single relic each to stage");

  /* One relic on Baro's counter, one on Varzia's shelf, every other flag of
     either kind cleared so the real rotation cannot leak into the scenario.
     Same shape as the two Baro stagings above — a third copy, which is worth
     folding into a helper the next time one of these is written. */
  await page.addInitScript(([bRelic, sRelic]) => {
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) {
        if (next && next.relics) {
          Object.keys(next.relics).forEach((n) => {
            next.relics[n].baro = false; next.relics[n].resurgence = false;
          });
          if (next.relics[bRelic]) next.relics[bRelic].baro = true;
          if (next.relics[sRelic]) next.relics[sRelic].resurgence = true;
        }
        if (next) next.aya = [];   // see the comment above: no Aya, so noNodes is reached
        if (next && next.meta) {
          /* Read per load rather than baked in, so the "he has left" case needs
             no second `addInitScript`. Wrapping the property a second time was
             the first attempt and it corrupted the payload outright — the page
             fell through to a branch about quest sources, which is a fault in
             the staging wearing the costume of a fault in the code. */
          let exp = "2099-01-01T00:00:00.000Z";
          try { exp = localStorage.getItem("__baroExpiry") || exp; } catch (e) { /* private mode */ }
          next.meta.baro = { activation: "2000-01-01T00:00:00.000Z", expiry: exp,
                             node: "EarthHUB", character: "Baro'Ki Teel" };
        }
        held = next;
      },
    });
  }, [picked.baroRelic, picked.shelfRelic]);

  const plan = async (ids) => {
    await page.evaluate((v) =>
      localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(v)), ids);
    await page.reload({ waitUntil: "load" });
    assert.equal(await page.locator("#planNodes .spot").count(), 0,
                 "these relics do not drop, so there must be nothing ranked");
    return page.locator("#planNodes .nowhere").innerText();
  };

  // Baro alone: his relic is on the counter now, so it is bought, not traded.
  const baroOnly = await plan([picked.baroItem]);
  /* Asserted on `no other route`, which is the trade-only branch's own
     fingerprint, rather than on the words "traded for" — the new wording says
     "none of them has to be traded for", which contains the phrase while
     denying it. The first version of this test matched the denial and failed
     against a correct message. */
  assert.ok(!/no other route/i.test(baroOnly),
            `a relic on Baro's counter is not one you have to trade for: ${baroOnly}`);
  assert.match(baroOnly, /Baro/, `and he has to be named: ${baroOnly}`);
  assert.match(baroOnly, /Ducat/i, `with the currency, which is farmed: ${baroOnly}`);

  /* The reported case: one of each. This is the combination that had no branch
     of its own — `every(resurgence)` failed on Baro's relic and sent it to the
     trade-only wording. */
  const both = await plan([picked.baroItem, picked.shelfItem]);
  assert.ok(!/no other route/i.test(both),
            `neither of these has to be traded for: ${both}`);
  assert.match(both, /Baro/, `Baro holds one of them: ${both}`);
  assert.match(both, /Varzia/, `Varzia holds the other: ${both}`);

  /* And the wording still reverts on its own when he leaves — `isBaro` reads
     the page's clock, not the build, so this needs no rebuild to become true
     again. Expire him and the same list is trade-only, correctly. */
  await page.evaluate(() =>
    localStorage.setItem("__baroExpiry", "2000-01-02T00:00:00.000Z"));
  const gone = await plan([picked.baroItem]);
  assert.ok(!/Baro/.test(gone),
            `once he has left, nothing may send the reader to look for him: ${gone}`);

  /* **And what it says instead has to be true, which took a second fix.**
     This asserted `no other route` when it was first written, failed, and that
     failure is how a third defect was found: `wantedIndex` counted
     `flags.baro` — the wiki's *"he sometimes sells this Prime"* marker — as a
     route, so once he left, the item was not stranded, its relics were filtered
     out of `relicPlan` entirely, `rp` was empty, both buyable branches were
     skipped, and the page fell through to "These relics drop, but nowhere you
     can reach" about a relic with `sourceCount: 0`.

     `flags.baro` came out of that condition on 2026-09-08 — `buyable` already
     asks the live question through `isBaro` — so the assertion this test wanted
     in the first place is the one it makes now. */
  assert.match(gone, /no other route/i,
               `once he has left, his relic really is trade-only: ${gone}`);
  assert.ok(!/relics drop/i.test(gone),
            `and it must not claim they drop — this one has no sources at all: ${gone}`);

  /* The crack list is the half the reader actually uses, and it was empty for
     the whole fortnight he is away. It has to have the relic back. */
  assert.ok(await page.locator("#planRelics .relic-row").count() > 0,
            "a stranded Prime's relics are shown to trade for, not filtered to nothing");
});

page_test("a relic on Varzia's shelf makes the Aya somewhere to go, not just a bonus", async () => {
  /* Reported by the owner 2026-09-06 from the deployed site: seven parts still
     needed, two relics that could supply them, and **0 places to run** — while
     one of those relics was on Varzia's shelf and Aya buys any relic she is
     selling.

     The rule this pins is the owner's own, and `plan.js` had it written down
     above the valuation before it was enforced below it: a relic on your farm
     list is worth 100%; Aya while you are targeting Resurgence is worth 100%
     too, "so it is the same thing"; Aya when you are not is worth 30% and is a
     bonus rather than a destination. The 100% half was computed and then
     discarded by an unconditional `if (!n) return`.

     The subject is chosen from the payload, never from the code under test: a
     Prime with **no farmable relic at all** — so the relic walk can find
     nothing and any node on screen must have come from the Aya — at least one
     of whose relics Varzia is selling today, which is what makes it targeted. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const shelf = new Set(Object.keys(D.relics).filter((n) => D.relics[n].resurgence));
    const it = (D.items || []).find((i) =>
      !(i.flags || {}).farmable && (i.relics || []).some((r) => shelf.has(r)));
    if (!it) return null;
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
    return it.name;
  });
  /* Asserted rather than skipped. Varzia's rotations are contiguous — DE publish
     Activation and Expiry back to back — so a build with an empty shelf is a
     build that failed to read one. */
  assert.ok(subject, "Varzia always stocks a rotation, so there is always a subject");
  await page.reload({ waitUntil: "load" });

  const spots = page.locator("#planNodes .spot");
  assert.ok(await spots.count() > 0,
            `${subject} has no farmable relic and one of its relics is on the shelf, ` +
            `so the Aya that buys it is somewhere to go`);

  /* Every row here has to be an Aya row, because nothing else could have put
     one on screen — and each has to say so, or the reader is being sent
     somewhere with no stated reason. */
  const chips = await page.evaluate(() =>
    [...document.querySelectorAll("#planNodes .spot")].map((el) => ({
      aya: !!el.querySelector(".aya"),
      count: (el.querySelector(".relic-count") || {}).textContent || "",
      meta: el.querySelector(".spot-meta").textContent.replace(/\s+/g, " ").trim(),
    })));
  assert.ok(chips.every((c) => c.aya),
            "a row that exists only because of the Aya must carry the aya chip");
  /* The defect this replaced: a node with nothing on your list dropping there
     rendered `0 relics` over an empty tooltip. It says nothing now, because
     `runTag` and the `aya` chip already say it twice between them. */
  assert.ok(chips.every((c) => !/\d+ relics?/.test(c.count)),
            `a node with no wanted relic must not count them: ` +
            chips.map((c) => c.count).join(" | "));
  assert.ok(chips.some((c) => /aya only/i.test(c.meta)),
            `runTag has to say the rotations pay Aya and no relic: ` +
            chips.map((c) => c.meta).join(" | "));

  /* And the Aya is what makes the difference — with none in the payload, the
     same list has nowhere to send you. This is the half that proves the rows
     above came from the Aya rather than from anything else. It switched *Count
     Aya drops* off until that switch was retired on 2026-09-24, so the payload's
     Aya is emptied instead, before load. */
  await page.addInitScript(() => {
    let held;
    Object.defineProperty(window, "WFPRIME_DATA", {
      configurable: true,
      get() { return held; },
      set(next) { if (next) next.aya = []; held = next; },
    });
  });
  await page.reload({ waitUntil: "load" });
  assert.equal(await spots.count(), 0,
               "with no Aya anywhere, a Resurgence-only list has nowhere to go");
  assert.deepEqual(errors, []);
});

page_test("a relic you have to go and buy sorts below every relic you can farm", async () => {
  /* Owner's call, 2026-08-27. Ranked purely on openings per part cleared, a
     Varzia relic with a good ratio sat above relics the reader could go and get
     this evening — which reads as advice to go shopping. They are not the same
     kind of errand: a dropping relic costs a mission you were going to run
     anyway, a Resurgence one costs Aya and a trip to Maroo's, and a trade-only
     one costs finding another player. The ratio still orders within each group,
     so nothing is lost; the groups simply no longer interleave.

     Both kinds have to be on screen at once or there is nothing to sort, so the
     farm list is everything with a live relic plus everything in Resurgence. */
  const { page, errors } = await open("/plan.html");
  const wanted = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const ids = D.items.filter((i) => (i.flags || {}).resurgence ||
                                      (i.farmableRelics || []).length).map((i) => i.id);
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify(ids));
    return ids.length;
  });
  assert.ok(wanted > 0, "nothing to want, so nothing to rank");
  await page.reload({ waitUntil: "load" });

  /* Read off the badge each row carries rather than recomputed here — the badge
     is what tells the reader which errand this is, so it is the right thing to
     be ordering by. */
  const kinds = await page.evaluate(() => [...document.querySelectorAll("#planRelics .relic-row")]
    .map((el) => (el.querySelector(".from-varzia") ? "varzia"
                : el.querySelector(".from-trade") ? "trade" : "farm")));
  assert.ok(kinds.includes("farm"), `no farmable relic on screen: ${kinds.join(",")}`);
  assert.ok(kinds.includes("varzia"), `no Varzia relic on screen: ${kinds.join(",")}`);
  assert.ok(kinds.lastIndexOf("farm") < kinds.indexOf("varzia"),
            `every farmable relic must come before the first Varzia one — got ` +
            kinds.join(","));
  if (kinds.includes("trade")) {
    assert.ok(kinds.lastIndexOf("varzia") < kinds.indexOf("trade"),
              "and trade-only is further from farmable still, so it sorts last");
  }
  assert.deepEqual(errors, []);
});

page_test("a Prime with no way in still gets the relics to trade for, and the refinement", async () => {
  /* The subject is a Prime with no way in - vaulted, no Baro or quest route,
     every relic vaulted - asked of the payload by `noWayIn`; it was Ash Prime by
     name until DE unvaulted it. Before 2026-08-27 the planner answered that
     with an empty page.

     *"Which relics do I need to trade for, and what do I refine them to"* is a
     real question with a real answer, and the refinement beside each row is the
     part that makes it worth showing — it is the one thing still to decide, and
     it is the same advice the row would carry if the relic were dropping.

     No switch turns this on, deliberately. The condition is "this Prime has no
     other route", which the page can work out; a checkbox would ask the reader
     to tell it something it already knows. */
  const { page, errors } = await open("/plan.html");
  const subject = await noWayIn(page);
  await page.evaluate((id) =>
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([id])), subject.id);
  await page.reload({ waitUntil: "load" });

  const rows = page.locator("#planRelics .relic-row");
  const n = await rows.count();
  assert.ok(n > 0, `${subject.name} is trade-only, which is an answer rather than a blank`);
  assert.equal(await page.locator("#planRelics .from-trade").count(), n,
               "every row is trade-only here, and one that does not say so reads as a drop");
  assert.ok(await rows.first().locator(".advice").count() > 0,
            "the refinement is the point of showing the row at all");

  assert.equal(await page.locator("#planNodes .spot").count(), 0,
               "nothing drops, so ranking somewhere to run would be invented");
  const why = await page.locator("#planNodes .nowhere").innerText();
  assert.match(why, /vaulted/, `the reader has to be told why: ${why}`);
  assert.ok(!/relics drop, but nowhere you can reach/.test(why),
            "they do not drop — that message belongs to a different situation");
  assert.deepEqual(errors, []);
});

page_test("the planner's search marks parts collected, and adds no Primes", async () => {
  /* The box used to add a Prime to the farm list. On 2026-09-02 the owner had
     it replaced outright: it searches parts now and ticking one records that
     you have it. Adding a Prime is the collection page's job — every card and
     every drawer has the control — so nothing is stranded by the swap.

     Four decisions are pinned here, because each was a fork with a defensible
     alternative and each would look like a bug to someone who picked the other:
     parts only, newest first, owned last, and a tick that does NOT touch the
     farm list. */
  const { page, errors } = await open("/plan.html");
  const search = async (q) => {
    await page.fill("#addSearch", q);
    await page.waitForTimeout(150);
    return page.evaluate(() =>
      [...document.querySelectorAll("#addResults .add-hit")].map((b) => ({
        text: b.innerText.replace(/\s+/g, " ").trim(),
        part: b.dataset.part || null,
        has: b.classList.contains("has"),
      })));
  };

  /* A part name on its own is refused, because it is not a search: measured on
     this payload, `Neuroptics` is on 50 Primes and `Blueprint` on 160, and
     fifty near-identical rows differing only in a name the reader has not typed
     is the shape most likely to get the wrong part ticked.

     Asserted through the *rule* rather than a word list — the query must span
     no more than the list can show — so a part type DE invent later is covered
     without anyone maintaining anything. */
  const tooBroad = await search("neuroptics");
  assert.equal(tooBroad.length, 0, "a bare part name must not return rows");
  const refusal = await page.locator("#addResults .add-none").innerText();
  assert.match(refusal, /different Primes/,
               `it must say why and what to do, got: ${refusal}`);
  // and still refused when qualified only by another generic word
  assert.equal((await search("prime neuroptics")).length, 0,
               "'prime' narrows nothing — it is on every item in the payload");

  const hits = await search("ash neuro");
  assert.ok(hits.length, "naming the Prime must find its part");
  assert.equal(hits.filter((h) => !h.part).length, 0,
               "every result is a part — a Prime among them would put 'wish for "
               + "this' beside 'I own this', and they look identical");

  /* Newest first, checked on a query that spans several Primes — a one-Prime
     query would order one date against itself and assert nothing. The subject
     is asked of the payload: a part word narrow enough to be allowed through
     but shared by more than one Prime. */
  const spread = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const byWord = new Map();
    for (const it of D.items) {
      for (const p of it.parts || []) {
        for (const w of (p.name || "").toLowerCase().split(/\s+/)) {
          if (!byWord.has(w)) byWord.set(w, new Set());
          byWord.get(w).add(it.id);
        }
      }
    }
    for (const [w, ids] of byWord) if (ids.size > 1 && ids.size <= 10) return w;
    return null;
  });
  assert.ok(spread, "no part word spans 2-10 Primes — the ordering is untestable");
  const many = await search(spread);
  assert.ok(many.length > 1, `'${spread}' must return several rows to order`);
  const dates = await page.evaluate((names) => {
    const D = window.WFPRIME_DATA;
    return names.map((n) => {
      const it = D.items.find((x) => n.startsWith(x.name));
      return it ? (it.releaseDate || "") : "";
    });
  }, many.map((h) => h.text));
  const dated = dates.filter(Boolean);
  assert.ok(new Set(dated).size > 1, "all one date — the ordering is untestable");
  assert.deepEqual(dated, [...dated].sort().reverse(),
                   `results must run newest first, got ${JSON.stringify(dated)}`);

  /* A tick records the part and leaves the farm list alone — you can get a drop
     you were not chasing, and adding the Prime would silently reorder the whole
     page off one click. */
  const wishBefore = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]").length);
  await page.click("#addResults .add-hit");
  await page.waitForTimeout(200);
  const wishAfter = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("wfprimes.wishlist.v1") || "[]").length);
  assert.equal(wishAfter, wishBefore, "ticking a part must not add its Prime");

  const note = await page.locator("#addResults .add-said").innerText();
  assert.match(note, /not on your farm list/i,
               "a tick with no visible effect reads as a tick that failed, so "
               + "the untracked case has to say so");

  /* Owned sorts last and says so on the row, because sort order alone is
     invisible once the list is scrolled. */
  const ticked = note.split(":")[0].trim();
  const again = await search(ticked.toLowerCase());
  assert.ok(again.length, "the part it just ticked must still be findable");
  assert.ok(again[0].has, `${ticked} is owned now, so its row must be marked`);

  /* 53 parts need more than one, and a tick adds one rather than completing it.
     The subject is found in the payload on that property, never named. */
  const multi = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    for (const it of D.items) {
      for (const p of it.parts || []) {
        if ((p.itemCount || 1) > 1) return `${it.name} ${p.name}`;
      }
    }
    return null;
  });
  assert.ok(multi, "no part needs more than one — pick another property");
  const before = await search(multi.toLowerCase());
  assert.match(before[0].text, /0\/2|0\/\d/, `expected a count, got ${before[0].text}`);
  await page.click("#addResults .add-hit");
  await page.waitForTimeout(200);
  const mid = await page.locator("#addResults .add-hit").first().innerText();
  assert.match(mid.replace(/\s+/g, " "), /1\/\d/,
               `one tick adds one, it does not complete: got ${mid}`);
  assert.deepEqual(errors, []);
});

page_test("the crack list holds every relic you want, and Trade decides which are shown", async () => {
  /* **This test has now covered three behaviours, and the last is the owner's
     question rather than a defect.** A Prime you can farm, some of whose relics
     are vaulted, used to have those relics dropped from the crack list in
     silence; 2026-09-02 added a count saying how many; and on 2026-09-08 the
     owner asked *"isn't everything vaulted tradeable as well? why would
     tradeable exclude relics?"* — which it does not. `isTrade` is a fact about
     the relic and never asks which Prime wanted it, so the *Trade* checkbox was
     always the right control for these rows; a filter upstream simply threw
     them away before it could see them.

     So the count is gone and the rows are here. The subject is still chosen
     from the payload on that exact property, and both counts are derived from
     it — this asserts the page against the data, not against itself. */
  const { page, errors } = await open("/plan.html");
  const subject = await page.evaluate(() => {
    const D = window.WFPRIME_DATA;
    const it = D.items.find((x) => {
      if (!(x.farmableRelics || []).length) return false;
      const all = [...new Set((x.parts || []).flatMap(
        (p) => (p.relics || []).map((r) => r.relic)))];
      return all.some((n) => D.relics[n] && D.relics[n].vaulted && !D.relics[n].resurgence)
        && all.some((n) => D.relics[n] && (!D.relics[n].vaulted || D.relics[n].resurgence));
    });
    if (!it) return null;
    const all = [...new Set((it.parts || []).flatMap(
      (p) => (p.relics || []).map((r) => r.relic)))];
    localStorage.setItem("wfprimes.wishlist.v1", JSON.stringify([it.id]));
    return {
      name: it.name,
      vaulted: all.filter((n) => D.relics[n] && D.relics[n].vaulted
                                 && !D.relics[n].resurgence).length,
      live: all.filter((n) => D.relics[n] && (!D.relics[n].vaulted
                                              || D.relics[n].resurgence)).length,
    };
  });
  assert.ok(subject, "no farmable Prime has a mix of live and vaulted relics");
  await page.reload({ waitUntil: "load" });

  /* **Both states, because the whole change is that there are two.** With
     *Trade* ticked — the default — every relic holding a part you want is here,
     live and vaulted alike. Untick it and the list is what it used to be. */
  const rows = await page.locator("#planRelics .relic-row").count();
  assert.equal(rows, subject.live + subject.vaulted,
               `${subject.name} wants ${subject.live} live and ${subject.vaulted} ` +
               `vaulted relics, and all of them belong in the list now`);
  assert.equal(await page.locator("#planRelics .relic-row .from-trade").count(),
               subject.vaulted,
               "and the vaulted ones have to say they are trade rows, or they read as drops");

  await setCheck(page, "#p-trade", false);
  assert.equal(await page.locator("#planRelics .relic-row").count(), subject.live,
               "unticking Trade leaves exactly the relics you can obtain — which is " +
               "the view this list had before the trade rows were let in");

  /* The note that used to stand here — "5 more relics are vaulted and not
     shown" — is gone, and its absence is asserted rather than assumed. It
     described a list nobody could reach; the rows are reachable now, so a
     sentence counting them would be counting what is on screen. */
  await setCheck(page, "#p-trade", true);
  assert.equal(await page.locator("#planRelics .hint").count(), 0,
               "nothing is hidden by a filter any more, so nothing may claim it is");
  assert.deepEqual(errors, []);
});

page_test("the drawer hides vaulted relics by default, and says so rather than showing nothing", async () => {
  /* Changed 2026-08-27: the drawer's question is "where do I farm this part",
     and a vaulted relic cannot be farmed, so listing them first buries the few
     you can actually go and get. Safe to default on only because the empty case
     answers itself — which is what this asserts, because a silently empty part
     is the failure this default could otherwise introduce. */
  const { page, errors } = await open("/index.html");
  /* *Vaulted* is a sidebar default and `#showVaulted` is a drawer default, and
     this test is about the second one. So the first is switched on outright —
     the subject, a Prime with no way in chosen from the cards on screen, has to
     be shown before its drawer can be opened — and `#showVaulted` is
     deliberately left exactly as it ships, because it is what is being
     asserted. A test about a default is the one kind that should fail when that
     default moves; that is its whole job. */
  await setCheck(page, "#f-vaulted", true);
  const subject = await noWayIn(page, await shownIds(page));
  await page.locator(`[data-id="${subject.id}"]`).click();
  assert.equal(await page.locator("#showVaulted").isChecked(), false,
               "the default moved, and a saved choice still wins over it");
  const note = await page.locator("#drawerBody .relic-none").first().innerText();
  assert.match(note, /vaulted/i,
               "every relic here is vaulted, so the part must say so rather than look empty");
  assert.match(note, /Vaulted relics/,
               "and name the switch that would show them");
  assert.deepEqual(errors, []);
});

// ── the single-file build ──────────────────────────────────────────────────
//
// `dist/warframe-prime-hunter.html` is the artefact strangers download, and
// until 2026-08-27 nothing anywhere drove it: these tests served the two pages,
// and test_build.py read the built file as text. Six defects were living in
// that gap, none of them reachable on either page alone, because the single
// file is both pages in one document - so every shared wiring call happened
// twice and every id below the header existed twice.
//
// Each test below is one of those six. They are cheap, and any one of them
// would have caught the lot on the day it appeared.

const BUNDLE = path.join(ROOT, "dist", "warframe-prime-hunter.html");
const bundleWhy = why
  || (fs.existsSync(BUNDLE) ? null : "no single-file build yet (run tools/bundle.py)");
const bundle_test = (name, fn) =>
  (bundleWhy ? test(name, { skip: bundleWhy }, fn) : test(name, runClean(fn)));

async function openBundle(options) {
  const page = await (await newProfile(options)).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  // Same rule as `open`: the standalone runs the same `shared.js` and polls the
  // same live feed, so it must not reach the real internet either.
  await page.route(LIVE_FEED_GLOB, liveFeedAgrees);
  await page.goto(origin + "/dist/warframe-prime-hunter.html", { waitUntil: "load" });
  return { page, errors };
}

/* The standalone is one file with no `data/` beside it, so the ten-minute
   fissure refresh has nothing to fetch and is caught and ignored - the
   documented behaviour, and the same safe direction the list already fails in.
   Served out of `dist/` that shows up as a 404 on the console, which is not an
   error these tests should fail on. */
const realErrors = (errors) =>
  errors.filter((e) => !/fissures\.json|Failed to load resource/.test(e));

const toTab = (page, view) => page.evaluate((v) => {
  const tab = [...document.querySelectorAll(".viewtab[data-view]")]
    .find((t) => t.getAttribute("data-view") === v);
  if (!tab) throw new Error("no tab for " + v);
  tab.click();
}, view);

bundle_test("the standalone's rank stepper moves one rank a press, not two", async () => {
  const { page, errors } = await openBundle();
  await page.evaluate(() => localStorage.setItem("wfprimes.plan.v1", JSON.stringify({ mastery: 10 })));
  await page.reload({ waitUntil: "load" });

  const rank = () => page.evaluate(() =>
    (JSON.parse(localStorage.getItem("wfprimes.plan.v1") || "{}") || {}).mastery);

  assert.equal(await rank(), 10, "the seeded rank has to be the one on screen");
  await page.locator("#mrUp").click();
  assert.equal(await rank(), 11,
               "two listeners on #mrUp stepped twice, and the rank derives the Void Trace cap");
  await page.locator("#mrDown").click();
  assert.equal(await rank(), 10, "and back down by one, for the same reason");
  assert.deepEqual(realErrors(errors), []);
});

bundle_test("one press of Download backup in the standalone saves one file", async () => {
  const { page, errors } = await openBundle({ acceptDownloads: true });
  const saved = [];
  page.on("download", (d) => saved.push(d.suggestedFilename()));

  await page.locator("#dataBtn").click();
  await page.locator("#downloadBtn").click();
  await page.waitForTimeout(1500);

  assert.equal(saved.length, 1,
               `one press must write one file, got ${saved.length}: ${JSON.stringify(saved)}`);
  assert.match(saved[0], /^prime-hunter-backup-\d{4}-\d{2}-\d{2}\.json$/);
  assert.deepEqual(realErrors(errors), []);
});

bundle_test("the standalone's licence footer and backup dialog reach both tabs", async () => {
  const { page, errors } = await openBundle();

  /* Both used to sit inside the collection's half of the document. The footer
     was filled twice and both times in that half, so the planner tab carried an
     empty one - and it is the footer that holds the licence and the Content
     Policy attribution. The dialog was worse: opened from the planner tab it
     was a modal inside a `display:none` ancestor, so it rendered at 0x0 while
     making the rest of the page inert. */
  for (const view of ["collection", "planner"]) {
    await toTab(page, view);
    const seen = await page.evaluate(() => {
      const foot = document.querySelector("#siteFoot");
      document.querySelector("#dataBtn").click();
      const dlg = document.querySelector("#dataDlg");
      const box = dlg.getBoundingClientRect();
      const out = {
        footChars: foot.textContent.trim().length,
        licence: /Content Policy/.test(foot.textContent),
        dlgOpen: dlg.open,
        dlgOnScreen: box.width > 0 && box.height > 0,
        payload: document.querySelector("#dataArea").value.length,
      };
      dlg.close();
      return out;
    });
    assert.ok(seen.footChars > 100, `the ${view} tab has an empty footer`);
    assert.ok(seen.licence, `the ${view} tab's footer does not carry the Content Policy notice`);
    assert.ok(seen.dlgOpen && seen.dlgOnScreen,
              `the backup dialog does not render on the ${view} tab`);
    assert.ok(seen.payload > 50, `the ${view} tab's backup box is empty`);
  }
  assert.deepEqual(realErrors(errors), []);
});

bundle_test("the standalone polls the fissure list once, not once per view", async () => {
  hits.length = 0;
  const { page, errors } = await openBundle();
  await page.waitForTimeout(600);
  const polls = hits.filter((h) => h.endsWith("fissures.json")).length;
  assert.equal(polls, 1,
               `both pages' scripts call watchFissures, so this counts pollers, not pages — got ${polls}`);
  assert.deepEqual(realErrors(errors), []);
});

bundle_test("one page owns the backup dialog, and the other leaves it alone", async () => {
  const { page } = await openBundle();
  assert.equal(await page.evaluate(() => document.querySelector("#dataDlg").dataset.wired),
               "collection",
               "app.js runs first in the bundle, so it claims the dialog");

  const { page: plan } = await open("/plan.html");
  assert.equal(await plan.evaluate(() => document.querySelector("#dataDlg").dataset.wired),
               "planner",
               "and on its own page the planner still wires its own dialog");
});
