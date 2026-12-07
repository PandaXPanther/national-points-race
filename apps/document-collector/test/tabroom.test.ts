import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  runTabroomCollector,
  normalizePublicTabroomExport,
} from "../src/tabroom.js";

// Provider shape from UKSO 2026, with invented identities and IDs.
const payload = {
  id: 40313,
  backup_created: "2026-09-21 00:00:00",
  categories: [
    {
      id: 1,
      events: [
        { id: 2, name: "Middle School Public Forum", rounds: [{ id: 3 }] },
      ],
    },
    {
      id: 10,
      events: [
        {
          id: 11,
          name: "Extemporaneous - TOC Bid Event",
          rounds: [
            {
              id: 12,
              type: "final",
              label: "Final",
              sections: [{ id: 13, round: 12, ballots: [{ entry: 14 }] }],
            },
          ],
          result_sets: [
            {
              label: "Final Places",
              tag: "final",
              bracket: 0,
              published: 1,
              results: [{ entry: 14, place: "1st", round: 12 }],
            },
            {
              label: "Prelim Seeds",
              tag: "seed",
              bracket: 0,
              published: 1,
              results: [{ entry: 14, place: "5" }],
            },
          ],
        },
      ],
    },
  ],
  schools: [
    { id: 20, name: "Unrelated debate school" },
    {
      id: 21,
      name: "Example School",
      entries: [
        { id: 14, event: 11, students: [22], name: "Example Speaker" },
        { id: 23, event: 2 },
      ],
      students: [{ id: 22, first: "Example", last: "Speaker" }],
    },
  ],
};
const tournament = {
  editionId: "2026-27:uk-season-opener",
  lineageId: "uk-season-opener",
  name: "UKSO",
  tier: 5,
  startAt: "2026-09-11T00:00:00.000Z",
  endAt: "2026-09-14T23:59:59.999Z",
  status: "upcoming",
  discoveredFrom:
    "https://www.tabroom.com/index/tourn/index.mhtml?tourn_id=40313",
  source: null,
};

