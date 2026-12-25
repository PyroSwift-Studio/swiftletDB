import { writeFile } from "node:fs/promises";
import { measureSizes } from "./size.js";

// Writes core and optional-entry sizes to SWIFTLETDB_RELEASE_OUT.
// Only the core entry is budgeted; optional entries are reported separately.
const out = process.env.SWIFTLETDB_RELEASE_OUT;
if (out === undefined) throw new Error("SWIFTLETDB_RELEASE_OUT is required");
const all = await measureSizes();
const core = all.find((entry) => entry.implementation === "koi");
if (core === undefined) throw new Error("core swiftletdb size missing");
const optional = all.filter((entry) => entry.implementation !== "koi");
await writeFile(out, JSON.stringify({ core, optional }));
