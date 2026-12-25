import type { Key, Row, Scalar } from "./types.js";

const hasOwn = Object.prototype.hasOwnProperty;

export function compareKeys(a: Key, b: Key): number {
  if (typeof a === "number" && typeof b === "number") {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Ranks query values: missing, null, boolean, number, string. */
export function scalarRank(value: Scalar | undefined): number {
  if (value === undefined) return 0;
  if (value === null) return 1;
  if (typeof value === "boolean") return 2;
  if (typeof value === "number") return 3;
  return 4;
}

/** Compares two scalar values (missing sorts first) in ascending v0.1 query order. */
export function compareScalars(a: Scalar | undefined, b: Scalar | undefined): number {
  const rankA = scalarRank(a);
  const rankB = scalarRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA < 2) return 0;
  if (rankA === 2) {
    if (a === b) return 0;
    return a === false ? -1 : 1;
  }
  if (rankA === 3) {
    const numberA = a as number;
    const numberB = b as number;
    if (numberA < numberB) return -1;
    if (numberA > numberB) return 1;
    return 0;
  }
  const stringA = a as string;
  const stringB = b as string;
  if (stringA < stringB) return -1;
  if (stringA > stringB) return 1;
  return 0;
}

export function compareField(a: Row, b: Row, field: string): number {
  return compareScalars(hasField(a, field) ? a[field] : undefined, hasField(b, field) ? b[field] : undefined);
}

export function hasField(record: Row, field: string): boolean {
  return hasOwn.call(record, field);
}
