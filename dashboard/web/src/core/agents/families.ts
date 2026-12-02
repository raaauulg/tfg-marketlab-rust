// Families of agents. The colour of an agent is the colour of its family (`--fam-1` … `--fam-4`, `--fam-own`);
// the group inside the family is told apart by position or label, never by a colour of its own.

/** Families in their fixed order; the order never changes, whatever is filtered out. */
export const FAMILIES = ["background", "makers", "noise", "perp", "own"] as const;
export type FamilyId = (typeof FAMILIES)[number];

/** Index of a family in `FAMILIES`, or -1 for a group that belongs to none. */
export type FamilyIndex = -1 | 0 | 1 | 2 | 3 | 4;

const FAMILY_OF_GROUP: Readonly<Record<string, FamilyId>> = {
  zi: "background",
  qj: "background",
  mm: "makers",
  mmq: "makers",
  noise: "noise",
  tf: "noise",
  fund: "perp",
  rs: "perp",
  arb: "perp",
  seat: "own",
  own: "own",
};

/** The family of a group, by the name of the group; null when the group is not one of the model. */
export function familyOfGroup(name: string): FamilyId | null {
  return FAMILY_OF_GROUP[name] ?? null;
}

export function familyIndex(family: FamilyId | null): FamilyIndex {
  return (family === null ? -1 : FAMILIES.indexOf(family)) as FamilyIndex;
}

/** CSS custom property that holds the colour of a family. */
export function familyToken(family: FamilyId): string {
  return family === "own" ? "--fam-own" : `--fam-${FAMILIES.indexOf(family) + 1}`;
}
