import { JSDOM } from "jsdom";
import { ANIMESCHEDULE_TOKEN } from "../config";
import { Dub } from "../database/Dub";
import { DubStatusChange, DubStatusEvidence, DubStatusSnapshot } from "../database/DubStatusChange";
import { Media } from "../types/anilist";
import { Anime, AnimeScheduleSearchResponse } from "../types/animeschedule";
import { repeatableGETRequest } from "./requests";
import { createLogger } from "./logger";

const logger = createLogger("animeschedule");

// Entry point: fetches dub status for a given media
export const fetchDubStatus = async (media: Media): Promise<Dub | null> => {
  const { id: anilistId } = media;

  logger.info("Fetching dub status", {
    anilistId,
    title: media.title?.english || media.title?.romaji || "unknown",
  });

  try {
    const requestConfig = {
      params: { "anilist-ids": anilistId },
      headers: {
        Authorization: `Bearer ${ANIMESCHEDULE_TOKEN}`,
      },
    };

    logger.info("Sending AnimeSchedule request", {
      url: "https://animeschedule.net/api/v3/anime",
      anilistId,
      params: requestConfig.params,
      hasToken: Boolean(ANIMESCHEDULE_TOKEN),
    });

    const response = await repeatableGETRequest<AnimeScheduleSearchResponse>(
      "https://animeschedule.net/api/v3/anime",
      requestConfig
    );

    if (response.status !== 200) {
      logger.error("AnimeSchedule API error", {
        anilistId,
        status: response.status,
      });
      return null;
    }

    logger.info("AnimeSchedule response summary", {
      anilistId,
      status: response.status,
      totalAmount: response.data.totalAmount,
      candidates: response.data.anime.slice(0, 5).map((entry) => ({
        title: entry.title,
        route: entry.route,
        episodes: entry.episodes,
        status: entry.status,
        jpnTime: entry.jpnTime,
        dubTime: entry.dubTime,
      })),
    });

    logger.debug("AnimeSchedule response payload", {
      anilistId,
      payload: response.data,
    });

    return await handleAnimeScheduleResponse(response.data, media);
  } catch (error) {
    logger.error("Error fetching dub status", { anilistId }, error);
    return null;
  }
};

// Handles the AnimeSchedule API response
const handleAnimeScheduleResponse = async (
  data: AnimeScheduleSearchResponse,
  media: Media
): Promise<Dub | null> => {
  let anime: Anime | undefined;
  if (data.totalAmount === 1) {
    anime = data.anime[0];
  } else if (data.totalAmount > 1) {
    const episodes = media.episodes;

    if (episodes) {
      // Find anime with matching episode count
      anime = data.anime.find((a) => a.episodes >= episodes - 1);
    }
  }

  if (!anime) {
    logger.warn("No anime found in AnimeSchedule response", {
      anilistId: media.id,
      totalAmount: data.totalAmount,
      episodes: media.episodes,
    });
    return null;
  }

  const title = media.title.english || media.title.romaji;

  const isDubbed = anime.jpnTime !== anime.dubTime;
  const isOngoing = anime.status === "Ongoing";
  const isFinished = anime.status === "Finished";

  logger.info("AnimeSchedule match selected", {
    anilistId: media.id,
    title,
    route: anime.route,
    status: anime.status,
    isFinished,
    expectedEpisodes: media.episodes ?? 1,
    detectedEpisodes: anime.episodes ?? null,
    jpnTime: anime.jpnTime,
    dubTime: anime.dubTime,
    isDubbed,
    isOngoing,
  });

  if (!isDubbed) {
    // A missing dub time can be a temporary upstream data change.
    const existing = await Dub.findOne({ where: { anilistId: media.id } });
    if (existing?.hasDub) {
      logger.warn("Keeping known dub after dub time disappeared", {
        anilistId: media.id,
        title,
      });
      return existing;
    }

    logger.info("No dub available", { anilistId: media.id, title });
    const totalEpisodes = anime.episodes ?? media.episodes ?? 1;
    return createOrUpdateDub(
      media.id,
      title!,
      anime.route,
      media.coverImage.extraLarge,
      false,
      false,
      0,
      totalEpisodes,
      null,
      { language: "en", route: anime.route, status: anime.status }
    );
  }

  // AnimeSchedule's status describes the anime as a whole. The sub can be
  // finished while the dub still has episodes scheduled.
  return scrapeDubSchedule(anime, media);
};

