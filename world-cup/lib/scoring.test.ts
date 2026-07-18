import { describe, it, expect } from "vitest";
import {
  scoreCountry,
  scoreCountryByMatch,
  scoreOwner,
  rankOwners,
  GOLDEN_BOOT_POINTS,
} from "./scoring";
import type { ScoringMatch, ScoredOwner } from "./types";

// FIFA ranks (lower = better) for the fictional test field.
const RANKS: Record<number, number> = {
  1: 3, // strong favorite
  2: 30, // mid
  3: 10, // good
  4: 48, // minnow
};
const rank = (id: number) => RANKS[id] ?? null;

function m(p: Partial<ScoringMatch> & Pick<ScoringMatch, "home_country_id" | "away_country_id">): ScoringMatch {
  return {
    id: Math.random().toString(36).slice(2),
    stage: "group",
    status: "final",
    home_goals: 0,
    away_goals: 0,
    went_to_shootout: false,
    home_pens: null,
    away_pens: null,
    ...p,
  };
}

describe("scoreCountry - group stage", () => {
  it("scores a favorite's clean-sheet win without an upset bonus", () => {
    // Team 1 (rank 3) beats team 2 (rank 30) 2-0.
    const s = scoreCountry(1, [m({ home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.match_points).toBe(3);
    expect(s.goals_for_points).toBe(2);
    expect(s.goals_against_points).toBe(0);
    expect(s.clean_sheet_points).toBe(1);
    expect(s.upset_points).toBe(0); // favorite, no upset
    expect(s.total).toBe(6);
  });

  it("awards the upset bonus when a lower-ranked side wins", () => {
    // Team 4 (rank 48) beats team 1 (rank 3) 1-0 -> giant-killing.
    const s = scoreCountry(4, [m({ home_country_id: 4, away_country_id: 1, home_goals: 1, away_goals: 0 })], rank);
    expect(s.upset_points).toBe(5);
    // 3 (win) + 1 (GF) + 1 (CS) + 5 (upset) = 10
    expect(s.total).toBe(10);
  });

  it("does not award an upset for a draw", () => {
    const match = m({ home_country_id: 4, away_country_id: 1, home_goals: 1, away_goals: 1 });
    const s = scoreCountry(4, [match], rank);
    expect(s.upset_points).toBe(0);
    // 1 (draw) + 1 (GF) - 0.5 (GA) = 1.5
    expect(s.total).toBeCloseTo(1.5, 5);
  });

  it("charges -0.5 per goal conceded", () => {
    const s = scoreCountry(2, [m({ home_country_id: 1, away_country_id: 2, home_goals: 3, away_goals: 1 })], rank);
    // loss 0 + GF 1 - 0.5*3 = -0.5
    expect(s.total).toBeCloseTo(-0.5, 5);
  });

  it("lists each contribution per category (two upsets show as 5, 5)", () => {
    // Team 4 (rank 48) wins twice over better-ranked sides: 1-0 vs 1, 2-1 vs 3.
    const s = scoreCountry(
      4,
      [
        m({ home_country_id: 4, away_country_id: 1, home_goals: 1, away_goals: 0 }),
        m({ home_country_id: 4, away_country_id: 3, home_goals: 2, away_goals: 1 }),
      ],
      rank,
    );
    expect(s.contributions.upset).toEqual([5, 5]);
    expect(s.upset_points).toBe(10);
    expect(s.contributions.result).toEqual([3, 3]); // two wins
    expect(s.contributions.goals_for).toEqual([1, 2]);
    expect(s.contributions.goals_against).toEqual([-0.5]); // only the 2nd match conceded
    expect(s.contributions.clean_sheet).toEqual([1]); // first match only
  });
});

describe("scoreCountry - knockout & shootouts", () => {
  it("scores a shootout win as a draw + win bonus and excludes PKs from goals", () => {
    const match = m({
      stage: "r16",
      home_country_id: 1,
      away_country_id: 3,
      home_goals: 1,
      away_goals: 1,
      went_to_shootout: true,
      home_pens: 4,
      away_pens: 3,
    });
    const s = scoreCountry(1, [match], rank);
    // flat 5 for a shootout win; PKs not counted as goals
    expect(s.match_points).toBe(5);
    expect(s.goals_for).toBe(1);
    // + GF 1 - 0.5 (GA) + advancement r16 (2) = 5 + 0.5 + 2 = 7.5
    expect(s.total).toBeCloseTo(7.5, 5);
  });

  it("scores a shootout loss as a flat 3", () => {
    const match = m({
      stage: "r16",
      home_country_id: 1,
      away_country_id: 3,
      home_goals: 1,
      away_goals: 1,
      went_to_shootout: true,
      home_pens: 4,
      away_pens: 3,
    });
    const s = scoreCountry(3, [match], rank);
    // flat 3 for a shootout loss
    expect(s.match_points).toBe(3);
    // + GF 1 - 0.5 + advancement r16 (2) = 3 + 0.5 + 2 = 5.5
    expect(s.total).toBeCloseTo(5.5, 5);
  });
});

describe("scoreCountry - advancement & champion", () => {
  const champPath: ScoringMatch[] = [
    m({ stage: "r32", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 }),
    m({ stage: "r16", home_country_id: 1, away_country_id: 3, home_goals: 2, away_goals: 1 }),
    m({ stage: "qf", home_country_id: 1, away_country_id: 4, home_goals: 1, away_goals: 0 }),
    m({ stage: "sf", home_country_id: 1, away_country_id: 2, home_goals: 3, away_goals: 1 }),
    m({ stage: "final", home_country_id: 1, away_country_id: 3, home_goals: 1, away_goals: 0 }),
  ];

  it("sums one-time advancement bonuses across the bracket", () => {
    const s = scoreCountry(1, champPath, rank);
    // flat 2 per knockout round x 5 rounds = 10
    expect(s.advancement_points).toBe(10);
  });

  it("adds the flat champion bonus for winning the final", () => {
    const s = scoreCountry(1, champPath, rank);
    expect(s.champion_points).toBe(25); // flat, not multiplied
    expect(s.furthest_stage).toBe("final");
  });

  it("grants advancement for a scheduled (not-yet-played) match but no result points", () => {
    const s = scoreCountry(1, [m({ stage: "qf", status: "scheduled", home_country_id: 1, away_country_id: 4 })], rank);
    expect(s.advancement_points).toBe(2); // reached the QF (flat 2)
    expect(s.match_points).toBe(0); // not played yet
    expect(s.total).toBe(2);
  });

  it("treats a third-place game as reaching the semifinal with no extra advancement", () => {
    const s = scoreCountry(1, [m({ stage: "third", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.advancement_points).toBe(0); // third grants no bonus
    expect(s.furthest_stage).toBe("third");
  });
});

describe("scoreCountry - late-round 1.5x multiplier", () => {
  it("scores semifinal match points (result/goals/clean sheet) at 1.5x", () => {
    const s = scoreCountry(1, [m({ stage: "sf", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.match_points).toBeCloseTo(3 * 1.5, 5); // win
    expect(s.goals_for_points).toBeCloseTo(2 * 1.5, 5);
    expect(s.clean_sheet_points).toBeCloseTo(1 * 1.5, 5);
    expect(s.goals_for).toBe(2); // raw goal count is NOT multiplied (tiebreaker)
    expect(s.advancement_points).toBe(2); // reaching SF, flat 2
    // 4.5 + 3 + 1.5 + 2 = 11
    expect(s.total).toBeCloseTo(11, 5);
  });

  it("multiplies final match points but keeps the champion bonus flat at 25", () => {
    const s = scoreCountry(1, [m({ stage: "final", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 1 })], rank);
    expect(s.match_points).toBeCloseTo(3 * 1.5, 5); // win 1.5x
    expect(s.goals_for_points).toBeCloseTo(2 * 1.5, 5);
    expect(s.goals_against_points).toBeCloseTo(-0.5 * 1.5, 5);
    expect(s.champion_points).toBe(25); // flat, NOT multiplied
    expect(s.advancement_points).toBe(2); // reaching the final, flat 2
    // 4.5 + 3 - 0.75 + 0 + 25 + 2 = 33.75
    expect(s.total).toBeCloseTo(33.75, 5);
  });

  it("awards a flat runner-up bonus for losing the final", () => {
    const s = scoreCountry(1, [m({ stage: "final", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 2 })], rank);
    expect(s.runner_up_points).toBe(10);
    expect(s.champion_points).toBe(0);
    // match loss 0 + GF 1*1.5 + GA -0.5*2*1.5 + runner-up 10 + advancement 2
    // = 0 + 1.5 - 1.5 + 10 + 2 = 12
    expect(s.total).toBeCloseTo(12, 5);
  });

  it("awards a flat third-place bonus for winning the third-place game", () => {
    const s = scoreCountry(1, [m({ stage: "third", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.third_place_points).toBe(8);
    // win 3 + GF 2 + clean sheet 1 (third not multiplied) + third bonus 8 = 14
    expect(s.total).toBeCloseTo(14, 5);
  });

  it("does not multiply group or earlier knockout matches", () => {
    const s = scoreCountry(1, [m({ stage: "qf", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.match_points).toBe(3); // QF win at 1x
    expect(s.goals_for_points).toBe(2);
  });
});

describe("scoreCountry - live (provisional) scoring", () => {
  it("scores a live group match provisionally", () => {
    const s = scoreCountry(1, [m({ status: "live", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 })], rank);
    expect(s.match_points).toBe(3);
    expect(s.goals_for_points).toBe(2);
    expect(s.clean_sheet_points).toBe(1);
    expect(s.provisional_points).toBeCloseTo(6, 5);
    expect(s.total).toBeCloseTo(6, 5);
  });

  it("credits the champion bonus provisionally while leading a live final", () => {
    const live = scoreCountry(1, [m({ stage: "final", status: "live", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 1 })], rank);
    expect(live.champion_points).toBe(25); // provisional while ahead
    expect(live.runner_up_points).toBe(0);
    // match 4.5 + GF 3 + GA -0.75 + champion 25 = 31.75 provisional; + advancement 2 = 33.75
    expect(live.provisional_points).toBeCloseTo(31.75, 5);
    expect(live.total).toBeCloseTo(33.75, 5);
  });

  it("credits the runner-up bonus provisionally while trailing a live final", () => {
    const live = scoreCountry(1, [m({ stage: "final", status: "live", home_country_id: 1, away_country_id: 2, home_goals: 0, away_goals: 1 })], rank);
    expect(live.champion_points).toBe(0);
    expect(live.runner_up_points).toBe(10); // provisional while behind
    // match (loss) 0 + GF 0 + GA -0.5*1.5 + runner-up 10 = 9.25 provisional; + advancement 2
    expect(live.provisional_points).toBeCloseTo(9.25, 5);
    expect(live.total).toBeCloseTo(11.25, 5);
  });

  it("credits no podium bonus while a live final is level", () => {
    const live = scoreCountry(1, [m({ stage: "final", status: "live", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 1 })], rank);
    expect(live.champion_points).toBe(0);
    expect(live.runner_up_points).toBe(0);
  });

  it("credits the third-place bonus provisionally while leading a live third-place game", () => {
    const live = scoreCountry(1, [m({ stage: "third", status: "live", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 })], rank);
    expect(live.third_place_points).toBe(8);
    // trailing side gets no third-place bonus (4th place earns nothing)
    const trailing = scoreCountry(2, [m({ stage: "third", status: "live", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 })], rank);
    expect(trailing.third_place_points).toBe(0);
  });

  it("locks in the champion bonus once the final is final", () => {
    const done = scoreCountry(1, [m({ stage: "final", status: "final", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 1 })], rank);
    expect(done.champion_points).toBe(25);
    expect(done.provisional_points).toBe(0); // no longer provisional
  });

  it("a finished match contributes no provisional points", () => {
    const s = scoreCountry(1, [m({ home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 })], rank);
    expect(s.provisional_points).toBe(0);
  });
});

describe("scoreCountryByMatch - per-game breakdown", () => {
  // A group-winner that reaches the R16 and loses there (mirrors the Brazil
  // example: three group games, an R32 win, then an R16 defeat). Team 1 (rank
  // 3) is the better-ranked side in every game, so no upset points arise.
  const reachedR16: ScoringMatch[] = [
    m({ home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 1 }), // draw
    m({ home_country_id: 1, away_country_id: 3, home_goals: 3, away_goals: 0 }), // win
    m({ home_country_id: 1, away_country_id: 4, home_goals: 3, away_goals: 0 }), // win (last group)
    m({ stage: "r32", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 1 }), // win
    m({ stage: "r16", home_country_id: 1, away_country_id: 3, home_goals: 1, away_goals: 2 }), // loss
  ];

  it("sums per-match totals to the same grand total as scoreCountry", () => {
    const perMatchTotal = scoreCountryByMatch(1, reachedR16, rank).reduce((s, g) => s + g.total, 0);
    expect(perMatchTotal).toBeCloseTo(scoreCountry(1, reachedR16, rank).total, 5);
  });

  it("credits advancement to the earning game, never to a knockout loss", () => {
    const games = scoreCountryByMatch(1, reachedR16, rank);
    const groupGames = games.filter((g) => g.stage === "group");
    const r32 = games.find((g) => g.stage === "r32");
    const r16 = games.find((g) => g.stage === "r16");

    // Reaching the R32 is credited to the final group game; reaching the R16 to
    // the R32 win. The R16 loss itself earns zero advancement.
    expect(groupGames.at(-1)?.advancement_points).toBe(2);
    expect(r32?.advancement_points).toBe(2);
    expect(r16?.advancement_points).toBe(0);
    // The R16 loss (GF +1, GA -1) nets zero but is still shown as a played game.
    expect(r16).toBeDefined();
    expect(r16?.total).toBe(0);
  });

  it("attributes each category to the match it happened in", () => {
    const games = scoreCountryByMatch(4, [
      m({ home_country_id: 4, away_country_id: 1, home_goals: 1, away_goals: 0 }), // upset + clean sheet
      m({ home_country_id: 4, away_country_id: 3, home_goals: 2, away_goals: 1 }), // upset, conceded 1
    ], rank);
    expect(games).toHaveLength(2);
    expect(games[0]).toMatchObject({ match_points: 3, goals_for_points: 1, clean_sheet_points: 1, upset_points: 5 });
    expect(games[0].total).toBe(10);
    expect(games[1]).toMatchObject({ match_points: 3, goals_for_points: 2, goals_against_points: -0.5, upset_points: 5 });
    expect(games[1].total).toBeCloseTo(9.5, 5);
  });

  it("credits the final's advancement to the semifinal win and keeps the champion bonus on the final", () => {
    const champPath: ScoringMatch[] = [
      m({ home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 }),
      m({ home_country_id: 1, away_country_id: 3, home_goals: 1, away_goals: 0 }),
      m({ home_country_id: 1, away_country_id: 4, home_goals: 3, away_goals: 1 }), // last group
      m({ stage: "r32", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 }),
      m({ stage: "r16", home_country_id: 1, away_country_id: 3, home_goals: 2, away_goals: 1 }),
      m({ stage: "qf", home_country_id: 1, away_country_id: 4, home_goals: 1, away_goals: 0 }),
      m({ stage: "sf", home_country_id: 1, away_country_id: 2, home_goals: 3, away_goals: 1 }),
      m({ stage: "final", home_country_id: 1, away_country_id: 3, home_goals: 1, away_goals: 0 }),
    ];
    const games = scoreCountryByMatch(1, champPath, rank);
    const sf = games.find((g) => g.stage === "sf");
    const final = games.find((g) => g.stage === "final");
    expect(sf?.advancement_points).toBe(2); // reaching the final rides on the SF win
    expect(final?.advancement_points).toBe(0);
    expect(final?.champion_points).toBe(25);
    // Total advancement is unchanged: five knockout rounds x 2 = 10.
    expect(games.reduce((s, g) => s + g.advancement_points, 0)).toBe(10);
  });

  it("omits not-yet-played games that carry no points", () => {
    const games = scoreCountryByMatch(1, [
      m({ status: "scheduled", home_country_id: 1, away_country_id: 2 }),
    ], rank);
    expect(games).toHaveLength(0);
  });

  it("flags live games as provisional", () => {
    const games = scoreCountryByMatch(1, [
      m({ status: "live", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 }),
    ], rank);
    expect(games[0].is_live).toBe(true);
    expect(games[0].total).toBe(6);
  });
});

describe("scoreOwner & rankOwners", () => {
  const matches: ScoringMatch[] = [
    m({ home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 }), // 1 beats 2
    m({ home_country_id: 3, away_country_id: 4, home_goals: 0, away_goals: 1 }), // 4 upsets 3
  ];

  it("rolls drafted countries plus the golden boot into one total", () => {
    const owner = scoreOwner(
      { team_id: "t1", country_ids: [1, 4], owns_golden_boot: true },
      matches,
      rank,
    );
    // country 1: 6, country 4: 10 (upset), + golden boot bonus
    expect(owner.total).toBe(6 + 10 + GOLDEN_BOOT_POINTS);
    expect(owner.golden_boot_points).toBe(GOLDEN_BOOT_POINTS);
  });

  it("applies commissioner adjustments", () => {
    const owner = scoreOwner(
      { team_id: "t1", country_ids: [2], owns_golden_boot: false, adjustment_points: -3 },
      matches,
      rank,
    );
    // country 2: loss 0 + GF 0 - 0.5*2 = -1, minus 3 = -4
    expect(owner.total).toBeCloseTo(-4, 5);
  });

  it("breaks ties by goals, then furthest stage, then over/under", () => {
    const base = (over: number | null): ScoredOwner["tiebreak"] => ({
      goals_for: 5,
      furthest_stage_order: 4,
      over_under_guess: over,
    });
    const owners: ScoredOwner[] = [
      { team_id: "A", countries: [], golden_boot_points: 0, adjustment_points: 0, provisional_points: 0, total: 50, tiebreak: { goals_for: 5, furthest_stage_order: 4, over_under_guess: 70 } },
      { team_id: "B", countries: [], golden_boot_points: 0, adjustment_points: 0, provisional_points: 0, total: 50, tiebreak: { goals_for: 8, furthest_stage_order: 2, over_under_guess: 40 } },
      { team_id: "C", countries: [], golden_boot_points: 0, adjustment_points: 0, provisional_points: 0, total: 60, tiebreak: base(null) },
    ];
    const ranked = rankOwners(owners);
    expect(ranked.map((o) => o.team_id)).toEqual(["C", "B", "A"]);
    // C leads on points; B beats A on goals despite A's closer over/under.
  });

  it("uses over/under as the last resort when points, goals and stage all tie", () => {
    const owners: ScoredOwner[] = [
      { team_id: "far", countries: [], golden_boot_points: 0, adjustment_points: 0, provisional_points: 0, total: 50, tiebreak: { goals_for: 5, furthest_stage_order: 4, over_under_guess: 60 } },
      { team_id: "close", countries: [], golden_boot_points: 0, adjustment_points: 0, provisional_points: 0, total: 50, tiebreak: { goals_for: 5, furthest_stage_order: 4, over_under_guess: 48 } },
    ];
    const ranked = rankOwners(owners);
    expect(ranked[0].team_id).toBe("close"); // |50-48| < |50-60|
  });
});
