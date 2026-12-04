import { ObjectId } from "mongodb";

/**
 * Reserved operational lock document stored temporarily in `users` during
 * initial admin bootstrap. This is NOT a real user account.
 *
 * It uses a fixed ObjectId so it cannot collide with normal BetterAuth user IDs.
 * Cleanup must delete only this reserved lock document (by _id + kind + owner).
 */
export const ADMIN_BOOTSTRAP_LOCK_ID = new ObjectId("0000000000000000ad00b007");
export const ADMIN_BOOTSTRAP_LOCK_KIND = "admin_bootstrap_lock" as const;

export const ADMIN_BOOTSTRAP_LOCK_ID_HEX = ADMIN_BOOTSTRAP_LOCK_ID.toHexString();

export type AdminBootstrapLockDoc = {
    _id: ObjectId;
    kind: typeof ADMIN_BOOTSTRAP_LOCK_KIND;
    lockedAt: Date;
    owner: string;
};

export const adminBootstrapLockFilter = {
    _id: ADMIN_BOOTSTRAP_LOCK_ID,
    kind: ADMIN_BOOTSTRAP_LOCK_KIND,
} as const;

export const excludeAdminBootstrapLockFilter = {
    _id: { $ne: ADMIN_BOOTSTRAP_LOCK_ID },
} as const;

export const isReservedAdminBootstrapLockId = (
    id: unknown,
): boolean => {
    if (id instanceof ObjectId) {
        return id.equals(ADMIN_BOOTSTRAP_LOCK_ID);
    }

    if (typeof id === "string") {
        return id === ADMIN_BOOTSTRAP_LOCK_ID_HEX;
    }

    return false;
};
