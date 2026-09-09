/**
 * The bonus maths. Pure, so the selfcheck pins it against the May 2026
 * exports and a payroll clerk can reproduce every figure by hand.
 *
 * Per Shopify staff member:
 *   1% of POS net sales
 * + 1% of |influencer100 discounts| (Shopify reports them negative; the bonus
 *   is on the amount given away, so the sign is dropped)
 * + five-star reviews naming their roster artist x the rate per review.
 *
 * Each component is rounded to the penny before summing, which is what a
 * person with a calculator does. Rounding only the total would disagree with
 * them by a penny now and then, and the payroll is what gets argued over.
 */

export type StaffAmount = { name: string; amount: number };
export type MentionCount = { artist: string; fiveStar: number };
/** Shopify full name -> roster name. null = decided "no review bonus for this person". Absent = undecided. */
export type Mapping = Record<string, string | null>;

export type BonusRow = {
  /** Shopify staff member, as Shopify spells it. */
  staff: string;
  /** Roster artist paid for, or null when unmapped or decided against. */
  artist: string | null;
  netSales: number;
  posBonus: number;
  /** Absolute value of the influencer discounts. */
  discounts: number;
  influencerBonus: number;
  fiveStar: number;
  reviewBonus: number;
  total: number;
};

export type BonusTotals = Omit<BonusRow, "staff" | "artist">;

export type BonusResult = {
  rows: BonusRow[];
  totals: BonusTotals;
  /** Staff with no mapping decision yet. Shown red; their review bonus is 0 until someone decides. */
  unmapped: string[];
  /** Artists with five-star mentions in range that no staff member claims. Money that would otherwise vanish silently. */
  unassigned: MentionCount[];
  warnings: string[];
};

export const COMMISSION_RATE = 0.01;

/** Half-up to the penny. The epsilon keeps 1.005 from landing on 1.00 through binary floating point. */
export const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Case, doubled spaces and Unicode width do not make a different person. */
export const normaliseName = (name: string) => name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

export function computeBonuses(input: {
  pos: StaffAmount[];
  influencer: StaffAmount[];
  mentions: MentionCount[];
  mapping: Mapping;
  ratePerMention: number;
}): BonusResult {
  const warnings: string[] = [];

  // Staff keyed by normalised name; the first spelling seen is the one shown.
  const staff = new Map<string, { name: string; netSales: number; discounts: number }>();
  const entry = (name: string) => {
    const key = normaliseName(name);
    let found = staff.get(key);
    if (!found) {
      found = { name: name.trim(), netSales: 0, discounts: 0 };
      staff.set(key, found);
    }
    return found;
  };
  for (const { name, amount } of input.pos) entry(name).netSales += amount;
  for (const { name, amount } of input.influencer) entry(name).discounts += Math.abs(amount);

  const fiveStarByArtist = new Map(input.mentions.map((mention) => [normaliseName(mention.artist), mention.fiveStar] as const));
  const decisionByStaff = new Map(Object.entries(input.mapping).map(([name, artist]) => [normaliseName(name), artist] as const));

  // Who claims each artist. Two staff on one artist is a mapping mistake, and
  // paying both would pay the same reviews twice - so it pays neither until fixed.
  const claims = new Map<string, string[]>();
  for (const [key, member] of staff) {
    const artist = decisionByStaff.get(key);
    if (!artist) continue;
    const artistKey = normaliseName(artist);
    claims.set(artistKey, [...(claims.get(artistKey) || []), member.name]);
  }

  const unmapped: string[] = [];
  const rows: BonusRow[] = [];
  for (const [key, member] of staff) {
    const decision = decisionByStaff.get(key);
    if (decision === undefined) unmapped.push(member.name);
    const artist = decision || null;
    const artistKey = artist ? normaliseName(artist) : null;
    let fiveStar = artistKey ? fiveStarByArtist.get(artistKey) ?? 0 : 0;
    const claimants = artistKey ? claims.get(artistKey) || [] : [];
    if (artist && claimants.length > 1) {
      warnings.push(`${artist} is mapped to ${claimants.join(" and ")}: review bonus withheld from all of them until the mapping is fixed.`);
      fiveStar = 0;
    }
    if (member.netSales < 0) {
      warnings.push(`${member.name}: net sales ${member.netSales.toFixed(2)} are negative (refunds exceeded sales), so the POS bonus is 0 rather than a deduction.`);
    }
    const posBonus = round2(Math.max(member.netSales, 0) * COMMISSION_RATE);
    const influencerBonus = round2(member.discounts * COMMISSION_RATE);
    const reviewBonus = round2(fiveStar * input.ratePerMention);
    rows.push({
      staff: member.name,
      artist,
      netSales: round2(member.netSales),
      posBonus,
      discounts: round2(member.discounts),
      influencerBonus,
      fiveStar,
      reviewBonus,
      total: round2(posBonus + influencerBonus + reviewBonus),
    });
  }
  rows.sort((a, b) => b.total - a.total || a.staff.localeCompare(b.staff));

  const unassigned = input.mentions
    .filter((mention) => mention.fiveStar > 0 && !claims.has(normaliseName(mention.artist)))
    .sort((a, b) => b.fiveStar - a.fiveStar || a.artist.localeCompare(b.artist));
  if (unassigned.length) {
    warnings.push(
      `${unassigned.length} artist${unassigned.length === 1 ? "" : "s"} with five-star mentions in this range ${unassigned.length === 1 ? "is" : "are"} not mapped to any staff member: ${unassigned.map((mention) => `${mention.artist} (${mention.fiveStar})`).join(", ")}.`,
    );
  }
  if (unmapped.length) {
    warnings.push(`${unmapped.length} staff ${unmapped.length === 1 ? "has" : "have"} no roster mapping yet, so their review bonus is 0: ${unmapped.join(", ")}.`);
  }

  const sum = (pick: (row: BonusRow) => number) => round2(rows.reduce((acc, row) => acc + pick(row), 0));
  const totals: BonusTotals = {
    netSales: sum((row) => row.netSales),
    posBonus: sum((row) => row.posBonus),
    discounts: sum((row) => row.discounts),
    influencerBonus: sum((row) => row.influencerBonus),
    fiveStar: rows.reduce((acc, row) => acc + row.fiveStar, 0),
    reviewBonus: sum((row) => row.reviewBonus),
    total: sum((row) => row.total),
  };

  // The duplicate-claim warning is pushed once per claimant; the Set folds them.
  return { rows, totals, unmapped, unassigned, warnings: [...new Set(warnings)] };
}

