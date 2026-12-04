import { DataTypes } from "sequelize";

const TABLE = "history_imports";

export async function up(queryInterface) {
    if (!(await queryInterface.showAllTables()).includes(TABLE)) {
        await queryInterface.createTable(TABLE, {
            id: {type: DataTypes.STRING(36), primaryKey: true, allowNull: false},
            fingerprint: {type: DataTypes.STRING(64), allowNull: false},
            total: {type: DataTypes.INTEGER, allowNull: false},
            processed: {type: DataTypes.INTEGER, allowNull: false, defaultValue: 0},
            imported: {type: DataTypes.INTEGER, allowNull: false, defaultValue: 0}
        });
    }
}
