// src/lib/feed/csv.ts
// Split the CSV lines of AT's GTFS files, whose names can hold commas inside quotes.

/**
 * Split one CSV line, honouring double-quoted fields (a name with a comma in
 * it) and doubled quotes inside them. A line with no quote in it, which is
 * nearly all of them, takes the plain split.
 * @param line - The line.
 * @returns Its fields, trimmed.
 */
export function csvFields(line: string): string[] {
  if (!line.includes('"')) return line.split(",").map((f) => f.trim());
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(field.trim());
      field = "";
    } else field += ch;
  }
  out.push(field.trim());
  return out;
}

/**
 * Read a small GTFS file into one record per row, keyed by column name.
 * @param txt - The decompressed file, with or without a byte-order mark.
 * @returns The rows; a cell the row lacks reads as "".
 */
export function csvRecords(txt: string): Record<string, string>[] {
  // A byte-order mark would otherwise glue itself to the first column name.
  const lines = (txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt).split(/\r?\n/);
  const header = csvFields(lines[0] ?? "");
  return lines
    .slice(1)
    .filter((line) => line.trim())
    .map((line) => {
      const cells = csvFields(line);
      return Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""]));
    });
}
