// tests/lib/time/run-day.test.ts
// The service date one run belongs to: AT's own start_date when it sends one,
// else the service day of the run's earliest scheduled stop. Every instant here
// is clear of both the 4am and the 5am boundary, so the cases hold on either
// side of the move; the boundary cases themselves live with the flip.
import type { Trip } from "@/lib/feed/at";
import {
  cancelledServiceDate,
  parseStartDate,
  runServiceDate,
  tripIdServiceDate,
} from "@/lib/time/run-day";
import { describe, expect, it } from "vitest";

/**
 * A trip descriptor with the fields under test.
 * @param overrides - Fields to set.
 * @returns The descriptor.
 */
function trip(overrides: Partial<Trip> = {}): Trip {
  return { trip_id: "1108-15203-78300-2-58ac9d51", route_id: "152-203", ...overrides };
}

describe("runServiceDate", () => {
  it("takes AT's own start_date over the schedule times", () => {
    // 08:00 on 15 Sep by the schedule, but AT dates the block itself to the 13th.
    expect(
      runServiceDate(
        trip({ start_date: "20260913", start_time: "24:00:00" }),
        new Date("2026-09-14T20:00:00Z"),
      ),
    ).toBe("2026-09-13");
  });

  it("falls back to the service day of the run's earliest stop", () => {
    // Midday on 14 Sep NZST.
    expect(runServiceDate(trip(), new Date("2026-09-14T00:00:00Z"))).toBe("2026-09-14");
    // 06:30 on 15 Sep: past both boundary hours.
    expect(runServiceDate(trip(), new Date("2026-09-14T18:30:00Z"))).toBe("2026-09-15");
    // 03:55 on 15 Sep: before both boundary hours, so still 14 September.
    expect(runServiceDate(trip(), new Date("2026-09-14T15:55:00Z"))).toBe("2026-09-14");
  });

  it("moves the 04:00-04:59 hour onto the day it now belongs to", () => {
    // 04:30 on 15 Sep: the first departure of the network's day. Under the old
    // 5am rule this filed under 14 September.
    expect(runServiceDate(trip(), new Date("2026-09-14T16:30:00Z"))).toBe("2026-09-15");
    // 03:59 on 15 Sep: still the 14 September service day.
    expect(runServiceDate(trip(), new Date("2026-09-14T15:59:00Z"))).toBe("2026-09-14");
  });

  it("files an 00:00-03:59 run AT dates on its calendar day under the previous service day", () => {
    // AT dates a 02:05 run 3 Dec; the site's 3 Dec starts at 04:00, so it is a 2 Dec run.
    const runStart = new Date("2026-12-02T13:05:00Z");
    expect(runServiceDate(trip({ start_date: "20261203", start_time: "02:05:00" }), runStart)).toBe(
      "2026-12-02",
    );
    // No start_time: the trip id's start seconds (7500 = 02:05) place it instead.
    expect(
      runServiceDate(
        trip({ trip_id: "1060-14804-7500-2-efb6f52a", start_date: "20261203" }),
        runStart,
      ),
    ).toBe("2026-12-02");
    // The same run written AT's other way, 26:05 on the 2nd, agrees.
    expect(runServiceDate(trip({ start_date: "20261202", start_time: "26:05:00" }), runStart)).toBe(
      "2026-12-02",
    );
  });

  it("keeps AT's date for a run leaving at or after 04:00", () => {
    const runStart = new Date("2026-12-02T15:00:00Z");
    expect(runServiceDate(trip({ start_date: "20261203", start_time: "04:00:00" }), runStart)).toBe(
      "2026-12-03",
    );
    expect(runServiceDate(trip({ start_date: "20261203", start_time: "03:59:00" }), runStart)).toBe(
      "2026-12-02",
    );
  });

  it("keeps AT's date when there is no start to place", () => {
    expect(
      runServiceDate(
        trip({ trip_id: "not-a-trip-id", start_date: "20261203" }),
        new Date("2026-12-02T13:05:00Z"),
      ),
    ).toBe("2026-12-03");
  });

  it("falls through on every shape that is not eight real digits", () => {
    const runStart = new Date("2026-09-14T18:30:00Z");
    for (const start_date of ["2026-09-13", "20260931", "", "2026091", "abcdefgh"]) {
      expect(runServiceDate(trip({ start_date }), runStart)).toBe("2026-09-15");
    }
    expect(parseStartDate(undefined)).toBeNull();
  });
});

describe("tripIdServiceDate", () => {
  it("steps a post-midnight run back onto its own service date", () => {
    // Segment 86400 is midnight of the NEXT calendar day; min(scheduledAt)
    // 2026-09-13T12:00:00Z is 00:00 on 14 September Auckland.
    expect(tripIdServiceDate("1281-02504-86400-2-3df528a9", new Date("2026-09-13T12:00:00Z"))).toBe(
      "2026-09-13",
    );
  });

  it("leaves a same-day run on the calendar date it runs on", () => {
    // Segment 23400 is 06:30; the instant is 06:30 on 15 September Auckland.
    expect(
      tripIdServiceDate("122-91011-23400-2-512006552-42990445", new Date("2026-09-14T18:30:00Z")),
    ).toBe("2026-09-15");
  });

  it("gives up at or past 48 h, so the day offset is only ever 0 or 1", () => {
    expect(tripIdServiceDate("1-2-172800-2-abc", new Date("2026-09-14T18:30:00Z"))).toBeNull();
  });
});

