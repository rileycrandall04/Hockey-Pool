import type {
  MatchBreakdown,
  ScoredCountry,
  ScoredCountryBreakdown,
  ScoredOwner,
  ScoringMatch,
  Stage,
} from "./types";

// ---------------------------------------------------------------------------
// Scoring constants - the single source of truth for the league rules.
// ---------------------------------------------------------------------------

/** Points for a result in a single match. */
export const WIN_POINTS = 3;
export const DRAW_POINTS = 1;
export const LOSS_POINTS = 0;

/** Per-goal modifiers (regulation + extra time only; shootout PKs excluded). */
export const GOAL_FOR_POINTS = 1;
export const GOAL_AGAINST_POINTS = -0.5;

/** Bonus for conceding zero in a match. */
export const CLEAN_SHEET_POINTS = 1;

/** Group-stage giant-killing: beat a higher-ranked side. */
export const UPSET_POINTS = 5;

/** Flat result for a knockout decided on penalties (no separate draw point). */
export const SHOOTOUT_WIN_POINTS = 5;
export const SHOOTOUT_LOSS_POINTS = 3;

/** Golden Boot: awarded to the owner of the tournament's top scorer. */
export const GOLDEN_BOOT_POINTS = 10;

/**
 * One-time advancement bonus, granted the moment a country appears in a
 * match at the given stage (even before kickoff). `group` and `third`
 * (third-place playoff) grant nothing.
 */
export const ADVANCEMENT_POINTS: Record<Stage, number> = {
  group: 0,
  r32: 2,
  r16: 2,
  qf: 2,
  sf: 2,
  third: 0,
  final: 2,
};

/**
 * Flat podium finish bonuses, awarded once the bracket resolves. Champion
 * (wins the final) gets the most; runner-up (loses the final) and third
 * place (wins the third-place playoff) get consolation bonuses. These are
 * flat — not multiplied by the late-round multiplier.
 */
export const CHAMPION_POINTS = 25;
export const RUNNER_UP_POINTS = 10;
export const THIRD_PLACE_POINTS = 8;

/**
 * Late-round multiplier. Match points (result, goals, clean sheet, shootout
 * bonus) earned in a semifinal or final are worth 1.5x, so the back end of the
 * bracket — and the title game especially — swings the standings. Advancement
 * bonuses and the flat champion bonus are NOT multiplied.
 */
export const ROUND_MULTIPLIER: Record<Stage, number> = {
  group: 1,
  r32: 1,
  r16: 1,
  qf: 1,
  sf: 1.5,
  third: 1,
  final: 1.5,
};

/** Chronological order used for the "furthest team" tiebreaker. */
export const STAGE_ORDER: Stage[] = [
  "group",
  "r32",
  "r16",
  "qf",
  "sf",
  "third",
  "final",
];

function stageOrder(stage: Stage): number {
  // Treat `third` as equivalent to `sf` for "how far did you get": a team
  // in the third-place game reached the semifinals.
  if (stage === "third") return STAGE_ORDER.indexOf("sf");
  return STAGE_ORDER.indexOf(stage);
}

// ---------------------------------------------------------------------------
// scoreCountry - the per-team engine.
// ---------------------------------------------------------------------------

/**
 * Compute every point a single national team has earned, given all matches
 * it appears in and a FIFA-rank lookup (rank at kickoff, lower = better).
 *
 * Two passes over the country's matches:
 *   1. Advancement + furthest-stage are derived from EVERY match the country
 *      appears in (scheduled, live, or final) - reaching a round is worth the
 *      bonus the instant the bracket places you there.
 *   2. Result/goals/clean-sheet/upset are only scored from FINAL matches.
 */
