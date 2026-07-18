import { scoreCountry } from "./scoring";
import type { ScoringMatch, Stage } from "./types";

// ---------------------------------------------------------------------------
// Forward pool projection.
//
// Where `simulate-pool.ts` plays the whole tournament from scratch (preseason
// win odds), this engine projects the pool FROM THE CURRENT STATE: every match
// already FINAL is kept exactly as it happened, and only the remaining matches
// (scheduled + live) are simulated. Over many runs it reports, per owner:
//   - winPct : share of simulations the owner finishes first
//   - projMax / projMin : best- and worst-case final totals seen
//   - alive  : the owner tops (or ties for) the lead in at least one run
//   - clinched : the owner wins every run (mathematically already champion)
//
// It reuses the REAL scoring engine (`scoreCountry`) so simulated standings are
// scored identically to live ones. Golden Boot + commissioner adjustments are
// folded in as a per-owner constant (`base_points`) rather than re-simulated.
// ---------------------------------------------------------------------------

export interface ProjCountry {
  id: number;
  fifa_rank: number | null;
  group_letter: string | null;
}

export interface ProjRoster {
  team_id: string;
  country_ids: number[];
  /** Golden Boot + adjustment points — added to every simulated total as-is. */
  base_points: number;
}

/** The minimal match shape the projection needs (superset of ScoringMatch). */
export interface ProjMatch {
  id: string;
  stage: Stage;
  status: "scheduled" | "live" | "final";
  home_country_id: number;
  away_country_id: number;
  home_goals: number | null;
  away_goals: number | null;
  went_to_shootout: boolean;
  home_pens: number | null;
  away_pens: number | null;
}

export interface TeamProjection {
  team_id: string;
  winPct: number;
  projMax: number;
  projMin: number;
  alive: boolean;
  clinched: boolean;
}

export interface PoolProjection {
  teams: Map<string, TeamProjection>;
  runs: number;
  /** Number of matches still to be decided (scheduled or live). */
  pending: number;
}

// Deterministic PRNG so the projection is stable between page loads with the
// same inputs (numbers only move when a real result changes).
function mulberry32(seed: number) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(lambda: number, rng: () => number) {
  const L = Math.exp(-lambda);
  let k = 0,
    p = 1;
  do {
    k++;
    p *= rng();
  } while (p > L);
  return k - 1;
}

const KO_ORDER: Stage[] = ["r32", "r16", "qf", "sf", "final"];

function toScoring(m: ProjMatch): ScoringMatch {
  return {
    id: m.id,
    stage: m.stage,
    status: "final",
    home_country_id: m.home_country_id,
    away_country_id: m.away_country_id,
    home_goals: m.home_goals,
    away_goals: m.away_goals,
    went_to_shootout: m.went_to_shootout,
    home_pens: m.home_pens,
    away_pens: m.away_pens,
  };
}

/** Winner of a decided match by scoreline, then shootout. */
function realWinner(m: ProjMatch): number {
  const hg = m.home_goals ?? 0;
  const ag = m.away_goals ?? 0;
  if (hg !== ag) return hg > ag ? m.home_country_id : m.away_country_id;
  return (m.home_pens ?? 0) >= (m.away_pens ?? 0) ? m.home_country_id : m.away_country_id;
}