describe("cancelledServiceDate", () => {
  it("collapses one physical run's two stamps onto one date", () => {
    // 1061-04203-17100-2-8bc39bce, start 04:45, flagged twice ten minutes apart
    // either side of the old 05:00 rollover. One run, one day: the 04:45
    // departure on the morning of 16 September.
    expect(
      cancelledServiceDate(
        {
          tripId: "1061-04203-17100-2-8bc39bce",
          startTime: "04:45:00",
          detectedAt: new Date("2026-09-15T16:50:26.768Z"),
        },
        4,
      ),
    ).toBe("2026-09-16");
    expect(
      cancelledServiceDate(
        {
          tripId: "1061-04203-17100-2-8bc39bce",
          startTime: "04:45:00",
          detectedAt: new Date("2026-09-15T17:00:54.206Z"),
        },
        4,
      ),
    ).toBe("2026-09-16");
  });

  it("falls back to the trip id's start seconds when no start time was captured", () => {
    // Segment 82800 is 23:00; flagged at 23:10 on 14 September.
    expect(
      cancelledServiceDate(
        {
          tripId: "1060-14804-82800-2-efb6f52a",
          startTime: null,
          detectedAt: new Date("2026-09-14T11:10:00Z"),
        },
        4,
      ),
    ).toBe("2026-09-14");
  });

  it("takes AT's own start_date over everything else", () => {
    expect(
      cancelledServiceDate(
        {
          tripId: "1060-14804-82800-2-efb6f52a",
          startTime: "23:00:00",
          startDate: "20260912",
          detectedAt: new Date("2026-09-14T11:10:00Z"),
        },
        4,
      ),
    ).toBe("2026-09-12");
  });

  it("puts AT's start_date and start time through the 04:00 rule", () => {
    // 258-880013-7500, an E-W run AT dates 3 Dec leaving at 02:05: still the
    // night of service day 2 Dec on the site's 04:00 to 04:00 day.
    expect(
      cancelledServiceDate(
        {
          tripId: "258-880013-7500-2-W002540-3403f60b",
          startTime: "02:05:00",
          startDate: "20261203",
          detectedAt: new Date("2026-12-02T13:02:00.781Z"),
        },
        4,
      ),
    ).toBe("2026-12-02");
    // A start past 24:00 on AT's date is the same night, so the same day.
    expect(
      cancelledServiceDate(
        {
          tripId: "258-880013-94500-2-W002540-3403f60b",
          startTime: "26:15:00",
          startDate: "20261202",
          detectedAt: new Date("2026-12-02T13:02:00Z"),
        },
        4,
      ),
    ).toBe("2026-12-02");
  });

  it("keeps AT's start_date when no start time places the run", () => {
    expect(
      cancelledServiceDate(
        { tripId: "manual-flag", startTime: null, startDate: "20261203", detectedAt: new Date() },
        4,
      ),
    ).toBe("2026-12-03");
  });

  it("takes the detection day when nothing places the run", () => {
    expect(
      cancelledServiceDate(
        { tripId: "manual-flag", startTime: null, detectedAt: new Date("2026-09-15T16:50:26Z") },
        4,
      ),
    ).toBe("2026-09-16");
  });

  it("steps a flag raised on the far side of the boundary from its departure", () => {
    // Flagged 03:50 on 16 Sep, which is still service day 15 Sep. That day's
    // 06:00 departure was nearly 22 hours earlier, far past the lag allowance,
    // so the flag belongs to the run on the service day about to start.
    expect(
      cancelledServiceDate(
        {
          tripId: "1108-15203-21600-2-58ac9d51",
          startTime: "06:00:00",
          detectedAt: new Date("2026-09-15T15:50:00Z"),
        },
        4,
      ),
    ).toBe("2026-09-16");
  });

  it("keeps a run flagged at the early sweep on its own evening", () => {
    // 255-800006-63600, start 17:40 off the trip id, flagged 05:00 the same
    // morning. A lead of 12h39m is the longest AT gives, and it is still that
    // evening's run: the neighbouring day's 17:40 is eleven hours further off.
    expect(
      cancelledServiceDate(
        {
          tripId: "255-800006-63600-1-1099-3e24b49c",
          startTime: null,
          detectedAt: new Date("2026-09-11T17:00:53.753Z"),
        },
        4,
      ),
    ).toBe("2026-09-12");
  });

  it("keeps a run on its own day when the lead passes half a day", () => {
    // 258-880019-70080, start 19:28, flagged 07:12 that morning: 12h16m ahead.
    // Two rows exist for this trip, one per evening, so pulling this one back a
    // day would collide them and cost a real run.
    expect(
      cancelledServiceDate(
        {
          tripId: "258-880019-70080-2-W448681-b3ca574b",
          startTime: "19:28:00",
          detectedAt: new Date("2026-09-15T19:12:17.006Z"),
        },
        4,
      ),
    ).toBe("2026-09-16");
  });

  it("steps an evening flag onto the morning run it is warning about", () => {
    // 521-93021-23400, start 06:30, flagged 21:08 the night before. That day's
    // 06:30 left 14h38m earlier, so the flag is for the morning still to come.
    expect(
      cancelledServiceDate(
        {
          tripId: "521-93021-23400-1-9bc9d477",
          startTime: "06:30:00",
          detectedAt: new Date("2026-09-14T09:08:15.193Z"),
        },
        4,
      ),
    ).toBe("2026-09-15");
  });

  it("keeps a late-night run flagged after midnight on its own day", () => {
    // 1060-14804-82800, start 23:00, flagged 03:34 the next morning, which is
    // before the 4am boundary and so still service day 12 September.
    expect(
      cancelledServiceDate(
        {
          tripId: "1060-14804-82800-2-efb6f52a",
          startTime: "23:00:00",
          detectedAt: new Date("2026-09-12T15:34:13Z"),
        },
        4,
      ),
    ).toBe("2026-09-12");
  });
});