export function scoreCountry(
  countryId: number,
  matches: ScoringMatch[],
  fifaRank: (countryId: number) => number | null,
): ScoredCountry {
  const mine = matches.filter(
    (m) =>
      m.home_country_id === countryId || m.away_country_id === countryId,
  );

  let matchPoints = 0;
  let goalsForPoints = 0;
  let goalsAgainstPoints = 0;
  let cleanSheetPoints = 0;
  let upsetPoints = 0;
  let goalsFor = 0;
  let championPoints = 0;
  let runnerUpPoints = 0;
  let thirdPlacePoints = 0;
  let provisionalPoints = 0; // points coming from in-progress (live) matches

  const stagesReached = new Set<Stage>();
  let furthest: Stage = "group";

  // Per-category lists of the individual amounts behind each sum.
  const contributions: ScoredCountryBreakdown = {
    result: [],
    goals_for: [],
    goals_against: [],
    clean_sheet: [],
    upset: [],
    advancement: [],
    champion: [],
    runner_up: [],
    third_place: [],
  };

  for (const m of mine) {
    stagesReached.add(m.stage);
    if (stageOrder(m.stage) > stageOrder(furthest)) furthest = m.stage;

    // Score final matches AND live ones. Live matches contribute provisional
    // result/goals/clean-sheet points (recomputed from the current score);
    // the one-time podium bonuses only land once the match is final.
    if (m.status !== "final" && m.status !== "live") continue;
    const isFinalMatch = m.status === "final";

    const isHome = m.home_country_id === countryId;
    const oppId = isHome ? m.away_country_id : m.home_country_id;
    const gf = (isHome ? m.home_goals : m.away_goals) ?? 0;
    const ga = (isHome ? m.away_goals : m.home_goals) ?? 0;
    // SF/Final match points count 1.5x. Goal COUNT (tiebreaker) stays raw.
    const mult = ROUND_MULTIPLIER[m.stage];

    let res = 0;
    let csp = 0;
    let ups = 0;
    // Podium bonuses earned in THIS match. Credited on final matches, and — so
    // the live scoreboard reflects them — provisionally while the deciding game
    // is in progress, based on whoever is ahead on the current scoreline.
    let champ = 0;
    let runner = 0;
    let third = 0;
    const gfp = gf * GOAL_FOR_POINTS * mult;
    const gap = ga * GOAL_AGAINST_POINTS * mult;
    if (ga === 0) csp = CLEAN_SHEET_POINTS * mult;

    if (m.went_to_shootout) {
      // Decided on penalties: a flat result (no separate draw point).
      const myPens = (isHome ? m.home_pens : m.away_pens) ?? 0;
      const oppPens = (isHome ? m.away_pens : m.home_pens) ?? 0;
      const won = myPens > oppPens;
      res = (won ? SHOOTOUT_WIN_POINTS : SHOOTOUT_LOSS_POINTS) * mult;
      if (m.stage === "final") won ? (champ = CHAMPION_POINTS) : (runner = RUNNER_UP_POINTS);
      if (m.stage === "third" && won) third = THIRD_PLACE_POINTS;
    } else if (gf > ga) {
      res = WIN_POINTS * mult;
      // Upset bonus: group stage only, beating a better-ranked side.
      if (m.stage === "group") {
        const myRank = fifaRank(countryId);
        const oppRank = fifaRank(oppId);
        if (myRank != null && oppRank != null && myRank > oppRank) ups = UPSET_POINTS;
      }
      if (m.stage === "final") champ = CHAMPION_POINTS; // flat (provisional while live)
      if (m.stage === "third") third = THIRD_PLACE_POINTS; // flat (provisional while live)
    } else if (gf === ga) {
      res = DRAW_POINTS * mult;
      // A final/third game level right now has no podium leader yet, so no
      // provisional podium bonus is credited until one side is ahead.
    } else {
      res = LOSS_POINTS * mult;
      if (m.stage === "final") runner = RUNNER_UP_POINTS; // flat (provisional while live)
    }

    championPoints += champ;
    runnerUpPoints += runner;
    thirdPlacePoints += third;
    matchPoints += res;
    goalsForPoints += gfp;
    goalsAgainstPoints += gap;
    cleanSheetPoints += csp;
    upsetPoints += ups;
    goalsFor += gf;
    if (res !== 0) contributions.result.push(res);
    if (gfp !== 0) contributions.goals_for.push(gfp);
    if (gap !== 0) contributions.goals_against.push(gap);
    if (csp !== 0) contributions.clean_sheet.push(csp);
    if (ups !== 0) contributions.upset.push(ups);
    if (!isFinalMatch)
      provisionalPoints += res + gfp + gap + csp + ups + champ + runner + third;
  }

  // Advancement bonuses, one per knockout stage reached (in bracket order).
  let advancementPoints = 0;
  for (const stage of STAGE_ORDER) {
    if (!stagesReached.has(stage)) continue;
    const adv = ADVANCEMENT_POINTS[stage];
    if (adv > 0) {
      advancementPoints += adv;
      contributions.advancement.push(adv);
    }
  }

  // Podium bonuses are one-time, so each is at most a single entry.
  if (championPoints > 0) contributions.champion.push(championPoints);
  if (runnerUpPoints > 0) contributions.runner_up.push(runnerUpPoints);
  if (thirdPlacePoints > 0) contributions.third_place.push(thirdPlacePoints);

  const total =
    matchPoints +
    goalsForPoints +
    goalsAgainstPoints +
    cleanSheetPoints +
    upsetPoints +
    advancementPoints +
    championPoints +
    runnerUpPoints +
    thirdPlacePoints;

  return {
    country_id: countryId,
    match_points: matchPoints,
    goals_for_points: goalsForPoints,
    goals_against_points: goalsAgainstPoints,
    clean_sheet_points: cleanSheetPoints,
    upset_points: upsetPoints,
    advancement_points: advancementPoints,
    champion_points: championPoints,
    runner_up_points: runnerUpPoints,
    third_place_points: thirdPlacePoints,
    provisional_points: provisionalPoints,
    total,
    goals_for: goalsFor,
    furthest_stage: furthest,
    contributions,
  };
}

