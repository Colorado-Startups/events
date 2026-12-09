// The relevance filter: decides whether an event belongs in the Colorado
// startup events hub. Two lanes.
//
//   trusted    every event from a source marked trusted_startup_org in
//              sources.yaml is in, unless the hard blocklist rejects it
//   untrusted  everything else must show BOTH Colorado geography and a
//              startup, founder, tech or investor signal
//
// The hard blocklist rejects obvious noise no matter where it came from:
// dating, wellness, tuition billing, museum programming and support groups
// are never startup events. This is what keeps the hub clean where a generic
// city-wide aggregator feed is not.

/** Noise that is never a startup event, tested against title and description. */
export const HARD_BLOCKLIST = new RegExp(
  [
    "\\byoga\\b",
    "\\bspeed[\\s-]?dating\\b",
    "\\btuition\\b",
    "\\bfee bill\\b",
    "\\bgrading\\b",
    "\\bfossils?\\b",
    "\\bchronic illness\\b",
    "\\bnami\\b",
    "\\bbible\\b",
    "\\bworship\\b",
    "\\bweight[\\s-]?loss\\b",
    "\\bessential oils?\\b",
    "\\bcrafting\\b",
    "\\bknitting\\b",
    "\\bcrochet\\b",
    "\\bpottery\\b",
    "\\bpaint(?:ing)? and sip\\b",
    "\\bline dancing\\b",
    "\\btrivia night\\b",
    "\\bbingo\\b",
    "\\bkindergarten\\b",
    "\\bpreschool\\b",
    "\\bhomeschool\\b",
    "\\bsingles mixer\\b",
    "\\bsingles night\\b",
  ].join("|"),
  "i",
);

/** Colorado places: cities and towns along the Front Range and beyond, plus state mentions. */
const COLORADO_PLACES = new RegExp(
  [
    "\\bcolorado\\b",
    ",\\s*co\\b",
    "\\bco\\s*\\d{5}\\b",
    "\\bdenver\\b",
    "\\bboulder\\b",
    "\\bgolden\\b",
    "\\bcolorado springs\\b",
    "\\bfort collins\\b",
    "\\bft\\.? collins\\b",
    "\\bloveland\\b",
    "\\blongmont\\b",
    "\\blafayette\\b",
    "\\blouisville\\b",
    "\\bbroomfield\\b",
    "\\bwestminster\\b",
    "\\barvada\\b",
    "\\baurora\\b",
    "\\benglewood\\b",
    "\\blittleton\\b",
    "\\bcentennial\\b",
    "\\bgreenwood village\\b",
    "\\bdurango\\b",
    "\\bgrand junction\\b",
    "\\bpueblo\\b",
    "\\bgreeley\\b",
    "\\baspen\\b",
    "\\bbreckenridge\\b",
    "\\bestes park\\b",
    "\\bnederland\\b",
    "\\berie\\b",
    "\\bsuperior\\b",
    "\\bwheat ridge\\b",
    "\\blakewood\\b",
    "\\bthornton\\b",
    "\\bcastle rock\\b",
    "\\bparker\\b",
    "\\bmanitou springs\\b",
    "\\bmonument\\b",
    "\\bvail\\b",
    "\\bsteamboat\\b",
    "\\btelluride\\b",
    "\\bcrested butte\\b",
  ].join("|"),
  "i",
);

/** Startup, founder, tech and investor signals. */
const STARTUP_SIGNALS = new RegExp(
  [
    "\\bstartups?\\b",
    "\\bstart-ups?\\b",
    "\\bfounders?\\b",
    "\\bentrepreneurs?(?:ship)?\\b",
    "\\bventure\\b",
    "\\bventures\\b",
    "\\bventure capital\\b",
    "\\bvc\\b",
    "\\bangel invest(?:or|ing)?s?\\b",
    "\\binvest(?:or|ing|ment)s?\\b",
    "\\bfundrais(?:e|ing)\\b",
    "\\bfunding\\b",
    "\\bpitch(?:es|ing|fest)?\\b",
    "\\bdemo day\\b",
    "\\bdemo night\\b",
    "\\bhackathon\\b",
    "\\baccelerator\\b",
    "\\bincubator\\b",
    "\\bcoworking\\b",
    "\\binnovation\\b",
    "\\btech(?:nology)?\\b",
    "\\bartificial intelligence\\b",
    "\\bai\\b",
    "\\bmachine learning\\b",
    "\\bml\\b",
    "\\bsaas\\b",
    "\\bsoftware\\b",
    "\\bdevelopers?\\b",
    "\\bcoding\\b",
    "\\bopen coffee\\b",
    "\\b1 million cups\\b",
    "\\bsmall business\\b",
    "\\bbusiness owner\\b",
    "\\bbootstrapping\\b",
    "\\bproduct(?:-\\w+)? hunt\\b",
    "\\bnew tech\\b",
  ].join("|"),
  "i",
);

/** Places outside Colorado: their mention without a Colorado place marks an event as out of state. */
const OUT_OF_STATE = new RegExp(
  [
    "\\bnyc\\b",
    "\\bnew york\\b",
    "\\bsan francisco\\b",
    "\\blos angeles\\b",
    "\\bchicago\\b",
    "\\bboston\\b",
    "\\baustin\\b",
    "\\bseattle\\b",
    "\\bmiami\\b",
    "\\batlanta\\b",
    "\\bbay area\\b",
    "\\bsilicon valley\\b",
    "\\blondon\\b",
    "\\btoronto\\b",
    "\\bberlin\\b",
    "\\bsingapore\\b",
  ].join("|"),
  "i",
);

/** True when a 5-digit ZIP in the text is a Colorado ZIP (800xx through 816xx). */
function hasColoradoZip(text) {
  for (const m of String(text).matchAll(/\b(\d{5})(?:-\d{4})?\b/g)) {
    const zip = Number(m[1]);
    if (zip >= 80000 && zip <= 81658) return true;
  }
  return false;
}

/** The text the filter sees: title, location and the start of the description. */
function haystackOf(event) {
  return [event.title, event.location, String(event.description ?? "").slice(0, 2000)].filter(Boolean).join("\n");
}

/**
 * True when the event's text places it in Colorado: a city or town name, a
 * state mention or a Colorado ZIP.
 */
export function isColoradoGeo(text) {
  return COLORADO_PLACES.test(text) || hasColoradoZip(text);
}

/**
 * The relevance verdict.
 * @param {{ title?: string, location?: string|null, description?: string }} event
 * @param {{ trusted?: boolean }} source whether the feed is a trusted startup org
 * @returns {{ accept: boolean, reason: string }}
 */
export function relevanceOf(event, { trusted = false } = {}) {
  const text = haystackOf(event);
  const title = String(event.title ?? "");
  if (!title.trim()) return { accept: false, reason: "no title" };

  const blocked = HARD_BLOCKLIST.exec(text);
  if (blocked) return { accept: false, reason: `hard blocklist (${blocked[0].toLowerCase()})` };

  if (trusted) return { accept: true, reason: "trusted startup org" };

  const geo = isColoradoGeo(text);
  const out = OUT_OF_STATE.test(text);
  if (out && !geo) return { accept: false, reason: "outside Colorado" };
  if (!geo) return { accept: false, reason: "no Colorado geography" };

  if (!STARTUP_SIGNALS.test(text)) return { accept: false, reason: "no startup signal" };
  return { accept: true, reason: "Colorado startup signals" };
}

/** Boolean convenience wrapper. */
export function isRelevant(event, opts) {
  return relevanceOf(event, opts).accept;
}
