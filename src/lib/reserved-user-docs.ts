import { ObjectId } from "mongodb";

import { ADMIN_BOOTSTRAP_LOCK_ID, ADMIN_BOOTSTRAP_LOCK_ID_HEX } from "./admin-bootstrap-lock.js";
import { ADMIN_ROLE_GUARD_ID, ADMIN_ROLE_GUARD_ID_HEX } from "./admin-role-guard.js";

export const RESERVED_USER_DOC_IDS = [ADMIN_BOOTSTRAP_LOCK_ID, ADMIN_ROLE_GUARD_ID] as const;

export const excludeReservedUserDocsFilter = {
    _id: { $nin: RESERVED_USER_DOC_IDS },
} as const;

export function isReservedUserDocId(id: unknown): boolean {
    if (id instanceof ObjectId) {
        return id.equals(ADMIN_BOOTSTRAP_LOCK_ID) || id.equals(ADMIN_ROLE_GUARD_ID);
    }

    if (typeof id === "string") {
        return id === ADMIN_BOOTSTRAP_LOCK_ID_HEX || id === ADMIN_ROLE_GUARD_ID_HEX;
    }

    return false;
}