describe("scheduled public Tabroom exports", () => {
  const archivedSource = {
    url: "https://www.tabroom.com/api/download_data.mhtml?tourn_id=40313",
    sha256: "b".repeat(64),
    retrievedAt: "2026-09-22T00:17:37.066Z",
    parserVersion: "tabroom-selected-v1+signed-packet-v1",
    permission: "official-public-export",
  };
  const withdrawn = structuredClone(payload);
  const withdrawnEvent = withdrawn.categories[1]!.events[0]!;
  if (!("result_sets" in withdrawnEvent))
    throw new Error("Fixture needs result sets");
  withdrawnEvent.result_sets = [
    {
      label: "TOC Qualifying Bids",
      tag: "qualifier",
      bracket: 0,
      published: 1,
      results: [{ entry: 14, place: "1st", round: 12 }],
    },
  ];
  const collectWithdrawn = (
    status: string,
    source: typeof archivedSource | null,
  ) =>
    runTabroomCollector({
      serviceUrl: "https://service.example.test",
      secret: "test-only-secret",
      seasonId: "2026-27",
      now: () => new Date("2026-10-04T15:00:00Z"),
      fetchImpl: async (input, init) => {
        const url = new Request(input, init).url;
        if (url.endsWith("/tournaments"))
          return Response.json({
            seasonId: "2026-27",
            version: "a".repeat(64),
            tournaments: [{ ...tournament, status, source }],
          });
        if (url.includes("download_data.mhtml"))
          return Response.json(withdrawn);
        throw new Error(
          "Withdrawn finals must never be submitted as a correction",
        );
      },
    });

  it.each(["final", "corrected"])(
    "preserves verified %s standings when the provider removes finals, with a visible warning",
    async (status) => {
      await expect(collectWithdrawn(status, archivedSource)).resolves.toEqual({
        considered: 1,
        submitted: 0,
        duplicates: 0,
        warnings: [
          {
            code: "TABROOM_FINAL_RESULTS_REMOVED",
            seasonId: "2026-27",
            editionId: tournament.editionId,
          },
        ],
      });
    },
  );

  it.each(["upcoming", "awaiting-results", "final"])(
    "still fails overdue missing finals without archived evidence (%s)",
    async (status) => {
      await expect(collectWithdrawn(status, null)).rejects.toMatchObject({
        failures: [
          {
            code: "TABROOM_FINAL_RESULTS_OVERDUE",
            editionId: tournament.editionId,
          },
        ],
      });
    },
  );

  it("does not treat another provider edition's archive as verified finals", async () => {
    await expect(
      collectWithdrawn("final", {
        ...archivedSource,
        url: "https://www.tabroom.com/api/download_data.mhtml?tourn_id=999",
      }),
    ).rejects.toMatchObject({
      failures: [{ code: "TABROOM_FINAL_RESULTS_OVERDUE" }],
    });
  });

  it("retries the public export and signed submission while preserving duplicate semantics", async () => {
    const attempts = { source: 0, ingest: 0 };
    const submittedBodies: string[] = [];
    const result = await runTabroomCollector({
      serviceUrl: "https://service.example.test",
      secret: "test-only-secret",
      seasonId: "2026-27",
      now: () => new Date("2026-09-21T00:00:00Z"),
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/tournaments"))
          return Response.json({
            seasonId: "2026-27",
            version: "a".repeat(64),
            tournaments: [tournament],
          });
        if (request.url.includes("download_data.mhtml")) {
          attempts.source += 1;
          expect(request.headers.get("user-agent")).toContain(
            "official-public-export-collector",
          );
          if (attempts.source === 1) return new Response(null, { status: 503 });
          return Response.json(payload);
        }
        attempts.ingest += 1;
        submittedBodies.push(await request.text());
        if (attempts.ingest === 1)
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNRESET" },
          });
        return new Response(null, { status: 200 });
      },
    });
    expect(result).toEqual({ considered: 1, submitted: 1, duplicates: 1 });
    expect(attempts).toEqual({ source: 2, ingest: 2 });
    expect(submittedBodies[0]).toBe(submittedBodies[1]);
  });

  it("retains edition and parse-stage diagnostics without retrying malformed provider data", async () => {
    let downloads = 0;
    const operation = runTabroomCollector({
      serviceUrl: "https://service.example.test",
      secret: "test-only-secret",
      seasonId: "2026-27",
      now: () => new Date("2026-09-21T00:00:00Z"),
      fetchImpl: async (input, init) => {
        if (new Request(input, init).url.endsWith("/tournaments"))
          return Response.json({
            seasonId: "2026-27",
            version: "a".repeat(64),
            tournaments: [tournament],
          });
        downloads += 1;
        return new Response("private-provider-text", {
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(operation).rejects.toMatchObject({
      failures: [
        {
          code: "PARSE_FAILED",
          stage: "parse",
          collector: "tabroom",
          seasonId: "2026-27",
          editionId: "2026-27:uk-season-opener",
        },
      ],
    });
    await expect(operation).rejects.not.toThrow("private-provider-text");
    expect(downloads).toBe(1);
  });

  it("normalizes only published extemp finals despite incomplete unrelated records", () => {
    const sets = normalizePublicTabroomExport(
      payload,
      tournament.editionId,
      tournament.lineageId,
      "a".repeat(64),
      "2026-09-21T00:00:00.000Z",
      40313,
    );
    expect(sets).toHaveLength(1);
    expect(sets[0]?.results).toMatchObject([
      {
        publishedName: "Example Speaker",
        placement: 1,
        furthestStage: "final",
      },
    ]);
    expect(sets[0]?.explicitFinal).toBe(true);
    expect(() =>
      normalizePublicTabroomExport(
        { ...payload, id: 999 },
        tournament.editionId,
        tournament.lineageId,
        "a".repeat(64),
        "2026-09-21T00:00:00.000Z",
        40313,
      ),
    ).toThrow();
  });

  it("ignores missing school identity only when the school has no eligible entries", () => {
    const anonymousSchool = { id: null, name: null, students: [{ id: 30 }] };
    const normalize = (schools: unknown[]) =>
      normalizePublicTabroomExport(
        { ...payload, schools },
        tournament.editionId,
        tournament.lineageId,
        "a".repeat(64),
        "2026-09-21T00:00:00.000Z",
        40313,
      );

    expect(normalize([...payload.schools, anonymousSchool])).toEqual(
      normalize(payload.schools),
    );
    expect(() =>
      normalize([
        payload.schools[0],
        { ...payload.schools[1], id: null, name: null },
      ]),
    ).toThrow();
  });

  it("collects an ended upcoming edition larger than the Worker limit and submits a compact signed packet", async () => {
    const body = JSON.stringify({
      ...payload,
      ignored: "x".repeat(26 * 1024 * 1024),
    });
    let packet:
      | { source: { sha256: string; descriptor: { permission: string } } }
      | undefined;
    const result = await runTabroomCollector({
      serviceUrl: "https://service.example.test",
      secret: "test-only-secret",
      seasonId: "2026-27",
      now: () => new Date("2026-09-21T00:00:00Z"),
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/tournaments"))
          return Response.json({
            seasonId: "2026-27",
            version: "a".repeat(64),
            tournaments: [tournament],
          });
        if (request.url.includes("download_data.mhtml"))
          return new Response(body, {
            headers: { "content-type": "application/json" },
          });
        expect(request.url).toBe(
          "https://service.example.test/internal/document-ingest",
        );
        const text = await request.text();
        expect(text.length).toBeLessThan(10000);
        expect(request.headers.get("x-points-race-signature")).toMatch(
          /^[a-f0-9]{64}$/,
        );
        packet = JSON.parse(text);
        return new Response(null, { status: 202 });
      },
    });
    expect(result).toMatchObject({
      considered: 1,
      submitted: 1,
      duplicates: 0,
    });
    expect(packet?.source.sha256).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    expect(packet?.source.descriptor.permission).toBe("official-public-export");
  });
});
