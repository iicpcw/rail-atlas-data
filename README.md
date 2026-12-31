# rail-atlas-data

Public railway data for https://iicpcw.github.io/rail-atlas/.

- Timetables: Bulk snapshots (see data/timetables/index.json for coverage) from RailRhythm12306 and Chinese Railway GTFS; this is not complete daily coverage from 2019.
- Stations: coordinates and station IDs extracted from the locally downloaded GTFS releases; 5,418 names.
- Chinese Railway GTFS: Jeremy Gao, CC BY 4.0, https://github.com/wensimehrp/chinese-railway-gtfs . Coordinates originate from OpenStreetMap contributors (ODbL), https://www.openstreetmap.org/copyright .
- RailRhythm12306: https://github.com/wj0575/RailRhythm12306 . Source metadata and snapshot dates are preserved in the timetable index.

No personal itinerary files are included.

## Historical train stops

The [historical index](data/timetable-history/index.json) tracks public [RailLog timetable snapshots](https://www.raillog.top/api-docs/timetable.html) separately from the bulk feeds. The two sources overlap. A snapshot describes a published timetable and cannot confirm whether a particular train ran on a specific day.

The [backfill workflow](https://github.com/iicpcw/rail-atlas-data/actions/workflows/backfill.yml) covers available editions from 2019 through the date in `through`. It includes the last snapshot before 2019 so early January trips can use an earlier timetable. Each checkpoint records the edition queue, per-edition record counts, and any interruption in `lastError`. A partial edition is usable for the trains already present. A single record can have several train numbers.

The job queries one train at a time and resumes missing records from verified checkpoints. Once all catalogs have been enumerated, `expected` and `missing` give the totals across editions. Unknown totals remain null. Each edition must contain every train identifier in its own catalog. A train with the same number in two editions is checked in each edition separately.

The [recovery workflow](https://github.com/iicpcw/rail-atlas-data/actions/workflows/history-watch.yml) checks twice per hour for interrupted batches. It respects service cooldowns and the server's Retry-After header. The worker normally dispatches the next batch immediately after publishing its checkpoint. The recovery workflow retires when all catalog counts are satisfied and the remaining total is zero.

The worker reuses the pinned catalogs, opens only the current partial edition, and checks newly received train records and changed files. Completed snapshots are left untouched. Recovery tests run on code changes only.

Run `node scripts/check-history.cjs` to verify the historical data, `node scripts/test-continuation.cjs` to test recovery using local fixtures, and `python scripts/verify.py` to verify the bulk feeds.

