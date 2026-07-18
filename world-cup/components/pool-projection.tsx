import { createServiceClient } from "@/lib/supabase/server";
import { projectPool, type ProjCountry, type ProjMatch, type ProjRoster } from "@/lib/projection";
import { fmtPoints } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import type { StandingRow } from "@/lib/standings";

/**
 * "Race to win the league" — a projection box under the standings. Runs the
 * pool forward from the CURRENT results many times (keeping finished games
 * fixed, simulating the rest) and, for every owner, shows their chance to win,
 * whether they are still mathematically alive, and a plain-English line on what
 * has to happen. Only meaningful once the draft is complete.
 */
export async function PoolProjection({
  leagueId,
  rows,
}: {
  leagueId: string;
  rows: StandingRow[];
}) {
  if (rows.length < 2) return null;

  const svc = createServiceClient();
  const [{ data: matchRows }, { data: countryRows }, { data: pickRows }] = await Promise.all([
    svc.from("matches").select("id, stage, status, home_country_id, away_country_id, home_goals, away_goals, went_to_shootout, home_pens, away_pens"),
    svc.from("countries").select("id, fifa_rank, group_letter"),
    svc.from("draft_picks").select("team_id, country_id").eq("league_id", leagueId),
  ]);

  const countries = (countryRows ?? []) as ProjCountry[];
  const matches = (matchRows ?? []) as ProjMatch[];

  const byTeam = new Map<string, number[]>();
  for (const p of pickRows ?? []) {
    const arr = byTeam.get(p.team_id as string) ?? [];
    arr.push(p.country_id as number);
    byTeam.set(p.team_id as string, arr);
  }

  // Golden Boot + commissioner adjustments are folded in as a per-owner
  // constant, straight from the already-computed standings rows.
  const rosters: ProjRoster[] = rows.map((r) => ({
    team_id: r.team.id,
    country_ids: byTeam.get(r.team.id) ?? [],
    base_points: r.scored.golden_boot_points + r.scored.adjustment_points,
  }));

  const proj = projectPool(countries, rosters, matches);
  if (proj.pending === 0) return null; // tournament decided — standings are final

  const leaderCurrent = Math.max(...rows.map((r) => r.scored.total));
  const seconds = rows
    .map((r) => r.scored.total)
    .sort((a, b) => b - a);
  const secondBest = seconds[1] ?? seconds[0];

  const items = rows
    .map((r) => {
      const p = proj.teams.get(r.team.id)!;
      const aliveCodes = r.countries
        .filter((c) => c.country && !c.country.eliminated)
        .map((c) => c.country.code);
      return {
        teamId: r.team.id,
        name: r.team.name,
        owner: r.ownerName,
        current: r.scored.total,
        winPct: p.winPct,
        projMax: p.projMax,
        alive: p.alive,
        clinched: p.clinched,
        aliveCodes,
        isLeader: r.scored.total >= leaderCurrent,
      };
    })
    .sort(
      (a, b) =>
        Number(b.clinched) - Number(a.clinched) ||
        b.winPct - a.winPct ||
        b.current - a.current,
    );

  const aliveCount = items.filter((i) => i.alive).length;

  function scenario(i: (typeof items)[number]): string {
    if (i.clinched) return "🏆 Clinched — the league is theirs.";
    if (!i.alive) return "Eliminated from contention.";
    if (i.isLeader) {
      const lead = i.current - secondBest;
      if (lead > 0)
        return `Leads by ${fmtPoints(lead)}. Wins if the lead holds through the games left.`;
      return "Tied for the lead — controls its own fate with a strong finish.";
    }
    const gap = leaderCurrent - i.current;
    // `current` can briefly exceed projMax mid-live-final (it includes the
    // provisional podium bonus), so clamp the best case to at least current.
    const bestCase = Math.max(i.projMax, i.current);
    const upside = Math.max(0, bestCase - i.current);
    const relies =
      i.aliveCodes.length > 0
        ? ` Leans on ${i.aliveCodes.slice(0, 4).join(", ")} going deep`
        : "";
    return `Down ${fmtPoints(gap)} to the lead. Best case about ${fmtPoints(
      bestCase,
    )} (+${fmtPoints(upside)} still on the table).${relies}${
      relies ? " and the leaders to slip." : ""
    }`;
  }

  const maxWin = Math.max(1, ...items.map((i) => i.winPct));

  return (
    <section className="mt-6">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-ice-400">
          Race to win the league
        </h2>
        <span className="text-xs text-ice-500">
          {aliveCount} still alive · {proj.pending} game{proj.pending === 1 ? "" : "s"} left
        </span>
      </div>
      <Card>
        <CardContent className="p-0">
          <ul className="divide-y divide-puck-border">
            {items.map((i) => (
              <li
                key={i.teamId}
                className={
                  "px-3 py-2.5 sm:px-4 " +
                  (i.clinched
                    ? "bg-emerald-500/10"
                    : i.alive
                      ? "bg-puck-bg"
                      : "bg-puck-bg opacity-60")
                }
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-semibold text-ice-50">{i.name}</span>
                    <span className="ml-1.5 text-xs text-ice-400">{i.owner}</span>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-2 text-right">
                    <span className="text-xs text-ice-400">{fmtPoints(i.current)} pts</span>
                    <span
                      className={
                        "w-12 font-mono text-sm font-semibold " +
                        (i.alive ? "text-ice-50" : "text-ice-500")
                      }
                    >
                      {i.winPct >= 0.1 ? `${fmtPoints(i.winPct)}%` : "—"}
                    </span>
                  </div>
                </div>
                {/* win-probability bar */}
                <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-puck-border">
                  <div
                    className={
                      "h-full rounded-full " +
                      (i.clinched ? "bg-emerald-400" : i.alive ? "bg-ice-400" : "bg-ice-700")
                    }
                    style={{ width: `${Math.max(i.winPct > 0 ? 3 : 0, (i.winPct / maxWin) * 100)}%` }}
                  />
                </div>
                <p className="mt-1 text-xs text-ice-400">{scenario(i)}</p>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <p className="mt-1.5 text-[11px] text-ice-600">
        Projected from {proj.runs.toLocaleString()} simulations of the remaining games (FIFA-rank
        weighted). A guide, not a guarantee — Golden Boot swings and upsets aren&rsquo;t fully modeled.
      </p>
    </section>
  );
}
