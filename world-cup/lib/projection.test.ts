import { describe, it, expect } from "vitest";
import { projectPool, type ProjCountry, type ProjMatch, type ProjRoster } from "./projection";

const COUNTRIES: ProjCountry[] = [
  { id: 1, fifa_rank: 3, group_letter: "A" },
  { id: 2, fifa_rank: 20, group_letter: "A" },
  { id: 3, fifa_rank: 10, group_letter: "A" },
  { id: 4, fifa_rank: 40, group_letter: "A" },
];

function pm(p: Partial<ProjMatch> & Pick<ProjMatch, "home_country_id" | "away_country_id">): ProjMatch {
  return {
    id: Math.random().toString(36).slice(2),
    stage: "group",
    status: "scheduled",
    home_goals: null,
    away_goals: null,
    went_to_shootout: false,
    home_pens: null,
    away_pens: null,
    ...p,
  };
}

describe("projectPool", () => {
  // For "already decided" cases there is no group to project a bracket from,
  // so use two group-less finalists that only appear in the final itself.
  const FINALISTS: ProjCountry[] = [
    { id: 1, fifa_rank: 3, group_letter: null },
    { id: 2, fifa_rank: 20, group_letter: null },
  ];

  it("clinches for the leader once the tournament is fully decided", () => {
    const rosters: ProjRoster[] = [
      { team_id: "A", country_ids: [1], base_points: 0 },
      { team_id: "B", country_ids: [2], base_points: 0 },
    ];
    // A single, finished final: country 1 beat country 2. Nothing left to play.
    const matches: ProjMatch[] = [
      pm({ stage: "final", status: "final", home_country_id: 1, away_country_id: 2, home_goals: 2, away_goals: 0 }),
    ];
    const { teams, pending } = projectPool(FINALISTS, rosters, matches, 200);
    expect(pending).toBe(0);
    const a = teams.get("A")!;
    const b = teams.get("B")!;
    expect(a.winPct).toBe(100);
    expect(a.clinched).toBe(true);
    expect(a.alive).toBe(true);
    expect(b.winPct).toBe(0);
    expect(b.clinched).toBe(false);
    expect(b.alive).toBe(false);
    // A best case == worst case because there is nothing left to simulate.
    expect(a.projMax).toBeCloseTo(a.projMin, 5);
  });

  it("keeps both owners alive when the group stage is unplayed", () => {
    const rosters: ProjRoster[] = [
      { team_id: "X", country_ids: [1], base_points: 0 },
      { team_id: "Y", country_ids: [2], base_points: 0 },
    ];
    // Full 4-team round robin, nothing played yet.
    const ids = [1, 2, 3, 4];
    const matches: ProjMatch[] = [];
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++)
        matches.push(pm({ home_country_id: ids[i], away_country_id: ids[j] }));

    const { teams, pending } = projectPool(COUNTRIES, rosters, matches, 400);
    expect(pending).toBe(6);
    const x = teams.get("X")!;
    const y = teams.get("Y")!;
    expect(x.alive).toBe(true);
    expect(y.alive).toBe(true);
    expect(x.clinched).toBe(false);
    expect(y.clinched).toBe(false);
    expect(x.winPct).toBeGreaterThan(0);
    expect(y.winPct).toBeGreaterThan(0);
    // Exactly one owner wins each run, so the win shares sum to ~100
    // (each is rounded to 0.1, so allow a small rounding slack).
    expect(x.winPct + y.winPct).toBeGreaterThan(99.5);
    expect(x.winPct + y.winPct).toBeLessThan(100.5);
    // The stronger side (country 1, rank 3) should be the favorite over country 2.
    expect(x.winPct).toBeGreaterThan(y.winPct);
    // Best case beats worst case while games remain.
    expect(x.projMax).toBeGreaterThan(x.projMin);
  });

  it("adds base points (golden boot / adjustments) to every simulated total", () => {
    const rosters: ProjRoster[] = [
      { team_id: "A", country_ids: [1], base_points: 100 },
      { team_id: "B", country_ids: [2], base_points: 0 },
    ];
    const matches: ProjMatch[] = [
      pm({ stage: "final", status: "final", home_country_id: 1, away_country_id: 2, home_goals: 1, away_goals: 0 }),
    ];
    const { teams } = projectPool(FINALISTS, rosters, matches, 50);
    // A's total includes the +100 base.
    expect(teams.get("A")!.projMax).toBeGreaterThan(100);
  });
});
