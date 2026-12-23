const assert = require("node:assert/strict");
const { test } = require("node:test");

for (const key of [
  "ANIMESCHEDULE_TOKEN", "CLIENT_ID", "CLIENT_SECRET", "DB_HOST",
  "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "DISCORD_TOKEN",
  "DISCORD_CLIENT_ID", "REDIRECT_URL",
]) {
  process.env[key] = key === "DB_PORT" ? "3306" : "test";
}
process.env.LOG_LEVEL = "error";

const { Dub } = require("../dist/database/Dub");
const { DubStatusChange } = require("../dist/database/DubStatusChange");
const { sequelize } = require("../dist/database");
const requests = require("../dist/lib/requests");
const { fetchDubStatus } = require("../dist/lib/animeschedule");
let changes;

async function fetchSchedule(previous, episode, nextAir, status = "Finished", page) {
  changes = [];
  let record = {
    id: 1,
    ...previous,
    reload: async function () { return this; },
    update: async function (values) {
      Object.assign(this, values);
      return this;
    },
  };
  const html = page ?? (episode === null
    ? "<html><body>No dub section</body></html>"
    : '<div><h3 class="release-time-type-text release-time-type-dub" title="The earliest official English dubbed version of a release."><span>Episode ' +
      episode + '</span> Dub: </h3><time id="release-time-dub" datetime="' +
      nextAir.toISOString() + '"></time></div>');

  sequelize.transaction = async (callback) => callback({ LOCK: { UPDATE: "UPDATE" } });
  DubStatusChange.create = async (values) => { changes.push(values); };
  Dub.findOne = async () => previous ? record : null;
  Dub.findOrCreate = async ({ defaults }) => {
    if (!previous) Object.assign(record, defaults);
    return [record, !previous];
  };
  requests.repeatableGETRequest = async (url) => url.endsWith("/api/v3/anime")
    ? {
        status: 200,
        data: {
          totalAmount: 1,
          anime: [{
            route: "youjo-senki-ii",
            episodes: 12,
            status,
            jpnTime: "2026-06-06T12:30:00Z",
            dubTime: "2026-09-09T13:30:00Z",
          }],
        },
      }
    : { status: 200, data: html };

  return fetchDubStatus({
    id: 135865,
    type: "ANIME",
    title: { english: "Saga of Tanya the Evil Season 2" },
    coverImage: { extraLarge: "https://example.com/cover.jpg" },
    status: "RELEASING",
    episodes: 12,
  });
}

const previous = (dubbedEpisodes, nextAir, isReleasing = true) => ({
  hasDub: true,
  isReleasing,
  dubbedEpisodes,
  totalEpisodes: 12,
  nextAir,
});

test("Tanya recovers from a stale 12/12 when episode 4 is upcoming", async () => {
  const nextAir = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(12, null, false), 4, nextAir);
  assert.equal(result.isReleasing, true);
  assert.equal(result.dubbedEpisodes, 3);
  assert.equal(result.totalEpisodes, 12);
  assert.equal(result.nextAir.toISOString(), nextAir.toISOString());
});

test("an upcoming first dub episode means zero released", async () => {
  const nextAir = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(0, null), 1, nextAir, "Ongoing");
  assert.equal(result.dubbedEpisodes, 0);
  assert.equal(result.isReleasing, true);
});

test("an upcoming final dub episode means eleven of twelve released", async () => {
  const nextAir = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(10, null), 12, nextAir);
  assert.equal(result.dubbedEpisodes, 11);
  assert.equal(result.isReleasing, true);
});

test("a passed final English dub episode can complete the dub", async () => {
  const lastAir = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(11, lastAir), 12, lastAir);
  assert.equal(result.dubbedEpisodes, 12);
  assert.equal(result.isReleasing, false);
});

test("a passed final air date with a missing section cannot confirm completion", async () => {
  const lastAir = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(11, lastAir), null, null);
  assert.equal(result.dubbedEpisodes, 11);
  assert.equal(result.isReleasing, true);
  assert.equal(changes.length, 0);
});

test("a final episode a week overdue with no section completes the dub", async () => {
  const lastAir = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(11, lastAir), null, null);
  assert.equal(result.dubbedEpisodes, 12);
  assert.equal(result.isReleasing, false);
});

test("a finished, complete dub with no section stays complete", async () => {
  const result = await fetchSchedule(previous(12, null, false), null, null);
  assert.equal(result.dubbedEpisodes, 12);
  assert.equal(result.isReleasing, false);
  assert.equal(changes.length, 0);
});