// ---------------------------------------------------------------------------
// scoreCountryByMatch - the same rules as scoreCountry, itemised per match.
// ---------------------------------------------------------------------------

/**
 * For each knockout stage, the game whose win earned the trip there. A team
 * reaches the round of 16 by winning its round-of-32 game, so that round's
 * advancement bonus is credited to the R32 win, and so on up the bracket. The
 * first knockout round (R32) is earned by group play, so its bonus is credited
 * to the final group-stage game.
 */
const ADVANCEMENT_EARNED_IN: Partial<Record<Stage, Stage>> = {
  r32: "group",
  r16: "r32",
  qf: "r16",
  sf: "qf",
  final: "sf",
};

/**
 * Break a country's points down game by game, mirroring `scoreCountry`'s rules
 * exactly. Returns one entry per game the country played, in the order the
 * matches are given, so a roster can show where each point came from. Callers
 * should pass matches in chronological order (as the team/country pages do).
 *
 * Attribution follows the aggregate engine, with one nicety: the one-time
 * advancement bonus is credited to the game the country *won to get there*, not
 * to the game it plays in the round it reached. Reaching the R16 earns +2, and
 * that +2 rides on the R32 win rather than the R16 game — so a team that loses
 * its R16 tie no longer appears to score advancement points in a loss. The
 * first knockout round's bonus is credited to the final group-stage game.
 *   - result / goals / clean-sheet / upset land on the match they happened in
 *     (final matches, plus live matches as provisional points);
 *   - advancement lands on the earning game (see `ADVANCEMENT_EARNED_IN`),
 *     falling back to the reached game itself if that earlier game is absent;
 *   - the podium bonuses (champion / runner-up / third place) land on the
 *     deciding match once it is final.
 *
 * Summing every entry's `total` equals `scoreCountry(...).total`. Every game
 * the country has played is listed; games not yet played are shown only if they
 * already carry points (e.g. a fallback advancement bonus).
 */
