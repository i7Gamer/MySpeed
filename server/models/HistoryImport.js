import { DataTypes } from "sequelize";
import db from "../config/database.js";

// A receipt stores progress, not source files or per-measurement identifiers.
export default db.define("history_imports", {
    id: {type: DataTypes.STRING(36), primaryKey: true, allowNull: false},
    fingerprint: {type: DataTypes.STRING(64), allowNull: false},
    total: {type: DataTypes.INTEGER, allowNull: false},
    processed: {type: DataTypes.INTEGER, allowNull: false, defaultValue: 0},
    imported: {type: DataTypes.INTEGER, allowNull: false, defaultValue: 0}
}, {freezeTableName: true, timestamps: false});