// Scrapes the AnimeSchedule page for dub release info
const scrapeDubSchedule = async (anime: Anime, media: Media): Promise<Dub> => {
  const title = media.title.english || media.title.romaji!;
  const existing = await Dub.findOne({ where: { anilistId: media.id } });
  const totalEpisodes = anime.episodes ?? media.episodes ?? existing?.totalEpisodes ?? 1;
  const evidence: DubStatusEvidence = { language: "en", route: anime.route, status: anime.status };

  const keepDubStatus = async (reason: string): Promise<Dub> => {
    logger.warn("Dub completion could not be confirmed", {
      anilistId: media.id,
      route: anime.route,
      reason,
      previousIsReleasing: existing?.isReleasing ?? null,
      previousDubbedEpisodes: existing?.dubbedEpisodes ?? null,
      totalEpisodes,
    });

    if (existing) return existing;

    const hasStarted = anime.status !== "Upcoming";
    return createOrUpdateDub(
      media.id, title, anime.route, media.coverImage.extraLarge,
      hasStarted, hasStarted, 0, totalEpisodes, null, evidence
    );
  };

  const finalEpisodeAired = () =>
    anime.status === "Finished" &&
    existing !== null &&
    existing.isReleasing &&
    // During a countdown, dubbedEpisodes excludes the scheduled episode.
    // Equality also avoids trusting a stale 12/12 value from the old parser.
    existing.dubbedEpisodes === totalEpisodes - 1 &&
    existing.nextAir !== null &&
    new Date(existing.nextAir).getTime() <= Date.now();

  const completeDub = () => createOrUpdateDub(
    media.id, title, anime.route, media.coverImage.extraLarge,
    true, false, totalEpisodes, totalEpisodes, null, evidence
  );

  try {
    const res = await repeatableGETRequest<string>(
      `https://animeschedule.net/anime/${anime.route}`
    );
    if (res.status !== 200) return keepDubStatus(`page returned ${res.status}`);

    const document = new JSDOM(res.data).window.document;
    const dubSection = Array.from(document.querySelectorAll(".release-time-type-dub"))
      .find((el) => /\bEnglish\b/i.test(el.getAttribute("title") || ""));

    if (!dubSection) {
      // Finished shows have no countdown section, so a stored complete dub is already correct.
      if (anime.status === "Finished" && existing && !existing.isReleasing &&
          existing.dubbedEpisodes >= totalEpisodes) {
        logger.debug("Finished dub already complete", { route: anime.route, anilistId: media.id });
        return existing;
      }
      // The page drops the dub countdown once the final dub episode has aired. Wait a week
      // past the final air date so a delayed episode can get its new countdown first.
      if (finalEpisodeAired() &&
          new Date(existing!.nextAir!).getTime() <= Date.now() - 7 * 24 * 60 * 60 * 1000) {
        return completeDub();
      }
      logger.warn("No dub section found while scraping dub", {
        route: anime.route,
        anilistId: media.id,
      });
      return keepDubStatus("no English dub release section");
    }

    const dubSectionText = dubSection.textContent?.trim() || "";
    evidence.dubSectionTitle = dubSection.getAttribute("title")!;
    evidence.dubSectionText = dubSectionText;

    // The heading names the next scheduled episode, or the last episode
    // when it explicitly says that the dub has concluded.
    let episode = 0;
    const concludedMatch = dubSectionText.match(/conclud(?:e|ed)[\s\S]{0,40}?episode\s*(\d+)/i);
    if (concludedMatch) {
      episode = parseInt(concludedMatch[1], 10);
    } else {
      const airedMatch = dubSectionText.match(/episode\s*(\d+)\s*(?:on|at)/i) ||
        dubSectionText.match(/ep\.?\s*(\d+)\s*(?:on|at)/i);
      if (airedMatch) episode = parseInt(airedMatch[1], 10);
      else {
        const anyMatch = dubSectionText.match(/episode\s*(\d+)/i) ||
          dubSectionText.match(/ep\.?\s*(\d+)/i);
        if (anyMatch) episode = parseInt(anyMatch[1], 10);
      }
    }

    if (!episode) {
      logger.warn("Could not parse episode number from dub section", {
        route: anime.route,
        anilistId: media.id,
        dubSectionText,
      });
      return keepDubStatus("no English dub episode number");
    }

    // A page-wide datetime can belong to the raw or sub schedule.
    const nextAir = dubSection.parentElement
      ?.querySelector("#release-time-dub")?.getAttribute("datetime") || null;
    evidence.nextAir = nextAir;
    const nextAirDate = nextAir ? new Date(nextAir) : null;

    if (!nextAirDate || Number.isNaN(nextAirDate.getTime()) ||
        nextAirDate.getTime() <= Date.now()) {
      if ((concludedMatch && episode >= totalEpisodes) ||
          (episode === totalEpisodes && nextAirDate &&
           nextAirDate.getTime() <= Date.now() && finalEpisodeAired())) {
        return completeDub();
      }
      return keepDubStatus("no upcoming dub episode confirmed");
    }

    // The heading is the NEXT dub episode, so it has not aired yet.
    // Recompute from the page even when a previous false completion stored
    // the full season as dubbed.
    const releasedEpisodes = Math.min(totalEpisodes, episode - 1);

    logger.info("Parsed ongoing dub schedule", {
      anilistId: media.id,
      title,
      route: anime.route,
      dubSectionText,
      detectedEpisode: episode,
      releasedEpisodes,
      expectedTotalEpisodes: totalEpisodes,
      nextAir,
      isReleasing: true,
    });

    return createOrUpdateDub(
      media.id,
      title,
      anime.route,
      media.coverImage.extraLarge,
      true,
      true,
      releasedEpisodes,
      totalEpisodes,
      nextAirDate,
      evidence
    );
  } catch (error) {
    logger.error("Error scraping dub info", { route: anime.route, anilistId: media.id }, error);
    return keepDubStatus("page request or parsing failed");
  }
};