export function projectPool(
  countries: ProjCountry[],
  rosters: ProjRoster[],
  matches: ProjMatch[],
  runs = 1500,
): PoolProjection {
  const rankById = new Map(countries.map((c) => [c.id, c.fifa_rank ?? 999]));
  const ranks = countries.map((c) => c.fifa_rank ?? 999);
  const maxR = ranks.length ? Math.max(...ranks) : 1;
  const minR = ranks.length ? Math.min(...ranks) : 1;
  const spread = maxR - minR || 1;
  const rating = (id: number) => (maxR - (rankById.get(id) ?? maxR)) / spread; // 0..1, higher = stronger
  const fifaRank = (id: number) => rankById.get(id) ?? null;
  const known = (id: number | null | undefined) => id != null && rankById.has(id);

  const rng = mulberry32(0x1a2b3c4d);
  const simScore = (a: number, b: number): [number, number] => {
    const d = rating(a) - rating(b);
    return [poisson(1.35 * Math.exp(0.9 * d), rng), poisson(1.35 * Math.exp(-0.9 * d), rng)];
  };
  const koGoals = (a: number, b: number) => {
    const [ga, gb] = simScore(a, b);
    let shoot = false,
      pa: number | null = null,
      pb: number | null = null;
    if (ga === gb) {
      shoot = true;
      if (rng() < 0.5 + 0.15 * (rating(a) - rating(b))) {
        pa = 4;
        pb = 3;
      } else {
        pa = 3;
        pb = 4;
      }
    }
    const homeWin = shoot ? pa! > pb! : ga > gb;
    return { ga, gb, shoot, pa, pb, homeWin };
  };

  const draftedIds = new Set<number>();
  for (const r of rosters) for (const id of r.country_ids) draftedIds.add(id);
  const baseByTeam = new Map(rosters.map((r) => [r.team_id, r.base_points]));

  const finals = matches.filter((m) => m.status === "final");
  const pending = matches.filter((m) => m.status !== "final");
  const finalScoring = finals.map(toScoring);

  // Groups (country ids per group letter) for simulating unfinished group play.
  const groupsMap = new Map<string, number[]>();
  for (const c of countries) {
    if (!c.group_letter) continue;
    const arr = groupsMap.get(c.group_letter) ?? [];
    arr.push(c.id);
    groupsMap.set(c.group_letter, arr);
  }
  const groups = [...groupsMap.values()].filter((g) => g.length >= 2);
  const finalGroup = finals.filter((m) => m.stage === "group");
  const pendingGroup = pending.filter((m) => m.stage === "group");

  // Real knockout matches by stage, and which stages are fully "seeded" — every
  // one of that stage's matches has both real (known) participants. Seeded
  // stages are played with their REAL pairings; the first unseeded stage onward
  // is folded generically from the winners produced so far.
  const koByStage = new Map<Stage, ProjMatch[]>();
  for (const s of KO_ORDER) koByStage.set(s, []);
  const realThird = matches.filter((m) => m.stage === "third");
  for (const m of matches) {
    if (koByStage.has(m.stage)) koByStage.get(m.stage)!.push(m);
  }
  const winsSole = new Map<string, number>();
  const topCount = new Map<string, number>();
  const projMax = new Map<string, number>();
  const projMin = new Map<string, number>();
  for (const r of rosters) {
    winsSole.set(r.team_id, 0);
    topCount.set(r.team_id, 0);
    projMax.set(r.team_id, -Infinity);
    projMin.set(r.team_id, Infinity);
  }

  const cmpTeam = (
    a: { total: number; gf: number; stage: number },
    b: { total: number; gf: number; stage: number },
  ) => b.total - a.total || b.gf - a.gf || b.stage - a.stage;

  for (let s = 0; s < runs; s++) {
    const simMatches: ScoringMatch[] = finalScoring.slice();

    // --- Group stage: seed each table from real finals, simulate the rest. ---
    const table = new Map<number, { p: number; gf: number; ga: number }>();
    for (const g of groups) for (const id of g) table.set(id, { p: 0, gf: 0, ga: 0 });
    const applyGroup = (home: number, away: number, hg: number, ag: number) => {
      const sh = table.get(home);
      const sa = table.get(away);
      if (sh) {
        sh.gf += hg;
        sh.ga += ag;
      }
      if (sa) {
        sa.gf += ag;
        sa.ga += hg;
      }
      if (hg > ag) {
        if (sh) sh.p += 3;
      } else if (hg < ag) {
        if (sa) sa.p += 3;
      } else {
        if (sh) sh.p += 1;
        if (sa) sa.p += 1;
      }
    };
    for (const m of finalGroup)
      applyGroup(m.home_country_id, m.away_country_id, m.home_goals ?? 0, m.away_goals ?? 0);
    for (const m of pendingGroup) {
      const [hg, ag] = simScore(m.home_country_id, m.away_country_id);
      applyGroup(m.home_country_id, m.away_country_id, hg, ag);
      simMatches.push({
        id: m.id,
        stage: "group",
        status: "final",
        home_country_id: m.home_country_id,
        away_country_id: m.away_country_id,
        home_goals: hg,
        away_goals: ag,
        went_to_shootout: false,
        home_pens: null,
        away_pens: null,
      });
    }

    // Group advancers (winners, runners-up, then best thirds), padded to a power
    // of two. Only used to feed the generic fold when knockouts aren't seeded.
    const cmpG = (x: number, y: number) => {
      const a = table.get(x)!;
      const b = table.get(y)!;
      return b.p - a.p || b.gf - b.ga - (a.gf - a.ga) || b.gf - a.gf;
    };
    const winners: number[] = [];
    const runners: number[] = [];
    const thirds: number[] = [];
    for (const g of groups) {
      const o = [...g].sort(cmpG);
      if (o[0] != null) winners.push(o[0]);
      if (o[1] != null) runners.push(o[1]);
      if (o[2] != null) thirds.push(o[2]);
    }
    let advancers = [...winners.sort(cmpG), ...runners.sort(cmpG), ...thirds.sort(cmpG)];
    const pow = 1 << Math.floor(Math.log2(advancers.length || 1));
    advancers = advancers.slice(0, Math.max(pow, 1));

    // --- Knockouts. Walk each round in bracket order. A round that already
    // exists as real matches (fully seeded) is played with its real pairings
    // (real result if final, simulated otherwise); a round with no real matches
    // yet is synthesised by folding the previous round's winners. This keeps
    // reality authoritative as far as it is known and only projects beyond it,
    // never double-counting a real match. ---
    let round = advancers;
    let sfLosers: number[] = [];
    let mid = 0;
    for (const stage of KO_ORDER) {
      const real = (koByStage.get(stage) ?? []).filter(
        (m) => known(m.home_country_id) && known(m.away_country_id),
      );
      const next: number[] = [];
      const losers: number[] = [];
      if (real.length > 0) {
        for (const m of real) {
          if (m.status === "final") {
            const w = realWinner(m); // already in finalScoring — don't re-push
            next.push(w);
            losers.push(w === m.home_country_id ? m.away_country_id : m.home_country_id);
          } else {
            const r = koGoals(m.home_country_id, m.away_country_id);
            simMatches.push({
              id: m.id,
              stage,
              status: "final",
              home_country_id: m.home_country_id,
              away_country_id: m.away_country_id,
              home_goals: r.ga,
              away_goals: r.gb,
              went_to_shootout: r.shoot,
              home_pens: r.pa,
              away_pens: r.pb,
            });
            next.push(r.homeWin ? m.home_country_id : m.away_country_id);
            losers.push(r.homeWin ? m.away_country_id : m.home_country_id);
          }
        }
      } else {
        if (round.length < 2) break; // nothing left to project
        for (let i = 0; i < round.length / 2; i++) {
          const a = round[i];
          const b = round[round.length - 1 - i];
          const r = koGoals(a, b);
          simMatches.push({
            id: `sim-${stage}-${s}-${mid++}`,
            stage,
            status: "final",
            home_country_id: a,
            away_country_id: b,
            home_goals: r.ga,
            away_goals: r.gb,
            went_to_shootout: r.shoot,
            home_pens: r.pa,
            away_pens: r.pb,
          });
          next.push(r.homeWin ? a : b);
          losers.push(r.homeWin ? b : a);
        }
      }
      if (stage === "sf") sfLosers = losers;
      round = next;
    }

    // Third-place playoff: real match if it exists, otherwise from SF losers.
    const thirdMatch = realThird[0];
    if (thirdMatch && known(thirdMatch.home_country_id) && known(thirdMatch.away_country_id)) {
      if (thirdMatch.status !== "final") {
        const r = koGoals(thirdMatch.home_country_id, thirdMatch.away_country_id);
        simMatches.push({
          id: thirdMatch.id,
          stage: "third",
          status: "final",
          home_country_id: thirdMatch.home_country_id,
          away_country_id: thirdMatch.away_country_id,
          home_goals: r.ga,
          away_goals: r.gb,
          went_to_shootout: r.shoot,
          home_pens: r.pa,
          away_pens: r.pb,
        });
      }
    } else if (sfLosers.length === 2) {
      const [a, b] = sfLosers;
      const r = koGoals(a, b);
      simMatches.push({
        id: `sim-third-${s}`,
        stage: "third",
        status: "final",
        home_country_id: a,
        away_country_id: b,
        home_goals: r.ga,
        away_goals: r.gb,
        went_to_shootout: r.shoot,
        home_pens: r.pa,
        away_pens: r.pb,
      });
    }

    // --- Score every owner for this run. ---
    const byCountry = new Map<number, ScoringMatch[]>();
    for (const m of simMatches) {
      if (draftedIds.has(m.home_country_id)) {
        const a = byCountry.get(m.home_country_id) ?? [];
        a.push(m);
        byCountry.set(m.home_country_id, a);
      }
      if (draftedIds.has(m.away_country_id)) {
        const a = byCountry.get(m.away_country_id) ?? [];
        a.push(m);
        byCountry.set(m.away_country_id, a);
      }
    }

    let topTotal = -Infinity;
    const scored = rosters.map((r) => {
      let total = baseByTeam.get(r.team_id) ?? 0;
      let gf = 0;
      let stage = 0;
      for (const id of r.country_ids) {
        const sc = scoreCountry(id, byCountry.get(id) ?? [], fifaRank);
        total += sc.total;
        gf += sc.goals_for;
        const so = KO_ORDER.indexOf(sc.furthest_stage);
        if (so > stage) stage = so;
      }
      if (total > topTotal) topTotal = total;
      const pmax = projMax.get(r.team_id)!;
      const pmin = projMin.get(r.team_id)!;
      if (total > pmax) projMax.set(r.team_id, total);
      if (total < pmin) projMin.set(r.team_id, total);
      return { team_id: r.team_id, total, gf, stage };
    });

    // Co-leaders (tied for the top total) are all "alive"; the single winner
    // (tiebroken) takes the win for win%.
    const leaders = scored.filter((x) => x.total === topTotal);
    for (const l of leaders) topCount.set(l.team_id, (topCount.get(l.team_id) ?? 0) + 1);
    const winner = [...leaders].sort(cmpTeam)[0];
    if (winner) winsSole.set(winner.team_id, (winsSole.get(winner.team_id) ?? 0) + 1);
  }

  const teams = new Map<string, TeamProjection>();
  for (const r of rosters) {
    const sole = winsSole.get(r.team_id) ?? 0;
    teams.set(r.team_id, {
      team_id: r.team_id,
      winPct: Math.round((sole / runs) * 1000) / 10,
      projMax: projMax.get(r.team_id) ?? 0,
      projMin: projMin.get(r.team_id) ?? 0,
      alive: (topCount.get(r.team_id) ?? 0) > 0,
      clinched: sole === runs,
    });
  }

  return { teams, runs, pending: pending.length };
}
