// tests/lib/feed/csv.test.ts
// Tests the CSV splitting behind AT's GTFS files.
import { csvFields, csvRecords } from "@/lib/feed/csv";
import { parseTrips } from "@/lib/feed/gtfs-trips";
import { describe, expect, it } from "vitest";

describe("csvFields", () => {
  it("splits a plain line and trims each field", () => {
    expect(csvFields("a, b ,,c")).toEqual(["a", "b", "", "c"]);
  });

  it("keeps commas and doubled quotes inside a quoted field", () => {
    expect(csvFields('1,"Botany, via ""Cook"" St",2')).toEqual(["1", 'Botany, via "Cook" St', "2"]);
  });
});

describe("csvRecords", () => {
  it("keys each row by column, past a byte-order mark, and skips blank lines", () => {
    expect(csvRecords("\uFEFFid,name\r\n1,A\r\n\r\n2\r\n")).toEqual([
      { id: "1", name: "A" },
      { id: "2", name: "" },
    ]);
  });
});

describe("parseTrips", () => {
  it("reads the columns after a headsign that holds commas", () => {
    const txt =
      "route_id,service_id,trip_id,trip_headsign,direction_id,shape_id\n" +
      '72C-205,Weekday-1,t1,"Botany To Panmure Via Chapel Rd, Cook St",1,shape-9\n';
    expect(parseTrips(txt)).toEqual([
      {
        id: "t1",
        routeId: "72C-205",
        headsign: "Botany To Panmure Via Chapel Rd, Cook St",
        directionId: 1,
        shapeId: "shape-9",
      },
    ]);
  });
});
