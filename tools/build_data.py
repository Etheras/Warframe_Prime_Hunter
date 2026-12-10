#!/usr/bin/env python3
"""
Warframe Prime Hunter data builder.

Pulls the Prime catalogue from the WARFRAME Wiki, enriches it with item data
from the WarframeStat API, joins in the official drop tables, and writes a
single payload the static site loads with no server and no build step.

Drop data comes from Digital Extremes' own drop table first, with the
community mirror as an automatic fallback. New Primes are picked up from DE's
Public Export, so an item can appear here before the wiki has been edited.

Outputs:
    data/prime-data.js    -> window.WFPRIME_DATA = {...}   (used by the site)
    data/prime-data.json  -> same payload, for anything else

Usage:
    python tools/build_data.py               # normal refresh
    python tools/build_data.py --if-changed  # rebuild only if upstream moved
    python tools/build_data.py --check       # report staleness, write nothing
    python tools/build_data.py --offline     # rebuild from the HTTP cache only
    python tools/build_data.py --source mirror   # skip the official drop table
    python tools/build_data.py --verbose     # show join diagnostics

Standard library only - this machine has no Node/npm, so there is nothing to
install, and nothing here needs an LLM: every source is JSON or a regularly
structured HTML table, so a scheduled task can keep the site current unattended.
"""


from __future__ import annotations

import argparse
import collections
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# The build was one 1200-line file doing three jobs. It now orchestrates four
# modules that each do one:
#   sources    network, HTTP cache, freshness, the warm/cold STALE/MISSING policy
#   catalogue  the wiki Prime page - the only editorial source
#   relics     joining drop tables into relic contents and relic sources
#   artwork    optional local copies of item images (--with-images)
#   limits     what a remote source is allowed to cost, and the caps enforcing it
import artwork                                            # noqa: E402
import catalogue                                          # noqa: E402
import limits                                             # noqa: E402
import market                                             # noqa: E402
import official                                           # noqa: E402
import relics as relicmod                                 # noqa: E402
import sources                                            # noqa: E402
from sources import (CACHE_DIR, DATA_DIR, DROPS, EXPORT_INDEX,       # noqa: E402
                     DROP_FILES, EXPORT_INDEX_HOSTS, EXPORT_MANIFEST, EXPORT_OPTIONAL,
                     EXPORT_WANTED,
                     DE_TEXTURES, FISSURES, IMG_CDN,
                     ITEMS_API, MISSING, OFFICIAL_DROPTABLES, ROOT, STALE, STALE_AGE, UA,
                     SYNDICATE_MISSIONS, VAULT_TRADER, VOID_TRADER,
                     WORLD_EVENTS, WORLDSTATE, WIKI_RAW,
                     fetch, fetch_json, head, load_state, log, save_state,
                     upstream_signature)
from artwork import cache_images                          # noqa: E402
from catalogue import (CATEGORY_ORDER, NAME_ALIASES,                # noqa: E402
                       NON_RELIC_CATEGORIES, REFINEMENTS, TIER_ORDER,
                       acquisition_summary, normalise_part, parse_prime_page,
                       parts_from_droptables)
from relics import (collect_relic_contents, collect_relic_sources,   # noqa: E402
                    normalise_sources, relic_key)

# --------------------------------------------------------------------------
# 3. join everything into the site payload
# --------------------------------------------------------------------------

# These two pick official-vs-mirror and gate on sanity, and the drop path
# needs relics.normalise_sources - orchestration, so they live here rather
# than in sources.py, which would have made the two modules import each other.
def acquire_drops(offline: bool, prefer: str, verbose: bool):
    """
    Returns (relic_contents, relic_sources, source_label, aya_sources,
             bounty_rotation_pools).

    DE's own drop table is tried first; the community mirror is the fallback.
    A sanity gate guards against a silent format change upstream turning the
    whole site into an empty list.
    """
    if prefer != "mirror":
        try:
            log("drops: warframe.com/droptables (official)")
            # The version the fingerprint's HEAD saw. Without it the body is
            # served from its own 24-hour window even when that HEAD has just
            # said there is a newer one, and the build records the new signature
            # over the old table - see `lastmod_path` in sources.py. No HEAD on
            # an offline build, which asks nobody anything.
            seen = None if offline else sources.head_cached(
                OFFICIAL_DROPTABLES, "head_droptables").get("last-modified")
            page = fetch(OFFICIAL_DROPTABLES, "official_droptables", offline,
                         last_modified=seen).decode("utf-8", "replace")
            # `drops`, not `sources`: that name is the module, and a local of the
            # same name makes the line above raise - silently, into the mirror.
            contents, drops, aya = official.parse_droptables(page)
            if len(contents) >= 200 and len(drops) >= 10:
                return (contents, normalise_sources(drops), "official", aya,
                        official.bounty_rotation_pools(page))
            log(f"! official drop table parsed thin ({len(contents)} relics, "
                f"{len(drops)} farmable) - falling back to the mirror")
        except Exception as exc:
            log(f"! official drop table unavailable ({exc}) - falling back to the mirror")

    payloads: dict[str, object] = {}
    for fname in ["relics.json", *DROP_FILES.keys()]:
        log(f"drops: {fname} (mirror)")
        payloads[fname] = fetch_json(DROPS.format(name=fname), f"drops_{fname}", offline)
    # the mirror splits its data differently and has no Aya table we can key on,
    # so an Aya-less build is simply one without the bonus - never an error.
    # It also yields no rotation pools, so a mirror build cannot name the live
    # bounty rotation; the planner says "unknown" rather than guessing.
    return (collect_relic_contents(payloads["relics.json"]),
            collect_relic_sources(payloads, verbose),
            "mirror", [], {})


def relic_links(spec: list[dict], wfcd_components: list[dict], name: str,
                relic_contents: dict) -> dict[str, list[dict]]:
    """Which relics each of DE's recipe parts drops from, keyed by part name.

    WFCD's item record first, exactly as it lists them, and then every relic
    DE's own drop table names for the part that WFCD's record does not, in the
    same `location` shape, so the caller cannot tell the two apart.

    Until 2026-09-24 WFCD were the only source. On Citrine Prime's release day
    DE's table had the new relics at 15:13Z while WFCD's item API still lacked
    them the next morning — it waits on `warframe-items` and then on a
    `warframe-status` redeploy — and every DE-recipe part was dropped for want
    of a relic link, falling through to `parts_from_droptables` with no count
    and no Ducats.

    Until 2026-10-01 DE's table was read only for a part WFCD named no relic
    for at all, which mends a Prime WFCD have never indexed and not one they
    indexed long ago and DE have since put in new relics. Varzia's rotation
    that day sold six relics for Primes WFCD knew years ago, none of the six
    reached the payload, and the deploy was blocked. Measured the same day
    against WFCD's current copy: 129 links across 38 Primes missing, 15 of the
    relics dropping right now, and no link WFCD hold that DE's table lacks.
    `PROJECT.md §7`, *A part's relics are DE's drop table and WFCD's record
    together*.
    """
    links: dict[str, list[dict]] = {}
    for comp in wfcd_components:
        # A copy, so adding DE's rows never writes into WFCD's record.
        links.setdefault(normalise_part(comp.get("name")), list(comp.get("drops") or []))
    table = {t["name"]: t["relics"] for t in parts_from_droptables(name, relic_contents)}
    for p in spec:
        have = links.setdefault(normalise_part(p["name"]), [])
        # WFCD list each refinement as its own row; one relic is one key.
        held = {relic_key(d.get("location") or "") for d in have}
        have.extend({"location": f"{r['relic']} Relic", "rarity": r.get("rarity")}
                    for r in table.get(normalise_part(p["name"]), [])
                    if r["relic"] not in held)
    return links


def whole_prime_relics(name: str, relic_contents: dict) -> list[dict]:
    """The relics whose reward is this whole Prime rather than a part of it.

    DE's 2026-12-09 update put Carrier Prime and Wyrm Prime back into relics as
    the built sentinel: Axi B13 pays "Carrier Prime" and Meso V19 pays "Wyrm
    Prime", in every refinement. DE's `ExportRelicArcane_en.json` agrees that
    the reward is the companion itself (`…/PrimeCarrierPowerSuit`), where the
    older relics pay `PrimeCarrierSentinelBlueprint`. A bare name matches no
    part — `parts_from_droptables` reads "<Item> <Part>" — so both relics
    reached the payload linked to nothing, and each sentinel's Blueprint, which
    no other dropping relic holds, read as unfarmable.

    Matched on the whole name and nothing longer, so "Carrier Prime Blueprint"
    stays a part and "Lex Prime" never answers for "Aklex Prime". The drop
    table's own spelling counts too, through `NAME_ALIASES`. `PROJECT.md §7`,
    *A relic can pay a whole Prime, and it counts for every part*.
    """
    names = {norm(name), norm(NAME_ALIASES.get(name, name))}
    found = []
    for relic, rec in relic_contents.items():
        for reward, slot in (rec.get("rewards") or {}).items():
            if norm(re.sub(r"^\d+\s*X\s+", "", reward)) in names:
                found.append({"relic": relic, "rarity": slot.get("rarity"),
                              "chances": dict(slot.get("chances") or {}), "whole": True})
                break
    found.sort(key=lambda r: (TIER_ORDER.get(r["relic"].split()[0], 9), r["relic"]))
    return found


def credit_whole_prime(parts: list[dict], links: list[dict],
                       relic_sources: dict) -> set[str]:
    """Add each whole-Prime relic to every part it completes. Returns the relics
    credited, for `used_relics`.

    One drop is every part at once, so each part lists the relic at the
    reward's own odds, marked `whole`. That is exact for what the planner ranks
    on — the expected number of wanted parts an opening yields — and it is the
    same arithmetic a 2x Forma already gets. The one sentence that claims a
    probability counts the draw once (`hitChance` in `model.js`), and a part's
    rarity band ignores it (`partRarity`), because that rarity belongs to the
    whole Prime.

    A part that already lists the relic keeps its own row. A `builtFrom` part
    is skipped: it is a different Prime, and its relics are empty on purpose
    (*A part can be a whole Prime*).
    """
    credited: set[str] = set()
    for link in links:
        for p in parts:
            if p.get("builtFrom") or any(r["relic"] == link["relic"] for r in p["relics"]):
                continue
            p["relics"].append({**link, "chances": dict(link["chances"]),
                                "farmable": link["relic"] in relic_sources})
            p["relics"].sort(key=lambda r: (TIER_ORDER.get(r["relic"].split()[0], 9), r["relic"]))
            credited.add(link["relic"])
    return credited


def image_for(api: dict | None, textures: dict, unique: str | None = None) -> str | None:
    """Where this item's picture lives — Digital Extremes first, WFCD if not.

    First party is preferred wherever one exists, and here one does: DE's
    `ExportManifest.json` covers all 167 of the catalogue, measured. Going
    straight to them also drops two hosts a reader's browser would otherwise
    talk to, because `cdn.warframestat.us/img/<file>` is a redirector rather
    than an origin — it answers 301 to `raw.githubusercontent.com`, and a
    content policy is enforced against every hop.

    The WFCD CDN stays as the fallback rather than being deleted: it is what
    covers a build where DE's export index could not be read, which is a real
    failure this project has already seen from a GitHub runner. Both paths write
    a whole URL, so nothing downstream has to know which one answered.

    `unique` is DE's own `uniqueName` for the item, from the export, and is used
    only when WFCD's record has none. The key was only ever read off WFCD's
    record, so a Prime WFCD had not indexed had no picture even though DE's
    manifest held one: Citrine Prime, on its release day and the morning after.
    """
    unique = (api or {}).get("uniqueName") or unique
    tex = textures.get(unique) if unique else None
    if tex:
        return DE_TEXTURES + tex
    name = (api or {}).get("imageName")
    return (IMG_CDN + name) if name else None


def acquire_export(offline: bool):
    """DE's official manifests -> (Prime items, node levels, index hash, textures)."""
    try:
        blob = fetch(EXPORT_INDEX_HOSTS, "export_index", offline)
        index = official.decode_index(blob)
    except Exception as exc:                              # noqa: BLE001
        # Four values, because that is what the caller unpacks. This returned
        # two for as long as it has existed - the one path that gives up would
        # have raised a ValueError from the assignment instead of degrading,
        # which is precisely the moment you least want a second failure. It is
        # the count that matters rather than the number: keep the two paths
        # agreeing, and keep the test that says so.
        log(f"! public export index unavailable ({exc})")
        return [], {}, None, {"textures": {}, "nodeNames": {}, "partSpecs": {},
                              "resourceNames": {}}

    exports = {}
    for want in EXPORT_WANTED:
        tag = index.get(want)
        if not tag:
            continue
        try:
            # `critical=False`: this loop has always meant to degrade past a
            # manifest it cannot read — its `except` says so — but `fetch`
            # defaults to raising SystemExit, which derives from BaseException
            # and sails straight through `except Exception`. Cached copies hid
            # that for as long as the four manifests here were all warm; adding
            # a fifth found it, by making `--offline` fatal on the first run
            # after the list grew.
            # Three of these are enrichments and three are not. A card with no
            # picture falls back to a glyph that already exists, and a Prime with
            # no DE recipe falls back to the item API's part list — both are
            # documented, tested degradations. Missing node levels or a missing
            # Prime are wrong data, so those stay fatal on a cold miss.
            #
            # `ExportRecipes` and `ExportResources` joined this list on
            # 2026-08-27 and were NOT marked optional, which turned CI red the
            # same day: the runner restores a cache from an earlier run, that
            # cache predates the two new files by definition, and `--offline`
            # then aborted the whole build over an enrichment it is designed to
            # do without. A source whose absence has a fallback must never be
            # able to stop the build — `PROJECT.md §6`.
            raw = fetch(EXPORT_MANIFEST.format(file=f"{want}!{tag}"), f"export_{want}",
                        offline, critical=False, optional=want in EXPORT_OPTIONAL)
            if raw:
                exports[want] = official.load_export(raw)
        except Exception as exc:
            log(f"! could not read {want} ({exc})")

    # uniqueName -> textureLocation, for every item DE ship a picture of. The
    # join needs no name matching and no heuristics: `uniqueName` is already one
    # of the fields the items API is asked for by name.
    textures = {row.get("uniqueName"): row.get("textureLocation")
                for row in (exports.get("ExportManifest.json", {}).get("Manifest") or [])
                if row.get("uniqueName") and row.get("textureLocation")}

    # A named bag rather than a fifth and sixth positional value. The tuple grew
    # once for textures and would have grown again for node names a day later;
    # everything derived from these manifests goes in here from now on, so the
    # shape the caller unpacks stops moving.
    return (official.collect_prime_items(exports),
            official.node_levels(exports),
            hashlib.sha256(blob).hexdigest()[:16],
            {"textures": textures, "nodeNames": official.node_names(exports),
             "partSpecs": official.prime_part_specs(exports),
             # What an event bounty's `requiredItems` are called. Here rather
             # than plumbed out as a second return value, which is what this
             # bag exists to stop.
             "resourceNames": official.resource_names(exports)})




def write_changelog(items: list, relics_out: dict,
                    prev_state: dict, new_state: dict) -> list:
    """
    Record what changed in availability since the last build.

    A scheduled build rewrites 1.8 MB of JSON whether or not anything moved, so
    "Frost Prime became farmable" was invisible without diffing the payload.
    This keeps a small roster of what was farmable last time, compares, and
    appends a dated entry to CHANGELOG.md when it differs.

    Only availability is tracked, because that is the part a player acts on -
    an unvaulting is worth knowing about, a rebalanced drop chance is not.
    """
    now = {i["name"]: i["flags"]["farmable"] for i in items if i.get("flags")}
    live_relics = {n for n, r in relics_out.items() if not r["vaulted"]}
    prev = prev_state.get("availability") or {}
    prev_items = prev.get("items") or {}
    prev_relics = set(prev.get("relics") or [])

    lines_out = []
    if prev_items:                       # nothing to compare on the first build
        gained = sorted(n for n, f in now.items() if f and not prev_items.get(n))
        lost = sorted(n for n, f in prev_items.items() if f and not now.get(n))
        new_items = sorted(set(now) - set(prev_items))
        r_in = sorted(live_relics - prev_relics)
        r_out = sorted(prev_relics - live_relics)
        if gained:
            lines_out.append(f"- **Unvaulted** ({len(gained)}): " + ", ".join(gained))
        if lost:
            lines_out.append(f"- **Vaulted** ({len(lost)}): " + ", ".join(lost))
        if new_items:
            lines_out.append(f"- **New to the catalogue** ({len(new_items)}): "
                         + ", ".join(new_items))
        if r_in:
            lines_out.append(f"- Relics now dropping ({len(r_in)}): " + ", ".join(r_in))
        if r_out:
            lines_out.append(f"- Relics no longer dropping ({len(r_out)}): " + ", ".join(r_out))

    if lines_out:
        path = os.path.join(ROOT, "CHANGELOG.md")
        NL = chr(10)
        header = ("# Availability changelog" + NL + NL +
                  "What became farmable, or stopped being farmable, between builds."
                  + NL + "Written by `tools/build_data.py`; nothing else edits it." + NL)
        old = ""
        if os.path.exists(path):
            with open(path, encoding="utf-8") as fh:
                old = fh.read()
            if old.startswith("# Availability"):
                old = old.split(NL, 4)[-1]
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(header + NL + "## " + stamp + NL + NL
                     + NL.join(lines_out) + NL + NL + old.lstrip())
        log(f"changelog     {len(lines_out)} availability change(s) -> CHANGELOG.md")

    new_state["availability"] = {"items": now, "relics": sorted(live_relics)}
    return lines_out


