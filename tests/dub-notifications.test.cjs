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
const { UserDub } = require("../dist/database/UserDub");
const { User } = require("../dist/database/User");
const schedule = require("../dist/lib/animeschedule");
const AniDubBot = require("../dist/bot").default;

const dub = {
  id: 1,
  anilistId: 135865,
  name: "Saga of Tanya the Evil Season 2",
  coverImage: "https://example.com/cover.jpg",
  hasDub: true,
  isReleasing: false,
  dubbedEpisodes: 12,
  totalEpisodes: 12,
  nextAir: null,
  createdAt: new Date("2020-01-01"),
  updatedAt: new Date("2020-01-01"),
};

function rollback() {
  return {
    id: 1,
    dubId: dub.id,
    previousStatus: { hasDub: true, isReleasing: false, dubbedEpisodes: 12, totalEpisodes: 12, nextAir: null },
    currentStatus: { hasDub: true, isReleasing: true, dubbedEpisodes: 7, totalEpisodes: 12, nextAir: "2026-10-28T13:30:00Z" },
    evidence: { language: "en", route: "youjo-senki-ii", status: "Finished" },
    isRollback: true,
    notifiedDiscordIds: [],
    notifiedAt: null,
    createdAt: new Date(),
    update: async function (values) { Object.assign(this, values); },
  };
}

test("rollback notifications contain the correction and are not resent", async () => {
  const change = rollback();
  const messages = [];
  DubStatusChange.findAll = async ({ where }) => {
    assert.deepEqual(where, { isRollback: true, notifiedAt: null });
    return change.notifiedAt ? [] : [change];
  };
  Dub.findByPk = async () => dub;
  UserDub.findAll = async () => [{ userId: 1 }];
  User.findByPk = async () => ({ discordId: "user-1" });
  const bot = Object.create(AniDubBot.prototype);
  bot.users = { fetch: async () => ({ send: async (message) => messages.push(message) }) };

  await bot._notifyUsersDubRolledBack();
  await bot._notifyUsersDubRolledBack();

  assert.equal(messages.length, 1);
  const embed = messages[0].embeds[0].toJSON();
  assert.match(embed.description, /English dub/);
  assert.match(embed.description, /previously listed as finished/);
  assert.match(embed.description, /12\/12 → 7\/12/);
  assert.match(embed.description, /Still airing/);
  assert.match(embed.description, /<t:1793194200:F>/);
  assert.equal(embed.url, "https://animeschedule.net/anime/youjo-senki-ii");
  assert.deepEqual(change.notifiedDiscordIds, ["user-1"]);
  assert.ok(change.notifiedAt instanceof Date);
});

test("a failed DM remains pending and retries only the unsuccessful recipient", async () => {
  const change = rollback();
  const sent = [];
  let failSecondUser = true;
  DubStatusChange.findAll = async () => change.notifiedAt ? [] : [change];
  Dub.findByPk = async () => dub;
  UserDub.findAll = async () => [{ userId: 1 }, { userId: 2 }];
  User.findByPk = async (id) => ({ discordId: `user-${id}` });
  const bot = Object.create(AniDubBot.prototype);
  bot.users = {
    fetch: async (id) => ({
      send: async () => {
        if (id === "user-2" && failSecondUser) throw new Error("DM unavailable");
        sent.push(id);
      },
    }),
  };

  await bot._notifyUsersDubRolledBack();
  assert.equal(change.notifiedAt, null);
  assert.deepEqual(change.notifiedDiscordIds, ["user-1"]);

  failSecondUser = false;
  await bot._notifyUsersDubRolledBack();
  assert.deepEqual(sent, ["user-1", "user-2"]);
  assert.ok(change.notifiedAt instanceof Date);
});

test("the daily check rechecks tracked completions regardless of record age", async () => {
  const queries = [];
  const checked = [];
  Dub.findAll = async (query) => {
    queries.push(query);
    return query.where.isReleasing ? [] : [dub];
  };
  User.findAll = async () => [];
  schedule.fetchDubStatus = async (media) => {
    checked.push(media.id);
    return { ...dub, isReleasing: true, dubbedEpisodes: 7 };
  };
  const bot = Object.create(AniDubBot.prototype);
  bot._fetchNonReleasedDubs = async () => {};
  let drained = false;
  bot._notifyUsersDubRolledBack = async () => { drained = true; };

  await bot._checkDubsDaily();

  assert.deepEqual(checked, [dub.anilistId]);
  assert.deepEqual(queries[1].where, { hasDub: true, isReleasing: false });
  assert.equal(queries[1].include[0].model, UserDub);
  assert.equal(queries[1].include[0].required, true);
  assert.equal(drained, true);
});

test("completion comparison keeps the previous state when refresh mutates the record", async () => {
  const record = { ...dub, isReleasing: true, dubbedEpisodes: 11, nextAir: new Date(Date.now() - 86400000) };
  Dub.findAll = async ({ where }) => where.isReleasing ? [record] : [];
  User.findAll = async () => [];
  schedule.fetchDubStatus = async () => {
    Object.assign(record, { isReleasing: false, dubbedEpisodes: 12, nextAir: null });
    return record;
  };
  const bot = Object.create(AniDubBot.prototype);
  bot._fetchNonReleasedDubs = async () => {};
  bot._notifyUsersDubRolledBack = async () => {};
  let completed = 0;
  bot._notifyUsersDubFinished = async () => { completed++; };

  await bot._checkDubsDaily();

  assert.equal(completed, 1);
});