// Factory function for creating or updating Dub entries
const createOrUpdateDub = async (
  anilistId: number,
  name: string,
  slug: string,
  coverImage: string,
  hasDub: boolean,
  isReleasing: boolean,
  dubbedEpisodes: number,
  totalEpisodes: number,
  nextAir: Date | null,
  evidence: DubStatusEvidence
): Promise<Dub> => {
  // Always set totalEpisodes to a valid number
  const safeTotalEpisodes =
    typeof totalEpisodes === "number" && totalEpisodes > 0 ? totalEpisodes : 1;
  const current: DubStatusSnapshot = {
    hasDub,
    isReleasing,
    dubbedEpisodes,
    totalEpisodes: safeTotalEpisodes,
    nextAir: nextAir ? nextAir.toISOString() : null,
  };

  const dub = await Dub.sequelize!.transaction(async (transaction) => {
    const [dub, created] = await Dub.findOrCreate({
      where: { anilistId },
      defaults: {
        anilistId,
        name,
        coverImage,
        animescheduleSlug: slug,
        hasDub,
        isReleasing,
        dubbedEpisodes,
        totalEpisodes: safeTotalEpisodes,
        nextAir,
      },
      transaction,
    });

    // Serialize status changes so concurrent refreshes record one transition.
    if (!created) await dub.reload({ transaction, lock: transaction.LOCK.UPDATE });

    const previous: DubStatusSnapshot | null = created ? null : {
      hasDub: dub.hasDub,
      isReleasing: dub.isReleasing,
      dubbedEpisodes: dub.dubbedEpisodes,
      totalEpisodes: dub.totalEpisodes,
      nextAir: dub.nextAir ? new Date(dub.nextAir).toISOString() : null,
    };

    if (!created) {
      logger.debug("Updating existing dub record", {
        anilistId,
        name,
        hasDub,
        isReleasing,
        dubbedEpisodes,
        totalEpisodes: safeTotalEpisodes,
      });

      await dub.update({
        name,
        animescheduleSlug: slug,
        coverImage,
        hasDub,
        isReleasing,
        dubbedEpisodes,
        totalEpisodes: safeTotalEpisodes,
        nextAir,
      }, { transaction });
    }

    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      const wasComplete = previous !== null && previous.hasDub &&
        !previous.isReleasing && previous.dubbedEpisodes >= previous.totalEpisodes;
      const isComplete = hasDub && !isReleasing && dubbedEpisodes >= safeTotalEpisodes;
      const isRollback = previous !== null && (
        (wasComplete && !isComplete) || dubbedEpisodes < previous.dubbedEpisodes
      );

      await DubStatusChange.create({
        dubId: dub.id,
        previousStatus: previous,
        currentStatus: current,
        evidence,
        isRollback,
      }, { transaction });
    }

    return dub;
  });

  logger.info("Persisted dub status", {
    anilistId,
    name,
    hasDub,
    isReleasing,
    dubbedEpisodes,
    totalEpisodes: safeTotalEpisodes,
    nextAir: nextAir ? nextAir.toISOString() : null,
  });

  return dub;
};
