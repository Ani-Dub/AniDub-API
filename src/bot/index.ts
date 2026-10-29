import {
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Interaction,
  MessageFlags,
  REST,
  Routes,
} from "discord.js";
import { DISCORD_CLIENT_ID, DISCORD_TOKEN } from "../config";
import * as commands from "./commands";
import { Dub } from "../database/Dub";
import { DubStatusChange } from "../database/DubStatusChange";
import { UserDub } from "../database/UserDub";
import { User } from "../database/User";
import { fetchDubStatus } from "../lib/animeschedule";
import { syncUser } from "../lib";
import { createLogger } from "../lib/logger";

const logger = createLogger("bot");

type Command = (
  interaction: ChatInputCommandInteraction,
  bot: AniDubBot,
) => Promise<void>;

/**
 * AniDubBot - Handles slash commands in Discord DMs for dub notifications.
 */
export default class AniDubBot extends Client {
  private readonly _commands = new Map<string, Command>();

  constructor() {
    super({ intents: [] });
    this._initialize();
  }

  // Initialize event listeners and login
  private async _initialize() {
    this.once("ready", () => {
      this._registerCommands();
      this._scheduleDailyDubCheck();
    });

    this.on("interactionCreate", this._handleInteraction.bind(this));

    await this.login(DISCORD_TOKEN);
    logger.info("AniDub Bot is running");
  }

  // Handle slash command interactions
  private async _handleInteraction(interaction: Interaction) {
    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;
    const command = this._commands.get(commandName);

    if (!command) {
      await interaction.reply({
        content: "Unknown command",
        flags: [MessageFlags.Ephemeral],
      });
      return;
    }

    await command(interaction, this);
  }