export function scoreCountryByMatch(
  countryId: number,
  matches: ScoringMatch[],
  fifaRank: (countryId: number) => number | null,
): MatchBreakdown[] {
  const mine = matches.filter(
    (m) =>
      m.home_country_id === countryId || m.away_country_id === countryId,
  );

  // One mutable accumulator per game, kept parallel to `mine` so advancement
  // bonuses can be credited back to an earlier game after the fact.
  const rows = mine.map((m) => ({
    match_id: m.id,
    stage: m.stage,
    is_live: m.status === "live",
    played: m.status === "final" || m.status === "live",
    match_points: 0,
    goals_for_points: 0,
    goals_against_points: 0,
    clean_sheet_points: 0,
    upset_points: 0,
    advancement_points: 0,
    champion_points: 0,
    runner_up_points: 0,
    third_place_points: 0,
  }));

  // Index the games we may need to credit advancement to: the first appearance
  // at each stage (the round "reached"), the last group-stage game, and the one
  // game played at each knockout stage.
  const firstIndexAtStage = new Map<Stage, number>();
  const knockoutIndexByStage = new Map<Stage, number>();
  let lastGroupIndex = -1;
  mine.forEach((m, i) => {
    if (!firstIndexAtStage.has(m.stage)) firstIndexAtStage.set(m.stage, i);
    if (m.stage === "group") lastGroupIndex = i;
    else knockoutIndexByStage.set(m.stage, i);
  });

  // Result/goals/clean-sheet/upset/podium come from final and live matches.
  mine.forEach((m, i) => {
    if (m.status !== "final" && m.status !== "live") return;
    const r = rows[i];
    const isHome = m.home_country_id === countryId;
    const oppId = isHome ? m.away_country_id : m.home_country_id;
    const gf = (isHome ? m.home_goals : m.away_goals) ?? 0;
    const ga = (isHome ? m.away_goals : m.home_goals) ?? 0;
    const mult = ROUND_MULTIPLIER[m.stage];

    r.goals_for_points = gf * GOAL_FOR_POINTS * mult;
    r.goals_against_points = ga * GOAL_AGAINST_POINTS * mult;
    if (ga === 0) r.clean_sheet_points = CLEAN_SHEET_POINTS * mult;

    // Podium bonuses land on the deciding match — on final games, and
    // provisionally while the game is live (r.is_live), based on the current
    // scoreline — so the live breakdown matches the live standings.
    if (m.went_to_shootout) {
      const myPens = (isHome ? m.home_pens : m.away_pens) ?? 0;
      const oppPens = (isHome ? m.away_pens : m.home_pens) ?? 0;
      const won = myPens > oppPens;
      r.match_points = (won ? SHOOTOUT_WIN_POINTS : SHOOTOUT_LOSS_POINTS) * mult;
      if (m.stage === "final")
        won ? (r.champion_points = CHAMPION_POINTS) : (r.runner_up_points = RUNNER_UP_POINTS);
      if (m.stage === "third" && won) r.third_place_points = THIRD_PLACE_POINTS;
    } else if (gf > ga) {
      r.match_points = WIN_POINTS * mult;
      if (m.stage === "group") {
        const myRank = fifaRank(countryId);
        const oppRank = fifaRank(oppId);
        if (myRank != null && oppRank != null && myRank > oppRank) r.upset_points = UPSET_POINTS;
      }
      if (m.stage === "final") r.champion_points = CHAMPION_POINTS;
      if (m.stage === "third") r.third_place_points = THIRD_PLACE_POINTS;
    } else if (gf === ga) {
      r.match_points = DRAW_POINTS * mult;
    } else {
      r.match_points = LOSS_POINTS * mult;
      if (m.stage === "final") r.runner_up_points = RUNNER_UP_POINTS;
    }
  });

  // Credit each reached round's advancement bonus to the game that earned it.
  for (const stage of STAGE_ORDER) {
    const adv = ADVANCEMENT_POINTS[stage];
    if (adv <= 0 || !firstIndexAtStage.has(stage)) continue;
    const earnedIn = ADVANCEMENT_EARNED_IN[stage];
    const target =
      earnedIn === "group"
        ? lastGroupIndex >= 0
          ? lastGroupIndex
          : firstIndexAtStage.get(stage)!
        : earnedIn != null && knockoutIndexByStage.has(earnedIn)
          ? knockoutIndexByStage.get(earnedIn)!
          : firstIndexAtStage.get(stage)!;
    rows[target].advancement_points += adv;
  }

  const out: MatchBreakdown[] = [];
  for (const r of rows) {
    const total =
      r.match_points +
      r.goals_for_points +
      r.goals_against_points +
      r.clean_sheet_points +
      r.upset_points +
      r.advancement_points +
      r.champion_points +
      r.runner_up_points +
      r.third_place_points;

    // List every game the country has played; only hide not-yet-played games
    // that carry no points.
    if (!r.played && total === 0) continue;

    const { played: _played, ...rest } = r;
    out.push({ ...rest, total });
  }

  return out;
}