def write_atomic(path: str, text: str) -> None:
    """
    Write `text` to `path` so a reader never sees half of it.

    Onto a temporary sibling first, then `os.replace`, which is atomic on both
    platforms this runs on when source and destination share a directory - hence
    the sibling rather than a temp dir.

    **Added for one file, deliberately.** Non-atomic writes were examined across
    the pipeline on 2026-08-26 and declined as a backlog entry (`PROJECT.md 7`):
    every other torn write here **fails loudly**, and a build that stops is a
    build somebody fixes. `data/feed-log.json` is the exception and postdates
    that decision - it is read back inside a bare `except (OSError, ValueError):
    pass`, so a torn one is silently treated as absent and the build starts a
    fresh 24-hour log, discarding the record of which source answered. Quiet
    wrong data, not a stopped build, which is the failure mode worth spending a
    helper on.

    The rest stay opportunistic: use this when touching one of them anyway,
    rather than sweeping them.
    """
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def slugify(s: str) -> str:
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", (s or "").lower())).strip("-")


def as_int(value, default=None):
    """
    An upstream number, or `default` when it is not one.

    `masteryReq`, `ducats` and `itemCount` are documented as numeric and come
    from a third-party JSON API, which is not the same thing. All three are
    interpolated into markup in the browser, and the pages trusted the type
    rather than escaping - so a string in any of them was markup, on a site
    that rebuilds from these feeds unattended twice a day.

    The browser coerces these too (`WFPrimeShared.count`). This is the half
    that matters, because it is the boundary: nothing downstream of here has
    to remember, and the payload on disk is the thing other people download.

    Strict on purpose. A numeric string would be easy to accept and would hide
    an upstream that had started sending them; dropping the value makes the
    change visible on screen instead. `bool` is refused because it is an `int`
    subclass and `True` is not a count.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    if isinstance(value, float) and not value.is_integer():
        return default
    return int(value)


def store_items_to_real(paths) -> set[str]:
    """`/Lotus/StoreItems/...` -> the real type path, by dropping the one segment.

    A vendor can only sell StoreItems, and every vendor manifest in this build
    is a list of them. Both `warframe-public-export-plus` and `browse.wf` state
    the rule generally (read as reference, nothing copied - `TODO.md`), and it
    is what lets one join read Baro's shelf, Varzia's, and the Primes she has
    unvaulted, all against the item database already fetched for names.

    Only `/Lotus/StoreItems/` is rewritten, never `/StoreItems` wherever it
    appears. Varzia's pack rows are `/Lotus/Types/StoreItems/Packages/...` and
    are meant to fall through unresolved: they are Regal Aya bundles, out of
    scope by `PROJECT.md §2`, and the Primes inside them are named by their own
    rows anyway.
    """
    out = {str(p).replace("/Lotus/StoreItems/", "/Lotus/", 1) for p in (paths or []) if p}
    out.discard("")
    return out


def build_resurgence_set(vault_trader: dict, catalog_names: list[str],
                         items_raw: list | None = None) -> tuple[set[str], dict]:
    """
    Which Primes Prime Resurgence has unvaulted - Varzia's live inventory, which
    is the only trustworthy signal. The wiki's (R) markers are stale.

    **Her manifest names them outright, and this reads that.** Each row is a
    StoreItem path; dropping `/StoreItems` reaches a path the item database
    already carries, exactly as Baro's relic is resolved. Rows that resolve to
    nothing are meant to: the `MPV...Pack` bundles are not items, and the
    syandanas, ephemera and noggle statues are items `catalogue.py` cuts.

    **The fallback below matched names against the paths, and under-counted by
    one Prime per rotation.** Measured 2026-09-05 over two rotations, which is
    what the shelf switching on 09-03 made possible:

        Banshee/Mirage   matcher 5, manifest 6 - missed Euphona Prime, whose
                         path is /Weapons/Tenno/Pistols/AllNew1hSG/AllNew1hSG
        Revenant/Baruuk  matcher 5, manifest 6 - missed Cobra & Crane Prime,
                         where the name has "&" and the path has "And"

    It is not a freak: **22 of 167 catalogue items have a `uniqueName` that does
    not contain their own name** - Hildryn is `IronFrame`, Nidus `Infestation`,
    Oberon `Paladin`, Paris `PrimeHuntingBow`. A rotation has six slots.

    **One wrong fix, named so nobody takes it.** Deriving the unvaulted Primes
    from what her *relics pay* over-counts: on Revenant/Baruuk it returns eight,
    adding Braton and Orthos Prime, whose parts sit in those relics without being
    in the rotation. "A relic on her shelf can give me a part of this" and "this
    Prime is unvaulted" are different sentences, and shipping the first as the
    second is the 88-badged-where-six-were bug that `build_varzia_relics` exists
    to remember.

    The name matcher is kept as the fallback, for a manifest that carries no
    resolvable row at all, and is the only path when `items_raw` is absent.
    """
    inv = vault_trader.get("inventory") or []

    wanted = set(catalog_names)
    if items_raw:
        selling = store_items_to_real(row.get("uniqueName") for row in inv)
        # Relics are on the same manifest and are `build_varzia_relics`'s answer,
        # not this one. They do not appear in `catalog_names` today, so this is
        # belt and braces rather than a fix - but "Lith K5 Intact" arriving in a
        # set of unvaulted Primes is the kind of thing that is obvious once and
        # baffling a month later.
        resolved = {str(row.get("name", "")) for row in items_raw
                    if str(row.get("uniqueName", "")) in selling
                    and row.get("category") != "Relics"}
        resolved &= wanted
        if resolved:
            return resolved, _resurgence_window(vault_trader)

    blobs = []
    for row in inv:
        blobs.append(norm(row.get("uniqueName", "")) + " " + norm(row.get("item", "")))
    haystack = " ".join(blobs)

    active: set[str] = set()
    for name in catalog_names:
        if not name.endswith(" Prime") and " Prime" not in name:
            continue
        base = norm(name.replace(" Prime", "").replace("Prime ", ""))
        if len(base) < 3:
            continue
        if (base + "prime") in haystack or ("prime" + base) in haystack:
            active.add(name)

    return active, _resurgence_window(vault_trader)


def _resurgence_window(vault_trader: dict) -> dict:
    """The rotation's own dates, shipped as `meta.resurgence` so the page can
    say when it turns over. `character` and `location` are absent from DE's
    document and deliberately not invented - `official.vault_trader_from_worldstate`
    has why."""
    return {
        "activation": vault_trader.get("activation"),
        "expiry": vault_trader.get("expiry"),
        "character": vault_trader.get("character"),
        "location": vault_trader.get("location"),
    }


# The rotation tag inside a vaulted relic's uniqueName:
#   /Lotus/Types/Game/Projections/T1VoidProjectionRevenantBaruukVaultASilver
#                                   ^^^^^^^^^^^^^^ this
RELIC_VAULT_TAG = re.compile(r"VoidProjection(.+?)Vault[A-Z]")


def build_varzia_relics(items_raw: list, vault_trader: dict) -> set[str]:
    """
    Which relics Varzia is actually selling, rather than which relics happen to
    hold a part of a Prime she is offering.

    Those are very different lists and we shipped the second one as the first.
    Measured 2026-08-27 against the in-game store: her shelf held six relics and
    we badged 88, because the flag was derived per-Prime - any relic carrying a
    part of an offered Prime counted, which sweeps in every historical relic
    those parts ever appeared in.

    **Digital Extremes publish it outright, and the inference below is the
    fallback.** This docstring said the opposite until 2026-09-05 - *"neither has
    a relic row, and neither does the WFCD proxy of them; two sessions looked
    there and concluded it could not be done"* - and it was wrong when it was
    written rather than made wrong by a change. `Manifest` carries six
    `.../T1VoidProjectionBansheeMirageVaultABronze` rows at one credit each, and
    the cached Revenant/Baruuk copy from the previous rotation carries the same
    six shapes. Both were read from disk, no request made.

    So the literal rows are taken first, through the same `/StoreItems` join
    Baro's relic uses. The inference is kept underneath for a manifest that
    carries no relic row at all, which is what every live feed here keeps.

    **The inference is nonetheless correct**, which is why nothing was on fire:
    run against the live worldstate on 2026-09-05 it returned exactly the six
    the literal rows resolve to. It carries one hazard, and exactly one - the
    longest-match filter below exists because `EmberRhino` is a substring of
    `EmberRhinos`, and those are **the only such pair among the 28 rotation tags
    the item database knows**. Were both ever live at once it would silently drop
    three relics. Reading the rows removes the question.

    The convention it relies on: a
    relic minted for a Prime Vault rotation is
    `.../T1VoidProjection<Rotation>Vault<Letter><Refinement>`, and `<Rotation>`
    is the same word DE build the pack names from - `MPVRevenantBaruukPrimeDualPack`
    against `...VoidProjectionRevenantBaruukVaultASilver`. So the shelf is the
    relics whose rotation tag appears in the packs she is currently selling.

    Deterministic, first party, and it needs no new request: the item database is
    already fetched for names, images and vault state.

    Verified against the owner's screenshot of the live store: six relics, and
    exactly the six - Lith T13, Lith A9, Meso R6, Neo P8, Axi C9, Axi B9. No
    misses and no extras.
    """
    inv = vault_trader.get("inventory") or []

    # What she is selling, said outright. One relic is one entry however many
    # refinements exist, exactly as the inference below returns it.
    selling = store_items_to_real(row.get("uniqueName") for row in inv)
    literal = set()
    for row in items_raw or []:
        if row.get("category") != "Relics":
            continue
        if str(row.get("uniqueName", "")) not in selling:
            continue
        name = " ".join(str(row.get("name", "")).split()[:2])
        if name:
            literal.add(name)
    if literal:
        return literal

    packs = " ".join(str(row.get("uniqueName", "")) for row in inv)
    if not packs:
        return set()

    # every rotation tag the item database knows, and the relics under each
    by_tag: dict[str, set[str]] = {}
    for row in items_raw or []:
        if row.get("category") != "Relics":
            continue
        m = RELIC_VAULT_TAG.search(str(row.get("uniqueName", "")))
        if not m:
            continue
        # "Lith T13 Exceptional" -> "Lith T13": one shelf entry, four refinements
        name = " ".join(str(row.get("name", "")).split()[:2])
        if name:
            by_tag.setdefault(m.group(1), set()).add(name)

    live = {tag for tag in by_tag if tag in packs}
    # `EmberRhino` is a substring of `EmberRhinos`, and both are real rotations.
    # Keep only the longest match so a past rotation cannot ride in on a current
    # one's pack name.
    live = {t for t in live if not any(t != o and t in o for o in live)}

    return {name for tag in live for name in by_tag[tag]}


def build_baro_relics(items_raw: list, manifest: list) -> set[str]:
    """
    Which relics Baro Ki'Teer is selling **right now**, read off his manifest.

    Varzia's shelf has to be inferred from a naming convention because DE do not
    publish it (`build_varzia_relics` above). Baro's needs no inference at all -
    he publishes a literal list - but only while he is standing on a relay.
    Measured 2026-08-27, eight days before a visit: `Manifest` is `[]`. Measured
    2026-09-04, 24 minutes into a visit: 41 rows, exactly one of them a relic.

    Two things make the join work, and both are already here:

    **A vendor can only sell StoreItems.** Every `ItemType` is a
    `/Lotus/StoreItems/...` path, and it reaches the real type path by dropping
    the one `/StoreItems` segment:

        /Lotus/StoreItems/Types/Game/Projections/T4VoidProjectionBaroAkmagnusPrimeBronze
        /Lotus/Types/Game/Projections/T4VoidProjectionBaroAkmagnusPrimeBronze

    **The item database already names that path.** No new request and no new
    manifest: the same rows `build_varzia_relics` walks carry
    `"Axi M5 Intact"` for the Bronze one, and the other three refinements
    besides. DE's `ExportRelicArcane_en.json` says the same thing and was the
    first route found, but it is a 3.2 MB fetch to learn something already on
    disk.

    Returns bare relic names - `{"Axi M5"}` - with the refinement word dropped,
    exactly as Varzia's shelf does, so one relic is one entry however many
    refinements exist.

    **This says nothing about whether he is here.** An empty set means "no relics
    in the manifest we can see", which is also what an away week looks like, and
    the two are told apart by `meta.baro` and the page's own clock - never by
    this function. See PROJECT.md section 7.

    **It takes the manifest, not a worldstate, and that is the fix of
    2026-09-04.** The first version reached into `VoidTraders` itself, which
    meant it could only ever read Digital Extremes - no proxy, no chain. DE 403
    the runner, so the deployed site got an empty manifest and showed nothing
    while he was standing on the relay. The caller now hands in whichever source
    answered, and this function no longer knows or cares which. Same trap as
    `upstream_signature`, and it was written the same day the other one was
    fixed.
    """
    selling = store_items_to_real(manifest)
    if not selling:
        return set()

    out: set[str] = set()
    for row in items_raw or []:
        if row.get("category") != "Relics":
            continue
        if str(row.get("uniqueName", "")) not in selling:
            continue
        # "Axi M5 Intact" -> "Axi M5": the relic, not the refinement he stocks.
        name = " ".join(str(row.get("name", "")).split()[:2])
        if name:
            out.add(name)
    return out


# --------------------------------------------------------------------------
# bounties: which rotation is live, and which limited-time ones exist today
# --------------------------------------------------------------------------

# Which drop-table section each syndicate hands out bounties from. Anything not
# named here (Nightwave, the six old star-chart syndicates) offers no bounties.
SYNDICATE_SECTION = {
    "Ostrons": "cetusRewards",
    "Solaris United": "solarisRewards",
    "Entrati": "deimosRewards",
    "The Holdfasts": "zarimanRewards",
    "Cavia": "entratiLabRewards",
    "The Hex": "hexRewards",
}

# Bounties that only exist while an event is running, and the event to look for
# in the worldstate. Both are Cetus events, and between them they carry 28 of
# the 30 relic-bearing bounty rows outside the Isolation Vaults - so ranking
# them as permanent sends you to a bounty board that has no such bounty on it.
EVENT_BOUNTIES = {
    "Level 15 - 25 Ghoul Bounty": "Ghoul Purge",
    "Level 40 - 50 Ghoul Bounty": "Ghoul Purge",
    # The Advanced run, not the 15-25 label DE's drop table gives it:
    # `fold_event_enemies` renames the row before this is read, because the
    # Hemocytes it now carries spawn only on Advanced. See EVENT_ENEMY_FOLDS.
    "Level 55 - 65 Plague Star": "Plague Star",
}
EVENT_PATTERNS = {
    "Ghoul Purge": re.compile(r"ghoul", re.I),
    "Plague Star": re.compile(r"plague\s*star", re.I),
}

# DE tag every world event with a stable machine identifier - `HeatFissure` is
# Thermia Fractures, `WaterFight` is Dog Days - and a tag is a far better key
# than a keyword scan over prose DE can reword at any time.
#
# **This was empty on purpose until 2026-09-09, and the mechanism that filled it
# is the point.** Neither of the two events that carry relics had run since this
# project existed, so their tags had never been seen, and guessing one would
# have been worse than scanning: a wrong tag matches nothing and reads as "the
# event is not running", which is the exact failure the loose scan avoids.
#
# So the scan stayed as the way in and the build *recorded* the tag of whatever
# it matched - see `find_live_events`. On 2026-09-09 that paid off. A Ghoul
# Purge was running (window 2026-09-08T17:49Z to 2026-09-29T17:49Z), the scan
# caught it on prose, and the build printed its tag and put it in the payload:
#
#     bounties: ! Ghoul Purge is running and DE tag it 'GhoulEmergence'
#
# So the lines below are observations, not guesses.
#
# **Plague Star opened at 15:00Z the same day and taught the harder half.** Its
# tag is `InfestedPlains` - DE name the event after what happens to the Plains,
# exactly as Dog Days is `WaterFight` and Thermia Fractures is `HeatFissure`,
# and never after the marketing name. The description agrees with the tag and
# not with the poster:
# `/Lotus/Language/InfestedPlainsEvent/InfestedPlainsBountyName`.
#
# **So the scan that was supposed to be the way in did not find it.** Nothing
# `events_from_worldstate` carried held the string "plague star", and the event
# was detected only through WFCD, whose `description` is the prose `Plague
# Star`. That means it was found on exactly the builds where Digital Extremes
# had **refused** us and missed on the ones where they answered - the first
# party going blind where the fallback sees, which is the reverse of every other
# failure here. `_goal_marks` in `official.py` closes it: DE do print
# `PlagueStar` on the badge, the store package and the reward tables, and those
# are scanned now.
#
# A note here said Plague Star's tag "must stay unknown" until observed. That
# was right, and it is why the entry below could be written from the worldstate
# rather than from a guess - a guess would have been `PlagueStar`, which is what
# DE call the *cosmetics*, and it would have matched nothing.
#
# What a known tag buys, beyond being sturdier than prose: `consider` rejects a
# row whose tag names a *different* event, so a Ghoul bounty can no longer be
# read as a Plague Star one by a keyword. The scan remains for anything untagged.
EVENT_TAGS: dict[str, str] = {
    "GhoulEmergence": "Ghoul Purge",
    "InfestedPlains": "Plague Star",
}

# What one run of a limited-time bounty spends to start, for the builds that
# could not ask Digital Extremes.
#
# **This exists because the fee is first-party-only and the deployed site almost
# never gets a first-party answer.** DE publish `requiredItems` on the job;
# WFCD publish no job fees at all; and `api.warframe.com` refuses a datacentre
# IP on roughly 94% of published builds, with no second host to ask (the dead
# ends are written down beside `WORLDSTATE` in `sources.py`). So without this
# the fee line is correct locally and absent on the site the owner actually
# reads. Relaying a worldstate from a machine DE do answer was the alternative
# and was declined - `PROJECT.md §7` has that decision and why.
#
# **Keyed by event name and levels, not by tag** - and not for the reason this
# comment first gave. It said a tag only arrives on the first-party route, which
# is false: WFCD publish `tag` on their events feed and the deployed payload
# carries `InfestedPlains` on a fully proxied build. Measured 2026-09-16, the
# day after the claim was written here.
#
# The real reason is availability in the other direction. By the time a row
# reaches this table, `name` is a canonical name *this project* resolved - by
# tag through `EVENT_TAGS`, or by prose through `EVENT_PATTERNS` - so it is
# already a normalised identifier rather than somebody's wording. An event
# matched by prose alone carries no tag at all, which is the shape
# `find_live_events` is tested against, and a tag key would silently lose its
# fee. The name is present on every row that got this far; the tag is not.
#
# **A first-party answer always wins, including a first-party "no".** This is
# consulted only when DE were not reached at all; when they were, a tier they
# list no fee for has no fee, and a stale entry here cannot contradict them.
# `build_bounties` logs any fee DE report that does not match this table, the
# same way it logs an unknown tag, so it is maintained from observation rather
# than from memory.
EVENT_FEES: dict[tuple[str, tuple[int, ...]], tuple[str, ...]] = {
    ("Plague Star", (55, 65)): ("Eidolon Phylaxis", "Infested Catalyst"),
}

CYCLE_MINUTES = 150       # one full day/night of the landscape
SEQUENCE = "ABC"


# --------------------------------------------------------------------------
# what can actually be run
# --------------------------------------------------------------------------
#
# The planner answers "where do I go next", so a source belongs in it only if
# it can be entered today. Three kinds cannot, and each is tagged rather than
# deleted - the collection view still wants to say where a relic comes from.
#
# Quest missions. All eight share one identical reward table, and "Sunkiller"
# is a New War music track rather than a node: these are quest stages, played
# once, and cannot be ground. Named explicitly because DE files them in
# keyRewards alongside genuinely repeatable key-gated missions (Jordas Golem,
# Mutalist Alad V, Orokin Derelict), which stay.
QUEST_MISSIONS = frozenset({
    "Another Betrayer", "Family Reunion", "Hot Mess", "Recover The Orokin Archive",
    "Sunkiller", "Table For Two", "The Aftermath", "Time's Up",
})

# Enemies that only exist while an event runs. The Hemocyte appears solely in
# the final stage of the Advanced and Steel Path Plague Star bounties - "a total
# of four spawning during the final stage" - so it rides the window the bounty
# already rides. Since 2026-09-15 it is normally folded into that bounty below,
# and this gate is what still holds it when the fold cannot run.
EVENT_ENEMIES = {"Hemocyte": "Plague Star"}

# An enemy that spawns inside a bounty is part of that bounty's run, not a place
# of its own, so its relic table is folded into the bounty and its own row goes.
# Owner's decision, 2026-09-15, taken with the event live.
#
# DE file the Hemocyte's relics under *enemies* and Plague Star's stage rewards
# under the bounty - one trip published as two tables. Followed literally that
# is two rows, and read off the planner on 2026-09-10 it put the phantom second
# of 118 and the bounty it rides 113th: charged "one run" instead of the four
# stages it takes to reach, and valued at one full roll per run where DE's own
# gate makes it a fifth of one per kill.
#
# **The row is the Advanced run, and its name says so.** Hemocytes appear only
# on the Advanced (55-65) and Steel Path variants, never on the 15-25 one DE's
# drop table names - the wiki's Hemocyte page says so, and it fits the owner's
# own runs. DE's worldstate has the Basic and Advanced jobs paying the same
# `PlagueStarTableRewards`, so the table carries over unchanged and only the
# level band and the Hemocytes differ. Steel Path pays a table DE do not
# publish, so it cannot be priced at all. Of the three shapes offered the owner
# chose this one: a single row as the Advanced run, rather than a row per tier.
#
# `spawns` is the one number in here that no DE table carries. Four, at 25, 50,
# 75 and 99% of the final stage: the wiki's Hemocyte page, confirmed by the
# owner in play on 2026-09-15. The gate is DE's and is read off the drop table
# rather than written here - see the enemy section of `official.parse_droptables`.
EVENT_ENEMY_FOLDS = {
    "Hemocyte": {"bounty": "Level 15 - 25 Plague Star",
                 "as": "Level 55 - 65 Plague Star", "spawns": 4},
}


def fold_event_enemies(relic_sources: dict) -> dict:
    """
    Fold each event enemy's relic rows into the bounty it spawns in.

    What one run adds, in the model's own unit - expected copies of a relic per
    run - is `spawns x gate x chance`: four Hemocytes, each dropping a relic 20%
    of the time, each relic a share of that. It is **added to the relic's chance
    on the bounty rather than listed beside it**, and that is not cosmetic.
    `M.creditRelics` discounts a row whose parts are already covered to a
    quarter, so the same relic listed twice at one node would lose three
    quarters of its extra copies to a rule written for *different* relics.

    The rename is unconditional and the merge is not. Without a gate there is no
    honest per-kill figure, so the enemy rows are left where they were - still
    tied to their event by `tag_access`, which is how every build behaved before
    this - and the build log says so. The bounty is renamed either way, because
    `EVENT_BOUNTIES` gates it under the new name, and a row that slipped its
    gate would be listed as though the event ran all year.

    Returns `{enemy: {"folded": n, "added": n}}`, or `{enemy: {"unfolded":
    why}}` for one left as it was, so the log can say which happened and why.
    The three reasons are different news: a missing gate is DE's table changing
    shape, while an enemy with no rows at all is only the event's table gone.
    """
    report: dict = {}
    for enemy, fold in EVENT_ENEMY_FOLDS.items():
        on_bounty = [r for rows in relic_sources.values() for r in rows
                     if r.get("kind") == "bounty" and r.get("node") == fold["bounty"]]
        for r in on_bounty:
            r["node"] = fold["as"]
        enemy_rows = [(name, r) for name, rows in relic_sources.items() for r in rows
                      if r.get("kind") == "enemy" and r.get("node") == enemy]
        gates = {r.get("gate") for _, r in enemy_rows}
        why = ("it has no rows in this build's drop table" if not enemy_rows
               else "the bounty it spawns in is not in the drop table" if not on_bounty
               else "DE's table gave no single relic gate for it"
               if len(gates) != 1 or None in gates else None)
        if why:
            report[enemy] = {"unfolded": why}
            continue
        gate = gates.pop() / 100
        template = on_bounty[0]
        folded = added = 0
        for name, row in enemy_rows:
            rows = relic_sources[name]
            rows.remove(row)
            if not any(r.get("kind") == "bounty" and r.get("node") == fold["as"]
                       for r in rows):
                added += 1          # a relic only the enemy drops - Meso K8
            # A row of its own, holding the per-run amount. Since 2026-09-15 it is
            # not merged into a stage row here: a stage row's chance is multiplied
            # by the rewards its heading pays, and "Stage 2, Stage 3 of 4" pays
            # two, so merging into one would have doubled the Hemocytes.
            # `collapse_bounty_stages` adds this in once, and does not count the
            # four kills as reward draws - they come inside the final stage.
            rows.append({"kind": "bounty", "planet": template.get("planet"),
                         "node": fold["as"], "mode": template.get("mode"),
                         "rotation": template.get("rotation"),
                         "rarity": row.get("rarity"), "stage": FOLDED_STAGE,
                         "chance": fold["spawns"] * gate * (row.get("chance") or 0),
                         "folded": {"enemy": enemy, "spawns": fold["spawns"],
                                    "gate": round(gate * 100, 2)}})
            folded += 1
        report[enemy] = {"folded": folded, "added": added}
    return report


# The stage a folded event enemy's drops are filed under. Not one of DE's
# headings: it marks a per-run amount that `collapse_bounty_stages` adds in once
# and never counts as a reward draw.
FOLDED_STAGE = "Final Stage, folded enemy"

# The stage count for a bounty DE publish none for - the event bounties, the
# Profit-Taker phases, the tiers with no job on the board. It must equal
# `BOUNTY_STAGES` in rotation.js, which costs those same bounties: value and cost
# have to be read off one stage count or the rate is off by their ratio. A test
# compares the two.
BOUNTY_STAGES_FALLBACK = 4


def stage_multiplicity(heading, stages: int):
    """
    How many of an N-stage bounty run's rewards come from a DE stage heading.

    DE write one table per heading and share headings between bounty lengths,
    so the count depends on N. "Stage 2, Stage 3 of 4, and Stage 3 of 5" is
    stage 2 always and stage 3 as well when there are four or five; "Stage 4 of
    5" exists only in a five-stage run. Summed over DE's headings this is always
    N - one reward a stage - which is the check that the reading is right.

    `None` for a heading this does not know, so the caller can say so rather
    than guess.
    """
    t = str(heading or "").strip().lower()
    if t in ("stage 1", "final stage"):
        return 1
    if t == "stage 2, stage 3 of 4, and stage 3 of 5":
        return 2 if stages >= 4 else 1
    if t == "stage 4 of 5":
        return 1 if stages >= 5 else 0
    return None


def collapse_bounty_stages(relic_sources: dict, aya_sources: list, groups: dict) -> dict:
    """
    One row per relic per bounty node, worth what one draw of a run is worth,
    and `draws` for how many a run makes. Owner's choice, 2026-09-15.

    **Until this, a bounty run was one draw.** `normalise_sources` kept each
    relic's best single stage and `bountyRun` counted one roll, while
    `objectivesOf` charged every stage. Neo C7 is in Plague Star's Stage 1 at
    1.14% and in its Stages 2 and 3 at 0.58% each, so a run holds 2.97% of it
    once the Final Stage is counted; the model had 1.14%.

    Each row's per-run amount is the sum over its stage rows of `chance x
    stage_multiplicity`, plus any folded enemy row once. `D`, the node's draw
    count, is the multiplicities of the headings its tables use, relics and Aya
    together, so both share one. The row's `chance` is the per-run amount over
    `D`, and `draws` carries `D` whenever it is above one - so a node paying in
    a single stage, the plain vaults and the Profit-Taker phases, comes out
    exactly as it was, with no field added. `bountyRun` multiplies back up.

    A row whose stages all fall outside the run - only in "Stage 4 of 5" on a
    four-stage bounty - is worth nothing there and is dropped, and a relic left
    with no source at all loses its key, so membership stays true.

    Returns `{"nodes": n with D > 1, "dropped": n, "unknown": [(node, heading)]}`.
    """
    stages_of = lambda node: ((groups or {}).get(node) or {}).get("stages") \
        or BOUNTY_STAGES_FALLBACK
    unknown: set = set()

    def mult(heading, node):
        m = stage_multiplicity(heading, stages_of(node))
        if m is None:
            unknown.add((node, heading))
            return 1
        return m

    heads = collections.defaultdict(set)
    for rows in list(relic_sources.values()) + [aya_sources or []]:
        for r in rows:
            if r.get("kind") == "bounty" and r.get("stage") and r["stage"] != FOLDED_STAGE:
                heads[r["node"]].add(r["stage"])
    draws = {node: sum(mult(h, node) for h in hs) for node, hs in heads.items()}
    dropped = 0

    def collapse(rows):
        nonlocal dropped
        kept, by_key = [], collections.defaultdict(list)
        for r in rows:
            if r.get("kind") == "bounty" and r.get("stage"):
                by_key[(r.get("planet"), r.get("node"), r.get("mode"),
                        r.get("rotation"))].append(r)
            else:
                kept.append(r)
        for (_, node, _, _), rs in by_key.items():
            d = draws.get(node) or 1
            per_run = sum((r.get("chance") or 0)
                          * (1 if r["stage"] == FOLDED_STAGE else mult(r["stage"], node))
                          for r in rs)
            if per_run <= 0:
                dropped += 1
                continue
            real = [r for r in rs if r["stage"] != FOLDED_STAGE] or rs
            row = {k: v for k, v in max(real, key=lambda r: r.get("chance") or 0).items()
                   if k not in ("folded", "draws")}
            if row.get("stage") == FOLDED_STAGE:
                # a relic only the enemy drops: filed where the enemy spawns, so
                # the per-run marker never reaches the payload
                row["stage"] = "Final Stage"
            row["chance"] = round(per_run / d, 4)
            if d > 1:
                row["draws"] = d
            fold = next((r["folded"] for r in rs if r.get("folded")), None)
            if fold:
                row["folded"] = fold
            kept.append(row)
        return sorted(kept, key=lambda s: (-(s.get("chance") or 0), s.get("planet") or "",
                                           s.get("node") or ""))

    for relic in list(relic_sources):
        relic_sources[relic] = collapse(relic_sources[relic])
        if not relic_sources[relic]:
            del relic_sources[relic]
    if aya_sources is not None:
        aya_sources[:] = collapse(aya_sources)
    return {"nodes": sum(1 for d in draws.values() if d > 1), "dropped": dropped,
            "unknown": sorted(unknown)}


def tag_access(relic_sources: dict, aya_sources: list) -> dict:
    """Mark every row that is not a place you can decide to go, and say why."""
    counts: dict[str, int] = {}

    def tag(row: dict) -> None:
        node = str(row.get("node") or "")
        access = None
        if row.get("kind") == "key" and node in QUEST_MISSIONS:
            access = "quest"
        elif node in EVENT_ENEMIES:
            access = "event:" + EVENT_ENEMIES[node]
        # Profit-Taker was tagged "unmodelled" here until 2026-08-14, on two
        # beliefs that both turned out to be wrong: that its four phases were
        # not independent, and that Phase 3's first/subsequent split could not
        # be expressed. The wiki says each phase is freely replayable once the
        # heist has been done in sequence, and DE's own table gives the "First
        # Completion" section a Gravimag and no relics at all - so there is no
        # "once ever" to express, because the thing that happens once is not
        # something this app tracks. Each phase is a single fixed table with no
        # rotation, which is the flat case the model has always handled.
        #
        # What it does have is a standing gate, Solaris United Rank 5, and that
        # is a demand badge rather than a reason to hide it - the same call
        # already made for Railjack. See rotation.js.
        if access:
            row["access"] = access
            counts[access] = counts.get(access, 0) + 1

    for rows in (relic_sources or {}).values():
        for row in rows:
            tag(row)
    for row in aya_sources or []:
        tag(row)
    return counts


def bounty_family(group: str) -> str:
    """
    Which clock a bounty's rotation letter runs on.

    The wiki says every bounty everywhere shares one letter. Our own reading of
    the worldstate says otherwise: at 2026-08-11T21:00Z the standard bounties of
    Cetus, Fortuna and the Cambion Drift were all on C while every Isolation
    Vault chamber was on B - same 150-minute period, same changeover instant,
    one step apart. So the two are derived separately and neither is assumed
    from the other.
    """
    return "vault" if "Isolation Vault" in group else "standard"


def _instant(value) -> datetime | None:
    """Parse a worldstate timestamp. They are ISO-8601 UTC with a Z suffix."""
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None


def _is_live(entry: dict, now: datetime) -> bool:
    start, end = _instant(entry.get("activation")), _instant(entry.get("expiry"))
    return bool(end and end > now and (not start or start <= now))


def _one_window(entries: list, now: datetime) -> list:
    """
    Narrow a worldstate reading to a single bounty window.

    Two things make this necessary, and they pull in opposite directions.

    Minutes before a changeover the worldstate carries the *next* set as well.
    Counting both halves the vote: read at 21:53 against a window ending 21:55,
    the standard bounties came back 16 for C and 16 for A, and the vaults 6 for
    B and 6 for C. The tie went to the wrong letter for the vaults, a whole
    window out. So a live window always wins.

    But a cached reading has no live window at all - every entry expired while
    it sat on disk - and that is the normal case for `--offline` and for a build
    that kept going after the API was unreachable. Discarding it would throw
    away a perfectly good anchor: the cycle is unbroken, so the most recently
    finished window still names the letter correctly once the page walks it
    forward. So fall back to the latest window we have rather than to nothing.
    """
    live = [e for e in entries if _is_live(e, now)]
    if live:
        return live
    ends = [_instant(e.get("expiry")) for e in entries]
    past = [t for t in ends if t and t <= now]
    if not past:
        return []
    latest = max(past)
    return [e for e in entries if _instant(e.get("expiry")) == latest]


def derive_bounty_rotation(pools: dict, syndicate_missions: list,
                           now: datetime | None = None) -> dict:
    """
    Name the rotation letter that is live right now, per family.

    DE publishes what each letter pays; the worldstate publishes what the
    bounties on offer pay. Matching one against the other names the letter,
    which is otherwise unknowable - the period (150 minutes) is documented but
    the phase is not, and a countdown labelled with the wrong letter is worse
    than no countdown at all.

    A job votes only when exactly one rotation of its bounty contains every
    reward it is currently offering. Ties abstain: several Cambion Drift tiers
    pay the same handful of resources in all three rotations and genuinely
    carry no information. In the reading above 20 jobs voted and none dissented.

    All the voters come from one window - see `_one_window` - which may be the
    live one or, on a cached reading, the last one there was. Either anchors the
    sequence; the page walks it forward from `windowEnd`.
    """
    votes: dict[str, dict[str, int]] = {}
    labels: dict[str, dict[str, int]] = {}
    ends: dict[str, list[str]] = {}
    now = now or datetime.now(timezone.utc)
    offering = [e for e in syndicate_missions or []
                if SYNDICATE_SECTION.get(e.get("syndicate")) and (e.get("jobs") or [])]

    for entry in _one_window(offering, now):
        sid = SYNDICATE_SECTION[entry["syndicate"]]
        for job in entry.get("jobs") or []:
            live = set(job.get("rewardPool") or [])
            levels = job.get("enemyLevels") or []
            label = official.rotation_letter(job.get("uniqueName"))
            if not levels:
                continue
            for group, rotations in (pools.get(sid) or {}).items():
                # The family comes from the levels and nothing else, which is
                # why it is settled before either method runs: the label states
                # the table and says nothing about whether this is a vault
                # bounty, and Deimos offers both at once.
                if official.group_levels(group) != list(levels):
                    continue
                fam = bounty_family(group)

                # Only a bounty publishing all three letters can name one, and
                # that gate is the *label's* too, not just the vote's. Level
                # 100-100 and Level 40-60 Cambion Drift publish table A alone,
                # so their path says `TableA` every hour of every day and means
                # only "this tier has one table" — read as a rotation letter it
                # is a confident answer to a question that was never asked. That
                # is five of twenty-one jobs on the reading this was written
                # against, enough to have swung a family had the split been
                # closer.
                if set(rotations) != set(SEQUENCE):
                    continue

                # Primary: the letter DE print on the job.
                if label:
                    labels.setdefault(fam, {})
                    labels[fam][label] = labels[fam].get(label, 0) + 1
                    if entry.get("expiry"):
                        ends.setdefault(fam, []).append(entry["expiry"])

                # Cross-check: match what is on offer against what each letter
                # pays. A single subset hit on a tier publishing two tables says
                # nothing about which letter is up, only that one of the two
                # happens to cover today's rewards - so ties abstain.
                if not live:
                    continue
                hits = [rot for rot, names in rotations.items() if live <= names]
                if len(hits) != 1:
                    continue                      # ambiguous: abstain
                votes.setdefault(fam, {})
                votes[fam][hits[0]] = votes[fam].get(hits[0], 0) + 1
                if not label and entry.get("expiry"):
                    ends.setdefault(fam, []).append(entry["expiry"])

    def top(tally):
        return max(tally, key=lambda k: (tally[k], k)) if tally else None

    families = {}
    for fam in sorted(set(labels) | set(votes)):
        label_tally, vote_tally = labels.get(fam) or {}, votes.get(fam) or {}
        from_label, from_vote = top(label_tally), top(vote_tally)
        letter = from_label or from_vote
        if letter is None:
            continue
        tally = label_tally if from_label else vote_tally
        families[fam] = {
            "letter": letter,
            # when this letter stops being the live one; the page counts down to
            # it and walks the sequence forward from there
            "windowEnd": min(ends[fam]) if ends.get(fam) else None,
            "votes": tally[letter],
            "of": sum(tally.values()),
            # Which method answered, and whether the other agreed. Two
            # independent readings that agree is worth more than either alone;
            # the interesting case is the day they stop agreeing, and that is
            # what the page raises a banner about rather than quietly averaging.
            "from": "label" if from_label else "vote",
            # Two cross-checks, because which one is available depends on where
            # the feed came from. The WFCD proxy resolves each job's reward table
            # into names, so the vote can run and check the label against a
            # genuinely independent reading. DE publish the table path and no
            # names, so on first-party data the vote has nothing to work from —
            # and resolving the path back into a pool would be circular, since
            # the pool would be derived from the letter it is meant to check.
            #
            # What remains on DE data is still a real check: the jobs in one
            # window should all name the same letter. A renamed table or a
            # changed sequence moves most of them at once, which fails a
            # majority; a single odd job does not, and there is one — see the
            # Cambion Drift entry in `TODO.md`. Majority rather than unanimity
            # for exactly that reason, and no invented fraction beyond it.
            "crossCheck": (
                {"vote": from_vote, "agrees": from_vote == from_label}
                if from_label and from_vote else
                {"agreed": tally.get(letter, 0), "of": sum(tally.values()),
                 "agrees": tally.get(letter, 0) * 2 > sum(tally.values())}
                if from_label else None),
        }
    return families


def find_live_events(events: list) -> dict:
    """
    {event name: {activation, expiry}} for the ones the worldstate is carrying.

    A scan over the event rows - DE's `Goals`, or WFCD's `/pc/events` - that
    prefers a known tag and falls back to a keyword. The window is emitted
    rather than a boolean so the page can expire it against its own clock - a
    build from three days ago still knows a purge ends tomorrow.

    **It read the bounty boards too, until 2026-09-15.** That half looked for a
    syndicate named after an event - WFCD used to publish a Ghoul Purge as its
    own `GhoulEmergenceSyndicate` - and it could no longer fire from either
    source. Measured with a purge *and* Plague Star live: DE list only the
    Entrati, Cetus and Solaris boards as carrying jobs and put the event bounties
    inside the Goals themselves; `syndicate_missions_from_worldstate` keeps only
    the four boards in `SYNDICATE_TAGS`, so a fifth would be dropped before any
    scan saw it; and WFCD's own list carried no event syndicate either. The Goals
    are where DE put these bounties, and `_goal_marks` already reads their jobs.
    Deleted at the owner's decision, rather than kept as a net that catches
    nothing and reads as protection.
    """
    found: dict[str, dict] = {}

    def consider(name: str, blob: str, activation, expiry, tag=None, node=None,
                 fees=None) -> None:
        """
        `tag` is matched first where one is known, because it is a machine
        identifier and the blob is prose. Where none is known - which is both of
        our events, since neither has run yet - the scan decides and the tag is
        recorded anyway, so the first sighting turns a guess into a fact.
        """
        known = EVENT_TAGS.get(str(tag or ""))
        if known and known != name:
            return                       # DE named it, and named something else
        if not known and not EVENT_PATTERNS[name].search(blob):
            return
        if not expiry:
            return
        prev = found.get(name)
        if prev is None or (prev.get("expiry") or "") < expiry:
            row = {"activation": activation, "expiry": expiry}
            if tag:
                row["tag"] = str(tag)
            if node:
                row["node"] = str(node)
            if fees:
                # Carried unresolved; `build_bounty_meta` matches them to a
                # group by level and turns the paths into names. Absent on the
                # WFCD route, which publishes no job fees at all - so the fee
                # line is simply not said on a proxied build rather than guessed.
                row["fees"] = fees
            found[name] = row

    for ev in events or []:
        blob = " ".join(str(ev.get(k) or "") for k in
                        ("description", "tooltip", "node", "tag", "name", "marks"))
        for name in EVENT_PATTERNS:
            consider(name, blob, ev.get("activation"), ev.get("expiry"),
                     ev.get("tag"), ev.get("node"), ev.get("fees"))

    return found


_TIER_TABLE = re.compile(r"Tier(\w+?)Table(\w+?)Rewards")


def read_bounty_jobs(pools: dict, syndicate_missions, now: datetime | None = None) -> dict:
    """
    What the worldstate says about each bounty on offer, keyed by our own group
    names. `{group: {"letter": "A", "stages": 4, "minMR": 2}}`.

    This said `"type": "..."` until 2026-08-27 and was wrong for as long as it
    said it: the field was read here and never copied into the group row below,
    so no build has ever emitted one. Checked rather than assumed - 0 of 24
    groups carried a `type` in the live payload while 20 of 23 DE jobs carried a
    `jobType`.

    Two facts come out of this that nothing else can supply, and one that only
    confirms what we already knew:

      * **the rotation letter, per tier.** DE put it in each job's uniqueName -
        `…TierDTableARewards` - and Table<Y> IS the letter. Until now it was
        derived by matching today's reward pool against DE's static table, which
        works but only for a bounty publishing all three letters, and produces
        one answer for a whole family. The worldstate publishes it per tier, and
        the tiers genuinely disagree: read on 2026-08-24, every Ostron and
        Solaris tier was on C while three of the six Cambion Drift tiers were on
        A. One of those, `Level 30 - 40`, publishes only rotations A and B - so
        the family answer was naming a letter that bounty does not have.
      * **the stage count.** `standingStages` has one entry per stage, and its
        length is 3, 4 or 5 by tier - not the four `objectivesOf` assumed.
      * `enemyLevels`, which is the same answer as the group's own name and is
        used here only to join the two together.

    **The join needs all three parts of its key.** Section and levels alone are
    ambiguous: on the Cambion Drift, `Cleanse the Land` and `Isolation Vault
    Chamber B` are both fought at 30-40 under the same syndicate. The vault
    jobs carry a `VaultBounty` prefix in the uniqueName, which is what tells
    them apart - and which family a group belongs to we already know.
    """
    if not syndicate_missions:
        return {"jobs": {}, "windowEnd": None}

    live = {}
    ends = []
    for entry in _one_window(
            [e for e in syndicate_missions
             if SYNDICATE_SECTION.get(e.get("syndicate")) and (e.get("jobs") or [])],
            now or datetime.now(timezone.utc)):
        sid = SYNDICATE_SECTION[entry["syndicate"]]
        if entry.get("expiry"):
            ends.append(entry["expiry"])
        for job in entry.get("jobs") or []:
            name = job.get("uniqueName") or ""
            m = _TIER_TABLE.search(name)
            levels = job.get("enemyLevels") or []
            if not m or not levels:
                continue          # Narmer bounties carry no tier at all
            key = (sid, tuple(levels), "VaultBounty" in name)
            live[key] = {
                "letter": m.group(2).upper(),
                "stages": len(job.get("standingStages") or []) or None,
                "minMR": job.get("minMR"),
                # No `type`. It was carried here and dropped again three lines
                # below, where the group row copies `letter`, `stages` and
                # `minMR` and nothing else - so it never reached the payload and
                # the docstring above said it did. DE publish `jobType` as a
                # path identifier (`VenusHelpingJobResource`), not a name; the
                # readable version is WFCD's own mapping table, which needs the
                # owner's approval and a licence read before it could be used at
                # all. See `TODO.md`.
            }

    out = {}
    for sid, by_group in (pools or {}).items():
        for group in by_group:
            levels = official.group_levels(group)
            if not levels:
                continue
            rec = live.get((sid, tuple(levels), bounty_family(group) == "vault"))
            if rec:
                out[group] = dict(rec)
    # The board turns over for everybody at once, so this is one instant rather
    # than one per family. Carried separately from `families` because a
    # published letter needs an anchor to be walked forward from, and it should
    # not depend on the reward-matching having also succeeded.
    return {"jobs": out, "windowEnd": min(ends) if ends else None}


def build_bounty_meta(pools: dict, syndicate_missions, events, checked: bool,
                      now: datetime | None = None, resources: dict | None = None) -> dict:
    """The whole bounty block of the payload.

    `resources` is `ExportResources` as path -> name, used only to turn a job's
    `requiredItems` into something a reader recognises. Optional because every
    other part of this block predates it and a build without the manifest should
    lose the fee line rather than the bounty data.
    """
    resources = resources or {}
    families = derive_bounty_rotation(pools, syndicate_missions, now) if checked else {}
    live = find_live_events(events) if checked else {}

    # Every bounty whose payout depends on the letter, with the letters it
    # actually publishes: a couple of tiers publish two rather than three, and
    # the page has to be able to tell "you want nothing in rotation C" apart
    # from "this bounty has no rotation C".
    read = (read_bounty_jobs(pools, syndicate_missions, now) if checked
            else {"jobs": {}, "windowEnd": None})
    jobs = read["jobs"]

    groups = {}
    for sid, by_group in (pools or {}).items():
        for group, rotations in by_group.items():
            if len(rotations) >= 2:
                row = {"family": bounty_family(group),
                       "rotations": "".join(sorted(rotations))}
                job = jobs.get(group)
                if job:
                    # The letter DE published for THIS tier, which outranks the
                    # family answer derived from reward matching - see
                    # read_bounty_jobs. Kept beside the family rather than
                    # replacing it, because a build that cannot reach the
                    # worldstate still has the derived one to fall back on.
                    if job.get("letter"):
                        row["letter"] = job["letter"]
                    if job.get("stages"):
                        row["stages"] = job["stages"]
                    if job.get("minMR"):
                        row["minMR"] = job["minMR"]
                groups[group] = row

    # How far each published letter is from the derived family answer. Two
    # independent methods disagreeing is worth saying out loud rather than
    # silently preferring one of them.
    checked_letters = [(g, r["letter"], families.get(r["family"], {}).get("letter"))
                       for g, r in groups.items() if r.get("letter")]
    disagreed = [g for g, pub, fam in checked_letters if fam and pub != fam]

    return {
        "cycleMinutes": CYCLE_MINUTES,
        "sequence": SEQUENCE,
        "checked": bool(checked),
        "families": families,
        "windowEnd": read["windowEnd"],
        "published": len(checked_letters),
        "disagreed": sorted(disagreed),
        "groups": groups,
        # every limited-time bounty we know of, with the window if it is running
        "events": {group: _event_row(group, name, live.get(name), resources)
                   for group, name in EVENT_BOUNTIES.items()},
    }


def _event_row(group: str, name: str, live: dict | None, resources: dict) -> dict:
    """One `meta.bounties.events` row: the event, its window, and what a run costs.

    **The fee is per tier, and only the tier we rank carries one.** DE publish
    `requiredItems` on the job rather than on the Goal, so the standard Plague
    Star run has none while the Advanced run - which is the row this project
    ranks, after `fold_event_enemies` renames it - spends two event materials.
    Matching on the levels in the group name is what keeps those apart; a fee
    attached to the event as a whole would say the wrong thing about the run
    nobody here is being sent on.

    `fees` comes off the row unresolved and does not survive into the payload:
    a `/Lotus/StoreItems/...` path is not something to show a reader, and the
    page has no way to turn one into a name.

    No window means the event is not running and there is nothing to charge for,
    so nothing is said either way.

    **A build that could not reach DE falls back to `EVENT_FEES`**, because the
    fee is first-party-only and the published site is almost never first-party.
    The fallback is consulted only when DE were not reached *at all*: if they
    answered, a tier they list no fee for genuinely has no fee, and a table
    written from an older sighting must not contradict them.
    """
    row = {"event": name, **(live or {})}
    fees = row.pop("fees", None)
    levels = official.group_levels(group)
    if not levels or not row.get("expiry"):
        return row
    if not fees:
        known = EVENT_FEES.get((name, tuple(levels)))
        if known:
            row["fee"] = sorted(known)
        return row
    for fee in fees:
        if list(fee.get("levels") or []) != levels:
            continue
        named = [resources[p] for p in store_items_to_real(fee.get("items"))
                 if p in resources]
        # Every path or none. A half-named fee would read as a shorter bill than
        # the one the game actually takes, which is worse than not saying it.
        if named and len(named) == len(fee.get("items") or []):
            row["fee"] = sorted(named)
        else:
            # Said out loud rather than dropped quietly. This is the one case
            # where DE answered and we still publish nothing, so silence here
            # would hide a fee that had changed into something unnameable -
            # and `EVENT_FEES` would go on serving the old one to every
            # proxied build with nothing to say it had drifted.
            log(f"bounties: ! {group} charges a fee whose items could not all "
                f"be named - {', '.join(fee.get('items') or [])}")
        break
    return row


# --------------------------------------------------------------------------
# where relics can be cracked right now
# --------------------------------------------------------------------------
#
# Requiem is left out. Those fissures take Requiem relics, which come from Kuva
# Liches and carry no Prime parts, so a Requiem fissure is not somewhere this app
# can send anyone. Omnia stays, and is the one tier that fits anything: the wiki
# is explicit that it opens "Lith, Meso, Neo and Axi Relics (but not Requiem)",
# so it fits whatever you are holding.
#
# This list marks the ranking, it never scores it. A fissure moves every hour or
# two while the ranking is built from drop tables that move every few months, so
# letting it into the score would reshuffle the list hourly for a reason that
# has expired by the time anyone reads it.
FISSURE_TIERS = ("Lith", "Meso", "Neo", "Axi", "Omnia")


def build_fissures(raw, now: datetime) -> list:
    """
    The fissures still running, each carrying the moment it ends.

    Expiry is the whole point. A build is hours old by the time anyone reads it,
    so the page cannot be handed a list of fissures and told to trust it - it is
    handed the end time of each and drops the ones that have passed. That makes
    the list wrong only ever by omission, which is the safe direction: it can
    stop marking a node that is in fact still a fissure, but it cannot send
    anybody to one that stopped being one two hours ago.
    """
    out = []
    for entry in raw or []:
        tier = str(entry.get("tier") or "")
        if tier not in FISSURE_TIERS or not _is_live(entry, now):
            continue
        node = str(entry.get("node") or "").strip()
        if not node:
            continue
        out.append({
            "node": node,
            "tier": tier,
            # `mode` (the worldstate's missionType) used to be emitted here and
            # nothing ever read it - free-form third-party text sitting in the
            # shipped payload one template edit away from a sink, while `tier`
            # two lines up is refused unless it matches one of five literals.
            # If a badge ever wants to say "a Lith Defense fissure is running
            # here", bring it back through the same allowlist rather than
            # straight off the wire.
            "ends": _instant(entry.get("expiry")).isoformat(timespec="seconds"),
            # Steel Path, and the Railjack ones, which are their own missions
            # with their own tables rather than an overlay on a normal node
            "hard": bool(entry.get("isHard")),
            "storm": bool(entry.get("isStorm")),
        })
    order = {t: i for i, t in enumerate(FISSURE_TIERS)}
    out.sort(key=lambda f: (order[f["tier"]], f["hard"], f["storm"], f["ends"]))
    return out


# How old DE's worldstate may be and still count as a live first-party answer.
#
# **Defined in `sources.py` and imported, since 2026-09-04.** It used to live
# here, and then `upstream_signature` needed the same judgement — a second copy
# of a threshold that has to agree with the first is the shape this project has
# been bitten by before. `sources.py` is the lower of the two, so it owns it.
WORLDSTATE_MAX_AGE = sources.WORLDSTATE_MAX_AGE


# How long the feed log keeps a build. One entry per build, and the ten-minute
# cron means about 144 a day — a few kilobytes, which is why this is a sidecar
# file rather than something the 2MB payload carries.
FEED_LOG_HOURS = 24

# Where a runner finds the log it is continuing. A fresh checkout has no `data/`
# and the ten-minute build writes no cache, so the previously **published** copy
# is the only place a CI build's own history survives. Overridable so a fork
# publishing elsewhere is not silently reading this one's numbers.
PUBLISHED_FEED_LOG = os.environ.get(
    "PRIMEHUNTER_FEED_LOG",
    "https://etheras.github.io/Warframe_Prime_Hunter/data/feed-log.json")


def read_feed_log(published_url: str | None) -> list:
    """
    The rolling record of which source answered, from wherever it survived.

    It cannot live in `.cache`: the ten-minute build restores that read-only and
    never writes one — deliberately, since saving it 144 times a day would evict
    everything else the repo keeps — so a cached log would miss 143 runs in 144.
    It lives in `data/feed-log.json`, deployed beside the payload, and each build
    picks up where the last one left off.

    Locally that is the copy on disk. On a runner the checkout has no `data/`, so
    the previously **published** file is fetched instead, which is the only place
    a CI build's own history exists. Best effort by design: a missing or
    unreachable log starts a new one rather than failing a build over
    bookkeeping.
    """
    local = os.path.join(DATA_DIR, "feed-log.json")
    if os.path.exists(local):
        try:
            with open(local, encoding="utf-8") as fh:
                rows = json.load(fh)
            if isinstance(rows, list):
                return rows
        except (OSError, ValueError):
            pass
    if not published_url:
        return []
    answered = None
    try:
        req = urllib.request.Request(published_url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=20) as resp:
            answered = sources.response_facts(resp)
            raw = limits.read_capped(resp, limits.MAX_FEED_LOG, "feed log")
        rows = json.loads(raw.decode("utf-8"))
        return rows if isinstance(rows, list) else []
    except Exception as exc:                    # noqa: BLE001 - never fatal
        # Never fatal to the build, but a log over its size is kept as evidence
        # and fails the run once it has published, as any source's is.
        if isinstance(exc, limits.TooLarge):
            sources.record_refusal("feed log", published_url, exc, answered=answered)
        log(f"  feed log: no previous copy ({exc})")
        return []


def trim_feed_log(rows: list, now: datetime) -> list:
    """The last `FEED_LOG_HOURS`, oldest first, and nothing that cannot be dated."""
    cutoff = now - timedelta(hours=FEED_LOG_HOURS)
    out = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("at"):
            continue
        try:
            at = datetime.fromisoformat(str(row["at"]).replace("Z", "+00:00"))
        except ValueError:
            continue
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        if at >= cutoff:
            out.append(row)
    return sorted(out, key=lambda r: r["at"])


def de_outcome(offline: bool, asked: bool, too_old: bool, refused: bool) -> str:
    """
    What Digital Extremes did on this build, for `data/feed-log.json`.

    `de` is what DE did, separately from what the site ended up using: a 403 the
    proxy covered leaves the payload current and is still a refusal, and
    conflating those is how the first "intermittent" reading went wrong.

    **Every outcome in which no request was made is its own**, and that is the
    whole design of this vocabulary rather than a detail of it. The log exists to
    answer one question — *how often do DE actually reply* — and any never-asked
    build that reads as `ok` inflates precisely that number. `offline` had this
    treatment from the start. `unasked` did not, and the gap was live between
    `d3ca157` and 2026-09-09:

      `--no-first-party` skips the worldstate step outright, so nothing enters
      `STALE`, `ws_age` is `None` and `too_old` is `False` — every test the old
      expression had fell through to `ok` for a build that sent DE nothing. The
      light CI path passes that flag, so 26 of the 27 light builds in the
      deployed log claimed a reply and one had asked. 72.2% apparent against
      2.8% real, in the direction that hides the problem.

    Two things rode on it, and the second is why this is not bookkeeping. The
    measurement that justified `--no-first-party` — 11 of 181, 6.1% — could no
    longer be reproduced from the log it came from. And the canary could not be
    found: the daily full build still asks once, deliberately, to learn whether
    Akamai has lifted the block, and its answer was one row among twenty-six
    wearing the same value.

    `offline` outranks `unasked` because they are different news. Neither sent a
    request, but `--offline` could not have, and `--no-first-party` chose not to
    against a host that answers from the owner's own machine every time.

    Both are kept in the record rather than dropped, because "no request was
    made" is different news from "no build ran".
    """
    if offline:
        return "offline"
    if not asked:
        return "unasked"
    if too_old:
        return "stale"
    if refused:
        return "refused"
    return "ok"


def event_nodes_from(events) -> list[dict]:
    """Every live event's nodes, by name, with its window: `meta.eventNodes`.

    DE's drop table lists event missions permanently as `Event: Planet/Node` and
    never says which event runs them, so the planner cannot know from the table
    whether one exists today. Owner's decision, 2026-09-24: find it out
    deterministically rather than behind a switch. DE's own `Goals` carry the
    node as an id (`EventNode8`) and DE's region manifest has no row for any
    `EventNode`, so the names come from WFCD's events feed, which gives them:
    measured that day, Razorback Armada on node `Corb`, 2026-09-21 to 25.

    Only `node` and `concurrentNodes` are mission nodes. `victimNode` is the
    relay an alert is staged from, not a place it sends you.
    """
    out = []
    for e in events or []:
        if not isinstance(e, dict):
            continue
        nodes = [n for n in [e.get("node"), *(e.get("concurrentNodes") or [])]
                 if isinstance(n, str) and n.strip()]
        if not nodes or not e.get("expiry"):
            continue
        out.append({"event": e.get("description") or e.get("tag") or "an event",
                    "nodes": nodes, "activation": e.get("activation"),
                    "expiry": e.get("expiry")})
    return out


# The source keys the page's banner already names, per feed that can come from
# WFCD. Baro's feed is left out on purpose: the banner has no reader's name for
# its key, and naming one would withdraw its "everything else is current" line.
# His window is compared against the reader's clock anyway.
PROXY_STALE_KEYS = {
    "vaultTrader": ("api_vaulttrader",),
    "bounties": ("api_syndicatemissions", "api_events"),
    "fissures": ("api_fissures",),
}


def flag_stale_proxy(feed_source: dict, age: float | None) -> list[str]:
    """Mark the feeds WFCD answered as stale when WFCD's own worldstate is older
    than DE's is allowed to be. Returns the keys it marked.

    Found 2026-09-24: the proxy served a worldstate two hours old behind a 200,
    and `from_chain` takes any non-empty answer as good, so the deployed build
    shipped every feed from it, no fissures at all, and an empty `meta.stale`.

    **It does not fall back to our cached copy**, although that was the first
    idea. On the runner that copy is DE's own worldstate from whenever DE last
    answered, measured at 12,410 minutes old on 2026-09-24. So WFCD's two hours
    is still the best answer to hand. What was missing was honesty, not a better
    source: the banner now says how old WFCD's copy is, from WFCD's own stamp.
    `PROJECT.md §7`, *WFCD's worldstate is judged by its age, as DE's is*.
    """
    if age is None or age <= WORLDSTATE_MAX_AGE:
        return []
    marked = []
    for feed, keys in PROXY_STALE_KEYS.items():
        if feed_source.get(feed) != "proxy":
            continue
        for key in keys:
            if key not in STALE:
                STALE.append(key)
            STALE_AGE[key] = time.time() - age
            marked.append(key)
    return marked


def from_chain(what, de_fresh, proxy, de_cached):
    """
    One live feed, from the best source that answers.

    **Digital Extremes, then WFCD, then our own cached copy. Always, in that
    order.** Owner's decision, 2026-08-28. A step is taken when the one before it
    errors or comes back empty, and nothing about the feed or the circumstances
    reorders it.

    Returns `(value, "worldstate" | "proxy" | "cache" | None)` so the caller can
    say which answered without deciding anything itself. It exists as one
    function rather than three copies because the guarantee is the *order*: three
    copies can be edited to disagree, and the disagreement would be invisible
    until the day a fallback was needed.

    The bug it fixes: `fetch` answers a failed refresh by handing back cached
    bytes, so a 403 from DE produced a *usable* worldstate and the proxy was
    never asked at all. The published site served 69-minute-old fissures while a
    fresh copy of the same document sat one request away. Hence `de_fresh` is
    given the worldstate only when it was really refreshed — a reused copy is not
    a first-party answer, it is the last resort wearing a first-party name.

    An exception from the proxy is a miss, exactly as an empty answer is: this
    is the fallback path, and a fallback that can raise is not a fallback.
    """
    value = de_fresh()
    if value:
        return value, "worldstate"
    try:
        value = proxy() or None
    except SystemExit:                        # `fetch` aborts a cold critical miss
        log(f"  proxy: {what} unavailable")
        value = None
    except Exception as exc:                  # noqa: BLE001 - any failure is a miss
        log(f"  proxy: {what} failed ({exc})")
        value = None
    if value:
        return value, "proxy"
    value = de_cached()
    if value:
        return value, "cache"
    return None, None


# Where a build's refused downloads are written, beside the data and never
# published: *Assemble the site* copies named files only, and `serve.py` serves
# named files only. The workflow reads it to fail the run. None on `--check`,
# which writes nothing.
REFUSAL_REPORT: str | None = os.path.join(DATA_DIR, "refused.json")


def report_refusals(rows: list[dict], path: str | None) -> None:
    """
    Say, as loudly as a log can, that a download was refused for its size, and
    keep the record of it. Owner's decision, 2026-10-02: a body over five times
    the copy held is treated as a possible attack, the site still publishes from
    the cached copy, and the run then fails - so the record below is what anyone
    troubleshooting it will have, because the body itself was never kept.

    Runs however the build ended, from the `finally` at the foot of this file,
    because a refusal can come before a cold failure stops the build. A build
    that refused nothing removes an old report, so it can never outlive the
    build that wrote it.

    Every printed line starts with a label of ours, and every value in it went
    through `sources.printable`: the runner obeys `::` at the start of a line,
    after leading spaces, and the head of a hostile body is the place to try it.
    """
    if not rows:
        if path and os.path.exists(path):
            os.remove(path)
        return
    if path:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(rows, fh, indent=2, ensure_ascii=True)
    bar = "!" * 60
    print(bar)
    print(f"!!! REFUSED {len(rows)} DOWNLOAD(S) FOR SIZE - treat as a possible attack")
    for r in rows:
        print(f"  source    {r['source']}")
        print(f"  url       {r['url']}")
        print(f"  at        {r['at']}")
        print(f"  caught    {r['stage']} - {r['seen']:,} bytes against a {r['limit']:,} limit"
              if r.get("seen") is not None and r.get("limit") is not None
              else f"  caught    {r['stage']}")
        print(f"  held      {r['held']:,} bytes, so {r['ratio']}x the copy it would replace"
              if r.get("held") else "  held      nothing to compare with - the backstop applied")
        print(f"  status    {r.get('status')}")
        for name, value in r.get("headers") or []:
            print(f"  header    {name}: {value}")
        print(f"  head      {r['head'] or '(nothing read - refused on its declared size)'}")
        if r.get("headDecoded"):
            print(f"  decoded   {r['headDecoded']}")
        print(f"  head hex  {r['headHex'] or '-'}")
        print("  " + "-" * 58)
    try:
        where = os.path.relpath(path, ROOT) if path else "above only (--check)"
    except ValueError:                          # another drive, on Windows
        where = path
    print(f"  the bodies were not kept; the record is {where}")
    print("  if a source genuinely grew, --accept-growth SOURCE lets one run through")
    print(bar)


def main() -> int:
    ap = argparse.ArgumentParser(description="Build the Warframe Prime Hunter data payload.")
    ap.add_argument("--offline", action="store_true", help="rebuild from the HTTP cache only")
    ap.add_argument("--verbose", action="store_true", help="print join diagnostics")
    ap.add_argument("--source", choices=["official", "mirror"], default="official",
                    help="drop data source (default: official, mirror is the fallback)")
    ap.add_argument("--if-changed", action="store_true",
                    help="exit without rebuilding when no upstream has moved")
    ap.add_argument("--check", action="store_true",
                    help="report whether upstream changed, then exit; writes nothing")
    ap.add_argument("--with-images", action="store_true",
                    help="download item artwork into assets/img/ so the site needs "
                         "no CDN (about 14 MB). Only needed once - after that the "
                         "folder is kept up to date automatically")
    ap.add_argument("--no-images", action="store_true",
                    help="ignore assets/img/ this run and point the site at the CDN")
    ap.add_argument("--refresh-images", action="store_true",
                    help="also re-check artwork already on disk against the CDN "
                         "(adds about a minute; only needed if DE repaints an item)")
    ap.add_argument("--allow-degraded", action="store_true",
                    help="publish even if a source was unreachable with nothing cached "
                         "(default: refuse, so a cold failure never silently thins the site)")
    ap.add_argument("--no-first-party", action="store_true",
                    help="do not ask Digital Extremes for the worldstate; go "
                         "straight to the WFCD proxy. For addresses DE refuse "
                         "(their edge blocks datacentre ranges) - see "
                         "ASK_FIRST_PARTY in tools/sources.py")
    ap.add_argument("--accept-growth", default="", metavar="SOURCE[,SOURCE]",
                    help="let these sources past the five-times size ceiling for "
                         "this run only, still under the 256 MB backstop - for a "
                         "source that genuinely grew. Names as the build logs them, "
                         "e.g. api_items. See tools/limits.py")
    args = ap.parse_args()
    off = args.offline
    global REFUSAL_REPORT
    if args.check:
        REFUSAL_REPORT = None
    accepted = [s.strip() for s in args.accept_growth.split(",") if s.strip()]
    unnamed = [s for s in accepted if not re.fullmatch(r"[A-Za-z0-9_.-]+", s)]
    if unnamed:
        raise SystemExit("--accept-growth: not a source name: " + ", ".join(unnamed))
    sources.ACCEPT_GROWTH = set(accepted)
    # One flag, two readers: the feed fetch below and `upstream_signature`,
    # which asks the same question about the same document. A second copy of
    # this decision is how the fingerprint and the feeds disagreed once before.
    sources.ASK_FIRST_PARTY = not args.no_first_party

    print("Warframe Prime Hunter data build")
    print("-" * 60)

    # ---- freshness gate --------------------------------------------------
    state = load_state()
    if args.check or args.if_changed:
        sig = upstream_signature(off)
        prev = state.get("signature") or {}
        moved = [k for k in set(sig) | set(prev) if sig.get(k) != prev.get(k)]
        if args.check:
            for k in sorted(set(sig) | set(prev)):
                flag = "CHANGED" if k in moved else "same"
                log(f"{k:12} {flag:8} {prev.get(k, '-')} -> {sig.get(k, '-')}")
            print("-" * 60)
            print("stale - a rebuild would pick up changes" if moved else "up to date")
            return 0 if moved else 2
        if not moved and state.get("built"):
            # This used to stop here, and for the heavy sources it still does:
            # everything below now comes out of the HTTP cache, which takes well
            # under a second and touches nobody's servers.
            #
            # It no longer stops entirely, because one source has certainly moved
            # - the fissure list always has, it turns over every hour or two -
            # and it is small enough to fetch on any schedule. So a scheduled run
            # that finds nothing new still costs one small request and a local
            # rebuild, and comes back with somewhere to crack relics tonight.
            log(f"no upstream changes since {state.get('built')} - "
                f"rebuilding from cache, with a fresh fissure list")
            off = True
        else:
            log("upstream changed: " + (", ".join(sorted(moved)) or "first run"))

    # ---- fetch -----------------------------------------------------------
    # Neither of these is fatal: the catalogue can be rebuilt from DE's export
    # and parts can be reconstructed from the drop table.
    log("wiki: Prime page")
    wiki_blob = fetch(WIKI_RAW.format(title="Prime"), "wiki_prime", off, critical=False)
    prime_wikitext = wiki_blob.decode("utf-8", "replace") if wiki_blob else None

    log("api: item database (name, image, vault state, components)")
    items_raw = fetch_json(ITEMS_API, "api_items", off, critical=False) or []

    # One document, several feeds. DE publish the whole worldstate in one place
    # and regenerate it every 60 seconds, so it is fetched once here and read by
    # everything below that used to have its own endpoint on the proxy.
    # `--no-first-party` reads the cached copy and sends nothing. Not an
    # optimisation: this address has been refused 94% of the time, and asking
    # anyway 144 times a day is what hard rule 11 exists to stop. `sources.py`
    # has the measurement beside `ASK_FIRST_PARTY`. The chain below then starts
    # at WFCD, which answers a datacentre.
    if sources.ASK_FIRST_PARTY:
        log("worldstate: Digital Extremes' live worldstate")
        worldstate = fetch_json(WORLDSTATE, "de_worldstate", args.offline,
                                critical=False, optional=True, max_age=3 * 3600)
    else:
        # `None`, not the cached copy. Reading DE's last answer here and letting
        # it flow on would have `meta.feeds` report `worldstate` for a document
        # nobody asked for this build — presenting a reused copy as a
        # first-party one, which is the exact trap `from_chain` was written to
        # close. The content check on `Time` would usually catch it; "usually"
        # is not the standard for a provenance claim. Start at WFCD instead.
        log("worldstate: not asked - this address is refused; starting at WFCD")
        worldstate = None

    # ── the source chain, and it is the same for every live feed ──────
    #
    # **Digital Extremes, then WFCD, then our own cached copy. Always, in that
    # order.** Owner's decision, 2026-08-28. Each step is taken when the one
    # before it errors or comes back empty; nothing about the feed or the
    # circumstances changes the order.
    #
    # The bug it fixes: `fetch` answers a failed refresh by handing back the
    # cached bytes, so a 403 from DE produced a *usable* worldstate and the
    # proxy was never asked. The published site served 69-minute-old fissures
    # while a fresh copy of the same document sat unused one request away. DE
    # sit behind Akamai, which refuses datacentre address ranges, so CI draws a
    # 403 intermittently and there is nothing to change about the request — see
    # `TODO.md`. This is the part that was ours to fix.
    #
    # So a reused copy is deliberately NOT treated as a first-party answer: the
    # feeds ask the proxy first and fall back to it only if that fails too.
    #
    # Staleness is judged on the **content**, not only on the transport. `fetch`
    # knows whether the request failed; it cannot know that an edge served a
    # stale object behind a `200`, and DE sit behind Akamai where that shape is
    # not hypothetical. So DE's own `Time` stamp is read as well: measured
    # 2026-08-28, a healthy answer is **36 seconds** old against a declared
    # `Cache-Control: max-age=23`, so an hour-old document has been through
    # something whatever the status code said.
    ws_age = official.worldstate_age(worldstate or {})
    ws_too_old = ws_age is not None and ws_age > WORLDSTATE_MAX_AGE
    ws_stale = "de_worldstate" in STALE or ws_too_old
    ws_fresh = {} if ws_stale else (worldstate or {})
    ws_cached = worldstate or {}
    if ws_too_old:
        log(f"~ worldstate: Digital Extremes stamped it {int(ws_age // 60)} min ago,"
            f" which is past the {WORLDSTATE_MAX_AGE // 60} min it can be and still"
            f" be live — treating it as a cached copy")
        if "de_worldstate" not in STALE:
            STALE.append("de_worldstate")
            STALE_AGE.setdefault("de_worldstate", time.time() - ws_age)
    if ws_stale:
        log("  worldstate: the copy is reused, so the proxy is asked before it")
    # Set only when a feed actually falls back to the cached copy. Without it
    # the banner would report staleness the payload does not contain — the
    # proxy having answered means the data IS current, whatever `fetch` had to
    # do to discover that.
    fell_back_to_cache = False
    # Which source actually answered each live feed, carried on the payload.
    #
    # The build log has said this since the chain shipped, and a log nobody reads
    # is not monitoring: the 403 only happens on the runner, so the one place the
    # answer matters is the published artefact, and that is where this puts it.
    # `curl …/data/prime-data.js | head` now says whether the deployed site is on
    # first-party data, without anyone opening a CI log.
    feed_source: dict[str, str] = {}

    log("api: Varzia / vault trader (live Prime Resurgence rotation)")
    vault_trader, src = from_chain(
        "vault trader",
        lambda: official.vault_trader_from_worldstate(ws_fresh),
        lambda: fetch_json(VAULT_TRADER, "api_vaulttrader", off,
                           critical=False, optional=True),
        lambda: official.vault_trader_from_worldstate(ws_cached))
    feed_source["vaultTrader"] = src or "none"
    if src == "worldstate":
        log(f"  worldstate: Varzia is selling {len(vault_trader['inventory'])} packs")
    elif src == "proxy":
        log("  proxy: Varzia read from WFCD")
    elif src == "cache":
        fell_back_to_cache = True
        log("  cache: Varzia from our copy of DE's worldstate")
    else:
        log("! vault trader unavailable - Resurgence flags will be empty")
        vault_trader = {}

    # Optional on purpose: without these the planner says the bounty rotation is
    # unknown and treats the limited-time bounties as not running, which is a
    # smaller loss than refusing to publish a catalogue that is otherwise whole.
    log("api: bounties on offer + world events (live rotation, Ghoul, Plague Star)")
    # The boards decide which source answers; the events then come from that same
    # source, so a build cannot mix bounties from one hour with events from
    # another and present them as one board.
    syndicate_missions, src = from_chain(
        "bounty boards",
        lambda: official.syndicate_missions_from_worldstate(ws_fresh),
        lambda: fetch_json(SYNDICATE_MISSIONS, "api_syndicatemissions",
                           off, critical=False, optional=True),
        lambda: official.syndicate_missions_from_worldstate(ws_cached))
    feed_source["bounties"] = src or "none"
    if src == "worldstate":
        world_events = official.events_from_worldstate(ws_fresh)
        jobs = sum(len(s["jobs"]) for s in syndicate_missions)
        log(f"  worldstate: {jobs} bounties across {len(syndicate_missions)} boards"
            f" (DE publish this window and the next), {len(world_events)} live event(s)")
    elif src == "proxy":
        world_events = fetch_json(WORLD_EVENTS, "api_events", off,
                                  critical=False, optional=True) or []
        log(f"  proxy: {len(syndicate_missions)} boards read from WFCD")
    elif src == "cache":
        fell_back_to_cache = True
        world_events = official.events_from_worldstate(ws_cached)
        log("  cache: bounty boards from our copy of DE's worldstate")
    else:
        syndicate_missions, world_events = [], []
        log("  bounty boards unavailable - the rotation will read unknown")

    # Event missions by name, for `meta.eventNodes` - see `event_nodes_from`.
    # WFCD's feed whichever source answered the boards above, because it is the
    # only one that names the nodes. `args.offline` like the fissures below: a
    # running event is a question about now, and WFCD's `max-age=120` keeps a
    # repeat inside one build from asking twice.
    event_nodes = event_nodes_from(fetch_json(WORLD_EVENTS, "api_events", args.offline,
                                              critical=False, optional=True) or [])
    if event_nodes:
        log("  events: " + "; ".join(f"{e['event']} on {', '.join(e['nodes'])}"
                                      for e in event_nodes))

    # Fetched live even when everything else is coming from the cache, because
    # this is the one source where a cached copy is worth nothing: every entry
    # in it will have expired. `args.offline` rather than `off` for exactly that
    # reason - only an explicit --offline settles for yesterday's fissures.
    # `max_age`: a fissure lasts an hour or two, so a list that has not changed
    # in three is a broken feed rather than a quiet evening. Without it a `304`
    # from a CDN sitting in front of a failing origin reads as good news, and
    # this shipped a three-day-old empty list for three days without a word —
    # `stale_if_older` carries the measurement.
    log("export: DE public item manifest")
    export_primes, node_levels, export_hash, export_extra = acquire_export(off)
    textures = export_extra.get("textures") or {}
    # What each Prime is built from, in DE's own numbers. Empty when the export
    # index could not be read, which falls the parts back to the item API rather
    # than emptying them - the same safe direction the rest of this file takes.
    de_part_specs = export_extra.get("partSpecs") or {}
    log(f"  parts: DE publish a recipe for {len(de_part_specs)} of "
        f"{len(export_primes)} Primes")

    # What another player pays for a spare, joined on DE's own paths. Enrichment
    # in the strict sense: `{}` here costs a badge and stops a tie-break firing,
    # and nothing else in the payload changes. Asked once a day - see
    # `WM_MAX_AGE` in sources.py for why that is our number rather than theirs.
    wm_prices = market.fetch_prices(args.offline)
    log(f"  platinum: warframe.market priced {len(wm_prices)} tradeable items"
        if wm_prices else
        "  platinum: no warframe.market data - badges and the tie-break are absent")

    # Normalised here rather than beside the fetch, because naming a node needs
    # DE's region export and that arrives on the line above. First party first:
    # the worldstate is DE's own, and the proxy is asked only if it gave us
    # nothing usable.
    def named_fissures(doc):
        """DE's rows, minus the ones there is no name for."""
        rows = official.fissures_from_worldstate(doc, export_extra.get("nodeNames") or {})
        return [f for f in rows if f.get("node")], len(rows)

    # The proxy normalises the same document and can name the Proxima nodes DE's
    # export omits. Asked before the cached copy, never after it: every entry in
    # an hour-old fissure list is closer to expiring than the list admits, and
    # this is the feed where that costs the most.
    fissures_raw, src = from_chain(
        "fissures",
        lambda: named_fissures(ws_fresh)[0],
        lambda: fetch_json(FISSURES, "api_fissures", args.offline,
                           critical=False, optional=True, max_age=3 * 3600),
        lambda: named_fissures(ws_cached)[0])
    feed_source["fissures"] = src or "none"
    if src == "worldstate":
        # Storms are dropped rather than mourned: DE publish no CrewBattleNode
        # row in their region export, so there is no name to give them. Say how
        # many went, because a shorter list with no explanation is how a broken
        # feed looks exactly like a quiet evening.
        lost = named_fissures(ws_fresh)[1] - len(fissures_raw)
        log(f"  worldstate: {len(fissures_raw)} fissures from Digital Extremes"
            + (f", {lost} Railjack storm(s) unnamed and dropped" if lost else ""))
    elif src == "proxy":
        log(f"  proxy: {len(fissures_raw)} fissures read from WFCD")
    elif src == "cache":
        fell_back_to_cache = True
        log(f"  cache: {len(fissures_raw)} fissures from our copy of DE's worldstate")
    else:
        fissures_raw = []
        log("  fissures unavailable - the list will be empty")

    # Baro Ki'Teer's manifest — the fourth live feed, and the one that shipped
    # without a chain.
    #
    # **Fixed 2026-09-04, the same day it shipped.** The first version read
    # `worldstate` directly: DE or nothing. DE 403 the runner's address range,
    # so the deployed site fell back to a cached worldstate written before he
    # arrived, found `Manifest: []`, and showed no Baro errand at all while he
    # was standing on a relay. It worked on the owner's machine, because DE
    # answer from there — which is exactly the shape that reaches production
    # unnoticed.
    #
    # Same trap `from_chain` exists to close, and the same one
    # `upstream_signature` had until earlier the same day. Three now, which is
    # the argument for the rule rather than the instance: **a feed that does not
    # come through this function has no fallback.**
    #
    # It sits here, with the other three, rather than beside the relic join that
    # consumes it — `fell_back_to_cache` is read a few lines below and an
    # assignment after that point would be silently too late.
    log("api: Baro Ki'Teer (his manifest, while he is on a relay)")
    baro_trader, src = from_chain(
        "void trader",
        lambda: official.void_trader_from_worldstate(ws_fresh),
        lambda: official.void_trader_from_proxy(
            fetch_json(VOID_TRADER, "api_voidtrader", off,
                       critical=False, optional=True)),
        lambda: official.void_trader_from_worldstate(ws_cached))
    feed_source["voidTrader"] = src or "none"
    if src == "worldstate":
        log(f"  worldstate: {len((baro_trader or {}).get('manifest') or [])} rows "
            f"on his manifest from Digital Extremes")
    elif src == "proxy":
        log(f"  proxy: {len((baro_trader or {}).get('manifest') or [])} rows "
            f"on his manifest from WFCD")
    elif src == "cache":
        fell_back_to_cache = True
        log("  cache: Baro from our copy of DE's worldstate — his manifest may "
            "predate the visit")
    else:
        log("  void trader unavailable - no Baro errand this build")

    # The banner reports what reached the payload, not what `fetch` had to try.
    # If DE refused and the proxy answered, the live feeds ARE current and
    # saying otherwise would be a second wrong claim in the other direction —
    # readers would be told to distrust data that is fine. The reused copy is
    # only news when something was actually built from it.
    #
    # `not args.offline` matters: with no network the proxy is served from cache
    # too, so "the proxy answered" is not evidence of anything being current. An
    # offline build that cleared this would claim freshness it cannot have —
    # which is the same wrong-in-the-other-direction mistake, made by the code
    # that exists to prevent it.
    log("  feeds: " + ", ".join(f"{k} from {v}" for k, v in sorted(feed_source.items())))

    # Judge WFCD by its own stamp whenever it answered, exactly as DE are judged
    # by `Time` above. `args.offline` rather than `off`, like the fissure feed:
    # this is a question about WFCD right now, not about our cache.
    wfcd_age = None
    wfcd_stale: list[str] = []
    if "proxy" in feed_source.values():
        wfcd_age = sources.proxy_worldstate_age(args.offline)
        wfcd_stale = flag_stale_proxy(feed_source, wfcd_age)
        if wfcd_stale:
            log(f"~ proxy: WFCD's worldstate is {int(wfcd_age // 60)} min old, past the "
                f"{WORLDSTATE_MAX_AGE // 60} min it can be and still be live — its "
                f"feeds are shipped, and flagged stale: {', '.join(wfcd_stale)}")

    # ── the rolling record ────────────────────────────────────────────
    # `meta.feeds` says what happened on THIS build and is overwritten by the
    # next one, so it answers "is the site on first-party data right now" and
    # cannot answer "how often does DE actually reply". The owner asked for the
    # second, which needs a history, so one entry is appended per build and the
    # last 24 hours are kept.
    #
    # `de` is what Digital Extremes did, separately from what the site ended up
    # using. The vocabulary, and why every never-asked build gets an outcome of
    # its own, are in `de_outcome` above.
    outcome = de_outcome(offline=args.offline,
                         asked=sources.ASK_FIRST_PARTY,
                         too_old=ws_too_old,
                         refused="de_worldstate" in STALE)
    built_at = datetime.now(timezone.utc)
    feed_log = trim_feed_log(read_feed_log(PUBLISHED_FEED_LOG), built_at)
    feed_log.append({
        "at": built_at.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "de": outcome,
        "used": dict(sorted(feed_source.items())),
        "full": not args.if_changed,
        # How old WFCD's worldstate was, when WFCD answered anything, so a day of
        # this log says how often their copy stalls, not only how often DE refuse.
        **({"wfcdAge": int(wfcd_age)} if wfcd_age is not None else {}),
    })
    tally = collections.Counter(r.get("de") for r in feed_log)
    log(f"  feed log: {len(feed_log)} build(s) in {FEED_LOG_HOURS}h — "
        + ", ".join(f"{n} {k}" for k, n in sorted(tally.items())))
    if ws_stale and not fell_back_to_cache and not args.offline:
        while "de_worldstate" in STALE:
            STALE.remove("de_worldstate")
        STALE_AGE.pop("de_worldstate", None)
        log("  worldstate: DE refused, the proxy answered — "
            + ("but WFCD's copy is stale, as flagged above" if wfcd_stale
               else "the feeds are current"))

    relic_contents, relic_sources, drop_source, aya_sources, rotation_pools = \
        acquire_drops(off, args.source, args.verbose)

    # Fold an event enemy into the bounty it spawns in - the Hemocyte into
    # Advanced Plague Star - before anything else reads either row: before
    # `tag_access` gates what is left, and before `lvl` is read off node names.
    for enemy, got in fold_event_enemies(relic_sources).items():
        if "unfolded" in got:
            log(f"~ fold: {enemy} left as its own row - {got['unfolded']}")
        else:
            log(f"fold: {enemy} into its bounty - {got['folded']} relic(s), "
                f"{got['added']} of them new to it")

    # Tag what cannot be entered today, so the planner can leave it out while
    # the collection view still says where a relic comes from.
    access = tag_access(relic_sources, aya_sources)
    if access:
        log("access: " + ", ".join(f"{n} row(s) {k}" for k, n in sorted(access.items())))

    # ---- transform -------------------------------------------------------
    print("-" * 60)
    if prime_wikitext:
        catalog = parse_prime_page(prime_wikitext)
        log(f"catalogue: {len(catalog)} entries across "
            f"{len(set(c['category'] for c in catalog))} sections")
    else:
        catalog = []
        log("! wiki unavailable - rebuilding the catalogue from DE's export alone")

    if not catalog and not export_primes:
        raise SystemExit(
            "no catalogue available: both the wiki and DE's public export failed.\n"
            "  Nothing can be built from the drop table alone - try again later."
        )

    # A source that failed with nothing cached leaves a real hole in the output.
    # On a warm run the cache papers over it; on a cold run (every CI run) it
    # does not, so refuse to publish a thinner site by accident.
    if MISSING and not args.allow_degraded:
        raise SystemExit(
            "cold build: no data at all for " + ", ".join(sorted(set(MISSING))) + "\n"
            "  Nothing was cached to fall back on, so the result would be missing\n"
            "  items or artwork. The previous build (if any) has been left alone.\n"
            "  Re-run when the source is reachable, or pass --allow-degraded to\n"
            "  publish an explicitly incomplete build."
        )

    # DE's own key for every Prime in the export, so a picture can be found for
    # one WFCD's item record does not list yet - see `image_for`.
    export_unique = {norm(p["name"]): p.get("uniqueName") for p in export_primes}

    # Primes DE already ships that the wiki page has not listed yet
    known = {norm(c["name"]) for c in catalog}
    fresh = [p for p in export_primes if norm(p["name"]) not in known]
    for p in fresh:
        catalog.append({
            "name": p["name"],
            "category": p["category"],
            "wikiPage": p["name"].replace(" ", "_"),
            "wikiImage": None,
            "wikiFlags": {"vaulted": False, "resurgenceWiki": False, "permanent": False,
                          "baro": False, "special": False, "founder": False},
            # only genuinely "new" if we had a wiki page to compare against
            "fromExport": bool(prime_wikitext),
        })
    if fresh and prime_wikitext:
        log(f"export: +{len(fresh)} Prime(s) not yet on the wiki page: "
            + ", ".join(p["name"] for p in fresh[:6])
            + (" …" if len(fresh) > 6 else ""))
    elif fresh:
        log(f"export: catalogue rebuilt from {len(fresh)} Primes in DE's item data")

    log(f"drops: using the {drop_source} source")
    log(f"relics: {len(relic_contents)} known, {len(relic_sources)} currently farmable")

    by_name: dict[str, dict] = {}
    for it in items_raw:
        n = it.get("name")
        if n:
            by_name.setdefault(norm(n), it)

    catalog_names = [c["name"] for c in catalog]
    resurgence, resurgence_window = build_resurgence_set(
        vault_trader, catalog_names, items_raw)
    log(f"resurgence: {len(resurgence)} items live at Varzia "
        f"({resurgence_window.get('activation', '?')[:10]} -> {resurgence_window.get('expiry', '?')[:10]})")

    varzia_relics = build_varzia_relics(items_raw, vault_trader)
    if varzia_relics:
        log(f"  shelf: {len(varzia_relics)} relics — {', '.join(sorted(varzia_relics))}")
    else:
        # Said out loud rather than quietly falling back to the per-Prime guess
        # that produced 88 of them. No shelf means the crack list is empty and
        # these Primes answer as trade-only, which is true and is not a silent
        # wrong claim - see PROJECT.md.
        log("  shelf: EMPTY — no relic rotation tag matched Varzia's packs. "
            "Either DE renamed the convention or the item database is stale; "
            "Prime Resurgence relics will not be offered this build.")

    # Baro's shelf, which exists only while he does.
    #
    # **Through the chain, like every other live feed — fixed 2026-09-04, the
    # same day it shipped without one.** The first version read `worldstate`
    # directly, which meant DE or nothing. DE 403 the runner's address range, so
    # the deployed site fell back to a cached worldstate from before he arrived,
    # found `Manifest: []`, and showed no Baro errand at all while he was
    # standing on the relay. Locally it worked, because DE answer this machine.
    #
    # That is the same trap `from_chain` exists to close and the same one
    # `upstream_signature` had until earlier today. Three places now, which is
    # the argument for never reaching into `worldstate` directly again: if a
    # feed does not go through this function, it has no fallback.
    # `manifest` is for this build only and is dropped here: the payload has no
    # use for forty rows of mods and ship decorations, and DE's data is not ours
    # to republish (`.gitignore`, first line). `baro_trader` came from the chain
    # above, beside the other three live feeds.
    baro_relics = build_baro_relics(items_raw, (baro_trader or {}).get("manifest") or [])
    baro_window = ({k: baro_trader[k]
                    for k in ("activation", "expiry", "node", "character")}
                   if baro_trader else None)

    # Logged either way, because "empty" is the normal state twelve days in
    # fourteen and a silent empty set is indistinguishable from a broken join —
    # which is exactly how the missing fallback went unnoticed for a day.
    if baro_relics:
        log(f"baro: {len(baro_relics)} relic(s) on his manifest — "
            f"{', '.join(sorted(baro_relics))}")
    else:
        log("baro: no relics on his manifest — normal while he is away "
            f"(window {(baro_window or {}).get('activation', '?')[:16]} -> "
            f"{(baro_window or {}).get('expiry', '?')[:16]})")

    bounties = build_bounty_meta(rotation_pools, syndicate_missions, world_events,
                                 checked=bool(rotation_pools and syndicate_missions),
                                 resources=export_extra.get("resourceNames") or {})

    # The stage counts are known from here on, so each bounty relic's stage rows
    # can be summed into what one draw is worth and how many draws a run makes -
    # before anything reads the sources for more than whether a relic has any.
    staged = collapse_bounty_stages(relic_sources, aya_sources, bounties["groups"])
    log(f"bounty stages: {staged['nodes']} node(s) pay in more than one stage"
        + (f", {staged['dropped']} row(s) only a longer bounty reaches"
           if staged["dropped"] else ""))
    if staged["unknown"]:
        log(f"! bounty stages: headings nobody has taught stage_multiplicity, "
            f"each counted as one reward: {staged['unknown']}")
    if bounties["families"]:
        for fam, f in sorted(bounties["families"].items()):
            log(f"bounties: {fam} on rotation {f['letter']} "
                f"({f['votes']}/{f['of']} bounties agree, until {f['windowEnd']})")
    else:
        log("! bounties: the live rotation could not be read - the planner will "
            "say so rather than guess")
    running = sorted({e["event"] for e in bounties["events"].values() if e.get("expiry")})
    log(f"bounties: limited-time events running - {', '.join(running) or 'none'}")
    # Said out loud because it is the one fact about these events nobody has
    # been able to observe: add it to EVENT_TAGS and the keyword scan stops
    # being how they are found.
    for e in bounties["events"].values():
        if e.get("expiry") and e.get("tag") and e["tag"] not in EVENT_TAGS:
            log(f"bounties: ! {e['event']} is running and DE tag it '{e['tag']}' "
                f"- add that to EVENT_TAGS in tools/build_data.py")
    # Same idea for the fee, and the same reason: it is first-party-only, so the
    # builds that need `EVENT_FEES` are exactly the ones that cannot check it.
    # This fires only on a build that DID reach DE, which is where a correction
    # can come from - if what they publish differs from the table, the table is
    # out of date and a person has to move it.
    for group, e in bounties["events"].items():
        if not e.get("expiry"):
            continue
        levels = official.group_levels(group)
        fee = tuple(e.get("fee") or ())
        if fee and fee != tuple(EVENT_FEES.get((e["event"], tuple(levels or ())), ())):
            log(f"bounties: ! {group} spends {', '.join(fee)} per run "
                f"- update EVENT_FEES in tools/build_data.py")

    if bounties.get("published"):
        log(f"bounties: DE publish the letter for {bounties['published']} of "
            f"{len(bounties['groups'])} tiers"
            + (f"; {len(bounties['disagreed'])} disagree with the derived family "
               f"answer ({', '.join(bounties['disagreed'])})"
               if bounties.get("disagreed") else "; all agree with the derived answer"))

    used_relics: set[str] = set()
    out_items: list[dict] = []
    skipped_non_relic = 0
    unmatched: list[str] = []
    seen_ids: set[str] = set()
    # Which catalogue Prime a component name refers to, if it refers to one at
    # all - see the sub-item fold below. Built once rather than per component.
    catalog_by_norm = {norm(n): n for n in catalog_names}

    for entry in catalog:
        name = entry["name"]
        api = by_name.get(norm(NAME_ALIASES.get(name, name))) or by_name.get(norm(name))
        if api is None:
            unmatched.append(name)

        # components -> relics
        #
        # The component list, the quantities and the ducat values are Digital
        # Extremes' own, from `ExportRecipes_en.json` and `ExportResources_en.json`
        # — see `official.prime_part_specs`. What still comes from the item API
        # is each component's `drops`, which is the relic link and is a separate
        # question from what a Prime is made of.
        #
        # Verified across the whole catalogue before it was switched over, not
        # spot-checked: 583 parts, every name, count and ducat value agreeing
        # with what the item API had been supplying, and no disagreements. So
        # this changes where the numbers come from and, on today's data, nothing
        # about what they are.
        #
        # Six Primes have no DE recipe and only one of them has parts — Kavasa
        # Prime Collar, which DE publish nothing about in any manifest. It keeps
        # the item API's list, which is the documented precedence rather than an
        # exception to it: first party for what DE publish, WFCD for what they
        # do not.
        wfcd_components = (api or {}).get("components") or []
        components = wfcd_components
        spec = de_part_specs.get(name)
        if spec:
            # `drops` borrowed from the matching item-API component, through the
            # same `normalise_part` funnel both spellings already go through —
            # the drop table says "Chassis Blueprint" where the API says
            # "Chassis", and a third spelling from DE has to meet the same fate
            # rather than route around it.
            links = relic_links(spec, wfcd_components, name, relic_contents)
            components = [{
                "name": p["name"],
                "itemCount": p["itemCount"],
                "ducats": p["ducats"],
                "drops": links.get(normalise_part(p["name"]), []),
                # DE's own paths for this part, carried only as far as the
                # warframe.market join below and never emitted. `price_for`
                # tries both, because a Warframe component trades as its
                # blueprint and the outside world knows it by that path.
                "plat": market.price_for(wm_prices, p),
            } for p in spec]

        parts = []
        for comp in components:
            part_name = normalise_part(comp.get("name"))

            # A component that is itself a Prime in the catalogue is a whole
            # weapon, not a part of one: Aklex Prime is built from two Lex
            # Primes. DE publish that as the SAME component twice, one each,
            # and saved progress is keyed on the part name - so two entries
            # called "Lex Prime" share one slot, and the tracker cannot record
            # that you have one of the two. Three clicks completed a four-part
            # item. Fold the copies into one requirement and keep the count,
            # which the store already handles (Ivara Prime needs two of some
            # of hers).
            #
            # Its "drops" are dropped with it, and that is the other half of
            # the bug. DE list the union of every relic dropping any Lex Prime
            # PART - 130 of them - and none of those relics drops a built
            # weapon, so no odds can be attached to any of them (the lookup
            # below searches for "Aklex Prime …" and the relic pays "Lex Prime
            # Barrel"). Carried through, that union made Aklex Prime the only
            # item in the payload flagged farmable on eight relics it could do
            # nothing with, and its card offered nowhere to farm.
            sub = catalog_by_norm.get(norm(part_name))
            if sub and norm(sub) != norm(name):
                prev = next((p for p in parts if p["name"] == part_name), None)
                if prev:
                    prev["itemCount"] = ((prev["itemCount"] or 1)
                                         + (as_int(comp.get("itemCount"), 1) or 1))
                    continue
                parts.append({
                    "name": part_name,
                    "itemCount": as_int(comp.get("itemCount"), 1) or 1,
                    "ducats": as_int(comp.get("ducats")),
                    # the catalogue name to send the reader to. Names, not ids:
                    # an id is minted further down this loop and the sub-item
                    # may not have reached it yet, while names are the
                    # catalogue's own key.
                    "builtFrom": sub,
                    "relics": [],
                })
                continue

            drops = comp.get("drops") or []
            rel_map: dict[str, dict] = {}
            for d in drops:
                loc = d.get("location") or ""
                rk = relic_key(loc if loc.endswith("Relic") else re.sub(r"\s*\([^)]*\)\s*$", "", loc))
                if not rk:
                    continue
                cur = rel_map.setdefault(rk, {"relic": rk, "rarity": d.get("rarity")})
                if d.get("rarity"):
                    cur["rarity"] = d["rarity"]
            if not rel_map:
                continue
            part_relics = sorted(
                rel_map.values(),
                key=lambda r: (TIER_ORDER.get(r["relic"].split()[0], 9), r["relic"]),
            )
            for r in part_relics:
                used_relics.add(r["relic"])
                content = relic_contents.get(r["relic"], {})
                # exact per-refinement odds for this part inside this relic
                want = None
                for item_name, slot in (content.get("rewards") or {}).items():
                    if norm(item_name).startswith(norm(name)) and norm(comp.get("name") or "") in norm(item_name):
                        want = slot
                        break
                if want is None:
                    for item_name, slot in (content.get("rewards") or {}).items():
                        if norm(item_name).startswith(norm(name)):
                            want = slot
                            break
                if want:
                    r["rarity"] = want.get("rarity") or r.get("rarity")
                    r["chances"] = want.get("chances") or {}
                r["farmable"] = r["relic"] in relic_sources

            part = {
                "name": part_name,
                "itemCount": as_int(comp.get("itemCount")),
                # What Baro pays for a spare. A fixed game constant, published
                # per component in the item database, so it needs no guessing -
                # a duplicate Blueprint is 15 ducats whoever you ask. Which is
                # exactly why it was trusted to be a number and was not one.
                "ducats": as_int(comp.get("ducats")),
                "relics": part_relics,
            }
            # What another player pays for a spare, which is the other half of
            # the same question and moves weekly rather than never. Absent
            # whenever warframe.market could not be read or does not list the
            # part, and every reader of it treats absent as "say nothing" - see
            # `PROJECT.md §7`. Shown and tie-broken on; never ranked.
            # Either route to a price, and both are DE's own path rather than a
            # name. The first is the DE-recipe branch above, which resolved it
            # already. The second covers the branch that has no DE recipe to
            # read — one item, Kavasa Prime Collar — where WFCD republish DE's
            # `uniqueName` per component, and it is byte-identical to the
            # `gameRef` warframe.market hold. Without this that item is the only
            # one in the catalogue with no price on any part, for a reason that
            # has nothing to do with warframe.market: they list it.
            price = comp.get("plat") or market.price_for(
                wm_prices, {"path": comp.get("uniqueName")})
            if price:
                part["plat"] = price["plat"]
                if price.get("median") is not None:
                    part["platMedian"] = price["median"]
                if price.get("volume") is not None:
                    part["platVolume"] = price["volume"]
            parts.append(part)

        # Nothing from the item API? Derive the parts from the drop table
        # directly. This is what makes a Prime released hours ago still show
        # its relics, and it also covers anything the API has not indexed.
        if not parts:
            parts = parts_from_droptables(name, relic_contents)
            for p in parts:
                for r in p["relics"]:
                    used_relics.add(r["relic"])
                    r["farmable"] = r["relic"] in relic_sources

        # A relic that pays this whole Prime counts for every part of it. Here,
        # after both routes to `parts`, so a Prime with no DE recipe gets it
        # too, and before `item_relics`, which is what lets it count for
        # `farmable` and the vaulted flag. See `credit_whole_prime`.
        used_relics |= credit_whole_prime(
            parts, whole_prime_relics(name, relic_contents), relic_sources)

        item_relics = sorted(
            {r["relic"] for p in parts for r in p["relics"]},
            key=lambda x: (TIER_ORDER.get(x.split()[0], 9), x),
        )
        farmable_relics = [r for r in item_relics if r in relic_sources]

        # nothing here can come from a relic - see NON_RELIC_CATEGORIES

        if entry["category"] in NON_RELIC_CATEGORIES:

            skipped_non_relic += 1

            continue


        wf = entry["wikiFlags"]
        image = image_for(api, textures, export_unique.get(norm(name)))
        base_id = slugify(f"{entry['category']}-{name}")
        item_id = base_id
        n = 2
        while item_id in seen_ids:
            item_id = f"{base_id}-{n}"
            n += 1
        seen_ids.add(item_id)

        out_items.append({
            "id": item_id,
            "name": name,
            "category": entry["category"],
            "type": (api or {}).get("type"),
            "image": image,
            "wikiUrl": "https://wiki.warframe.com/w/" + entry["wikiPage"],
            "masteryReq": as_int((api or {}).get("masteryReq")),
            "tradable": (api or {}).get("tradable"),
            "releaseDate": (api or {}).get("releaseDate"),
            "vaultDate": (api or {}).get("vaultDate"),
            # Present, and true, only while WFCD's item data has no record of
            # this Prime at all - which is what leaves `releaseDate` empty on a
            # brand-new one, since DE publish no release dates. The sorts read it
            # as "newer than anything dated", where a missing date alone would
            # put the newest Prime last: Citrine Prime, on the morning after its
            # release. Kavasa Prime Collar is undated for a different reason (WFCD
            # know it and give no date), so it does not get this.
            **({"unindexed": True} if api is None else {}),
            "flags": {
                # DE's drop table: vaulted when none of its relics drops
                # anywhere, which is `farmable` from the other side, so the two
                # cannot disagree. WFCD's flag, then the wiki's (V), only for a
                # Prime with no relic parts, where the table has nothing to say.
                # Until 2026-10-02 WFCD's flag decided for every Prime, and was
                # wrong both ways: Xaku, Trumna and Quassus read not vaulted with
                # nothing dropping, and six Railjack-only Primes read vaulted
                # with every part dropping. `PROJECT.md §7`.
                "vaulted": (not farmable_relics) if item_relics
                           else bool((api or {}).get("vaulted", wf["vaulted"])),
                "resurgence": name in resurgence,
                "permanent": wf["permanent"],
                "baro": wf["baro"],
                "special": wf["special"],
                "founder": wf["founder"],
                # the honest signal: can a relic for this be farmed right now?
                "farmable": bool(farmable_relics),
            },
            "parts": parts,
            "relics": item_relics,
            "farmableRelics": farmable_relics,
            # present in DE's export but not yet on the wiki Prime page
            "isNew": bool(entry.get("fromExport")),
        })

    # ---- explain the "special" Primes -----------------------------------
    # The wiki marks these with a bare (S) and no reason, so fetch the reason.
    wiki_keys: set[str] = set()
    for it in out_items:
        if not it["flags"]["special"]:
            continue
        page = it["wikiUrl"].rsplit("/", 1)[-1]
        wiki_keys.add(f"wiki_{page}")
        blob = fetch(WIKI_RAW.format(title=page), f"wiki_{page}", off, critical=False)
        if blob:
            summary = acquisition_summary(blob.decode("utf-8", "replace").replace("\xa0", " "))
            if summary:
                it["acquisition"] = summary
    # a Prime that leaves the catalogue leaves its wiki page cached behind it
    sources.prune_cache(wiki_keys)

    if aya_sources:
        log(f"aya            {len(aya_sources)} drop rows across "
            f"{len({(a['planet'], a['node']) for a in aya_sources})} nodes")
    if skipped_non_relic:
        log(f"skipped        {skipped_non_relic} non-relic entries "
            f"({', '.join(sorted(NON_RELIC_CATEGORIES))})")
    named = sum(1 for i in out_items if i.get("acquisition"))
    if named:
        log(f"special: read the acquisition route for {named} item(s)")

    # ---- which Primes are next in line for the vault --------------------
    # Vaulting runs on a fixed cadence: every Prime Access release vaults the
    # frame from seven releases earlier, on the same day. Verified against all
    # 41 vaulted Warframes in the current data. So the oldest still-farmable
    # frames are the ones about to go, along with the weapons released with them.
    frames = sorted(
        (i for i in out_items
         if i["category"] == "Warframe" and i["flags"]["farmable"]
         and not i["flags"]["permanent"] and i.get("releaseDate")),
        key=lambda i: i["releaseDate"],
    )
    at_risk_dates = {i["releaseDate"][:10] for i in frames[:2]}
    for it in out_items:
        it["vaultSoon"] = bool(
            it["flags"]["farmable"] and not it["flags"]["permanent"]
            and (it.get("releaseDate") or "")[:10] in at_risk_dates)
    if at_risk_dates:
        log(f"vault watch: {sum(1 for i in out_items if i['vaultSoon'])} items in the "
            f"{len(at_risk_dates)} oldest farmable release(s) — "
            + ", ".join(i["name"] for i in frames[:2]))

    out_items.sort(key=lambda i: (
        CATEGORY_ORDER.index(i["category"]) if i["category"] in CATEGORY_ORDER else 99,
        i["name"],
    ))

    # trim the relic table to relics actually referenced by a catalogue item
    def with_levels(srcs):
        """
        Tag sources with the enemy levels they are fought at, where they exist.

        Two routes, because DE publish them two ways. Star-chart nodes are in
        the public export, joined on planet and node name. Bounties are not in
        the export at all - and do not need to be, because DE put the levels in
        the name: `Level 20 - 40 Cetus Bounty` is a bounty fought at 20-40.

        All 13 bounty nodes carried `lvl: null` until 2026-08-24, so a bounty
        lost every level tie-break in the ranking by default - it sorted as
        `Infinity` against real numbers. The worldstate publishes `enemyLevels`
        per tier too, which is the same answer down a second route; the name is
        used because it needs no network and works on a mirror build.
        """
        out = []
        for s0 in srcs:
            row = dict(s0)
            if row.get("kind") == "mission":
                planet = re.sub(r"^Event:\s*", "", row.get("planet") or "").strip()
                lv = node_levels.get(f"{planet}/{row.get('node')}")
                if lv:
                    row["lvl"] = lv
            elif row.get("kind") == "bounty":
                lv = official.group_levels(row.get("node") or "")
                if lv:
                    row["lvl"] = lv
            out.append(row)
        return out

    # ---- what each reward row is worth, in Ducats and Platinum -----------
    #
    # **A build change, not a planner change, and that is the whole point of
    # doing it here.** A relic's rewards carry `item` as a display string —
    # "Akstiletto Prime Blueprint" — with no link to the part that holds
    # `ducats`. The planner cannot reconstruct that link without re-deriving
    # this join in JavaScript against the whole catalogue on every render.
    #
    # **Two spellings per part, and the second is not optional.** The drop table
    # says "Ash Prime Neuroptics Blueprint" where DE's component list says
    # "Neuroptics", because Warframe parts drop as blueprints. Keying on the
    # bare name alone missed **38 of 180 live reward rows and read ~20% low** —
    # measured before this was written, and the reason `normalise_part` exists
    # at all. Emitting both spellings is cheaper and more honest than guessing
    # which one a source will use.
    reward_value: dict[str, dict] = {}
    for it in out_items:
        for p in it.get("parts") or []:
            # A component that is itself a whole Prime carries no ducats of its
            # own and must not be registered: "Lex Prime" as a part of Aklex
            # Prime would otherwise claim the key that Lex Prime's own rewards
            # want. Skipped explicitly rather than relying on `worth` coming out
            # empty, because that is a coincidence and this is a rule.
            if p.get("builtFrom"):
                continue
            worth = {}
            if p.get("ducats"):
                worth["ducats"] = p["ducats"]
            if p.get("plat"):
                worth["plat"] = p["plat"]
            if not worth:
                continue
            # The item's own name, and the drop table's name for it where those
            # differ. `NAME_ALIASES` already holds the one case — the catalogue
            # says "Kavasa Prime Collar" and the drop table pays "Kavasa Prime
            # Kubrow Collar Blueprint" — so this reads the existing answer
            # rather than adding a second place to keep the same fact.
            names = {it["name"], NAME_ALIASES.get(it["name"], it["name"])}
            spellings = [f"{n} {p['name']}" for n in names]
            # **And the part name on its own, when it is already a full name.**
            # Most parts are generic labels — "Chassis", "Blueprint" — which
            # only mean something after the item's name, and registering those
            # bare would let one item's Blueprint answer for all 167. A few name
            # themselves: the drop table pays "Kavasa Prime Band", not "Kavasa
            # Prime Kubrow Collar Kavasa Prime Band", and those rows were
            # unpriced until this was measured. Carrying "Prime" as a whole word
            # is what distinguishes the two, and such names are unique by
            # construction.
            #
            # Split on the raw name, NOT on `norm`, which strips spaces as well
            # as punctuation — `norm("Kavasa Prime Band").split()` is one token
            # and the test silently never fired. That cost a rebuild to find.
            if "prime" in p["name"].lower().split():
                spellings.append(p["name"])
            for spelling in list(spellings):
                spellings.append(f"{spelling} Blueprint")
            for spelling in spellings:
                reward_value.setdefault(norm(spelling), worth)

    relics_out = {}
    for rname in sorted(used_relics, key=lambda x: (TIER_ORDER.get(x.split()[0], 9), x)):
        content = relic_contents.get(rname, {})
        srcs = with_levels(relic_sources.get(rname, []))
        relics_out[rname] = {
            "tier": content.get("tier") or rname.split()[0],
            "code": content.get("code") or rname.split()[-1],
            "vaulted": not srcs,
            "rewards": [
                dict(
                    item=re.sub(r"^\d+\s*X\s+", "", k),
                    qty=int(re.match(r"^(\d+)\s*X\s+", k).group(1)) if re.match(r"^\d+\s*X\s+", k) else 1,
                    rarity=v.get("rarity"), chances=v.get("chances"),
                    # Absent, not zero, when the row is Forma or a part nobody
                    # priced. Zero is a claim ("worth nothing"); absent is the
                    # true one ("not known"), and the tie-break reads it as
                    # "say nothing" rather than as the bottom of the order.
                    **(reward_value.get(norm(re.sub(r"^\d+\s*X\s+", "", k))) or {}),
                )
                for k, v in sorted((content.get("rewards") or {}).items())
            ],
            "sources": srcs,
            "sourceCount": len(srcs),
            # Varzia stocks the current Prime Resurgence rotation, and one Aya
            # buys one relic there. So this marks the relics an Aya can actually
            # be spent on - which is what makes an Aya drop worth anything.
            #
            # Her shelf, read off DE's own relic naming - see
            # `build_varzia_relics`. This was a per-Prime guess until
            # 2026-08-27: any relic holding a part of an offered Prime counted,
            # which marked 88 where she was selling 6.
            "resurgence": rname in varzia_relics,
            # The same idea for Baro, and deliberately the same shape: a relic
            # you cannot farm but can go and buy. The difference is that his is
            # true for two days a fortnight, so the page gates it on
            # `meta.baro` against its own clock - the build only reports what
            # the manifest said when it ran. Owner's decision, 2026-09-04: we
            # keep the relic while he is here and then forget he had it, like
            # any other live feed.
            "baro": rname in baro_relics,
        }

    categories = []
    for cat in CATEGORY_ORDER:
        count = sum(1 for i in out_items if i["category"] == cat)
        if count:
            categories.append({"name": cat, "count": count})
    for cat in sorted({i["category"] for i in out_items} - set(CATEGORY_ORDER)):
        categories.append({"name": cat, "count": sum(1 for i in out_items if i["category"] == cat)})

    # Opt in once with --with-images; after that the folder's existence is the
    # switch, so forgetting the flag cannot silently send the site back to the
    # CDN while 14 MB of local copies sit unused.
    want_images = (not args.no_images
                   and (args.with_images or artwork.have_local_images()))
    local_images = (cache_images(out_items, off, verify=args.refresh_images)
                    if want_images else 0)

    # Every distinct place the artwork on THIS payload is actually loaded from,
    # read off the items after `cache_images` has repointed whatever it took
    # local. `image_for` chooses per item - DE's content.warframe.com wherever
    # their texture manifest answered, WFCD's CDN where it did not - so a build
    # can genuinely use both, and the privacy sentence on the page is only
    # honest if it is derived from this rather than from which host was
    # preferred. Origin only: a path would name every file the reader loaded.
    image_hosts = sorted({
        "/".join(url.split("/")[:3]) if url.startswith("http") else "assets/img"
        for url in (str(it.get("image") or "") for it in out_items) if url
    })

    payload = {
        "meta": {
            "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "itemCount": len(out_items),
            "relicCount": len(relics_out),
            "farmableRelicCount": sum(1 for r in relics_out.values() if not r["vaulted"]),
            "resurgence": resurgence_window,
            # Baro Ki'Teer's visit window. The collection view opens its Baro
            # filter only while he is actually on a relay, and it decides that
            # against its own clock rather than one frozen at build time.
            "baro": baro_window,
            # which bounty rotation is live, and which limited-time bounties
            # exist at all today. A bounty run pays one rotation - the one the
            # clock says - so without this the planner counts rewards you
            # cannot collect. See build_bounty_meta.
            "bounties": bounties,
            # Every live event's mission nodes by name, with its window, so the
            # planner can rank an `Event:` row exactly while its event runs.
            # See `event_nodes_from`.
            "eventNodes": event_nodes,
            "refinements": REFINEMENTS,
            "dropSource": drop_source,
            "newCount": len(fresh) if prime_wikitext else 0,
            # Which source answered each live feed: "worldstate" (Digital
            # Extremes), "proxy" (WFCD), "cache" (our copy of DE's worldstate),
            # or "none". The chain is DE -> WFCD -> cache and this is the record
            # of where it stopped.
            #
            # On the payload rather than only in the build log, because the
            # failure it reports happens on the GitHub runner and nowhere else —
            # DE 403 a datacentre address and answer this machine normally, so a
            # local build can never observe it. The deployed artefact is the only
            # place the answer is true of the site people read, and a log nobody
            # opens is not monitoring.
            "feeds": feed_source,
            # refresh failed but an older copy was reused — data is slightly behind
            "stale": sorted(set(STALE)),
            # When the oldest of those reused copies was actually written. The
            # banner said "an earlier copy is being shown" for a copy ten minutes
            # behind and for one ten days behind, which are not the same news.
            # Absent when nothing was reused.
            "staleSince": (
                datetime.fromtimestamp(min(STALE_AGE.values()), timezone.utc)
                .isoformat(timespec="seconds")
                if STALE_AGE else None
            ),
            # refresh failed with nothing cached — this data is genuinely absent
            "degraded": sorted(set(MISSING)),
            "sources": {
                "catalogue": "https://wiki.warframe.com/w/Prime",
                "newItems": "https://origin.warframe.com/PublicExport (Digital Extremes, official)",
                "items": "https://api.warframestat.us/items",
                "drops": (OFFICIAL_DROPTABLES + " (Digital Extremes, official)"
                          if drop_source == "official"
                          else "https://drops.warframestat.us/data (community mirror)"),
                "resurgence": "https://api.warframestat.us/pc/vaultTrader (live worldstate)",
                "bounties": "https://api.warframestat.us/pc/syndicateMissions + /pc/events"
                            " (live worldstate)",
                "fissures": "https://api.warframestat.us/pc/fissures (live worldstate)",
                # What the artwork URLs on this payload ACTUALLY point at,
                # derived from the items after `cache_images` has had its say
                # rather than from which host was preferred. The old field was a
                # single string chosen by whether artwork is local, so it said
                # `cdn.warframestat.us` for every remote build - including the
                # normal one where DE answered for all 167 - and the site's own
                # privacy sentence named a host it never contacts. A build can
                # use both, and this is the field that can say so.
                "images": (", ".join(image_hosts) if image_hosts else "none"),
                "imageHosts": image_hosts,
            },
        },
        "categories": categories,
        "items": out_items,
        "relics": relics_out,
        # Where Aya drops. One Aya buys one relic of your choosing at Varzia,
        # so it is worth more than a random relic - but it is a currency, not a
        # reward, hence a flat list rather than anything keyed by item.
        "aya": normalise_sources({"Aya": aya_sources}).get("Aya", []),
        # Each carries its own end time, so the page can drop the ones that have
        # closed since the build. Shown, never scored - see build_fissures.
        "fissures": build_fissures(fissures_raw, datetime.now(timezone.utc)),
    }

    os.makedirs(DATA_DIR, exist_ok=True)
    json_path = os.path.join(DATA_DIR, "prime-data.json")
    js_path = os.path.join(DATA_DIR, "prime-data.js")

    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with open(json_path, "w", encoding="utf-8") as fh:
        fh.write(blob)
    with open(js_path, "w", encoding="utf-8") as fh:
        fh.write("/* generated by tools/build_data.py - do not edit by hand */\n")
        fh.write("window.WFPRIME_DATA = ")
        fh.write(blob)
        fh.write(";\n")

    # ---- the same fissures, on their own ---------------------------------
    # Ten kilobytes beside a 1.9 MB payload, and the only part of it with an
    # hour to live. An open page re-reads this every ten minutes and leaves the
    # catalogue alone, so a tab left open learns about a fissure that opened
    # after it loaded without downloading the other 99.5% again.
    #
    # Same origin, always: the page fetches this file from wherever it was
    # served, never api.warframestat.us. That keeps `connect-src 'self'` intact
    # and keeps the reader's address out of a third party's logs - the refresh
    # is the scheduled build's job, and this file is how its answer arrives.
    with open(os.path.join(DATA_DIR, "fissures.json"), "w", encoding="utf-8") as fh:
        json.dump({"generated": payload["meta"]["generated"],
                   "fissures": payload["fissures"]},
                  fh, ensure_ascii=False, separators=(",", ":"))

    # The rolling record of which source answered, one entry per build. A sidecar
    # rather than a field on the payload: 144 builds a day is a few kilobytes,
    # and the next build has to read it back — cheaply, without pulling 2MB to
    # find out what happened yesterday.
    # Atomically, because this is the one write here whose torn form is silent:
    # `read_feed_log` swallows OSError and ValueError, so half a file reads as
    # no file and the 24-hour record starts over. See `write_atomic`.
    write_atomic(os.path.join(DATA_DIR, "feed-log.json"),
                 json.dumps(feed_log, ensure_ascii=False, separators=(",", ":")))

    # remember what upstream looked like, so --if-changed can skip next time
    new_state = {
        "built": payload["meta"]["generated"],
        "signature": upstream_signature(off) if not off else (state.get("signature") or {}),
        "exportHash": export_hash,
        "dropSource": drop_source,
    }
    # compares against the roster the *last* build left behind
    write_changelog(out_items, relics_out, state, new_state)
    save_state(new_state)

    # ---- report ----------------------------------------------------------
    print("-" * 60)
    wf_count = sum(1 for i in out_items if i["category"] == "Warframe")
    with_farm = sum(1 for i in out_items if i["flags"]["farmable"])
    log(f"items          {len(out_items)}  ({wf_count} Warframes)")
    log(f"relics kept    {len(relics_out)}  ({payload['meta']['farmableRelicCount']} farmable)")
    log(f"farmable items {with_farm}")
    log(f"resurgence     {sum(1 for i in out_items if i['flags']['resurgence'])}")
    fis = payload["fissures"]
    log(f"fissures       {len(fis)} running"
        + (f", next closes {min(f['ends'] for f in fis)[11:16]}Z" if fis
           else " (none, or unreachable)"))
    log(f"wrote          data/prime-data.js  ({len(blob)/1024/1024:.2f} MB)")

    if STALE:
        log(f"~ ALERT    reused cached data for: {', '.join(sorted(set(STALE)))}")
    if MISSING:
        log(f"! DEGRADED built with no data at all for: {', '.join(sorted(set(MISSING)))}")

    if unmatched:
        log(f"note: {len(unmatched)} catalogue entries had no item-database match "
            f"(cosmetics/emotes mostly)")
        if args.verbose:
            for u in unmatched:
                print(f"      - {u}")

    no_parts = [i["name"] for i in out_items
                if i["category"] == "Warframe" and not i["parts"]]
    if no_parts:
        log(f"note: {len(no_parts)} Warframes resolved no relic parts: {', '.join(no_parts)}")

    print("-" * 60)
    print("done - open index.html")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        # However the build ended - including a cold failure after a refusal.
        report_refusals(sources.REFUSED, REFUSAL_REPORT)