test("rollback history keeps the previous count and English schedule evidence", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  await fetchSchedule(previous(12, null, false), 8, nextAir);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].isRollback, true);
  assert.equal(changes[0].previousStatus.dubbedEpisodes, 12);
  assert.equal(changes[0].previousStatus.isReleasing, false);
  assert.equal(changes[0].currentStatus.dubbedEpisodes, 7);
  assert.equal(changes[0].currentStatus.isReleasing, true);
  assert.equal(changes[0].evidence.language, "en");
  assert.match(changes[0].evidence.dubSectionText, /Episode 8/);
  assert.equal(changes[0].evidence.nextAir, nextAir.toISOString());
});

test("an unchanged refresh does not create another history entry", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  await fetchSchedule(previous(7, nextAir), 8, nextAir);
  assert.equal(changes.length, 0);
});

test("reopening completion is a rollback even if the count stays the same", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  await fetchSchedule(previous(12, null, false), 13, nextAir);
  assert.equal(changes[0].isRollback, true);
  assert.equal(changes[0].currentStatus.dubbedEpisodes, 12);
  assert.equal(changes[0].currentStatus.isReleasing, true);
});

test("an episode count decrease is a rollback even while airing", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  await fetchSchedule(previous(9, nextAir), 8, nextAir);
  assert.equal(changes[0].isRollback, true);
});

test("ordinary episode progress is recorded without a rollback alert", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  await fetchSchedule(previous(6, nextAir), 8, nextAir);
  assert.equal(changes[0].isRollback, false);
});

test("a new record cannot be marked finished from overall status alone", async () => {
  const result = await fetchSchedule(null, null, null);
  assert.equal(result.isReleasing, true);
  assert.equal(result.dubbedEpisodes, 0);
  assert.equal(changes[0].previousStatus, null);
  assert.equal(changes[0].isRollback, false);
});

test("a Portuguese conclusion is not evidence of English dub completion", async () => {
  const page = '<div><h3 class="release-time-type-dub" title="Portuguese dub">Concluded at Episode 12</h3></div>';
  const result = await fetchSchedule(previous(7, null), null, null, "Finished", page);
  assert.equal(result.isReleasing, true);
  assert.equal(result.dubbedEpisodes, 7);
  assert.equal(changes.length, 0);
});

test("an upcoming English schedule wins over a concluded Portuguese dub", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  const page = '<div><h3 class="release-time-type-dub" title="Portuguese dub">Concluded at Episode 12</h3></div>' +
    '<div><h3 class="release-time-type-dub" title="English dub">Episode 8 Dub</h3>' +
    '<time id="release-time-dub" datetime="' + nextAir.toISOString() + '"></time></div>';
  const result = await fetchSchedule(previous(12, null, false), null, null, "Finished", page);
  assert.equal(result.isReleasing, true);
  assert.equal(result.dubbedEpisodes, 7);
  assert.equal(changes[0].isRollback, true);
});

test("an explicitly concluded English dub can confirm completion", async () => {
  const page = '<div><h3 class="release-time-type-dub" title="English dub">Concluded at Episode 12</h3></div>';
  const result = await fetchSchedule(previous(11, null), null, null, "Finished", page);
  assert.equal(result.isReleasing, false);
  assert.equal(result.dubbedEpisodes, 12);
});

test("a neighboring sub timestamp cannot become the dub air date", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  const page = '<div><time datetime="' + nextAir.toISOString() + '"></time>' +
    '<div><h3 class="release-time-type-dub" title="English dub">Episode 8 Dub</h3></div></div>';
  const result = await fetchSchedule(previous(6, null), null, null, "Finished", page);
  assert.equal(result.dubbedEpisodes, 6);
  assert.equal(result.nextAir, null);
});

test("an unparseable English heading preserves a completed record", async () => {
  const nextAir = new Date(Date.now() + 86400000);
  const page = '<div><h3 class="release-time-type-dub" title="English dub">Dub schedule unavailable</h3>' +
    '<time id="release-time-dub" datetime="' + nextAir.toISOString() + '"></time></div>';
  const result = await fetchSchedule(previous(12, null, false), null, null, "Finished", page);
  assert.equal(result.isReleasing, false);
  assert.equal(result.dubbedEpisodes, 12);
  assert.equal(changes.length, 0);
});

test("a stale full count alone cannot confirm completion", async () => {
  const lastAir = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const result = await fetchSchedule(previous(12, lastAir), null, null);
  assert.equal(result.dubbedEpisodes, 12);
  assert.equal(result.isReleasing, true);
});