// ---------------------------------------------------------------------------
// scoreOwner - roll a fantasy owner's drafted countries into one total.
// ---------------------------------------------------------------------------

export interface OwnerInput {
  team_id: string;
  country_ids: number[];
  /** True if this owner drafted the country of the current top scorer. */
  owns_golden_boot: boolean;
  /** Net commissioner adjustment (can be +/-). */
  adjustment_points?: number;
  over_under_guess?: number | null;
}

export function scoreOwner(
  owner: OwnerInput,
  matches: ScoringMatch[],
  fifaRank: (countryId: number) => number | null,
): ScoredOwner {
  const countries = owner.country_ids.map((id) =>
    scoreCountry(id, matches, fifaRank),
  );

  const goldenBootPoints = owner.owns_golden_boot ? GOLDEN_BOOT_POINTS : 0;
  const adjustmentPoints = owner.adjustment_points ?? 0;

  const countryTotal = countries.reduce((s, c) => s + c.total, 0);
  const total = countryTotal + goldenBootPoints + adjustmentPoints;

  const goalsFor = countries.reduce((s, c) => s + c.goals_for, 0);
  const provisionalPoints = countries.reduce((s, c) => s + c.provisional_points, 0);
  const furthestStageOrder = countries.reduce(
    (max, c) => Math.max(max, stageOrder(c.furthest_stage)),
    0,
  );

  return {
    team_id: owner.team_id,
    countries,
    golden_boot_points: goldenBootPoints,
    adjustment_points: adjustmentPoints,
    provisional_points: provisionalPoints,
    total,
    tiebreak: {
      goals_for: goalsFor,
      furthest_stage_order: furthestStageOrder,
      over_under_guess: owner.over_under_guess ?? null,
    },
  };
}

/**
 * Sort owners into standings order, applying the tiebreakers in sequence:
 *   1. total points (desc)
 *   2. total goals scored by owned countries (desc)
 *   3. furthest-advancing country (desc)
 *   4. closest pre-draft over/under guess to the owner's actual total (asc)
 *
 * Owners with no over/under guess sort last within an otherwise-exact tie.
 */
export function rankOwners(owners: ScoredOwner[]): ScoredOwner[] {
  return [...owners].sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    if (b.tiebreak.goals_for !== a.tiebreak.goals_for)
      return b.tiebreak.goals_for - a.tiebreak.goals_for;
    if (b.tiebreak.furthest_stage_order !== a.tiebreak.furthest_stage_order)
      return b.tiebreak.furthest_stage_order - a.tiebreak.furthest_stage_order;

    const aDelta =
      a.tiebreak.over_under_guess == null
        ? Number.POSITIVE_INFINITY
        : Math.abs(a.total - a.tiebreak.over_under_guess);
    const bDelta =
      b.tiebreak.over_under_guess == null
        ? Number.POSITIVE_INFINITY
        : Math.abs(b.total - b.tiebreak.over_under_guess);
    return aDelta - bDelta;
  });
}

/**
 * Generate a human-friendly, unambiguous join code.
 * Avoids confusing characters (0/O, 1/I/L).
 */
export function generateJoinCode(length = 6): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}