/** What the payroll needs to know about a roster artist. RosterArtist satisfies it; so does a bare name. */
export type RosterLike = { name: string; aliases?: string[]; shopifyNames?: string[] };

/**
 * Suggests roster artists for Shopify staff by first name, and only when it is
 * unambiguous on both sides: exactly one staff member with that first name and
 * exactly one artist spelt that way - by canonical name OR by alias, so giving
 * Izzy the alias "Isabelle" makes "Isabelle Barnes" suggestable. "Hannah Rees"
 * and "Hannah Davis" share a first name and are both left for a human. A
 * suggestion is never a decision; the owner confirms each row.
 */
export function suggestMapping(staffNames: string[], artists: Array<string | RosterLike>): Record<string, string> {
  const firstWord = (name: string) => normaliseName(name).split(" ")[0] ?? "";
  const staffByFirst = new Map<string, string[]>();
  for (const name of staffNames) staffByFirst.set(firstWord(name), [...(staffByFirst.get(firstWord(name)) || []), name]);
  // Every spelling of every artist points at the canonical name.
  const artistsByTerm = new Map<string, Set<string>>();
  for (const artist of artists) {
    const name = typeof artist === "string" ? artist : artist.name;
    const terms = typeof artist === "string" ? [artist] : [artist.name, ...(artist.aliases ?? [])];
    for (const term of terms) {
      const key = normaliseName(term);
      artistsByTerm.set(key, new Set([...(artistsByTerm.get(key) ?? []), name]));
    }
  }
  const out: Record<string, string> = {};
  for (const [first, names] of staffByFirst) {
    const matches = artistsByTerm.get(first);
    if (names.length === 1 && matches?.size === 1) out[names[0]] = [...matches][0];
  }
  return out;
}

/** The mapping the maths wants, read off the roster: every Shopify spelling -> its artist; the no-artist list -> null. */
export function mappingFromRoster(artists: RosterLike[], noArtist: string[]): Mapping {
  const mapping: Mapping = {};
  for (const artist of artists) for (const shopifyName of artist.shopifyNames ?? []) mapping[shopifyName] = artist.name;
  // The roster wins over the no-artist list; the mapping route keeps them exclusive anyway.
  for (const name of noArtist) if (!(name in mapping)) mapping[name] = null;
  return mapping;
}

/**
 * Applies the who-is-who table's decisions. Pure: returns new artists and a new
 * no-artist list for the caller to persist together, and never mutates its
 * input. Each Shopify name ends up in exactly one place afterwards.
 *
 * decision: an artist's name, null for "no review bonus", "" to forget every
 * previous decision about that name (back to undecided).
 */
export function applyMappingDecisions<T extends RosterLike>(
  artists: T[],
  noArtist: string[],
  decisions: Record<string, string | null>,
): { artists: T[]; noArtist: string[]; unknownArtists: string[] } {
  const next = structuredClone(artists);
  let nextNoArtist = [...noArtist];
  const unknownArtists: string[] = [];
  const same = (a: string, b: string) => normaliseName(a) === normaliseName(b);
  for (const [staff, decision] of Object.entries(decisions)) {
    for (const artist of next) {
      const kept = (artist.shopifyNames ?? []).filter((existing) => !same(existing, staff));
      if (kept.length) artist.shopifyNames = kept;
      else delete artist.shopifyNames;
    }
    nextNoArtist = nextNoArtist.filter((existing) => !same(existing, staff));
    if (decision === null) {
      nextNoArtist.push(staff);
      continue;
    }
    if (decision === "") continue;
    const target = next.find((artist) => same(artist.name, decision));
    if (!target) {
      unknownArtists.push(decision);
      continue;
    }
    target.shopifyNames = [...(target.shopifyNames ?? []), staff];
  }
  return { artists: next, noArtist: nextNoArtist, unknownArtists };
}