  // Register slash commands with Discord API and store local handlers
  private async _registerCommands() {
    const rest = new REST().setToken(this.token!);
    const commandEntries = Object.entries(commands);

    const commandJSONs = commandEntries.map(([name, { command }]) => {
      logger.info("Registering command", { name });
      return command.toJSON();
    });

    await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), {
      body: commandJSONs,
    });

    commandEntries.forEach(([name, { execute }]) => {
      this._commands.set(name, execute);
    });

    logger.info("Commands updated successfully");
  }

  // Sends a direct message to the specified Discord user
  public async sendDM(discordId: string, message: string) {
    try {
      const user = await this.users.fetch(discordId);
      await user?.send(message);
    } catch (error) {
      logger.error("Failed to send DM", { discordId }, error);
    }
  }

  // Schedules a check at midnight and repeats it daily
  private _scheduleDailyDubCheck() {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);

    const msUntilMidnight = midnight.getTime() - now.getTime();

    setTimeout(() => {
      this._checkDubsDaily();
      setInterval(this._checkDubsDaily.bind(this), 24 * 60 * 60 * 1000);
    }, msUntilMidnight);
  }

  // Checks the database for finished dubs and notifies users
  private async _checkDubsDaily() {
    logger.info("Starting daily dub check");
    await this._notifyUsersDubRolledBack();
    await this._fetchNonReleasedDubs();

    const unfinishedDubs = await Dub.findAll({ where: { isReleasing: true } });
    const completedDubs = await Dub.findAll({
      where: {
        hasDub: true,
        isReleasing: false,
      },
      include: [{ model: UserDub, attributes: [], required: true }],
    });
    const dubsToCheck = [...unfinishedDubs, ...completedDubs];
    logger.info("Loaded dubs for status check", {
      unfinished: unfinishedDubs.length,
      completed: completedDubs.length,
    });

    const users = await User.findAll();

    logger.info("Refreshing tracked users", { count: users.length });
    for (const user of users) {
      await syncUser(user);
    }

    for (const dub of dubsToCheck) {
      const media = {
        id: dub.anilistId,
        type: "ANIME" as const,
        title: { english: dub.name, romaji: dub.name },
        coverImage: { extraLarge: dub.coverImage },
        status: "RELEASING" as const,
        episodes: dub.totalEpisodes,
      };

      logger.debug("Checking dub status", {
        anilistId: dub.anilistId,
        title: dub.name,
        currentIsReleasing: dub.isReleasing,
      });
      const previous = {
        isReleasing: dub.isReleasing,
        dubbedEpisodes: dub.dubbedEpisodes,
        totalEpisodes: dub.totalEpisodes,
        nextAir: dub.nextAir,
      };

      const updated = await fetchDubStatus(media);
      if (!updated) continue;

      logger.info("Dub status comparison", {
        anilistId: dub.anilistId,
        title: dub.name,
        previousIsReleasing: previous.isReleasing,
        updatedIsReleasing: updated.isReleasing,
        dubbedEpisodes: updated.dubbedEpisodes,
        totalEpisodes: updated.totalEpisodes,
        nextAir: updated.nextAir?.toISOString() || null,
      });

      if (previous.isReleasing && !updated.isReleasing) {
        // The last scheduled episode was excluded from the previous released
        // count. It must have aired before a completion notification is sent.
        const finalEpisodeObserved =
          previous.totalEpisodes > 0 &&
          previous.dubbedEpisodes === previous.totalEpisodes - 1 &&
          previous.nextAir !== null &&
          new Date(previous.nextAir).getTime() <= Date.now() &&
          updated.hasDub &&
          updated.dubbedEpisodes >= updated.totalEpisodes;

        if (finalEpisodeObserved) {
          logger.info("Triggering completion notification", {
            anilistId: dub.anilistId,
            title: dub.name,
          });
          await this._notifyUsersDubFinished(updated);
        } else {
          logger.warn("Skipping unconfirmed dub completion", {
            anilistId: dub.anilistId,
            title: dub.name,
            previousDubbedEpisodes: previous.dubbedEpisodes,
            totalEpisodes: dub.totalEpisodes,
          });
        }
      }
    }

    await this._notifyUsersDubRolledBack();
  }

  private async _notifyUsersDubRolledBack() {
    const changes = await DubStatusChange.findAll({
      where: { isRollback: true, notifiedAt: null },
      order: [["id", "ASC"]],
    });

    for (const change of changes) {
      const dub = await Dub.findByPk(change.dubId);
      if (!dub) continue;

      const previous = change.previousStatus!;
      const current = change.currentStatus;
      const wasComplete = previous.hasDub && !previous.isReleasing &&
        previous.dubbedEpisodes >= previous.totalEpisodes;
      const nextAir = current.nextAir
        ? `\nNext episode: <t:${Math.floor(new Date(current.nextAir).getTime() / 1000)}:F>.`
        : "";
      let status = "No dub confirmed";
      if (current.hasDub) {
        status = current.isReleasing ? "Still airing" : "Completion unconfirmed";
        if (!current.isReleasing && current.dubbedEpisodes >= current.totalEpisodes) {
          status = "Finished";
        }
      }

      const embed = new EmbedBuilder()
        .setTitle("English Dub Status Corrected")
        .setDescription(
          `The English dub status for **${dub.name}** was rolled back.\n` +
          (wasComplete ? "It was previously listed as finished.\n" : "") +
          `Released episodes: **${previous.dubbedEpisodes}/${previous.totalEpisodes} → ` +
          `${current.dubbedEpisodes}/${current.totalEpisodes}**.\n` +
          `Current status: **${status}**.` +
          nextAir
        )
        .setImage(dub.coverImage)
        .setURL(`https://animeschedule.net/anime/${change.evidence.route}`)
        .setColor(0xffa500)
        .setTimestamp(change.createdAt)
        .setFooter({ text: "AniDub Notifications" });

      const userDubs = await UserDub.findAll({ where: { dubId: dub.id } });
      let failed = false;

      for (const userDub of userDubs) {
        const user = await User.findByPk(userDub.userId);
        if (!user?.discordId || change.notifiedDiscordIds.includes(user.discordId)) continue;

        try {
          const discordUser = await this.users.fetch(user.discordId);
          await discordUser.send({ embeds: [embed] });
        } catch (error) {
          failed = true;
          logger.error("Failed to send dub rollback DM", {
            discordId: user.discordId,
            changeId: change.id,
          }, error);
          continue;
        }

        await change.update({
          notifiedDiscordIds: [...change.notifiedDiscordIds, user.discordId],
        });
      }

      if (!failed) await change.update({ notifiedAt: new Date() });
    }
  }

  // Check for dubs that were not released at the time of adding and update their status.
  private async _fetchNonReleasedDubs() {
    const nonReleasedDubs = await Dub.findAll({
      where: { hasDub: false, isReleasing: false },
    });

    logger.info("Refreshing non-released dub records", { count: nonReleasedDubs.length });

    for (const dub of nonReleasedDubs) {
      const media = {
        id: dub.anilistId,
        type: "ANIME" as const,
        title: { english: dub.name, romaji: dub.name },
        coverImage: { extraLarge: dub.coverImage },
        status: "RELEASING" as const,
        episodes: dub.totalEpisodes,
      };

      await fetchDubStatus(media);
    }
  }

  // Notify all users tracking a specific dub that it has finished
  private async _notifyUsersDubFinished(dub: Dub) {
    const userDubs = await UserDub.findAll({ where: { dubId: dub.id } });
    logger.info("Notifying users of completed dub", {
      dubId: dub.id,
      anilistId: dub.anilistId,
      title: dub.name,
      subscriberCount: userDubs.length,
    });

    const embed = new EmbedBuilder()
      .setTitle("🎉 Dub Completed!")
      .setDescription(
        `The dub for **${dub.name}** has officially finished airing.`,
      )
      .setImage(dub.coverImage)
      .setURL("https://anilist.co/anime/" + dub.anilistId)
      .setColor(0x00bfff)
      .setTimestamp()
      .setFooter({
        text: "AniDub Notifications",
        iconURL: this.user?.displayAvatarURL() ?? undefined,
      });

    for (const userDub of userDubs) {
      const user = await User.findByPk(userDub.userId);

      if (user?.discordId) {
        try {
          const discordUser = await this.users.fetch(user.discordId);
          await discordUser.send({ embeds: [embed] });
        } catch (error) {
          logger.error("Failed to send embed DM", { discordId: user.discordId }, error);
        }
      }
    }
  }
}
