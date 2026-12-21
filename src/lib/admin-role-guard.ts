import { ObjectId } from "mongodb";

/**
 * Reserved users-collection document used to serialize admin role changes.
 *
 * Concurrent admin demotions must contend on the same document so MongoDB
 * transactions cannot write-skew past the "last admin" check.
 */
export const ADMIN_ROLE_GUARD_ID = new ObjectId("0000000000000000ad00a001");
export const ADMIN_ROLE_GUARD_KIND = "admin_role_guard" as const;
export const ADMIN_ROLE_GUARD_ID_HEX = ADMIN_ROLE_GUARD_ID.toHexString();

export type AdminRoleGuardDoc = {
    _id: ObjectId;
    kind: typeof ADMIN_ROLE_GUARD_KIND;
    createdAt?: Date;
    updatedAt: Date;
};
