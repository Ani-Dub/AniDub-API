import {
  CreationOptional,
  DataTypes,
  InferAttributes,
  InferCreationAttributes,
  Model,
  Sequelize,
} from "sequelize";

export interface DubStatusSnapshot {
  hasDub: boolean;
  isReleasing: boolean;
  dubbedEpisodes: number;
  totalEpisodes: number;
  nextAir: string | null;
}

export interface DubStatusEvidence {
  language: "en";
  route: string;
  status: string;
  dubSectionTitle?: string;
  dubSectionText?: string;
  nextAir?: string | null;
}

export class DubStatusChange extends Model<
  InferAttributes<DubStatusChange>,
  InferCreationAttributes<DubStatusChange>
> {
  declare id: CreationOptional<number>;
  declare dubId: number;
  declare previousStatus: DubStatusSnapshot | null;
  declare currentStatus: DubStatusSnapshot;
  declare evidence: DubStatusEvidence;
  declare isRollback: boolean;
  declare notifiedDiscordIds: CreationOptional<string[]>;
  declare notifiedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize) {
    DubStatusChange.init(
      {
        id: {
          type: DataTypes.INTEGER.UNSIGNED,
          primaryKey: true,
          autoIncrement: true,
        },
        dubId: {
          type: DataTypes.INTEGER.UNSIGNED,
          allowNull: false,
        },
        previousStatus: { type: DataTypes.JSON, allowNull: true },
        currentStatus: { type: DataTypes.JSON, allowNull: false },
        evidence: { type: DataTypes.JSON, allowNull: false },
        isRollback: { type: DataTypes.BOOLEAN, allowNull: false },
        notifiedDiscordIds: {
          type: DataTypes.JSON,
          allowNull: false,
          defaultValue: [],
        },
        notifiedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
        },
        updatedAt: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
        },
      },
      {
        underscored: true,
        sequelize,
        indexes: [{ fields: ["is_rollback", "notified_at"] }],
      }
    );
  }
}
